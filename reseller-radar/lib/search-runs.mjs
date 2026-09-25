// =====================================================================
// 「1ボタン検索」の依頼キュー（search_runs）とリース(lease)/心拍(heartbeat)、
// 二重実行の排他、機能フラグ（旧版へ戻せる）を1か所に集約する。（Ver3.0 §11）
// ---------------------------------------------------------------------
// 設計方針（ユーザー指示・Ver3.0準拠）:
//   - 依頼は「投入(enqueue)」だけで即返す（202/runId）。実処理はMac常駐ワーカーが行う。
//     ＝ブラウザを閉じても検索は継続する。
//   - 二重クリック/cron/定期巡回の重複投入は「実行中の依頼があれば使い回す」で防ぐ。
//   - ワーカーはリース(lease_expires_at)を取ってから走り、心拍で延長する。
//     Mac停止や通信断でリースが切れた依頼は、別ワーカー（or再起動後）が安全に再開できる。
//   - 機能フラグ（settings.feature_oneclick_search / search_engine_mode）で旧経路へ戻せる。
//   - 安全ゲート（gate.mjs 等）には一切触れない。ここは「実行の入れ物」だけを担う。
// =====================================================================

import { run, get, all, getSetting, setSetting } from "./db.js";

// ── 依頼のステータス ──
export const RUN_STATUS = Object.freeze({
  QUEUED: "queued", // 投入済み・未取得
  RUNNING: "running", // ワーカーが取得して実行中（リース保持）
  DONE: "done", // 正常終了
  ERROR: "error", // 異常終了
  CANCELED: "canceled", // 取消
});

// 実行中とみなすステータス（排他判定に使う）。
const ACTIVE_STATUSES = [RUN_STATUS.QUEUED, RUN_STATUS.RUNNING];

// ── 機能フラグ（旧版へ戻せる）──
// feature_oneclick_search: "1"=1ボタン検索(新経路)を有効 / "0"=無効（UIは旧手動経路へ）
// search_engine_mode:      "new"=常駐ワーカー経路 / "old"=旧バッチ経路
export async function isOneClickEnabled() {
  const v = await getSetting("feature_oneclick_search");
  return v == null ? true : String(v) === "1"; // 既定ON（未設定＝有効）
}
export async function getSearchEngineMode() {
  const v = await getSetting("search_engine_mode");
  return v === "old" ? "old" : "new"; // 既定 new
}
export async function setOneClickEnabled(on) {
  await setSetting("feature_oneclick_search", on ? "1" : "0");
}
export async function setSearchEngineMode(mode) {
  await setSetting("search_engine_mode", mode === "old" ? "old" : "new");
}

// ── 純粋関数（DB非依存・テスト対象）──

// リース期限を過ぎているか（過ぎた＝別ワーカーが再開してよい）。
export function isLeaseExpired(leaseExpiresAt, now = new Date()) {
  if (!leaseExpiresAt) return true; // 期限未記録は「切れている」扱い（安全に再開可能へ倒す）
  const t = Date.parse(String(leaseExpiresAt).replace(" ", "T"));
  if (!isFinite(t)) return true;
  return t <= now.getTime();
}

// 次のリース期限（ISO）。
export function nextLeaseExpiry(now = new Date(), leaseMs = 120000) {
  return new Date(now.getTime() + Math.max(1000, leaseMs)).toISOString();
}

// 二重投入防止用の冪等キー（分単位で丸める＝同じソースの連打を1件に束ねる）。
export function idempotencyKeyFor(source = "ui", now = new Date()) {
  const minute = Math.floor(now.getTime() / 60000); // 1分粒度
  return `${source}:${minute}`;
}

