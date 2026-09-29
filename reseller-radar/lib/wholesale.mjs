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
import { licenseCheck } from "./license-filter.mjs";
import { classifyRestrictedCategory } from "./category-filter.mjs";
import { conditionFlags } from "./condition.mjs";
import { classifyMatch, extractSetCount } from "./match.mjs";
import { keepaItemScope } from "./db.js";
import { channelRows, decideChannel } from "./channel-terms.mjs";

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
  minOrder: [/最低注文/, /最小注文/, /min_order/, /minimum_order/],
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
    // 最低注文額は専用の列があるときだけ（出荷条件の「◯円以上で送料無料」は最低注文額ではない）
    minOrder: String(g("minOrder") || "").trim() || null,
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

// ---------------------------------------------------------------------
// 2026-09-29 NETSEA実データの受け入れ（本人がCSV/ZIPを渡したら1回の操作で最後まで）
//   ①形式・文字コード・必須列 → ②食品・飲料・免許/資格が必要な商品を除外 → ③ネット販売不可・Amazon販売不可・品切れを除外
//   → ④JANがある新品だけ → ⑤税込ロット総額・ロット数・送料から1個原価 → ⑥送料不明は0円にせず「送料確認待ち」
//   → ⑦JANでAmazon商品を特定 → ⑧入数・型番・容量・色・サイズ・世代の相違を確認 → ⑨Amazon価格と手数料で利益判定
//   → ⑩利益条件を通った後で出品制限を確認
// ---------------------------------------------------------------------

// 文字コード: UTF-8（BOMあり/なし）ならそのまま、UTF-8として壊れていれば Shift_JIS（NETSEAのCSVはShift_JISの場合がある）
export function decodeCsvBuffer(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { text: buf.subarray(3).toString("utf8"), encoding: "UTF-8(BOM)" };
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buf), encoding: "UTF-8" };
  } catch {
    return { text: new TextDecoder("shift_jis").decode(buf), encoding: "Shift_JIS" };
  }
}

// 必須列: JAN・商品名・価格（ロット税込/税抜 または 単価）。NETSEAは「セット毎数量」も必須
export function checkRequiredColumns(map, source = "netsea") {
  const missing = [];
  if (!map.jan) missing.push("JANコード");
  if (!map.name) missing.push("商品名");
  if (!map.lotInclTax && !map.lotExTax && !map.unitInclTax && !map.unitExTax) missing.push("卸価格（セット卸額 または 卸価格単価）");
  if (source === "netsea" && !map.lotQty) missing.push("セット毎数量");
  return missing;
}

// Amazonの1出品分に必要な仕入れ個数（Amazonが「N個セット」なら N個）。割り切れない・読めないときは null
export function unitsPerListing(supplierName, amazon) {
  const amzSet = extractSetCount(amazon.title || "") || (amazon.numberOfItems > 1 ? amazon.numberOfItems : null) || (amazon.packageQuantity > 1 ? amazon.packageQuantity : null) || 1;
  const supSet = extractSetCount(supplierName || "") || 1;
  if (amzSet === supSet) return 1;
  return amzSet % supSet === 0 ? amzSet / supSet : null;
}

// ①〜⑥: Amazonに問い合わせる前の判定（純粋関数・テスト可能）
export function preCheck(w, { amazonSale = "UNKNOWN" } = {}) {
  if (!w.jan) return { status: "NO_JAN", reason: "JANが無い（最初の検証はJANがある新品だけ）" };
  if (isServiceListing(w.name)) return { status: "SERVICE", reason: "商品ではない出品" };
  const food = classifyRestrictedCategory({ title: w.name });
  if (food.excluded) return { status: "FOOD_OR_RESTRICTED", reason: food.reason };
  const lic = licenseCheck({ name: w.name });
  if (lic.level === "EXCLUDE") return { status: "LICENSE_REQUIRED", reason: lic.reason };
  if (lic.level === "AMBIGUOUS") return { status: "LICENSE_AMBIGUOUS", reason: `確認待ち: ${lic.reason}` };
  if (w.netSaleAllowed === 0) return { status: "NET_SALE_NG", reason: "卸側でネット販売不可" };
  if (amazonSale === "NO") return { status: "AMAZON_NG", reason: "仕入れ先がAmazon販売不可" };
  if (w.inStock === false) return { status: "SOLD_OUT", reason: "品切れ" };
  if (w.outlet || conditionFlags(w.name).length) return { status: "CONDITION", reason: "新品でない可能性（アウトレット印・訳あり等）" };
  if (w.landedUnitCost == null) return { status: "UNKNOWN_PRICE", reason: "卸価格の列が読めない" };
  return null;
}

