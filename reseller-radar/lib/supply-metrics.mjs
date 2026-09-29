// =====================================================================
// 継続供給の指標（2026-09-29 本人指定）: 利益候補ごとに毎日1行
//   1回に購入できる数量 / 7日間の再出現日数 / 同じ価格帯で買える店舗数 / 月間仕入れ可能数量 /
//   Amazonで現実的に販売できる月間数量 / 1個あたりの費用込み利益 / 月間利益見込み
//   ★数量が不明なら月間利益は0円。単発（在庫処分1点）は「単発利益」に分け、月100万円の継続利益へ足さない。
//   ★再出現は継続供給の証明ではない。Amazonの「過去1か月に◯点以上購入」÷出品者数は参考値で、販売予測に使わない。
// =====================================================================
import crypto from "node:crypto";
import { all, get, run } from "./db.js";
import { maxBuyPrice } from "./breakeven.mjs";

const hash = (s) => crypto.createHash("sha1").update(String(s || "").normalize("NFKC").replace(/\s+/g, " ").trim()).digest("hex").slice(0, 12);

// offer_key（例 yahoo:店ID:商品ID）から店舗を数える
export function shopCount(keys) {
  return new Set(keys.map((k) => String(k).split(":").slice(0, 2).join(":"))).size;
}

// 1件分の計算（純粋関数）
export function supplyRow(f, { reappearDays = 0, shops = 0 } = {}) {
  const oneOff = f.supply_type === "ONE_OFF" ? 1 : 0;
  const perOrder = f.purchasable_qty != null ? Number(f.purchasable_qty) : null;
  // 月間仕入れ可能数量: 継続して入荷する根拠（卸の定番・取引条件の確認など）が無い限り不明。1回の在庫数を月の量にしない
  const monthlyProcurable = oneOff ? 0 : f.monthly_procurable_evidence != null ? Number(f.monthly_procurable_evidence) : null;
  // Amazonの月間販売数量: 自分の販売実績・確定データが無い限り不明（ランキング変動回数・購入数÷出品者数は使わない）
  const monthlySellable = f.monthly_sellable_evidence != null ? Number(f.monthly_sellable_evidence) : null;
  const confirmed = f.display_category === "VERIFIED_PROFIT" && !f.unknown_costs && f.expired_at == null;
  const unit = confirmed ? Number(f.profit) : null;
  const monthly = !oneOff && unit != null && monthlyProcurable != null && monthlySellable != null ? unit * Math.min(monthlyProcurable, monthlySellable) : 0;
  const basis = [
    oneOff ? "単発（在庫処分など）＝継続利益に足さない" : null,
    unit == null ? "費用が未確認＝費用込み利益なし" : null,
    monthlyProcurable == null ? "月間仕入れ可能数量が不明" : null,
    monthlySellable == null ? "Amazonの月間販売数量が不明（販売実績なし）" : null,
    f.market_monthly_sold != null ? `参考: Amazon表示の月間購入${f.market_monthly_sold}点以上（販売予測には使わない）` : null,
  ].filter(Boolean).join(" / ");
  return {
    per_order_qty: perOrder, reappear_days_7d: reappearDays, shops_same_band: shops,
    monthly_procurable: monthlyProcurable, amazon_monthly_sellable: monthlySellable,
    unit_profit_confirmed: unit, monthly_profit: monthly, one_off: oneOff, one_off_profit: oneOff && unit != null ? unit : null, basis,
  };
}

export async function computeSupplyMetrics() {
  const day = (await get("SELECT date('now') AS d")).d;
  const rows = await all(
    `SELECT * FROM findings WHERE expired_at IS NULL AND display_category IN ('VERIFIED_PROFIT','CONDITIONAL','APPLY_CANDIDATE','MANUAL_REVIEW')`
  );
  const out = [];
  for (const f of rows) {
    const re = await get("SELECT COUNT(DISTINCT day) AS n FROM offer_daily_seen WHERE offer_key = ? AND day >= date('now','-6 days') AND COALESCE(in_stock,1) = 1", [f.offer_key]);
    const cap = f.amazon_price && f.fees != null ? maxBuyPrice(f.amazon_price, f.fees) : null;
    let shops = 0;
    if (f.jan && cap) {
      const ks = await all("SELECT DISTINCT offer_key FROM offer_daily_seen WHERE jan = ? AND day >= date('now','-6 days') AND COALESCE(in_stock,1) = 1 AND price <= ?", [f.jan, cap]);
      shops = shopCount(ks.map((k) => k.offer_key));
    }
    const m = supplyRow(f, { reappearDays: Number(re?.n || 0), shops });
    await run(
      `INSERT OR REPLACE INTO supply_metrics (finding_id, day, asin, jan, offer_key, per_order_qty, reappear_days_7d, shops_same_band, monthly_procurable, amazon_monthly_sellable,
         unit_profit_confirmed, monthly_profit, one_off, one_off_profit, buy_price, amazon_price, in_stock, name_hash, basis)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [f.id, day, f.asin, f.jan, f.offer_key, m.per_order_qty, m.reappear_days_7d, m.shops_same_band, m.monthly_procurable, m.amazon_monthly_sellable,
        m.unit_profit_confirmed, m.monthly_profit, m.one_off, m.one_off_profit, f.buy_price, f.amazon_price, f.in_stock, hash(f.product_name), m.basis]
    );
    out.push({ id: f.id, asin: f.asin, name: f.product_name, category: f.display_category, ...m });
  }
  const continuing = out.filter((x) => x.monthly_profit > 0);
  return {
    day, candidates: out.length, continuingProfitItems: continuing.length,
    monthlyProfitTotal: continuing.reduce((a, x) => a + x.monthly_profit, 0),
    oneOffConfirmed: out.filter((x) => x.one_off && x.one_off_profit != null).length,
    oneOffProfitTotal: out.reduce((a, x) => a + (x.one_off_profit || 0), 0),
    rows: out,
  };
}

// 監視対象（settings.watch_findings）: 価格・在庫・商品内容が前回から変わった時だけ「再確認が必要」と出す
export async function watchChanges(ids) {
  const res = [];
  for (const id of ids) {
    const f = await get("SELECT id, asin, product_name, buy_price, amazon_price, in_stock, expired_at, display_category FROM findings WHERE id = ?", [id]);
    if (!f) continue;
    const snaps = await all("SELECT day, buy_price, amazon_price, in_stock, name_hash FROM supply_metrics WHERE finding_id = ? ORDER BY day DESC LIMIT 2", [id]);
    const changes = [];
    if (snaps.length === 2) {
      const [a, b] = snaps;
      if (a.buy_price !== b.buy_price) changes.push(`仕入れ ${b.buy_price}→${a.buy_price}円`);
      if (a.amazon_price !== b.amazon_price) changes.push(`Amazon ${b.amazon_price}→${a.amazon_price}円`);
      if (a.in_stock !== b.in_stock) changes.push(`在庫 ${b.in_stock}→${a.in_stock}`);
      if (a.name_hash !== b.name_hash) changes.push("商品名（内容）が変わった");
    }
    if (f.expired_at) changes.push(`失効（${f.display_category}）`);
    res.push({ id, asin: f.asin, name: f.product_name, changes, needRecheck: changes.length > 0 });
  }
  return res;
}
