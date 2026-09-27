// 出品可能（ASIN単位で確認済み）な商品を、①商品一致 ②現在価格 ③在庫 ④必要費用 の順に再確認する（2026-09-27）
//   途中で条件を外れたら、その段階で止めて理由を残す。★この件数は利益商品数ではない。
//   node scripts/recheck-listable.mjs   → docs/仕入れセンサー_出品可能商品の再確認.md
import fs from "node:fs";
import { all, get, run } from "../lib/db.js";
import { refetchOffer } from "../lib/reverify.mjs";
import { processQueueItem } from "../lib/pipeline.mjs";

const VERIFIED = new Set(["JAN_VERIFIED", "MODEL_VERIFIED"]);
const asins = (await all("SELECT asin, brand FROM asin_listing WHERE status = 'ALLOWED' ORDER BY asin")).map((r) => r);
const out = [];
const tally = {};
for (const { asin, brand } of asins) {
  // 2026-09-27: 結び付き履歴（offer_asin_links・追記のみ）から探す。last_asin だけだと上書き・未記録で見失う
  const rows = await all(
    `SELECT q.*, COALESCE(k.match_status, q.last_match_status) AS last_match_status FROM crawl_queue q
     JOIN (SELECT offer_key, MAX(CASE WHEN match_status IN ('JAN_VERIFIED','MODEL_VERIFIED') THEN match_status END) AS match_status FROM offer_asin_links WHERE asin = ? AND relation IN ('matched','economics','legacy') GROUP BY offer_key) k
       ON k.offer_key = q.offer_key ORDER BY q.price ASC`, [asin]);
  const rec = { asin, brand, name: "", step: "", result: "", detail: "" };
  const stop = (step, result, detail = "") => { Object.assign(rec, { step, result, detail }); tally[`${step}:${result}`] = (tally[`${step}:${result}`] || 0) + 1; };
  if (!rows.length) { stop("①商品一致", "確認できず", "この商品に対応する仕入れ候補の記録が無い（照合元が消えた）"); out.push(rec); continue; }
  const it0 = JSON.parse(rows[0].payload_json || "{}");
  rec.name = (it0.name || "").slice(0, 40);
  // ① 商品一致：JAN一致 または 型番一致（高信頼）の仕入れ候補があるか
  const good = rows.filter((r) => VERIFIED.has(r.last_match_status));
  if (!good.length) { stop("①商品一致", "未確認", `一致の種類: ${[...new Set(rows.map((r) => r.last_match_status))].join(",")}`); out.push(rec); continue; }
  // ②③ 現在の仕入れ価格と在庫（一致が確実な候補の中で安い順に、公式APIで取り直す）
  let fresh = null, q = null, why = "";
  for (const r of good.slice(0, 3)) {
    const it = JSON.parse(r.payload_json || "{}");
    const re = await refetchOffer(r, it).catch((e) => ({ item: null, reason: e.message }));
    await new Promise((s) => setTimeout(s, 1100));
    if (re.item && re.item.inStock !== false) { fresh = { ...it, ...re.item, observedAt: new Date().toISOString() }; q = r; break; }
    why = re.soldOut || (re.item && re.item.inStock === false) ? "在庫なし" : re.reason || "取得できず";
  }
  if (!fresh) { stop(why === "在庫なし" ? "③在庫" : "②現在価格", why === "在庫なし" ? "在庫なし" : "取得できず", why); out.push(rec); continue; }
  // ④ 必要費用と利益（Amazon価格も最新にして、全ゲートで判定）
  if (fresh.jan) await run("DELETE FROM keepa_cache WHERE cache_key = ?", [`jan:${fresh.jan}`]);
  await run("UPDATE crawl_queue SET payload_json = ?, price = ?, last_seen_at = datetime('now'), refreshed_at = datetime('now') WHERE id = ?", [JSON.stringify(fresh), fresh.price, q.id]);
  const res = await processQueueItem({ ...q, payload_json: JSON.stringify(fresh), last_seen_at: null }, { skipEconomics: true, route: q.route, allocClass: q.alloc_class });
  const f = res.findingId ? await get("SELECT * FROM findings WHERE id = ?", [res.findingId]) : null;
  rec.buy = `${JSON.parse(q.payload_json || "{}").price}→${fresh.price}`;
  if (!f) { stop("④費用・利益", res.code === "EXCLUDED" ? "利益条件を満たさない" : res.code, (res.error || "").slice(0, 160)); out.push(rec); continue; }
  const be = f.breakeven_json ? JSON.parse(f.breakeven_json) : null;
  stop("④費用・利益", f.display_category === "VERIFIED_PROFIT" ? "再確認済み利益候補" : f.display_category === "CONDITIONAL" ? "条件付き（費用未確認）" : "要確認",
    `Amazon ${f.amazon_price}円・利益(上限) ${f.profit}円・未確認費用 ${f.unknown_costs || "なし"}${be ? `・損益分岐 ${be.maxUnknownTotal}円` : ""}・出品 ${f.listing_status}・${(f.gate_reasons || "").slice(0, 80)}`);
  out.push(rec);
}
const now = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
const lines = [
  `# 仕入れセンサー 出品可能商品の再確認（${now}）`,
  "",
  `- 対象: 出品制限を ASIN・この出品者・日本市場・新品 で確認し「制限なし」だった ${asins.length}件`,
  "- 順番: ①商品一致（JANか型番で確実なもの）→ ②現在の仕入れ価格 → ③在庫 → ④必要費用と利益（全ゲート）。外れた段階で止める",
  "- ★この件数は利益商品数ではありません。",
  "",
  "## 集計",
  ...Object.entries(tally).sort().map(([k, v]) => `- ${k}: ${v}件`),
  "",
  "| ASIN | ブランド | 商品名 | 止まった段階 | 結果 | 内容 |",
  "|---|---|---|---|---|---|",
  ...out.map((r) => `| ${r.asin} | ${r.brand || ""} | ${r.name.replace(/\|/g, "／")} | ${r.step} | ${r.result} | ${(r.detail || "").replace(/\|/g, "／")} |`),
];
fs.writeFileSync("docs/仕入れセンサー_出品可能商品の再確認.md", lines.join("\n") + "\n");
console.log(lines.slice(0, 20).join("\n"));
process.exit(0);
