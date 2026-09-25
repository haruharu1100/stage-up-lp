import { test } from "node:test";
import assert from "node:assert/strict";
import os from "os";
import path from "path";
import fs from "fs";

// テスト専用の使い捨てローカルDBに隔離する（本番Turso・開発DBに触れない）。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "search-runs-test-"));
process.env.DATA_DIR = TMP;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;

const {
  isLeaseExpired,
  nextLeaseExpiry,
  idempotencyKeyFor,
  progressPercent,
  enqueueSearchRun,
  getActiveRun,
  claimNextRun,
  heartbeatRun,
  completeRun,
  failRun,
  cancelRun,
  getRun,
  RUN_STATUS,
} = await import("../lib/search-runs.mjs");

// ── 純粋関数 ──

test("isLeaseExpired: 期限未記録は切れている扱い（安全に再開可）", () => {
  assert.equal(isLeaseExpired(null), true);
  assert.equal(isLeaseExpired(""), true);
  assert.equal(isLeaseExpired("こわれた日付"), true);
});

test("isLeaseExpired: 過去は切れ・未来は生存", () => {
  const past = new Date(Date.now() - 1000).toISOString();
  const future = new Date(Date.now() + 60000).toISOString();
  assert.equal(isLeaseExpired(past), true);
  assert.equal(isLeaseExpired(future), false);
});

test("nextLeaseExpiry: 現在より未来のISOを返す", () => {
  const now = new Date("2026-01-01T00:00:00Z");
  const exp = nextLeaseExpiry(now, 120000);
  assert.equal(exp, "2026-01-01T00:02:00.000Z");
});

test("idempotencyKeyFor: 同じ分・同じソースは同一キー", () => {
  const t = new Date("2026-01-01T00:00:30Z");
  assert.equal(idempotencyKeyFor("ui", t), idempotencyKeyFor("ui", new Date("2026-01-01T00:00:59Z")));
  assert.notEqual(idempotencyKeyFor("ui", t), idempotencyKeyFor("cron", t));
});

test("progressPercent: total=0はnull（でっち上げない）", () => {
  assert.equal(progressPercent({ total_tasks: 0, done_tasks: 0 }), null);
  assert.equal(progressPercent({ total_tasks: 4, done_tasks: 1 }), 25);
  assert.equal(progressPercent({ total_tasks: 4, done_tasks: 8 }), 100); // 上限100
});

// ── DBライフサイクル ──

test("enqueue: 実行中の依頼があれば使い回す（二重投入防止）", async () => {
  const a = await enqueueSearchRun({ source: "ui" });
  assert.equal(a.reused, false);
  const b = await enqueueSearchRun({ source: "cron" }); // 別ソースでも実行中は束ねる
  assert.equal(b.reused, true);
  assert.equal(b.runId, a.runId);
  const active = await getActiveRun();
  assert.equal(active.id, a.runId);
});

test("claim→heartbeat→complete のライフサイクル", async () => {
  const claimed = await claimNextRun("worker-1", 120000);
  assert.ok(claimed, "queuedを取得できる");
  assert.equal(claimed.status, RUN_STATUS.RUNNING);
  assert.equal(claimed.lease_owner, "worker-1");

  const ok = await heartbeatRun(claimed.id, "worker-1", 120000, {
    total_tasks: 3,
    done_tasks: 1,
    matched: 2,
  });
  assert.equal(ok, true);

  // owner違いの心拍は効かない（他ワーカーが勝手に延長できない）。
  const bad = await heartbeatRun(claimed.id, "worker-X", 120000, { done_tasks: 99 });
  assert.equal(bad, false);

  await completeRun(claimed.id, "worker-1", { done_tasks: 3, message: "完了" });
  const done = await getRun(claimed.id);
  assert.equal(done.status, RUN_STATUS.DONE);
  assert.equal(done.done_tasks, 3);
  assert.ok(done.finished_at);
});

test("完了後は新規投入できる（束ねられない）", async () => {
  const c = await enqueueSearchRun({ source: "ui" });
  assert.equal(c.reused, false);
  await cancelRun(c.runId);
  const canceled = await getRun(c.runId);
  assert.equal(canceled.status, RUN_STATUS.CANCELED);
});

test("リース切れのrunningは別ワーカーが再取得できる（安全な再開）", async () => {
  const e = await enqueueSearchRun({ source: "ui" });
  const first = await claimNextRun("worker-A", 1000); // 1秒でリース切れ（SQLite粒度は秒）
  assert.ok(first);
  await new Promise((r) => setTimeout(r, 2500)); // リース失効を待つ（SQLite秒粒度の切り捨て対策で余裕を持つ）
  const reclaimed = await claimNextRun("worker-B", 120000);
  assert.ok(reclaimed, "リース切れを別ワーカーが再取得");
  assert.equal(reclaimed.id, e.runId);
  assert.equal(reclaimed.lease_owner, "worker-B");
  // 旧ワーカーの心拍はもう効かない。
  const stale = await heartbeatRun(e.runId, "worker-A", 120000, { done_tasks: 1 });
  assert.equal(stale, false);
  await completeRun(e.runId, "worker-B", {});
});

test("failRun: エラーで終了できる", async () => {
  const f = await enqueueSearchRun({ source: "ui" });
  const claimed = await claimNextRun("worker-1", 120000);
  await failRun(claimed.id, "worker-1", "テスト失敗");
  const row = await getRun(f.runId);
  assert.equal(row.status, RUN_STATUS.ERROR);
  assert.equal(row.message, "テスト失敗");
});
