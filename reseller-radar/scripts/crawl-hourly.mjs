// =====================================================================
// 定期巡回（launchd com.reseller-radar.daily-crawl から3時間間隔で起動）— 2026-09-25 改修
//   lib/pipeline.mjs runPipeline() で「取得 → 永続キュー → 照合」を行う。
//   ・旧：1タスク38秒で打ち切り、一覧の先頭数件だけを毎回照合していた。
//   ・新：取得した候補はすべてキューに保存し、古い順に処理。時間/トークンの予算で区切っても
//     未処理はキューに残り、次回その続きから処理する。
//   予算（環境変数で調整可）: CRAWL_MAX_MS（既定150分）/ KEEPA_TOKEN_FLOOR（既定40）
// 実行: node scripts/crawl-hourly.mjs
// =====================================================================
import { runPipeline, createBudget, queueStats } from "../lib/pipeline.mjs";
import { reportWorkerStatus } from "../lib/worker-status.mjs";
import { computeKpiForDay } from "../lib/kpi.mjs";
import { amazonProvider } from "../lib/amazon-spapi.mjs";

const MAX_MS = parseInt(process.env.CRAWL_MAX_MS || String(170 * 60 * 1000), 10); // 3時間間隔の巡回をほぼ連続で回し、Keepaの補充を無駄にしない
const TOKEN_FLOOR = parseInt(process.env.KEEPA_TOKEN_FLOOR || "40", 10);
const ts = () => new Date().toLocaleString("ja-JP", { hour12: false });

const q0 = await queueStats();
console.log(`==== ${ts()} 自動巡回 開始（予算 ${Math.round(MAX_MS / 60000)}分 / ${(await amazonProvider()) === "spapi" ? "照合先 SP-API（トークン下限なし）" : `Keepa下限${TOKEN_FLOOR}`} / 未処理キュー${q0.pending}件）====`);
await reportWorkerStatus({ state: "crawl-running" }).catch(() => {});
const budget = createBudget({ maxMs: MAX_MS, tokenFloor: TOKEN_FLOOR, waitForTokens: true });
let lastLog = 0;
const res = await runPipeline({
  budget,
  fetchShare: 0.3,
  onProgress: async (p) => {
    if (Date.now() - lastLog < 60000) return;
    lastLog = Date.now();
    if (p.phase === "fetch") console.log(`  [取得] ${p.done}/${p.total} 正常${p.fetchSummary.ok} 失敗${p.fetchSummary.failed} 0件${p.fetchSummary.empty} 待ち${p.fetchSummary.waiting} 新規${p.fetchSummary.newItems}`);
    else console.log(`  [照合] ${p.processed}件 ${JSON.stringify(p.counts)}`);
  },
});
console.log(`---- 取得結果 ${JSON.stringify(res.fetchSummary.byOutcome)} / 新規・再確認対象 ${res.fetchSummary.newItems}件`);
console.log(`---- 照合結果 ${JSON.stringify(res.process.counts)}`);
console.log(`==== ${ts()} 自動巡回 終了（停止理由 ${res.stopReason} / 照合${res.process.processed} / 未処理${res.queue.pending}件・最古${res.queue.oldestWaitMin ?? "-"}分）====`);
try {
  await computeKpiForDay();
} catch (e) {
  console.log(`  KPI計算失敗: ${e.message || e}`);
}
await reportWorkerStatus({ state: "idle", lastCrawl: { at: new Date().toISOString(), stopReason: res.stopReason, processed: res.process.processed, queuePending: res.queue.pending } }).catch(() => {});
process.exit(0);