// 卸データの照合だけで使う量の比較（容量ml/L・重さg/kg・電池mAh・中身の枚数/個数）。
//   巡回（楽天・Yahoo!）の一致判定は10/4の比較が終わるまで変えないため、ここだけに置く
export function measureConflicts(a, b) {
  const nf = (t) => String(t || "").normalize("NFKC").toLowerCase();
  const pick = (t, re, f = (n) => n) => [...nf(t).matchAll(re)].map((m) => Math.round(f(parseFloat(m[1]), m[2]) * 100) / 100);
  const kinds = [
    ["容量", /(\d+(?:\.\d+)?)\s*(ml|l|リットル)(?![a-z])/g, (n, u) => (u === "ml" ? n : n * 1000)],
    ["重さ", /(\d+(?:\.\d+)?)\s*(kg|g)(?![a-z])/g, (n, u) => (u === "kg" ? n * 1000 : n)],
    ["電池容量", /(\d+(?:\.\d+)?)\s*(mah)/g],
    ["中身の数", /(\d+)\s*(枚|個|本|粒|包|袋)\s*(?:入|入り)/g],
  ];
  const out = [];
  for (const [label, re, f] of kinds) {
    const x = pick(a, re, f), y = pick(b, re, f);
    if (x.length && y.length && !x.some((v) => y.includes(v))) out.push(`${label}（${x.join("/")} ↔ ${y.join("/")}）`);
  }
  return out;
}

// ⑧: Amazon候補ごとに、食品・免許の再確認と属性の相違（入数・型番・容量・色・サイズ・世代）を確認（純粋関数）
export function screenCandidates(w, cands) {
  const ok = [], dropped = [];
  for (const c of cands) {
    const food = classifyRestrictedCategory({ title: w.name, amazonTitle: c.title, categoryTree: c.categoryTree || [] });
    if (food.excluded) { dropped.push({ asin: c.asin, why: food.reason }); continue; }
    const lic = licenseCheck({ name: w.name, amazonTitle: c.title, categoryTree: c.categoryTree || [] });
    if (lic.level !== "OK") { dropped.push({ asin: c.asin, why: `免許・資格: ${lic.reason}` }); continue; }
    // JANは同じなので、JANを渡さずに名前同士で比べ、属性の食い違い（HARD CONFLICT）だけを見る
    const m = classifyMatch({ supplierName: w.name, supplierModel: w.model, amazonTitle: c.title });
    if (m.status === "CONFLICT") { dropped.push({ asin: c.asin, why: `属性の相違: ${m.reason}` }); continue; }
    const mc = measureConflicts([w.name, w.model].filter(Boolean).join(" "), c.title);
    if (mc.length) { dropped.push({ asin: c.asin, why: `属性の相違: ${mc.join("・")}` }); continue; }
    ok.push(c);
  }
  return { ok, dropped };
}

// 購入推奨に上げない理由（どれか1つでも不明なら上げない）。NETSEAのCSVは在庫数の列が無いので、CSVだけでは必ず「在庫数不明」が残る
export function purchaseBlockers(w, channel) {
  const b = [];
  if (w.lotInclTax == null) b.push("税込ロット額が不明");
  if (!w.minOrder) b.push("最低注文額が不明");
  if (!w.shippingKnown) b.push("送料が不明");
  if (w.landedUnitCost == null) b.push("1個原価が不明");
  if (w.stockQty == null) b.push("在庫数が不明（品切れの印だけでは買える数が分からない）");
  if (!channel || channel.status !== "AMAZON_OK") b.push("Amazon販売条件が未確認（販路条件確認待ち）");
  return b;
}

// ⑨: 1出品分の原価と上限の比較（純粋関数）。送料不明は0円で比べるが、結果は「送料確認待ち」にする
export function judgeProfit(w, amazon, econ) {
  const mult = unitsPerListing(w.name, amazon);
  if (mult == null) return { status: "PACK_MISMATCH", reason: "入数が割り切れず、何個でAmazonの1出品分になるか決められない" };
  const cost = w.landedUnitCost * mult;
  const cap = maxBuyPrice(econ.sale_price, econ.costs_ex_buy);
  if (cap == null) return { status: "UNKNOWN_PRICE", reason: "Amazon価格または手数料が取れない" };
  if (cost > cap) return { status: "OVER_CAP", reason: `1出品分の原価${cost}円（${mult}個）> 上限${cap}円${w.shippingKnown ? "" : "（送料不明のため送料なしで比べても超過）"}`, cost, cap, mult };
  return { status: w.shippingKnown ? "UNDER_CAP" : "UNDER_CAP_SHIP_PENDING", reason: `1出品分の原価${cost}円（${mult}個）≦ 上限${cap}円${w.shippingKnown ? "" : "・送料確認待ち"}`, cost, cap, mult };
}

