// =====================================================================
// 月の確定利益（2026-09-29 本人指定）: 「Amazon入金額−仕入れ実費」は確定利益にしない。
//   販売済みのSKU・数量ごとに 売上・返金・Amazonの実手数料・売れた個数分の仕入原価（先入先出）・仕入送料・
//   FBA納品送料・梱包費・保管料 を対応付ける。どれかが未取得なら確定値にせず、欠けている項目を出す。
//   販売実績が無い月は「記録上0円・検証未開始」。
// =====================================================================
import { all } from "./db.js";
import { monthOf } from "./ledger.mjs";

const n = (v) => Number(v) || 0;
const isOrder = (t) => /注文|order/i.test(t || "");
const isRefund = (t) => /返金|refund/i.test(t || "");
const isInbound = (s) => /納品|inbound|パートナーキャリア|partnered carrier/i.test(`${s.txn_type} ${s.raw_json || ""}`);
const isStorage = (s) => /保管|storage/i.test(`${s.txn_type} ${s.raw_json || ""}`);

// 純粋関数: 1か月分の計算
export function computeMonth(month, sales, purchases) {
  const ms = sales.filter((s) => monthOf(s.posted_on) === month);
  const orders = ms.filter((s) => isOrder(s.txn_type) && s.sku && n(s.qty) > 0);
  if (!orders.length) return { month, status: "NOT_STARTED", label: "記録上0円・検証未開始（集計できる販売実績なし）", missing: [] };
  // SKUごとの仕入れロット（先入先出）。仕入送料・その他（梱包費）が空欄のロットは「未取得」
  const lots = new Map();
  for (const p of purchases.slice().sort((a, b) => String(a.purchased_on).localeCompare(String(b.purchased_on)))) {
    const key = p.sku || p.asin;
    if (!key) continue;
    (lots.get(key) || lots.set(key, []).get(key)).push({ left: n(p.qty), unit: n(p.unit_cost), ship: p.shipping == null ? null : n(p.shipping) / Math.max(1, n(p.qty)), pack: p.other_cost == null ? null : n(p.other_cost) / Math.max(1, n(p.qty)) });
  }
  const missing = new Set();
  const bySku = {};
  for (const s of ms) {
    if (!s.sku) continue;
    const o = (bySku[s.sku] ||= { sku: s.sku, units: 0, sales: 0, refunds: 0, amazonFees: 0, cogs: 0, purchaseShipping: 0, packing: 0, unmatchedUnits: 0 });
    o.amazonFees += n(s.selling_fees) + n(s.fba_fees) + n(s.other_fees);
    if (isRefund(s.txn_type)) o.refunds += n(s.product_sales) + n(s.shipping_credits) + n(s.promo);
    if (isOrder(s.txn_type) && n(s.qty) > 0) {
      o.units += n(s.qty);
      o.sales += n(s.product_sales) + n(s.shipping_credits) + n(s.promo);
      let need = n(s.qty);
      const q = lots.get(s.sku) || [];
      while (need > 0 && q.length) {
        const lot = q[0];
        const take = Math.min(lot.left, need);
        o.cogs += take * lot.unit;
        if (lot.ship == null) missing.add(`仕入送料（SKU ${s.sku}）`); else o.purchaseShipping += take * lot.ship;
        if (lot.pack == null) missing.add(`梱包費（SKU ${s.sku}）`); else o.packing += take * lot.pack;
        lot.left -= take;
        need -= take;
        if (lot.left <= 0) q.shift();
      }
      if (need > 0) { o.unmatchedUnits += need; missing.add(`仕入原価（SKU ${s.sku} の${need}個が仕入れ記録に無い）`); }
    }
  }
  const inbound = ms.filter(isInbound).reduce((a, s) => a + n(s.total), 0);
  const storage = ms.filter(isStorage).reduce((a, s) => a + n(s.total), 0);
  if (!ms.some(isInbound)) missing.add("FBA納品送料（その月の記録が無い）");
  if (!ms.some(isStorage)) missing.add("保管料（その月の記録が無い）");
  const skus = Object.values(bySku);
  const sum = (k) => skus.reduce((a, o) => a + o[k], 0);
  // 手数料・返金・納品送料・保管料はAmazonの記録ではマイナスで入る
  const profit = sum("sales") + sum("refunds") + sum("amazonFees") + inbound + storage - sum("cogs") - sum("purchaseShipping") - sum("packing");
  const m = [...missing];
  return {
    month, status: m.length ? "INCOMPLETE" : "CONFIRMED", skus, inbound, storage,
    profit: m.length ? null : Math.round(profit), partialProfit: Math.round(profit), missing: m,
    label: m.length ? `確定できない（未取得: ${m.join("・")}）` : `確定利益 ${Math.round(profit)}円`,
  };
}

export async function monthlyRealizedProfit(month) {
  const sales = await all("SELECT * FROM sales_ledger");
  const purchases = await all("SELECT * FROM purchases");
  return computeMonth(month, sales, purchases);
}
