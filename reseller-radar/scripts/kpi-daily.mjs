// KPIの日次集計（launchd com.reseller-radar.kpi-daily から毎日 23:55 に起動）。
//   1) 表示中の候補（再確認済み・条件付き・要確認）を仕入れ先APIとKeepaで再確認する（⑥の母数）
//   2) 今日と昨日を計算して kpi_daily に保存し、直近7日と本日の6項目・経路別・Keepa使用量を表示する。
import { computeKpiForDay, todayJst } from "../lib/kpi.mjs";
import { all, get, getSetting } from "../lib/db.js";
import { reverifyFinding } from "../lib/reverify.mjs";

const today = todayJst();
const yesterday = todayJst(new Date(Date.now() - 24 * 3600 * 1000));

const active = await all(
  `SELECT id FROM findings WHERE display_category IN ('VERIFIED_PROFIT','CONDITIONAL','MANUAL_REVIEW') AND expired_at IS NULL ORDER BY id LIMIT 40`
);
const rvCount = {};
for (const f of active) {
  try {
    const r = await reverifyFinding(f.id, { by: "daily-reverify" });
    const k = r.code === "REVERIFIED" ? `残った(${r.category})` : `失効(${r.reason})`;
    rvCount[k] = (rvCount[k] || 0) + 1;
  } catch (e) {
    rvCount["再確認エラー"] = (rvCount["再確認エラー"] || 0) + 1;
  }
}

await computeKpiForDay(yesterday);
const cur = await computeKpiForDay(today);
const rows = await all("SELECT * FROM kpi_daily ORDER BY day DESC LIMIT 7");
console.log(`==== KPI（計測開始 ${await getSetting("kpi_started_at")}）====`);
console.log(`本日の再確認 ${active.length}件: ${JSON.stringify(rvCount)}`);
const rp = JSON.parse(cur.report_json);
console.log(`【本日の6項目 ${today}】①流入 ${rp.newInflow}件（うち初登場 ${rp.firstSeenInflow ?? "-"}件） ②処理 ${rp.processed}件 ③キュー残 ${rp.queueRemaining}件 ④再確認済みの新規利益候補 ${rp.newVerifiedCandidates}件 ⑤候補1件当たりKeepa ${rp.keepaTokensPerCandidate ?? "—（候補0件）"} ⑥買える状態だった割合 ${rp.buyableRatio ?? "—"}%（再確認${rp.reverified}件）`);
const ku = await get("SELECT * FROM keepa_usage_daily WHERE day = ?", [today]);
if (ku) console.log(`【Keepa ${today}】実消費 ${ku.tokens_consumed} / 呼び出し ${ku.calls} / キャッシュ命中 ${ku.cache_hits} / 残量(最新) ${ku.tokens_left_last ?? "-"} / 残量(最低) ${ku.tokens_left_min ?? "-"} / 補充待ち ${ku.wait_minutes ?? 0}分`);
console.log("【経路別】経路|取得元|新規流入/再投入|処理|流入/時|処理/時|未処理(最古分)|Keepa|再確認済み候補|候補/100照合|候補/100トークン");
for (const m of JSON.parse(cur.route_metrics_json).rows) {
  console.log(`${m.route}|${m.source}|${m.newInflow}/${m.requeued}|${m.processed}|${m.inflowPerHour}|${m.processedPerHour}|${m.pending}(${m.oldestWaitMin ?? "-"})|${m.keepaTokens}|${m.verified}|${m.verifiedPer100Matches ?? "-"}|${m.verifiedPer100Tokens ?? "-"}`);
}
console.log("日付 | 主指標 | 再確認済み | 条件付き | 取得 正常/失敗/0件/待ち | 新規/再発見 | 照合 | 未処理(最古分) | Keepa実消費 | 命中率 | 失効 価格/商品違い/費用/他 | 初回表示秒");
for (const r of rows) {
  console.log(
    `${r.day} | ${r.primary_kpi} | ${r.verified_candidates} | ${r.conditional_candidates} | ${r.fetch_ok}/${r.fetch_failed}/${r.fetch_empty}/${r.fetch_waiting} | ${r.new_products}/${r.rediscovered_products} | ${r.matched} | ${r.queue_pending}(${r.queue_oldest_wait_min ?? "-"}) | ${r.keepa_tokens ?? "-"} | ${r.keepa_cache_hit_rate ?? "-"}% | ${r.expired_price}/${r.expired_mismatch}/${r.expired_cost}/${r.expired_other} | ${r.first_result_sec ?? "-"}`
  );
}
process.exit(0);
