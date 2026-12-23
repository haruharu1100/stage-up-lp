// =====================================================================
// Mac常駐ワーカー（2026-09-25 改修）
//   - 検索依頼（kind=search）: lib/pipeline.mjs runPipeline()（取得→永続キュー→照合）を予算内で実行
//   - 再確認依頼（kind=reverify）: lib/reverify.mjs reverifyFinding()
//   - 1分ごとに稼働状況（版・設定済みか）を settings.worker_status へ報告（画面の「Macオフライン」判定用）
//   - Webリクエストの時間制限とは無関係。予算（時間/トークン/件数）・キャンセル・キューで制御する。
// 実行: node scripts/search-worker.mjs（launchd com.reseller-radar.search-worker から常駐起動）
// =====================================================================
import os from "os";
import { claimNextRun, heartbeatRun, completeRun, failRun, RUN_STATUS, isCancelRequested } from "../lib/search-runs.mjs";
import { runPipeline, createBudget } from "../lib/pipeline.mjs";
import { reverifyFinding } from "../lib/reverify.mjs";
import { stopLabel } from "../lib/stop-labels.mjs";
import { reportWorkerStatus } from "../lib/worker-status.mjs";
import { run } from "../lib/db.js";

const OWNER = `${os.hostname()}#${process.pid}`;
const LEASE_MS = parseInt(process.env.SEARCH_LEASE_MS || "180000", 10) || 180000;
const POLL_MS = parseInt(process.env.SEARCH_POLL_MS || "5000", 10) || 5000;
const SEARCH_MAX_MS = parseInt(process.env.SEARCH_MAX_MS || String(10 * 60 * 1000), 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = () => new Date().toLocaleString("ja-JP", { hour12: false });
let stopping = false;
process.on("SIGTERM", () => (stopping = true));
process.on("SIGINT", () => (stopping = true));

const STOP_LABEL = {
  TIME_BUDGET: "時間の上限に達したため区切りました（未処理はキューに残り、次回続きから処理します）",
  KEEPA_QUOTA_LOW: "Amazon照合（Keepa）の残量が少ないため区切りました（次回続きから処理します）",
  ITEM_BUDGET: "件数の上限に達したため区切りました",
  CANCELED: "取り消しました（それまでの結果は保存済み）",
  QUEUE_EMPTY: "未処理の商品をすべて処理しました",
  KEEPA_KEY_MISSING: "KeepaのキーがMacに設定されていないため止まりました",
};

async function processSearch(runRow) {
  const budget = createBudget({ maxMs: SEARCH_MAX_MS, tokenFloor: 40, isCanceled: () => isCancelRequested(runRow.id) });
  const res = await runPipeline({
    budget,
    runId: runRow.id,
    fetchShare: 0.35,
    fetchOnlyOlderThanMin: 60, // 1時間以内に取得済みのタスクは取り直さない（キュー処理を優先）
    onProgress: async (p) => {
      const ok = await heartbeatRun(runRow.id, OWNER, LEASE_MS, {
        total_tasks: p.phase === "fetch" ? p.total : undefined,
        done_tasks: p.phase === "fetch" ? p.done : undefined,
        matched: p.phase === "process" ? p.processed : undefined,
        message: p.phase === "fetch" ? `仕入れ先を取得中… ${p.done}/${p.total}` : `照合中… ${p.processed}件処理`,
      });
      if (!ok) throw new Error("LEASE_LOST");
    },
  });
  const saved = Object.entries(res.process.counts).filter(([k]) => k.startsWith("SAVED_")).reduce((a, [, v]) => a + v, 0);
  await run("UPDATE search_runs SET stop_reason = ?, queue_remaining = ? WHERE id = ?", [res.stopReason, res.queue.pending, runRow.id]);
  await completeRun(runRow.id, OWNER, {
    extracted: res.fetchSummary.newItems,
    matched: res.process.processed,
    saved,
    message: `${stopLabel(STOP_LABEL, res.stopReason)}。取得: 正常${res.fetchSummary.ok}・失敗${res.fetchSummary.failed}・0件${res.fetchSummary.empty}・認証/規約待ち${res.fetchSummary.waiting}。照合${res.process.processed}件、保存${saved}件、未処理${res.queue.pending}件。`,
    errors_json: JSON.stringify(res.process.counts),
  });
  return res;
}

async function processReverify(runRow) {
  const target = JSON.parse(runRow.target_json || "{}");
  const r = await reverifyFinding(Number(target.findingId), { by: "ui" });
  await completeRun(runRow.id, OWNER, { message: `再確認: ${r.code}${r.reason ? "（" + r.reason + "）" : ""}${r.category ? " → " + r.category : ""}` });
  return r;
}

async function main() {
  console.log(`==== ${ts()} 検索ワーカー起動（owner=${OWNER}）====`);
  let lastReport = 0;
  while (!stopping) {
    if (Date.now() - lastReport > 60000) {
      try {
        await reportWorkerStatus({ state: "idle" });
      } catch {}
      lastReport = Date.now();
    }
    let runRow = null;
    try {
      runRow = await claimNextRun(OWNER, LEASE_MS);
    } catch (e) {
      console.log(`==== ${ts()} 依頼取得エラー: ${e.message || e} ====`);
      await sleep(POLL_MS);
      continue;
    }
    if (!runRow || runRow.status !== RUN_STATUS.RUNNING) {
      await sleep(POLL_MS);
      continue;
    }
    console.log(`==== ${ts()} 依頼 #${runRow.id} (${runRow.kind || "search"}) 開始 ====`);
    try {
      await reportWorkerStatus({ state: "running", runId: runRow.id });
      const r = (runRow.kind || "search") === "reverify" ? await processReverify(runRow) : await processSearch(runRow);
      console.log(`==== ${ts()} 依頼 #${runRow.id} 完了 ${JSON.stringify(r.stopReason || r.code || "")} ====`);
    } catch (e) {
      if (e && e.message === "LEASE_LOST") {
        console.log(`==== ${ts()} 依頼 #${runRow.id} リース喪失で中断 ====`);
      } else {
        await failRun(runRow.id, OWNER, String((e && e.message) || e).slice(0, 300));
        console.log(`==== ${ts()} 依頼 #${runRow.id} 失敗: ${e && e.message} ====`);
      }
    }
    lastReport = 0;
  }
  console.log(`==== ${ts()} 検索ワーカー停止 ====`);
}

main().catch((e) => {
  console.error(`検索ワーカー致命的エラー: ${e && e.stack ? e.stack : e}`);
  process.exit(1);
});
