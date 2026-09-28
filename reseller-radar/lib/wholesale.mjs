// =====================================================================
// 卸データ経路（2026-09-28）: NETSEA・マルモトネット・メーカー/卸のCSV（またはAPIの出力）を取り込み、
//   ①JAN/型番でAmazon商品(ASIN)を特定（SP-APIカタログ・Keepa不使用）
//   ②この出品者の出品制限をASIN単位で確認（SP-API・Keepa不使用）→ 出品可能なものだけ次へ
//   ③販売ロット全体の支払額（税込）＋仕入れ送料 ÷ ロット数 ＝ 1個あたりの仕入れ値 を仕入れ上限と比較
//   ④上限以下だけキュー（route=WHOLESALE）へ。Keepaを使うのは②を通って採算が未取得のASINだけ
//   分からない項目（在庫数・送料・ネット販売可否など）は「不明」のまま残す。推測で埋めない。
//   ★NETSEA等の実際の列名は、本人の会員登録・取引承認後に届く実データで確認するまで「未確認」。
// =====================================================================
import { get, all, run } from "./db.js";
import { parseCsv } from "./ledger.mjs";
import { listingFor } from "./listing-cache.mjs";
import { lookupByAsin } from "./amazon.js";
import { getConfirmedFees } from "./spapi-fees.mjs";
import { maxBuyPrice } from "./breakeven.mjs";
import { isServiceListing } from "./service-listing.mjs";

const num = (v) => {
  if (v == null || String(v).trim() === "") return null;
  const n = Number(String(v).replace(/[,円¥\s]/g, ""));
  return Number.isFinite(n) ? n : null;
};
// 列名の対応（大文字小文字・全角半角・空白・括弧を無視して部分一致）。先に書いたものを優先。
//   2026-09-28 NETSEA公式資料で確認した実際の列名に合わせた:
//   CSV: ダイレクト商品ID／JANコード／卸価格単価（税抜）／セット毎数量／セット卸額（税込）／セット卸額（税抜）／税率区分／出荷条件／ネット販売可／消費者直送可／品切れ
//   API(items.set): direct_item_id / jan_code / price / set_num / set_price / set_price_without_tax / consumption_tax_class / sold_out_flag
//   ★CSVに送料・価格取得時刻・割引の列は無い（送料はAPIの ship_fee / tariffs、時刻はダウンロード時刻を本人が指定）
const COLS = {
  sku: [/ダイレクト商品id/, /direct_item_id/, /商品管理番号/, /^sku$/],
  jan: [/jan/],
  model: [/型番/, /^model$/],
  name: [/商品名/, /product_name/, /^name$/],
  url: [/商品url/, /product_url/, /^url$/],
  unitExTax: [/卸価格単価.*税抜/, /^price$/, /unit_price_ex_tax/],
  unitInclTax: [/卸価格単価.*税込/, /unit_price_incl_tax/],
  lotInclTax: [/セット卸額.*税込/, /^set_price$/, /lot_price_incl_tax/],
  lotExTax: [/セット卸額.*税抜/, /set_price_without_tax/, /lot_price_ex_tax/],
  taxClass: [/税率区分/, /consumption_tax_class/, /tax_rate/],
  lotQty: [/セット毎数量/, /^set_num$/, /ロット数/, /lot_qty/],
  shipFee: [/^個別送料$/, /^ship_fee$/, /lot_shipping/, /^送料$/],
  shipFeeType: [/個別送料設定/, /ship_fee_type/],
  deliveryTerms: [/出荷条件/, /delivery_terms/],
  stockQty: [/在庫数/, /stock_qty/],
  soldOut: [/品切れ/, /sold_out/],
  stockStatus: [/在庫状況/, /在庫有無/, /stock_status/],
  netSale: [/ネット販売可/, /deal_net_shop_flag/, /net_sale/],
  directSend: [/消費者直送可/, /direct_send_flag/],
  discount: [/^discount_rate$/, /割引率/],
  itemDiscount: [/item_discount_rate/],
  shopDiscount: [/shop_discount_rate/],
  stamps: [/stamp_ids/],
  updated: [/update_date/, /更新日/],
  supplier: [/ショップ名/, /shop_name/, /サプライヤー名/, /supplier/],
};
const norm = (s) => String(s || "").normalize("NFKC").toLowerCase().replace(/[\s　()（）［］\[\]]/g, "");
export function mapHeaders(headers) {
  const map = {};
  const used = new Set();
  for (const [k, pats] of Object.entries(COLS)) {
    for (const p of pats) {
      const h = headers.find((x) => !used.has(x) && p.test(norm(x)));
      if (h) { map[k] = h; used.add(h); break; }
    }
  }
  return { map, unmapped: headers.filter((h) => !used.has(h)) };
}
// Y/N・○×・可/不可 → 1/0。読めなければ null（不明）
export function flag(v) {
  const t = String(v ?? "").trim();
  if (!t) return null;
  if (/^(y|yes|○|◯|可|あり|有|1|true)$/i.test(t)) return 1;
  if (/^(n|no|×|✕|不可|なし|無|0|false)$/i.test(t)) return 0;
  return null;
}
// 税率区分: NETSEA API 0=標準10% / 1=軽減8% / 99=非課税。文字の「標準」「軽減」や「10%」にも対応
export function taxRateOf(v, dflt = 0.1) {
  const t = String(v ?? "").trim();
  if (t === "") return dflt;
  if (t === "0" || /標準/.test(t)) return 0.1;
  if (t === "1" || /軽減/.test(t)) return 0.08;
  if (t === "99" || /非課税/.test(t)) return 0;
  const n = Number(t.replace(/%/, ""));
  if (Number.isFinite(n)) return n > 1 ? n / 100 : n;
  return dflt;
}