// 進捗パーセント（0〜100）。total=0 のときは null（でっち上げない）。
export function progressPercent(run) {
  const total = Number(run?.total_tasks || 0);
  if (!total) return null;
  const done = Number(run?.done_tasks || 0);
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

// ── DB操作 ──

// 実行中（queued/running）の依頼があれば1件返す。
export async function getActiveRun() {
  return get(
    `SELECT * FROM search_runs WHERE status IN (${ACTIVE_STATUSES.map(() => "?").join(",")})
     ORDER BY created_at DESC LIMIT 1`,
    ACTIVE_STATUSES
  );
}

export async function getRun(id) {
  return get("SELECT * FROM search_runs WHERE id = ?", [id]);
}

export async function getLatestRun() {
  return get("SELECT * FROM search_runs ORDER BY id DESC LIMIT 1");
}

// 依頼を投入する。二重実行防止：すでに実行中の依頼があればそれを使い回す（新規作成しない）。
//   ＝二重クリック・cron・定期巡回の重複投入を1件に束ねる。
export async function enqueueSearchRun({ source = "ui", mode = "new", kind = "search", target = null } = {}) {
  // 再確認（kind=reverify）は検索と独立して積めるが、同じ対象の二重投入は束ねる。
  if (kind === "reverify") {
    const tj = JSON.stringify(target || {});
    const dupR = await get(
      "SELECT id, status FROM search_runs WHERE kind = 'reverify' AND target_json = ? AND status IN ('queued','running') ORDER BY id DESC LIMIT 1",
      [tj]
    );
    if (dupR) return { runId: dupR.id, reused: true, status: dupR.status };
    const r = await run(
      `INSERT INTO search_runs (status, mode, source, kind, target_json, idempotency_key, created_at)
       VALUES ('queued', 'new', ?, 'reverify', ?, ?, datetime('now'))`,
      [source, tj, `reverify:${tj}`]
    );
    return { runId: r.lastId, reused: false, status: RUN_STATUS.QUEUED };
  }
  const active = await get(
    `SELECT * FROM search_runs WHERE status IN ('queued','running') AND COALESCE(kind,'search') = 'search' ORDER BY created_at DESC LIMIT 1`
  );
  if (active) return { runId: active.id, reused: true, status: active.status };

  const key = idempotencyKeyFor(source);
  // 同じ冪等キーの直近依頼が「まだ生きている」なら使い回す（保険）。
  const dup = await get(
    "SELECT id, status FROM search_runs WHERE idempotency_key = ? ORDER BY id DESC LIMIT 1",
    [key]
  );
  if (dup && ACTIVE_STATUSES.includes(dup.status)) {
    return { runId: dup.id, reused: true, status: dup.status };
  }

  const res = await run(
    `INSERT INTO search_runs (status, mode, source, idempotency_key, created_at)
     VALUES ('queued', ?, ?, ?, datetime('now'))`,
    [mode === "old" ? "old" : "new", source, key]
  );
  return { runId: res.lastId, reused: false, status: RUN_STATUS.QUEUED };
}

// リース期限は必ずSQLiteのdatetime形式で保存・比較する。
//   ★重要：JSのISO形式("...T...Z")を保存して datetime('now')（"YYYY-MM-DD HH:MM:SS"）と
//   文字列比較すると、区切りの 'T'(0x54) と ' '(0x20) の差でリース切れが永遠に成立せず、
//   障害復帰（再開）が動かない。datetime('now','+N seconds') で書式を揃える。
function leaseSeconds(leaseMs) {
  return Math.max(1, Math.round((Number(leaseMs) || 120000) / 1000));
}

// ワーカーが次の依頼を1件アトミックに取得（リース確保）。
//   queued、または running でもリース切れ（Mac停止/通信断で放置）なら再取得できる＝安全な再開。
export async function claimNextRun(owner, leaseMs = 120000) {
  const cand = await get(
    `SELECT id FROM search_runs
     WHERE status = 'queued'
        OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at < datetime('now')))
     ORDER BY created_at ASC, id ASC LIMIT 1`
  );
  if (!cand) return null;
  const modifier = `+${leaseSeconds(leaseMs)} seconds`;
  const res = await run(
    `UPDATE search_runs SET
       status='running', lease_owner=?, lease_expires_at=datetime('now', ?), heartbeat_at=datetime('now'),
       started_at=COALESCE(started_at, datetime('now'))
     WHERE id=?
       AND (status='queued'
         OR (status='running' AND (lease_expires_at IS NULL OR lease_expires_at < datetime('now'))))`,
    [owner, modifier, cand.id]
  );
  if (res.changes === 0) return null; // 別ワーカーが先に取得した
  return getRun(cand.id);
}

// 心拍：リースを延長しつつ進捗を書き込む（＝画面に順次反映される土台）。
export async function heartbeatRun(id, owner, leaseMs = 120000, patch = {}) {
  const modifier = `+${leaseSeconds(leaseMs)} seconds`;
  const fields = ["lease_expires_at=datetime('now', ?)", "heartbeat_at=datetime('now')"];
  const args = [modifier];
  for (const [col, val] of progressPairs(patch)) {
    fields.push(`${col}=?`);
    args.push(val);
  }
  args.push(id, owner);
  const res = await run(
    `UPDATE search_runs SET ${fields.join(", ")} WHERE id=? AND lease_owner=?`,
    args
  );
  return res.changes > 0;
}

// 進捗の許可カラムだけを取り出す（任意項目の書き込み事故を防ぐ）。
function progressPairs(patch = {}) {
  const allow = [
    "total_tasks",
    "done_tasks",
    "extracted",
    "matched",
    "saved",
    "notified",
    "message",
    "errors_json",
    "stop_reason",
    "queue_remaining",
  ];
  const out = [];
  for (const k of allow) {
    if (patch[k] !== undefined) out.push([k, patch[k]]);
  }
  return out;
}

export async function completeRun(id, owner, patch = {}) {
  const fields = ["status='done'", "finished_at=datetime('now')"];
  const args = [];
  for (const [col, val] of progressPairs(patch)) {
    fields.push(`${col}=?`);
    args.push(val);
  }
  args.push(id);
  const where = owner ? " AND lease_owner=?" : "";
  if (owner) args.push(owner);
  await run(`UPDATE search_runs SET ${fields.join(", ")} WHERE id=?${where}`, args);
}

export async function failRun(id, owner, message) {
  const args = [message || "エラー", id];
  const where = owner ? " AND lease_owner=?" : "";
  if (owner) args.push(owner);
  await run(
    `UPDATE search_runs SET status='error', message=?, finished_at=datetime('now') WHERE id=?${where}`,
    args
  );
}

export async function cancelRun(id) {
  // 実行中ならワーカーへ中止を依頼（次の1件の前で止まり、それまでの結果は保存済み）。
  await run("UPDATE search_runs SET cancel_requested = 1 WHERE id = ? AND status = 'running'", [id]);
  await run(
    "UPDATE search_runs SET status='canceled', finished_at=datetime('now') WHERE id=? AND status = 'queued'",
    [id]
  );
}

export async function isCancelRequested(id) {
  const r = await get("SELECT cancel_requested, status FROM search_runs WHERE id = ?", [id]);
  return Boolean(r && (Number(r.cancel_requested) === 1 || r.status === "canceled"));
}

// 画面表示用に、依頼の要約＋進捗％を返す。
export async function summarizeRun(run) {
  if (!run) return null;
  return {
    runId: run.id,
    status: run.status,
    mode: run.mode,
    source: run.source,
    totalTasks: run.total_tasks,
    doneTasks: run.done_tasks,
    extracted: run.extracted,
    matched: run.matched,
    saved: run.saved,
    notified: run.notified,
    kind: run.kind || "search",
    stopReason: run.stop_reason || null,
    queueRemaining: run.queue_remaining != null ? run.queue_remaining : null,
    firstResultAt: run.first_result_at || null,
    cancelRequested: Number(run.cancel_requested || 0) === 1,
    percent: progressPercent(run),
    message: run.message || null,
    heartbeatAt: run.heartbeat_at || null,
    startedAt: run.started_at || null,
    finishedAt: run.finished_at || null,
    createdAt: run.created_at || null,
  };
}
