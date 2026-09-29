// 探索経路ごとの成果（取得件数ではなく「正確な一致 → 利益基準 → 購入可能 → 費用確認済み → 出品可否」）
//   node scripts/route-funnel.mjs → docs/route-funnel.json と表を出力
//   期間A = 7日比較の開始〜9/29の修正、期間B = 修正後〜今（修正前後を混ぜない）
import fs from "node:fs";
import { all, get, getSetting } from "../lib/db.js";

const start = (await getSetting("method_compare_started_at")) || "2026-09-27 02:30:46";
const fix = (await getSetting("fix_20260929_at")) || "2026-09-29 03:45:00";
const now = (await get("SELECT datetime('now') AS t")).t;
const LABEL = (source, route) => {
  const s = source === "rakuten_api" ? "楽天" : source === "yahoo_api" ? "Yahoo!" : source || "不明";
  if (route === "REVERSE") return "逆引き";
  if (route === "WHOLESALE") return "卸CSV";
  if (route === "SALE") return `${s} 特価検索`;
  if (route === "OUTLET") return `${s} アウトレット`;
  return `${s} 通常検索`;
};
async function period(from, to) {
  const rows = await all(
    `SELECT q.source, q.route, q.result, q.last_match_status, q.keepa_tokens, q.process_ms, q.offer_key,
            f.display_category AS cat, f.expired_at, f.in_stock, f.listing_status
       FROM crawl_queue q LEFT JOIN findings f ON f.offer_key = q.offer_key
      WHERE q.processed_at >= ? AND q.processed_at < ?`,
    [from, to]
  );
  const by = {};
  for (const r of rows) {
    const k = LABEL(r.source, r.route);
    const o = (by[k] ||= { 処理: 0, 期限切れで未照合: 0, 照合: 0, 正確な一致: 0, 利益基準通過_当時: 0, 利益基準通過_今: 0, 購入可能_今: 0, 費用確認済み: 0, 出品可能: 0, 申請候補: 0, 要確認: 0, 出品不可: 0, 出品可否不明: 0, keepa: 0, 処理秒: 0, 処理時間の記録あり: 0 });
    o.処理++;
    o.keepa += Number(r.keepa_tokens || 0);
    if (r.process_ms != null) { o.処理秒 += r.process_ms / 1000; o.処理時間の記録あり++; }
    if (r.result === "STALE_PRICE") { o.期限切れで未照合++; continue; }
    o.照合++;
    if (r.last_match_status === "JAN_VERIFIED" || r.last_match_status === "MODEL_VERIFIED") o.正確な一致++;
    if (!String(r.result || "").startsWith("SAVED_")) continue;
    o.利益基準通過_当時++;
    if (r.expired_at || !r.cat || r.cat === "EXPIRED" || r.cat === "EXCLUDED") continue;
    o.利益基準通過_今++;
    if (r.in_stock !== 1) continue;
    o.購入可能_今++;
    if (r.cat === "VERIFIED_PROFIT") o.費用確認済み++;
    // 区分はゲートの判定どおり（出品制限が「申請必要」でも、一致などが未確認なら要確認に入れる）
    if (r.cat === "VERIFIED_PROFIT" || r.cat === "CONDITIONAL") { if (r.listing_status === "ALLOWED") o.出品可能++; else o.出品可否不明++; }
    else if (r.cat === "APPLY_CANDIDATE") o.申請候補++;
    else if (r.listing_status === "RESTRICTED") o.出品不可++;
    else o.要確認++;
  }
  for (const o of Object.values(by)) o.処理秒 = Math.round(o.処理秒);
  return by;
}
// 経路別の時間は9/29の修正前は記録していない。期間全体の巡回時間（全経路の合計）だけ出す
async function runHours(from, to) {
  const r = await get("SELECT SUM((julianday(COALESCE(finished_at, datetime('now'))) - julianday(started_at)) * 24) AS h, COUNT(*) AS n FROM search_runs WHERE started_at >= ? AND started_at < ?", [from, to]).catch(() => null);
  return r ? { hours: Math.round((r.h || 0) * 10) / 10, runs: r.n } : null;
}
const ws = await get("SELECT SUM(COALESCE(is_test,0)=0) AS real, SUM(COALESCE(is_test,0)=1) AS test FROM wholesale_items").catch(() => ({ real: 0, test: 0 }));
const out = { generatedAt: now, periods: { A: { from: start, to: fix, label: "修正前（7日比較の開始〜9/29の修正）" }, B: { from: fix, to: now, label: "修正後" } }, A: await period(start, fix), B: await period(fix, now), runTime: { A: await runHours(start, fix), B: await runHours(fix, now) }, wholesale: { realRows: Number(ws?.real || 0), testRows: Number(ws?.test || 0) } };
for (const p of ["A", "B"]) if (!out[p]["卸CSV"]) out[p]["卸CSV"] = { 実績: out.wholesale.realRows ? "集計対象期間に処理なし" : "実績0（実データ未接続）" };
fs.writeFileSync("docs/route-funnel.json", JSON.stringify(out, null, 1));
const cols = ["処理", "期限切れで未照合", "照合", "正確な一致", "利益基準通過_当時", "利益基準通過_今", "購入可能_今", "費用確認済み", "出品可能", "申請候補", "要確認", "出品不可", "keepa", "処理秒"];
for (const p of ["A", "B"]) {
  console.log(`\n## ${out.periods[p].label}（巡回の合計時間 全経路: ${JSON.stringify(out.runTime[p])}）`);
  console.log(`## ${out.periods[p].label} ${out.periods[p].from} 〜 ${out.periods[p].to} (UTC)`);
  console.log("| 経路 | " + cols.join(" | ") + " |");
  for (const [k, o] of Object.entries(out[p]).sort()) console.log(`| ${k} | ` + (o.実績 ? o.実績 : cols.map((c) => (c === "処理秒" && !o.処理時間の記録あり ? "未計測" : o[c])).join(" | ")) + " |");
}
process.exit(0);