// 1行を正規化し、1個あたりの仕入れ値（税込・ロット送料按分）を出す
//   ★割引率は最終支払額に使わない（割引前のセット卸額で計算し、割引は注記だけ）
export function normalizeRow(r, map, { defaultTaxRate = 0.1, fetchedAt = null } = {}) {
  const g = (k) => (map[k] ? r[map[k]] : null);
  const lotQty = num(g("lotQty")) || 1;
  const tax = taxRateOf(g("taxClass"), defaultTaxRate);
  let lotIncl = num(g("lotInclTax"));
  if (lotIncl == null && num(g("lotExTax")) != null) lotIncl = Math.floor(num(g("lotExTax")) * (1 + tax));
  if (lotIncl == null && num(g("unitInclTax")) != null) lotIncl = Math.round(num(g("unitInclTax")) * lotQty);
  if (lotIncl == null && num(g("unitExTax")) != null) lotIncl = Math.floor(num(g("unitExTax")) * lotQty * (1 + tax));
  // 送料: 個別送料が「あり」で金額がある場合だけ既知。無い・「なし」でも注文全体の送料（地域・合計額で変わる）は不明
  const shipType = flag(g("shipFeeType"));
  const shipFee = num(g("shipFee"));
  const ship = map.shipFeeType ? (shipType === 1 && shipFee != null ? shipFee : null) : shipFee;
  const soldOut = flag(g("soldOut"));
  const stockStatus = String(g("stockStatus") || "").trim() || null;
  const discounts = [["割引率", g("discount")], ["個別割引率", g("itemDiscount")], ["全品割引率", g("shopDiscount")]].filter(([, v]) => num(v));
  const stamps = String(g("stamps") || "");
  return {
    sku: String(g("sku") || g("jan") || g("name") || "").trim(),
    jan: String(g("jan") || "").replace(/\D/g, "") || null,
    model: String(g("model") || "").trim() || null,
    name: String(g("name") || "").trim(),
    url: String(g("url") || "").trim() || null,
    supplier: String(g("supplier") || "").trim() || null,
    unitExTax: num(g("unitExTax")), unitInclTax: num(g("unitInclTax")), taxRate: tax,
    lotQty, lotInclTax: lotIncl, lotShipping: ship,
    landedUnitCost: lotIncl != null ? Math.ceil((lotIncl + (ship || 0)) / lotQty) : null,
    shippingKnown: ship != null ? 1 : 0,
    deliveryTerms: String(g("deliveryTerms") || "").trim() || null,
    stockQty: num(g("stockQty")),
    stockStatus,
    inStock: soldOut === 1 ? false : soldOut === 0 ? true : stockStatus ? !/なし|切れ|欠品|^0$|×|終了/.test(stockStatus) : null,
    netSaleAllowed: flag(g("netSale")) ?? (String(g("netSale") || "").trim() ? (/不可|×|ng/i.test(String(g("netSale"))) ? 0 : null) : null),
    directSend: flag(g("directSend")),
    outlet: /(^|,)\s*3\s*(,|$)/.test(stamps) ? 1 : 0,
    discountNote: discounts.length ? `${discounts.map(([k, v]) => `${k}${num(v)}%`).join("・")}（割引は最終支払額として扱わず、割引前の卸額で計算）` : null,
    priceObservedAt: fetchedAt || (String(g("updated") || "").trim() || null),
  };
}