async function catalogByJan(token, jan) {
  const q = new URLSearchParams({ identifiers: jan, identifiersType: "JAN", marketplaceIds: "A1VC38T7YXB528", includedData: "summaries,classifications" });
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`https://sellingpartnerapi-fe.amazon.com/catalog/2022-04-01/items?${q}`, { headers: { "x-amz-access-token": token } });
    if (r.status === 429) { await new Promise((s) => setTimeout(s, 2000)); continue; }
    if (r.status !== 200) return null;
    const j = await r.json();
    return (j.items || []).map((x) => ({
      asin: x.asin, title: x.summaries?.[0]?.itemName || "", brand: x.summaries?.[0]?.brand || null,
      categoryTree: (x.classifications?.[0]?.classifications || []).map((c) => c.displayName).filter(Boolean),
    }));
  }
  return null;
}

// 取り込み本体。dry=true なら判定まで行いキューには入れない。limit: 先頭から何行だけ処理するか（試験は1,000行以内）
export async function importWholesale(text, { source = "generic", supplier = "", batch = null, dry = false, enqueue, keepaMaxItems = 50, test = false, fetchedAt = null, limit = 0 } = {}) {
  // テスト用データは実績に混ぜない（is_test=1・キューへ入れない・集計から除外）
  const isTest = test || source === "selftest" ? 1 : 0;
  if (isTest) dry = true;
  let rows = csvObjects(text);
  const totalRows = rows.length;
  if (limit > 0) rows = rows.slice(0, limit);
  const { map, unmapped } = mapHeaders(rows.length ? Object.keys(rows[0]) : []);
  const missing = checkRequiredColumns(map, source);
  const out = { rows: rows.length, totalRows, map, unmapped, missing, status: {}, keepaLookups: 0, keepaTokens: 0, queued: 0, samples: [] };
  if (missing.length) return out; // 必須列が無い＝何もせず止める
  const token = isTest ? null : await spToken();
  const task = dry ? null : await wholesaleTask(source);
  const scope = { tokens: 0 };
  const chCache = new Map();
  const pools = { profit: [], ATTR_MISMATCH: [], PACK_MISMATCH: [], MULTI_ASIN: [], CONDITION: [], OVER_CAP: [], packWords: [] };
  await keepaItemScope.run(scope, async () => {
    let keepaUsed = 0;
    for (const raw of rows) {
      const w = normalizeRow(raw, map, { fetchedAt });
      const sup = w.supplier || supplier || source;
      if (!chCache.has(sup)) chCache.set(sup, await channelRows(source, sup));
      const ch = decideChannel(chCache.get(sup), { sku: w.sku, jan: w.jan });
      const amazonSale = ch.status === "AMAZON_NG" ? "NO" : ch.status === "AMAZON_OK" ? "CONFIRMED" : "UNKNOWN";
      const blockers = purchaseBlockers(w, ch);
      let r = preCheck(w, { amazonSale });
      if (r && r.status === "AMAZON_NG") r.reason = `Amazon販売禁止（${ch.evidence}）`;
      let asin = null, cands = [], listing = null, sale = null, costs = null, cap = null;
      if (!r && !token) r = { status: "SPAPI_UNAVAILABLE", reason: isTest ? "テストデータはAmazonに問い合わせない" : "SP-APIに接続できない" };
      if (!r) {
        cands = (await catalogByJan(token, w.jan)) || [];
        await new Promise((s) => setTimeout(s, 550));
        if (!cands.length) r = { status: "NOT_ON_AMAZON", reason: "JANでAmazon商品が見つからない" };
        else {
          const sc = screenCandidates(w, cands);
          if (!sc.ok.length) r = { status: sc.dropped.some((d) => /属性/.test(d.why)) ? "ATTR_MISMATCH" : "FOOD_OR_RESTRICTED", reason: sc.dropped.map((d) => `${d.asin}: ${d.why}`).join(" / ") };
          else if (sc.ok.length > 1) { r = { status: "MULTI_ASIN", reason: `同じJANに候補が${sc.ok.length}件（どれに出すか人の確認が必要）` }; asin = sc.ok.map((a) => a.asin).join(","); }
          else {
            const c = sc.ok[0];
            asin = c.asin;
            let e = await get("SELECT sale_price, costs_ex_buy FROM asin_economics WHERE asin = ? AND julianday('now') - julianday(observed_at) <= 1", [asin]);
            let info = null;
            if (keepaUsed >= keepaMaxItems) r = { status: "KEEPA_BUDGET", reason: "この取り込みで使うKeepaの上限に達した" };
            else {
              keepaUsed++;
              info = await lookupByAsin(asin);
              out.keepaLookups++;
              if (!e && info && info.conservativeSalePrice) {
                const cf = await getConfirmedFees(asin, info.conservativeSalePrice, "FBA");
                const ref = cf && cf.referralFee != null ? cf.referralFee : info.keepaReferralRate != null ? Math.round(info.conservativeSalePrice * info.keepaReferralRate) : null;
                const fba = cf && cf.fbaFee != null ? cf.fbaFee : info.keepaFbaFee ?? null;
                if (ref != null && fba != null) e = { sale_price: info.conservativeSalePrice, costs_ex_buy: ref + fba };
              }
              if (info && (info.categoryTree || []).length) {
                const again = screenCandidates(w, [{ ...c, title: info.title || c.title, categoryTree: info.categoryTree }]);
                if (!again.ok.length) r = { status: /属性/.test(again.dropped[0].why) ? "ATTR_MISMATCH" : "FOOD_OR_RESTRICTED", reason: again.dropped[0].why };
              }
            }
            if (!r && !e) r = { status: "UNKNOWN_PRICE", reason: "Amazon価格または手数料が取れない" };
            if (!r) {
              sale = e.sale_price; costs = e.costs_ex_buy;
              const pj = judgeProfit(w, { title: info?.title || c.title, numberOfItems: info?.numberOfItems, packageQuantity: info?.packageQuantity }, e);
              cap = pj.cap ?? null;
              r = pj;
              // ⑩ 利益条件を通ったものだけ出品制限を確認する
              if (pj.status.startsWith("UNDER_CAP")) {
                const l = await listingFor(asin, c.brand);
                listing = l.status;
                if (l.status === "RESTRICTED") r = { ...pj, status: "NOT_LISTABLE", reason: `${pj.reason}・出品不可` };
                else if (l.status !== "ALLOWED" && l.status !== "APPROVAL_REQUIRED") r = { ...pj, status: "LISTING_UNKNOWN", reason: `${pj.reason}・出品可否を確認できない` };
                else if (ch.status !== "AMAZON_OK") r = { ...pj, status: "CHANNEL_PENDING", reason: `${pj.reason}・出品制限=${l.status}・販路条件確認待ち（${ch.evidence}）` };
                else if (!dry) r = { ...pj, status: "QUEUED", reason: `${pj.reason}・出品制限=${l.status}` };
                else r = { ...pj, reason: `${pj.reason}・出品制限=${l.status}` };
              }
              r.amazonTitle = `${asin} ${info?.title || c.title}`;
            }
          }
        }
      }
      const status = r.status, reason = r.reason;
      // 見本の抽出（誤一致・入数違い・状態違いを見つけるため）。利益条件を通った行は全件
      const smp = { jan: w.jan, 卸の商品名: w.name, amazon: r.amazonTitle || (asin ? String(asin) : "―"), 判定: status, 理由: String(reason || "").slice(0, 80) };
      if (["UNDER_CAP", "UNDER_CAP_SHIP_PENDING", "CHANNEL_PENDING", "QUEUED", "NOT_LISTABLE", "LISTING_UNKNOWN"].includes(status)) pools.profit.push(smp);
      else if (pools[status]) pools[status].push(smp);
      if (r.amazonTitle && /\d+\s*(個|枚|本|袋|箱|パック|セット|組|入)/.test(`${w.name} ${r.amazonTitle}`)) pools.packWords.push(smp);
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
      await run("UPDATE wholesale_items SET channel_status = ?, channel_evidence = ?, min_order = ?, purchase_blockers = ? WHERE source = ? AND supplier = ? AND sku = ?",
        [ch.status, ch.evidence, w.minOrder, blockers.join(" / ") || null, source, sup, w.sku]);
      out.status[status] = (out.status[status] || 0) + 1;
      // ① 探索と購入推奨を分ける: 販路条件が未確認でも、全件処理では商品一致と利益の探索のために巡回へ入れる（「販路条件確認待ち」と明示し、再確認済み・購入推奨には上げない）
      if ((status === "QUEUED" || (status === "CHANNEL_PENDING" && !dry)) && enqueue) {
        const it = {
          source: "wholesale", offerKey: `wholesale:${source}:${sup}:${w.sku}`, name: w.name, price: w.landedUnitCost, jan: w.jan,
          priceSource: "WHOLESALE_CSV", priceStructured: true, link: w.url, shopName: sup, inStock: w.inStock, purchasableQty: w.stockQty,
          lotQty: w.lotQty, reverseAsin: asin, forceNew: true, observedAt: w.priceObservedAt || null,
          wholesale: { amazonSale, channelStatus: ch.status, blockers, priceObservedAt: w.priceObservedAt, deliveryTerms: w.deliveryTerms, discountNote: w.discountNote, shippingKnown: !!w.shippingKnown },
          shipping: w.shippingKnown ? { status: "KNOWN", amount: 0, source: "ロット送料を1個あたりの仕入れ値に按分済み" } : { status: "UNKNOWN", source: "卸データに送料なし（送料確認待ち）" },
        };
        await enqueue(task, it);
        await run(`UPDATE crawl_queue SET route = 'WHOLESALE', alloc_class = 'WHOLESALE', alloc_basis = 'ASIN', reverse_asin = ?, priority = COALESCE(priority,0) + 60 WHERE offer_key = ?`, [asin, it.offerKey]);
        out.queued++;
      }
    }
  });
  out.keepaTokens = scope.tokens;
  out.samples = pickSamples(pools);
  return out;
}

