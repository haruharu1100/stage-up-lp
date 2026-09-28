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
// 列名の対応（大文字小文字・全角半角・空白を無視して部分一致）。先に書いたものを優先。
const COLS = {
  sku: [/ダイレクト商品id/, /商品管理番号/, /管理番号/, /^sku$/, /品番コード/],
  jan: [/jan/],
  model: [/型番/, /^model$/, /品番$/],
  name: [/商品名/, /^name$/],
  url: [/商品url/, /^url$/],
  unitExTax: [/卸価格単価.*税抜/, /卸単価.*税抜/, /単価.*税抜/, /unit_price_ex_tax/],
  unitInclTax: [/卸価格単価.*税込/, /単価.*税込/, /unit_price_incl_tax/],
  lotInclTax: [/セット卸額.*税込/, /ロット.*税込/, /lot_price_incl_tax/],
  lotExTax: [/セット卸額.*税抜/, /lot_price_ex_tax/],
  taxRate: [/税率/, /tax_rate/],
  lotQty: [/ロット数/, /入数/, /lot_qty/, /最小ロット/],
  lotShipping: [/送料/, /lot_shipping/],
  stockQty: [/在庫数/, /stock_qty/],
  stockStatus: [/在庫状況/, /在庫有無/, /stock_status/],
  netSale: [/ネット販売/, /net_sale/],
  supplier: [/ショップ名/, /サプライヤー/, /supplier/],
};
const norm = (s) => String(s || "").normalize("NFKC").toLowerCase().replace(/[\s　()（）]/g, "");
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

// 1行を正規化し、1個あたりの仕入れ値（税込・ロット送料按分）を出す
export function normalizeRow(r, map, { defaultTaxRate = 0.1 } = {}) {
  const g = (k) => (map[k] ? r[map[k]] : null);
  const lotQty = num(g("lotQty")) || 1;
  const tax = num(g("taxRate")) != null ? (num(g("taxRate")) > 1 ? num(g("taxRate")) / 100 : num(g("taxRate"))) : defaultTaxRate;
  let lotIncl = num(g("lotInclTax"));
  if (lotIncl == null && num(g("lotExTax")) != null) lotIncl = Math.round(num(g("lotExTax")) * (1 + tax));
  if (lotIncl == null && num(g("unitInclTax")) != null) lotIncl = Math.round(num(g("unitInclTax")) * lotQty);
  if (lotIncl == null && num(g("unitExTax")) != null) lotIncl = Math.round(num(g("unitExTax")) * lotQty * (1 + tax));
  const ship = num(g("lotShipping"));
  const ns = String(g("netSale") || "").trim();
  const netSale = !ns ? null : /不可|×|ng|no|false|0/i.test(ns) ? 0 : 1;
  const stockStatus = String(g("stockStatus") || "").trim() || null;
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
    stockQty: num(g("stockQty")),
    stockStatus,
    inStock: stockStatus ? !/なし|切れ|欠品|0|×|終了/.test(stockStatus) : null,
    netSaleAllowed: netSale,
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
export async function importWholesale(text, { source = "generic", supplier = "", batch = null, dry = false, enqueue, keepaMaxItems = 50 } = {}) {
  const rows = csvObjects(text);
  const { map, unmapped } = mapHeaders(rows.length ? Object.keys(rows[0]) : []);
  const token = await spToken();
  const task = dry ? null : await wholesaleTask(source);
  const out = { rows: rows.length, map, unmapped, status: {}, keepaLookups: 0, queued: 0 };
  let keepaUsed = 0;
  for (const raw of rows) {
    const w = normalizeRow(raw, map);
    const sup = w.supplier || supplier || source;
    let status = null, reason = null, asin = null, cands = [], listing = null, sale = null, costs = null, cap = null;
    if (!w.jan) { status = "NO_JAN"; reason = "JANが無い（型番だけでは確実な一致にしない）"; }
    else if (isServiceListing(w.name)) { status = "SERVICE"; reason = "商品ではない出品"; }
    else if (w.netSaleAllowed === 0) { status = "NET_SALE_NG"; reason = "卸側でネット販売不可"; }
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
          if (l.status === "ALLOWED") allowed.push(c);
        }
        listing = sts.join(",");
        if (!allowed.length) { status = "NOT_LISTABLE"; reason = `出品制限あり/不明（${cands.length}件のASIN）`; }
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
         landed_unit_cost, shipping_known, stock_qty, stock_status, net_sale_allowed, asin, asin_candidates, listing_status, sale_price, costs_ex_buy, max_buy, status, reason, imported_at, batch)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),?)
       ON CONFLICT(source, supplier, sku) DO UPDATE SET url=excluded.url, jan=excluded.jan, model=excluded.model, name=excluded.name, unit_price_ex_tax=excluded.unit_price_ex_tax,
         unit_price_incl_tax=excluded.unit_price_incl_tax, tax_rate=excluded.tax_rate, lot_qty=excluded.lot_qty, lot_price_incl_tax=excluded.lot_price_incl_tax, lot_shipping=excluded.lot_shipping,
         landed_unit_cost=excluded.landed_unit_cost, shipping_known=excluded.shipping_known, stock_qty=excluded.stock_qty, stock_status=excluded.stock_status, net_sale_allowed=excluded.net_sale_allowed,
         asin=excluded.asin, asin_candidates=excluded.asin_candidates, listing_status=excluded.listing_status, sale_price=excluded.sale_price, costs_ex_buy=excluded.costs_ex_buy, max_buy=excluded.max_buy,
         status=excluded.status, reason=excluded.reason, imported_at=excluded.imported_at, batch=excluded.batch`,
      [source, sup, w.sku, w.url, w.jan, w.model, w.name, w.unitExTax, w.unitInclTax, w.taxRate, w.lotQty, w.lotInclTax, w.lotShipping, w.landedUnitCost, w.shippingKnown,
        w.stockQty, w.stockStatus, w.netSaleAllowed, asin, cands.map((c) => c.asin).join(",") || null, listing, sale, costs, cap, status, reason, batch]
    );
    out.status[status] = (out.status[status] || 0) + 1;
    if (status === "QUEUED" && enqueue) {
      const it = {
        source: "wholesale", offerKey: `wholesale:${source}:${sup}:${w.sku}`, name: w.name, price: w.landedUnitCost, jan: w.jan,
        priceSource: "WHOLESALE_CSV", priceStructured: true, link: w.url, shopName: sup, inStock: w.inStock, purchasableQty: w.stockQty,
        lotQty: w.lotQty, reverseAsin: asin, forceNew: true,
        shipping: w.shippingKnown ? { status: "KNOWN", amount: 0, source: "ロット送料を1個あたりの仕入れ値に按分済み" } : { status: "UNKNOWN", source: "卸データに送料なし" },
      };
      await enqueue(task, it);
      await run(`UPDATE crawl_queue SET route = 'WHOLESALE', alloc_class = 'WHOLESALE', alloc_basis = 'ASIN', reverse_asin = ?, priority = COALESCE(priority,0) + 60 WHERE offer_key = ?`, [asin, it.offerKey]);
      out.queued++;
    }
  }
  return out;
}