// 1行目を見出しにして、各行を {見出し: 値} にする
export function csvObjects(text) {
  const a = parseCsv(text);
  if (!a.length) return [];
  const head = a[0].map((h) => String(h).trim());
  return a.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

async function spToken() {
  const r = await fetch("https://api.amazon.com/auth/o2/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: (process.env.SP_REFRESH_TOKEN || "").trim(), client_id: (process.env.SP_CLIENT_ID || "").trim(), client_secret: (process.env.SP_CLIENT_SECRET || "").trim() }) });
  return r.ok ? (await r.json()).access_token : null;
}
async function asinsByJan(token, jan) {
  const q = new URLSearchParams({ identifiers: jan, identifiersType: "JAN", marketplaceIds: "A1VC38T7YXB528", includedData: "summaries" });
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`https://sellingpartnerapi-fe.amazon.com/catalog/2022-04-01/items?${q}`, { headers: { "x-amz-access-token": token } });
    if (r.status === 429) { await new Promise((s) => setTimeout(s, 2000)); continue; }
    if (r.status !== 200) return null;
    const j = await r.json();
    return (j.items || []).map((x) => ({ asin: x.asin, title: x.summaries?.[0]?.itemName || "", brand: x.summaries?.[0]?.brand || null }));
  }
  return null;
}

async function wholesaleTask(source) {
  const name = `卸データ（${source}）`;
  let t = await get("SELECT * FROM tasks WHERE name = ?", [name]);
  if (!t) {
    await run("INSERT INTO tasks (name, supplier_id, url, enabled) VALUES (?, NULL, ?, 0)", [name, `wholesale://${source}`]);
    t = await get("SELECT * FROM tasks WHERE name = ?", [name]);
  }
  t._route = "WHOLESALE";
  return t;
}

