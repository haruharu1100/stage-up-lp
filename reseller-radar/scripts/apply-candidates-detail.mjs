// 申請候補ブランドの対象商品を、申請前に確認すべき項目で並べる（2026-09-27）
//   node scripts/apply-candidates-detail.mjs パナソニック エレコム
//   ①商品一致 ②未確認費用を含めた利益余地（損益分岐） ③継続して仕入れられそうか ④申請画面へのリンク
import fs from "node:fs";
import { all, get } from "../lib/db.js";
import { PROFIT_CONFIG, calculateProfit } from "../lib/profit.mjs";
import { breakevenUnknownCosts } from "../lib/breakeven.mjs";
import { refetchOffer } from "../lib/reverify.mjs";

const words = process.argv.slice(2);
const HOST = "https://sellingpartnerapi-fe.amazon.com";
const tr = await fetch("https://api.amazon.com/auth/o2/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: process.env.SP_REFRESH_TOKEN.trim(), client_id: process.env.SP_CLIENT_ID.trim(), client_secret: process.env.SP_CLIENT_SECRET.trim() }) });
const token = (await tr.json()).access_token;
async function restrictionLinks(asin) {
  const q = new URLSearchParams({ asin, sellerId: process.env.SP_SELLER_ID, marketplaceIds: "A1VC38T7YXB528", conditionType: "new_new" });
  const r = await fetch(`${HOST}/listings/2021-08-01/restrictions?${q}`, { headers: { "x-amz-access-token": token } });
  const j = await r.json().catch(() => null);
  return (j?.restrictions || []).flatMap((x) => (x.reasons || []).flatMap((y) => (y.links || []).map((l) => l.resource))).filter(Boolean);
}
async function catalogTitle(asin) {
  const r = await fetch(`${HOST}/catalog/2022-04-01/items/${asin}?marketplaceIds=A1VC38T7YXB528&includedData=summaries,identifiers`, { headers: { "x-amz-access-token": token } });
  const j = await r.json().catch(() => null);
  const ids = (j?.identifiers?.[0]?.identifiers || []).map((x) => `${x.identifierType}:${x.identifier}`);
  return { title: j?.summaries?.[0]?.itemName || "", model: j?.summaries?.[0]?.modelNumber || "", ids };
}
const rows = [];
for (const w of words) {
  const list = await all(
    `SELECT l.asin, l.brand, e.sale_price, e.costs_ex_buy, e.match_status AS econ_match, e.jan
     FROM asin_listing l JOIN asin_economics e ON e.asin = l.asin WHERE l.brand LIKE ? AND l.status = 'APPROVAL_REQUIRED'`, [`%${w}%`]);
  for (const x of list) {
    const offers = await all("SELECT * FROM crawl_queue WHERE last_asin = ? ORDER BY price ASC", [x.asin]);
    if (!offers.length) continue;
    const best = offers[0];
    const profit0 = x.sale_price - x.costs_ex_buy - best.price;
    if (!(profit0 >= PROFIT_CONFIG.minProfitAmount && (profit0 / x.sale_price) * 100 >= PROFIT_CONFIG.minProfitRate)) continue;
    const it = JSON.parse(best.payload_json || "{}");
    const cat = await catalogTitle(x.asin);
    await new Promise((s) => setTimeout(s, 600));
    const re = await refetchOffer(best, it).catch((e) => ({ item: null, reason: e.message }));
    await new Promise((s) => setTimeout(s, 1100));
    const nowPrice = re.item ? re.item.price : null;
    const shipKnown = re.item?.shipping?.status === "KNOWN" ? Number(re.item.shipping.amount) || 0 : null;
    const p = calculateProfit({ salePrice: x.sale_price, buyPrice: nowPrice ?? best.price, referralFee: null, fbaFee: null, requireFullCosts: true, supplierShipping: shipKnown });
    // 手数料は asin_economics の costs_ex_buy（仕入値・仕入送料を除く費用＝手数料）をそのまま使う
    const fees = x.costs_ex_buy;
    const p2 = calculateProfit({ salePrice: x.sale_price, buyPrice: nowPrice ?? best.price, referralFee: fees, fbaFee: 0, fbaConfirmed: true, requireFullCosts: true, supplierShipping: shipKnown });
    const be = breakevenUnknownCosts(p2);
    const suppliers = [...new Set(offers.map((o) => o.supplier_name))];
    const firstSeen = offers.map((o) => o.first_enqueued_at || o.enqueued_at).sort()[0];
    rows.push({
      brand: x.brand, asin: x.asin, amazonTitle: cat.title.slice(0, 50), amazonModel: cat.model, amazonIds: cat.ids.join(" "),
      supplierName: (it.name || "").slice(0, 50), supplierJan: it.jan || "", match: [...new Set(offers.map((o) => o.last_match_status))].join(","),
      sale: x.sale_price, fees, buyBefore: best.price, buyNow: nowPrice, stock: re.item ? (re.item.inStock === false ? "なし" : "あり") : `確認できず(${re.reason || ""})`,
      profitAtZero: p2.grossProfit, unknown: be ? be.unknownItems.join("・") : "", breakeven: be ? be.maxUnknownTotal : null, binding: be ? be.bindingRule : "",
      offers: offers.length, suppliers: suppliers.join(" / "), firstSeen, links: (await restrictionLinks(x.asin)).join(" "),
    });
  }
}
console.log(JSON.stringify(rows, null, 1));
fs.writeFileSync("docs/apply-candidates-detail.json", JSON.stringify(rows, null, 1));
process.exit(0);
