// 小売検索で「正確に一致したのに仕入れ値が上限を超える」原因を商品群（Amazonの大分類）ごとに集計する
//   上限 = 利益1,500円・ROI15%・利益率10%・価格-10%で黒字 を全部満たす最大の仕入れ値（未確認費用0円＝甘い側の上限）
//   node scripts/overcap-by-group.mjs [from] → docs/overcap-by-group.json
import fs from "node:fs";
import { all, getSetting } from "../lib/db.js";
// ★2026-09-29 集合を経路別の漏斗（lib/strict-funnel.mjs）と同じにした: 期間内に処理され、価格期限切れでなく、正確に一致した商品。
//   価格・手数料が取れず上限を計算できないものは「上限を計算できない」として別に数える（以前は黙って外していた）
const from = process.argv[2] || (await getSetting("method_compare_started_at")) || "2026-09-27 02:30:46";
const to = process.argv[3] || (await getSetting("fix_20260929_at")) || "2026-09-29 03:45:00";
const rows = await all(
  `SELECT q.offer_key, q.source, q.route, q.price, q.result, q.last_asin, q.last_match_status, q.last_error
     FROM crawl_queue q WHERE q.processed_at >= ? AND q.processed_at < ?
      AND COALESCE(q.result,'') <> 'STALE_PRICE' AND q.last_match_status IN ('JAN_VERIFIED','MODEL_VERIFIED')`,
  [from, to]
);
// Keepaの結果（ASIN・JAN・商品名での検索結果）から、ASINごとの大分類と出品状況を引く
const cache = new Map();
for (const r of await all("SELECT result_json FROM keepa_cache")) {
  let j = null;
  try { j = JSON.parse(r.result_json); } catch { continue; }
  for (const x of Array.isArray(j) ? j : [j]) if (x && x.asin && (!cache.has(x.asin) || (x.categoryTree && !cache.get(x.asin).categoryTree))) cache.set(x.asin, x);
}
async function keepa(asin) { return cache.get(asin) || null; }
const econ = new Map((await all("SELECT asin, sale_price, costs_ex_buy FROM asin_economics")).map((x) => [x.asin, x]));
const groups = {};
const seen = new Set();
let noCap = 0;
const noCapWhy = {};
for (const r of rows) {
  if (seen.has(r.offer_key)) continue;
  seen.add(r.offer_key);
  const k = await keepa(r.last_asin);
  const e = econ.get(r.last_asin);
  const m = String(r.last_error || "").match(/販売(\d+)円/);
  const sale = e?.sale_price || (m ? Number(m[1]) : k?.conservativeSalePrice) || null;
  if (!sale || !r.price || !r.last_asin) { noCap++; noCapWhy[r.result] = (noCapWhy[r.result] || 0) + 1; continue; }
  const costs = e?.costs_ex_buy ?? (k?.keepaReferralRate != null && k?.keepaFbaFee != null ? Math.round(sale * k.keepaReferralRate + k.keepaFbaFee) : null);
  if (costs == null) { noCap++; noCapWhy[r.result] = (noCapWhy[r.result] || 0) + 1; continue; }
  const cap = Math.floor(Math.min(sale - costs - 1500, (sale - costs) / 1.15, 0.9 * sale - costs));
  const pack = /(\d+)個分（(\d+)円）/.exec(r.last_error || "");
  const buy = pack ? Number(pack[2]) : r.price;
  const ct = k?.categoryTree || [];
  const g = (typeof ct[0] === "string" ? ct[0] : ct[0]?.name) || "不明（Keepaの分類なし）";
  const o = (groups[g] ||= { 件数: 0, 上限以下: 0, 上限超え: 0, 比率: [], 売値に対する仕入れ: [], 上限がマイナス: 0, 出品者数: [], Amazon本体あり: 0, 例: [] });
  o.件数++;
  if (cap <= 0) o.上限がマイナス++;
  if (buy <= cap) o.上限以下++; else o.上限超え++;
  if (cap > 0) o.比率.push(buy / cap);
  o.売値に対する仕入れ.push(buy / sale);
  if (k?.newOfferCount != null) o.出品者数.push(k.newOfferCount);
  if (k?.amazonPresent) o.Amazon本体あり++;
  if (o.例.length < 3) o.例.push({ asin: r.last_asin, 仕入れ: buy, 売値: sale, 上限: cap });
}
const med = (a) => (a.length ? a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);
const out = Object.entries(groups)
  .map(([g, o]) => ({ 商品群: g, 件数: o.件数, 上限以下: o.上限以下, 上限超え: o.上限超え, 上限がマイナス: o.上限がマイナス, "仕入れ÷上限(中央値)": med(o.比率) && Math.round(med(o.比率) * 100) / 100, "仕入れ÷売値(中央値)": Math.round(med(o.売値に対する仕入れ) * 100) / 100, "新品出品者数(中央値)": med(o.出品者数), Amazon本体が販売: o.Amazon本体あり, 例: o.例 }))
  .sort((a, b) => b.件数 - a.件数);
fs.writeFileSync("docs/overcap-by-group_v2.json", JSON.stringify({ from, to, exactMatched: seen.size, noCap, noCapWhy, rows: out }, null, 1));
console.log(`期間 ${from}〜${to} / 正確に一致した実商品 ${seen.size}件（重複除去・漏斗と同じ集合）/ うち上限を計算できない ${noCap}件 ${JSON.stringify(noCapWhy)}`);
console.log("| 商品群 | 件数 | 上限以下 | 上限超え | 上限がマイナス | 仕入れ÷上限 | 仕入れ÷売値 | 出品者数 | Amazon本体 |");
for (const o of out) console.log(`| ${o.商品群} | ${o.件数} | ${o.上限以下} | ${o.上限超え} | ${o.上限がマイナス} | ${o["仕入れ÷上限(中央値)"]} | ${o["仕入れ÷売値(中央値)"]} | ${o["新品出品者数(中央値)"]} | ${o.Amazon本体が販売} |`);
process.exit(0);