// 取り込み本体。dry=true なら上限比較まで行いキューには入れない
export async function importWholesale(text, { source = "generic", supplier = "", batch = null, dry = false, enqueue, keepaMaxItems = 50, test = false, fetchedAt = null } = {}) {
  // テスト用データは実績に混ぜない（is_test=1・キューへ入れない・集計から除外）
  const isTest = test || source === "selftest" ? 1 : 0;
  if (isTest) dry = true;
  const rows = csvObjects(text);
  const { map, unmapped } = mapHeaders(rows.length ? Object.keys(rows[0]) : []);
  const token = await spToken();
  const task = dry ? null : await wholesaleTask(source);
  const out = { rows: rows.length, map, unmapped, status: {}, keepaLookups: 0, queued: 0 };
  let keepaUsed = 0;
  for (const raw of rows) {
    const w = normalizeRow(raw, map, { fetchedAt });
    const sup = w.supplier || supplier || source;
    const terms = await get("SELECT amazon_sale, evidence FROM wholesale_supplier_terms WHERE source = ? AND supplier = ?", [source, sup]);
    const amazonSale = terms ? terms.amazon_sale : "UNKNOWN";
    let status = null, reason = null, asin = null, cands = [], listing = null, sale = null, costs = null, cap = null;
    if (!w.jan) { status = "NO_JAN"; reason = "JANが無い（型番だけでは確実な一致にしない）"; }
    else if (isServiceListing(w.name)) { status = "SERVICE"; reason = "商品ではない出品"; }
    else if (w.netSaleAllowed === 0) { status = "NET_SALE_NG"; reason = "卸側でネット販売不可"; }
    else if (amazonSale === "NO") { status = "AMAZON_NG"; reason = `仕入れ先がAmazon販売不可（${terms?.evidence || "根拠記録あり"}）`; }
    else if (w.outlet) { status = "CONDITION"; reason = "アウトレットの印（状態の確認が必要）"; }
    else if (w.inStock === false) { status = "SOLD_OUT"; reason = "品切れ"; }
    else if (w.landedUnitCost == null) { status = "UNKNOWN_PRICE"; reason = "卸価格の列が読めない"; }
    else if (!token) { status = "SPAPI_UNAVAILABLE"; reason = "SP-APIに接続できない"; }
    else {
      cands = (await asinsByJan(token, w.jan)) || [];
      await new Promise((s) => setTimeout(s, 550));
      if (!cands.length) { status = "NOT_ON_AMAZON"; reason = "JANでAmazon商品が見つからない"; }
      else {
        const allowed = [];
        const sts = [];
        for (const c of cands) {
          const l = await listingFor(c.asin, c.brand);
          sts.push(`${c.asin}:${l.status}`);
          // ★2026-09-28 本人方針: 出品申請が必要なASINも利益を調べる（出品不可・確認不能だけ外す）
          if (l.status === "ALLOWED" || l.status === "APPROVAL_REQUIRED") allowed.push({ ...c, listing: l.status });
        }
        listing = sts.join(",");
        if (!allowed.length) { status = "NOT_LISTABLE"; reason = `出品不可または確認不能（${cands.length}件のASIN）`; }
        else if (allowed.length > 1) { status = "MULTI_ASIN"; reason = `同じJANに出品可能なASINが${allowed.length}件（どれに出すか人の確認が必要）`; asin = allowed.map((a) => a.asin).join(","); }
        else {
          asin = allowed[0].asin;
          let e = await get("SELECT sale_price, costs_ex_buy FROM asin_economics WHERE asin = ? AND julianday('now') - julianday(observed_at) <= 1", [asin]);
          if (!e) {
            if (keepaUsed >= keepaMaxItems) { status = "KEEPA_BUDGET"; reason = "この取り込みで使うKeepaの上限に達した"; }
            else {
              keepaUsed++;
              const info = await lookupByAsin(asin);
              out.keepaLookups++;
              if (info && info.conservativeSalePrice) {
                const cf = await getConfirmedFees(asin, info.conservativeSalePrice, "FBA");
                const ref = cf && cf.referralFee != null ? cf.referralFee : info.keepaReferralRate != null ? Math.round(info.conservativeSalePrice * info.keepaReferralRate) : null;
                const fba = cf && cf.fbaFee != null ? cf.fbaFee : info.keepaFbaFee ?? null;
                if (ref != null && fba != null) e = { sale_price: info.conservativeSalePrice, costs_ex_buy: ref + fba };
              }
              if (!e && !status) { status = "UNKNOWN_PRICE"; reason = "Amazon価格または手数料が取れない"; }
            }
          }
          if (e) {
            sale = e.sale_price; costs = e.costs_ex_buy; cap = maxBuyPrice(sale, costs);
            if (w.landedUnitCost > cap) { status = "OVER_CAP"; reason = `1個あたり${w.landedUnitCost}円 > 上限${cap}円${w.shippingKnown ? "" : "（送料不明のため送料なしで比較）"}`; }
            else status = dry ? "UNDER_CAP" : "QUEUED";
          }
        }
      }
    }
    await run(
      `INSERT INTO wholesale_items (source, supplier, sku, url, jan, model, name, unit_price_ex_tax, unit_price_incl_tax, tax_rate, lot_qty, lot_price_incl_tax, lot_shipping,
         landed_unit_cost, shipping_known, stock_qty, stock_status, net_sale_allowed, asin, asin_candidates, listing_status, sale_price, costs_ex_buy, max_buy, status, reason, imported_at, batch,
         is_test, price_observed_at, delivery_terms, discount_note, direct_send, outlet, amazon_sale)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),?,?,?,?,?,?,?,?)
       ON CONFLICT(source, supplier, sku) DO UPDATE SET url=excluded.url, jan=excluded.jan, model=excluded.model, name=excluded.name, unit_price_ex_tax=excluded.unit_price_ex_tax,
         unit_price_incl_tax=excluded.unit_price_incl_tax, tax_rate=excluded.tax_rate, lot_qty=excluded.lot_qty, lot_price_incl_tax=excluded.lot_price_incl_tax, lot_shipping=excluded.lot_shipping,
         landed_unit_cost=excluded.landed_unit_cost, shipping_known=excluded.shipping_known, stock_qty=excluded.stock_qty, stock_status=excluded.stock_status, net_sale_allowed=excluded.net_sale_allowed,
         asin=excluded.asin, asin_candidates=excluded.asin_candidates, listing_status=excluded.listing_status, sale_price=excluded.sale_price, costs_ex_buy=excluded.costs_ex_buy, max_buy=excluded.max_buy,
         status=excluded.status, reason=excluded.reason, imported_at=excluded.imported_at, batch=excluded.batch, is_test=excluded.is_test, price_observed_at=excluded.price_observed_at,
         delivery_terms=excluded.delivery_terms, discount_note=excluded.discount_note, direct_send=excluded.direct_send, outlet=excluded.outlet, amazon_sale=excluded.amazon_sale`,
      [source, sup, w.sku, w.url, w.jan, w.model, w.name, w.unitExTax, w.unitInclTax, w.taxRate, w.lotQty, w.lotInclTax, w.lotShipping, w.landedUnitCost, w.shippingKnown,
        w.stockQty, w.stockStatus, w.netSaleAllowed, asin, cands.map((c) => c.asin).join(",") || null, listing, sale, costs, cap, status, reason, batch,
        isTest, w.priceObservedAt, w.deliveryTerms, w.discountNote, w.directSend, w.outlet, amazonSale]
    );
    out.status[status] = (out.status[status] || 0) + 1;
    if (status === "QUEUED" && enqueue) {
      const it = {
        source: "wholesale", offerKey: `wholesale:${source}:${sup}:${w.sku}`, name: w.name, price: w.landedUnitCost, jan: w.jan,
        priceSource: "WHOLESALE_CSV", priceStructured: true, link: w.url, shopName: sup, inStock: w.inStock, purchasableQty: w.stockQty,
        lotQty: w.lotQty, reverseAsin: asin, forceNew: true, observedAt: w.priceObservedAt || null,
        wholesale: { amazonSale, priceObservedAt: w.priceObservedAt, deliveryTerms: w.deliveryTerms, discountNote: w.discountNote, shippingKnown: !!w.shippingKnown },
        shipping: w.shippingKnown ? { status: "KNOWN", amount: 0, source: "ロット送料を1個あたりの仕入れ値に按分済み" } : { status: "UNKNOWN", source: "卸データに送料なし" },
      };
      await enqueue(task, it);
      await run(`UPDATE crawl_queue SET route = 'WHOLESALE', alloc_class = 'WHOLESALE', alloc_basis = 'ASIN', reverse_asin = ?, priority = COALESCE(priority,0) + 60 WHERE offer_key = ?`, [asin, it.offerKey]);
      out.queued++;
    }
  }
  return out;
}
