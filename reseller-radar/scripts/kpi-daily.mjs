// KPIの日次集計（launchd com.reseller-radar.kpi-daily から毎日 23:55 に起動）。
//   1) 表示中の候補（再確認済み・条件付き・要確認）を仕入れ先APIとKeepaで再確認する（⑥の母数）
//   2) 今日と昨日を計算して kpi_daily に保存し、直近7日と本日の6項目・経路別・Keepa使用量を表示する。
import { computeKpiForDay, todayJst } from "../lib/kpi.mjs";
import { all, get, getSetting } from "../lib/db.js";
import { reverifyFinding } from "../lib/reverify.mjs";
import { computeSupplyMetrics, watchChanges } from "../lib/supply-metrics.mjs";

const today = todayJst();
const yesterday = todayJst(new Date(Date.now() - 24 * 3600 * 1000));

const active = await all(
  `SELECT id FROM findings WHERE display_category IN ('VERIFIED_PROFIT','CONDITIONAL','MANUAL_REVIEW','APPLY_CANDIDATE') AND expired_at IS NULL ORDER BY id LIMIT 40`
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
// ★報告の並びは固定（2026-09-26 本人指定）。先頭は主指標。0件なら0件と出す。
console.log(`【主指標 ${today}】再確認済み・出品可能・必要費用を反映済みの新規利益商品: ${rp.newVerifiedCandidates}件`);
// ★2026-09-29 継続供給を主指標に追加（数量不明は月間利益0円・単発は別枠・候補数や利益上限を成果にしない）
const sup = await computeSupplyMetrics();
console.log(`【主指標・継続供給】継続供給できる利益商品 ${sup.continuingProfitItems}件 / 月間利益見込み ${sup.monthlyProfitTotal}円（1個の費用込み利益×月間仕入れ可能数×月間販売可能数・どれか不明なら0円） / 単発利益（継続に足さない）${sup.oneOffProfitTotal}円`);
for (const x of sup.rows) console.log(`   #${x.id} ${String(x.name).slice(0, 26)}｜1回の購入数 ${x.per_order_qty ?? "不明"}｜7日の再出現 ${x.reappear_days_7d}日｜上限以下の店 ${x.shops_same_band}｜月の仕入れ可能 ${x.monthly_procurable ?? "不明"}｜月の販売可能 ${x.amazon_monthly_sellable ?? "不明"}｜費用込み利益 ${x.unit_profit_confirmed ?? "未確認"}｜月間 ${x.monthly_profit}円${x.one_off ? "｜単発" : ""}`);
// 月100万円の進捗は実販売・実費で確認できた利益だけ（見込み・候補・利益上限は入れない）
{
  const m = await get(`SELECT COALESCE(SUM(total),0) AS net, COUNT(*) AS n FROM sales_ledger WHERE posted_on >= date('now','start of month')`);
  const c = await get(`SELECT COALESCE(SUM(qty*unit_cost + COALESCE(shipping,0) + COALESCE(other_cost,0)),0) AS cost, COUNT(*) AS n FROM purchases WHERE purchased_on >= date('now','start of month')`);
  console.log(`【月100万円の確定進捗（実販売・実費のみ・今月）】Amazon入金額(手数料差引後) ${m.net}円（${m.n}行）−仕入れ実費 ${c.cost}円（${c.n}行）＝ ${m.net - c.cost}円${m.n || c.n ? "" : "（実販売・実仕入れの記録なし＝0円）"}`);
}
const watchIds = String((await getSetting("watch_findings")) || "").split(",").map(Number).filter(Boolean);
if (watchIds.length) {
  const w = await watchChanges(watchIds);
  console.log(`【監視対象（変化があった時だけ再確認）】${w.map((x) => `#${x.id} ${x.needRecheck ? "要再確認: " + x.changes.join("・") : "変化なし"}`).join(" / ")}`);
}
console.log(`【キュー】流入 ${rp.newInflow}件（うち初登場 ${rp.firstSeenInflow ?? "-"}件） − 処理 ${rp.processed}件 = 差 ${rp.inflowMinusProcessed >= 0 ? "+" : ""}${rp.inflowMinusProcessed}件 / 期限切れ（価格が24時間より古い） ${rp.queueStaled}件 / 残り ${rp.queueRemaining}件`);
console.log(`【候補の失効】当日失効 ${rp.candidatesExpired}件・失効率 ${rp.candidateExpiryRate ?? "-"}% / 再確認で買える状態のまま ${rp.buyableRatio ?? "-"}%（再確認${rp.reverified}件・利益商品の数ではない）`);
console.log(`【出品申請が必要な商品（商品一致・価格確認済みで利益基準に届く・利益確定や購入推奨ではない）】${rp.applyCandidates ?? 0}件（うち本日新規 ${rp.newApplyCandidates ?? 0}件）`);
for (const f of await all(`SELECT asin, product_name, supplier_name, buy_price, amazon_price, profit, unknown_costs, breakeven_json FROM findings WHERE display_category = 'APPLY_CANDIDATE' AND expired_at IS NULL ORDER BY profit DESC LIMIT 10`)) {
  const be = f.breakeven_json ? JSON.parse(f.breakeven_json) : null;
  console.log(`   ${f.asin} ${String(f.product_name).slice(0, 30)} / 仕入${f.buy_price}円(${f.supplier_name}) / Amazon${f.amazon_price}円 / 利益の上限${f.profit}円${be ? `・未確認費用は合計${be.maxUnknownTotal}円まで` : ""}`);
}
console.log(`【費用確認待ちの商品（出品申請は不要・未確認費用を0円とした上限の見込み）】${rp.costWaiting ?? 0}件`);
for (const f of await all(`SELECT asin, product_name, buy_price, amazon_price, profit, listing_status, breakeven_json FROM findings WHERE display_category = 'CONDITIONAL' AND expired_at IS NULL ORDER BY profit DESC LIMIT 10`)) {
  const be = f.breakeven_json ? JSON.parse(f.breakeven_json) : null;
  console.log(`   ${f.asin} ${String(f.product_name).slice(0, 30)} / 仕入${f.buy_price}円 / Amazon${f.amazon_price}円 / 上限${f.profit}円${be ? `・未確認費用は合計${be.maxUnknownTotal}円まで` : ""} / ${f.listing_status === "ALLOWED" ? "今すぐ出品可能" : "確認不能"}`);
}
console.log(`【別集計（利益商品ではない）】新規の条件付き候補 ${rp.newConditional}件 / 新規の要確認 ${rp.newManualReview}件`);
const ku = await get("SELECT * FROM keepa_usage_daily WHERE day = ?", [today]);
if (ku) console.log(`【Keepa ${today}】実消費 ${ku.tokens_consumed} / 呼び出し ${ku.calls} / キャッシュ命中 ${ku.cache_hits} / 残量(最新) ${ku.tokens_left_last ?? "-"} / 残量(最低) ${ku.tokens_left_min ?? "-"} / 補充待ち ${ku.wait_minutes ?? 0}分`);
const mm = JSON.parse(cur.method_metrics_json || "{}");
console.log("【探索方法の比較（7日間・同じKeepa消費で比べるため100トークンあたりを併記）】方法|処理|Keepa|照合できた|正確な一致率%|出品可能率%|費用確認待ち|主指標|100トークンあたり(正確な一致/出品可能/費用確認待ち/主指標)|1回限り/再出現ありの候補（再出現は継続供給の証明ではない）");
for (const m of Object.values(mm).filter((x) => x && x.method)) {
  const p = m.per100Tokens || {};
  console.log(`${m.method}|${m.processed}|${m.keepaTokens}|${m.matched}|${m.accurateMatchRate ?? "-"}|${m.listableRate ?? "-"}|${m.costWaiting}|${m.primary}|${p.accurate ?? "-"}/${p.listable ?? "-"}/${p.costWaiting ?? "-"}/${p.primary ?? "-"}|${m.oneOffCandidates}/${m.reappearedCandidates}`);
}
const pfd = (f) => {
  console.log("【段階別の歩留まり（同じKeepa消費量あたり＝100トークンあたりを併記）】方法|Keepa|処理|①正確な一致|②仕入れ上限以下(上限不明)|③購入可能|④出品可能|⑤費用確認済み(判定不能)|⑥主指標|100トークンあたり ①/②/③/④/⑤/⑥");
  for (const o of Object.values(f || {})) {
    const p = o.per100Tokens || {};
    console.log(`${o.method}|${o.keepaTokens}|${o.processed}|${o.s1_accurate}|${o.s2_underCap}(${o.s2_capUnknown})|${o.s3_purchasable}|${o.s4_listable}|${o.s5_costConfirmed}(${o.s5_undeterminable})|${o.s6_primary}|${p.s1 ?? "-"}/${p.s2 ?? "-"}/${p.s3 ?? "-"}/${p.s4 ?? "-"}/${p.s5 ?? "-"}/${p.s6 ?? "-"}`);
    if (Object.keys(o.s5_reasons || {}).length) console.log(`   ⑤で止まった理由（判定不能を含む）: ${JSON.stringify(o.s5_reasons)}`);
  }
};
pfd(mm.funnel);
if (mm.REVERSE && mm.REVERSE.entrance) console.log(`【逆引きの入口】${JSON.stringify(mm.REVERSE.entrance)}`);
console.log("【配分クラス別（実件数）】クラス|処理|割合%|うち穴埋め|Keepa消費|主指標の商品|条件付き|要確認|主指標/100トークン（初期配分は目標で強制しない。特価の実績はSALE_OKの行だけ）");
for (const m of JSON.parse(cur.alloc_metrics_json || "[]")) {
  console.log(`${m.cls}|${m.processed}|${m.share ?? "-"}|${m.asFill ?? 0}|${m.tokens}|${m.primary}|${m.conditional}|${m.manual}|${m.primaryPer100Tokens ?? "-"}`);
}
console.log("【探索経路別】経路|取得元|処理|Keepa消費|主指標の商品|条件付き|要確認|主指標/100トークン");
for (const m of JSON.parse(cur.route_metrics_json).rows) {
  console.log(`${m.route}|${m.source}|${m.processed}|${m.keepaTokens}|${m.verified}|${m.conditional}|${m.manualReview}|${m.verifiedPer100Tokens ?? "-"}`);
}
console.log("日付 | 主指標 | 再確認済み | 条件付き | 取得 正常/失敗/0件/待ち | 新規/再発見 | 照合 | 未処理(最古分) | Keepa実消費 | 命中率 | 失効 価格/商品違い/費用/他 | 初回表示秒");
for (const r of rows) {
  console.log(
    `${r.day} | ${r.primary_kpi} | ${r.verified_candidates} | ${r.conditional_candidates} | ${r.fetch_ok}/${r.fetch_failed}/${r.fetch_empty}/${r.fetch_waiting} | ${r.new_products}/${r.rediscovered_products} | ${r.matched} | ${r.queue_pending}(${r.queue_oldest_wait_min ?? "-"}) | ${r.keepa_tokens ?? "-"} | ${r.keepa_cache_hit_rate ?? "-"}% | ${r.expired_price}/${r.expired_mismatch}/${r.expired_cost}/${r.expired_other} | ${r.first_result_sec ?? "-"}`
  );
}
process.exit(0);
