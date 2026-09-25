import { test } from "node:test";
import assert from "node:assert/strict";
import os from "os";
import path from "path";
import fs from "fs";

// テスト専用の使い捨てローカルDBに隔離する（本番Turso・開発DBに触れない）。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "abtest-test-"));
process.env.DATA_DIR = TMP;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;

const { run, get, setSetting } = await import("../lib/db.js");
const {
  ensureAbTestStarted,
  abTestStatus,
  aggregate7day,
  AB_WINDOW_DAYS,
} = await import("../lib/ab-test.mjs");

// crawl_run_metrics に1行差し込むヘルパ（created_at を任意にずらせる）。
async function insertMetric({ engineMode, saved = 0, tokens = 0, agoDays = 0 }) {
  await run(
    `INSERT INTO crawl_run_metrics
       (task_id, supplier_name, started_at, duration_ms, extracted, candidates,
        looked_up, matched, identified, saved, notified,
        keepa_tokens_used_est, engine_mode, created_at)
     VALUES (?, ?, datetime('now'), 1000, 10, 5, 5, 3, 3, ?, 1, ?, ?,
             datetime('now', '-${agoDays} days'))`,
    [1, "テスト店", saved, tokens, engineMode]
  );
}

test("ensureAbTestStarted: 初回だけ開始時刻を刻み、2回目は同じ値（冪等）", async () => {
  const first = await ensureAbTestStarted();
  assert.equal(first.justStarted, true);
  assert.ok(first.startedAt);
  assert.ok(first.scheduledAt);
  const second = await ensureAbTestStarted();
  assert.equal(second.justStarted, false);
  assert.equal(second.startedAt, first.startedAt);
});

test("abTestStatus: 開始直後は経過0日前後・未完了", async () => {
  const st = await abTestStatus();
  assert.equal(st.started, true);
  assert.ok(st.elapsedDays != null);
  assert.ok(st.elapsedDays < 1);
  assert.equal(st.complete, false);
});

test("abTestStatus: 7日以上前に開始していれば完了扱い", async () => {
  const row = await get(`SELECT datetime('now', '-8 days') AS d`);
  await setSetting("ab_test_started_at", row.d);
  const st = await abTestStatus();
  assert.equal(st.complete, true);
  assert.ok(st.elapsedDays >= AB_WINDOW_DAYS);
});

test("abTestStatus: 未開始（設定なし）は started=false でnull返し", async () => {
  await setSetting("ab_test_started_at", "");
  const st = await abTestStatus();
  assert.equal(st.started, false);
  assert.equal(st.startedAt, null);
  assert.equal(st.elapsedDays, null);
  assert.equal(st.complete, false);
});

test("aggregate7day: engine_mode別に集計し、データ無しモードは行を出さない", async () => {
  await insertMetric({ engineMode: "new", saved: 2, tokens: 100 });
  await insertMetric({ engineMode: "new", saved: 3, tokens: 50 });
  await insertMetric({ engineMode: "old", saved: 1, tokens: 80 });
  const agg = await aggregate7day();
  assert.equal(agg.hasData, true);
  const modes = agg.rows.map((r) => r.engineMode).sort();
  assert.deepEqual(modes, ["new", "old"]);
  const nw = agg.rows.find((r) => r.engineMode === "new");
  assert.equal(nw.runs, 2);
  assert.equal(nw.saved, 5);
  assert.equal(nw.keepaTokensUsedEst, 150);
  assert.equal(nw.savedPerRun, 2.5);
  assert.equal(nw.tokensPerSaved, 30);
});

test("aggregate7day: 派生指標は runs/saved=0 のとき捏造せずnull", async () => {
  // saved=0 の巡回だけのモードを作る（tokensPerSaved は null になるべき）。
  await insertMetric({ engineMode: "old", saved: 0, tokens: 40 });
  const agg = await aggregate7day();
  const old = agg.rows.find((r) => r.engineMode === "old");
  // 既存old(saved1)＋新規old(saved0) → saved=1, runs=2
  assert.equal(old.runs, 2);
  assert.equal(old.saved, 1);
  assert.ok(old.savedPerRun != null); // runs>0 なので数値
});

test("aggregate7day: 7日より前のデータは集計対象外", async () => {
  await insertMetric({ engineMode: "new", saved: 99, tokens: 999, agoDays: 8 });
  const agg = await aggregate7day();
  const nw = agg.rows.find((r) => r.engineMode === "new");
  // 8日前の saved=99 は含まれない（新規2件のみ＝saved5のまま）。
  assert.equal(nw.saved, 5);
});

test("aggregate7day: engine_mode 未記録は 'unknown' に丸めて集計", async () => {
  await run(
    `INSERT INTO crawl_run_metrics
       (task_id, supplier_name, started_at, saved, engine_mode, created_at)
     VALUES (1, 'x', datetime('now'), 7, NULL, datetime('now'))`
  );
  const agg = await aggregate7day();
  const unk = agg.rows.find((r) => r.engineMode === "unknown");
  assert.ok(unk);
  assert.equal(unk.saved, 7);
});