// 見本: 利益条件を通った行は全件＋誤一致・入数違い・状態違いを見つけるための抽出（各種類から最大10件・入数の表記がある行を優先）
export function pickSamples(pools, perKind = 10) {
  const out = pools.profit.map((x) => ({ ...x, 抽出理由: "利益条件を通過（全件）" }));
  const seen = new Set(out.map((x) => x.jan + x.卸の商品名));
  const add = (arr, why) => { let n = 0; for (const x of arr) { if (n >= perKind) break; const k = x.jan + x.卸の商品名; if (seen.has(k)) continue; seen.add(k); out.push({ ...x, 抽出理由: why }); n++; } };
  add(pools.ATTR_MISMATCH || [], "属性の相違で除外（正しく外せたか）");
  add(pools.PACK_MISMATCH || [], "入数が割り切れない");
  add(pools.MULTI_ASIN || [], "同じJANに候補が複数");
  add(pools.CONDITION || [], "状態の印で除外");
  add(pools.packWords || [], "入数・セットの表記あり（入数違いの確認）");
  add(pools.OVER_CAP || [], "上限超え（一致そのものの確認）");
  return out;
}

// 試験結果のまとめ（誤一致率は人が見本を目視するまで「未確認」）
export function trialSummary(out) {
  const s = out.status;
  const n = (k) => s[k] || 0;
  const reached = Object.entries(s).filter(([k]) => !["NO_JAN", "SERVICE", "FOOD_OR_RESTRICTED", "LICENSE_REQUIRED", "LICENSE_AMBIGUOUS", "NET_SALE_NG", "AMAZON_NG", "SOLD_OUT", "CONDITION", "UNKNOWN_PRICE", "SPAPI_UNAVAILABLE", "NOT_ON_AMAZON"].includes(k)).reduce((a, [, v]) => a + v, 0);
  const matched = reached - n("ATTR_MISMATCH") - n("MULTI_ASIN") - n("KEEPA_BUDGET");
  const passed = n("UNDER_CAP") + n("UNDER_CAP_SHIP_PENDING") + n("CHANNEL_PENDING") + n("QUEUED") + n("NOT_LISTABLE") + n("LISTING_UNKNOWN");
  return {
    処理行: out.rows, CSV全行: out.totalRows, Amazon照合まで進んだ: reached, 属性の相違で除外: n("ATTR_MISMATCH"),
    属性相違率: reached ? Math.round((n("ATTR_MISMATCH") / reached) * 1000) / 10 + "%" : "―",
    誤一致率: "未確定（見本の目視は誤一致の発見用で、全体の誤一致率を確定するものではない）",
    一致して採算判定: matched, 利益条件通過: passed, 利益通過率: matched ? Math.round((passed / matched) * 1000) / 10 + "%" : "―",
    送料確認待ち: n("UNDER_CAP_SHIP_PENDING"), 販路条件確認待ち: n("CHANNEL_PENDING"), Amazon販売禁止で除外: n("AMAZON_NG"), Keepa照会: out.keepaLookups, Keepa消費トークン: out.keepaTokens,
  };
}
