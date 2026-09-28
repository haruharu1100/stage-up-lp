// 申請候補の実地確認（API側）: 仕入れ先の今の価格・送料・在庫、Amazonの今の価格・手数料、出品制限、同じJANの他店（継続仕入れの手がかり）
//   node scripts/field-check-apply.mjs [findingId ...] → docs/field-check-apply.json
import fs from "node:fs";
import { all, get, run } from "../lib/db.js";
import { refetchOffer } from "../lib/reverify.mjs";
import { lookupByAsin } from "../lib/amazon.js";
import { getConfirmedFees } from "../lib/spapi-fees.mjs";
import { getListingRestriction } from "../lib/spapi-restrictions.mjs";
import { calculateProfit } from "../lib/profit.mjs";
import { breakevenUnknownCosts, maxBuyPrice } from "../lib/breakeven.mjs";
import { searchYahoo, searchRakuten } from "../lib/sources/official-api.mjs";
import { isServiceListing } from "../lib/service-listing.mjs";
import { conditionFlags } from "../lib/condition.mjs";

const ids = process.argv.slice(2).map(Number).filter(Boolean);
const rows = ids.length ? await all(`SELECT * FROM findings WHERE id IN (${ids.join(",")})`) : await all("SELECT * FROM findings WHERE display_category='APPLY_CANDIDATE' AND expired_at IS NULL ORDER BY profit DESC");
const out = [];
const normJan = (j) => String(j || "").replace(/\D/g, "").replace(/^0+/, "");
for (const f of rows) {
  const checkedAt = new Date().toISOString();
  const q = await get("SELECT * FROM crawl_queue WHERE offer_key = ?", [f.offer_key]);
  const it = q ? JSON.parse(q.payload_json || "{}") : {};
  const re = q ? await refetchOffer(q, it).catch((e) => ({ item: null, reason: e.message })) : { item: null, reason: "キューの記録なし" };
  await new Promise((s) => setTimeout(s, 1200));
  const sup = re.item ? { price: re.item.price, shipping: re.item.shipping, inStock: re.item.inStock, name: re.item.name, jan: re.item.jan } : { error: re.reason || (re.soldOut ? "売切れ・削除" : "取得できず"), soldOut: !!re.soldOut };
  const info = await lookupByAsin(f.asin, { fresh: true }).catch(() => null);
  const sale = info?.conservativeSalePrice ?? null;
  const fees = sale ? await getConfirmedFees(f.asin, sale, "FBA").catch(() => null) : null;
  const listing = await getListingRestriction(f.asin);
  let profit = null, be = null, cap = null;
  if (sale && fees && fees.referralFee != null && fees.fbaFee != null && sup.price) {
    const ship = sup.shipping?.status === "KNOWN" ? Number(sup.shipping.amount) || 0 : null;
    const p = calculateProfit({ salePrice: sale, buyPrice: sup.price, referralFee: fees.referralFee, fbaFee: fees.fbaFee, referralConfirmed: true, fbaConfirmed: true, supplierShipping: ship, requireFullCosts: true });
    profit = { gross: p.grossProfit, rate: p.profitRate, roi: p.roi, unknown: p.unknownItems };
    be = breakevenUnknownCosts(p);
    cap = maxBuyPrice(sale, fees.referralFee + fees.fbaFee, { refRate: fees.referralFee / sale });
  }
  // 同じJANを在庫ありで売る他店（継続仕入れの手がかり。1回の観測であり継続の証明ではない）
  const others = [];
  if (f.jan) {
    const y = await searchYahoo("", 1, process.env, { janCode: f.jan });
    for (const x of y.items || []) if (normJan(x.jan) === normJan(f.jan) && x.inStock !== false && !isServiceListing(x) && !conditionFlags(x.name).length) others.push({ src: "Yahoo", shop: x.shopName, price: x.price, ship: x.shipping?.status === "KNOWN" ? x.shipping.amount : "不明", url: x.link });
    const r = await searchRakuten(f.jan, 1);
    for (const x of r.items || []) if (!isServiceListing(x) && !conditionFlags(x.name).length && x.inStock !== false) others.push({ src: "楽天(JAN検索・JAN表記なし)", shop: x.shopName, price: x.price, ship: x.shipping?.status === "KNOWN" ? x.shipping.amount : "不明", url: x.link, name: String(x.name).slice(0, 60) });
  }
  out.push({
    id: f.id, asin: f.asin, jan: f.jan, supplierUrl: f.source_url, amazonUrl: `https://www.amazon.co.jp/dp/${f.asin}`, checkedAt,
    supplierName: f.product_name, amazonTitle: info?.title || f.amazon_title, before: { buy: f.buy_price, amazon: f.amazon_price, profit: f.profit },
    supplierNow: sup, amazonNow: { sale, newOfferCount: info?.newOfferCount ?? null, amazonPresent: info?.amazonPresent ?? null, monthlySold: info?.marketMonthlySold ?? null, rankDrops30: info?.rankDrops30 ?? null, packageQuantity: info?.packageQuantity ?? null, numberOfItems: info?.numberOfItems ?? null, model: info?.model ?? null, color: info?.color ?? null },
    fees: fees ? { referral: fees.referralFee, fba: fees.fbaFee, source: "SP-API見積" } : null,
    listing: listing.status, profit, breakevenUnknownTotal: be ? be.maxUnknownTotal : null, bindingRule: be ? be.bindingRule : null, cap,
    otherSources: others.slice(0, 12),
  });
  await new Promise((s) => setTimeout(s, 1200));
}
fs.writeFileSync("docs/field-check-apply.json", JSON.stringify(out, null, 1));
for (const o of out) console.log(JSON.stringify({ id: o.id, asin: o.asin, sup: o.supplierNow.price ?? o.supplierNow.error, stock: o.supplierNow.inStock, ship: o.supplierNow.shipping?.status, sale: o.amazonNow.sale, fees: o.fees, listing: o.listing, profit: o.profit?.gross, rate: o.profit?.rate, be: o.breakevenUnknownTotal, rule: o.bindingRule, cap: o.cap, others: o.otherSources.length, monthly: o.amazonNow.monthlySold, sellers: o.amazonNow.newOfferCount }));
process.exit(0);
