// =====================================================================
// 楽天市場・Yahoo!ショッピングの公式商品検索API（2026-09-25 公式資料で仕様確認）。
// ---------------------------------------------------------------------
//   楽天: https://openapi.rakuten.co.jp/ichibams/api/IchibaItem/Search/20260701
//         applicationId + accessKey 必須 / hits≤30 / page≤100 / formatVersion=2
//         postageFlag 0=送料込み 1=送料別 / availability 0=在庫なし 1=あり
//         itemPriceMin1≠itemPriceMax1 はバリエーションで価格が違う（対象価格は未確定）
//   Yahoo!: https://shopping.yahooapis.jp/ShoppingWebService/V3/itemSearch
//         appid 必須 / results≤50 / start+results≤1000 / 1クエリー/秒
//         shipping.code 1=設定なし 2=送料無料 3=条件付き送料無料 / janCode / inStock / condition
//   ★キーはMacの環境変数だけから読む。URLにキーが入るので、URLはログへ出さない。
// =====================================================================

export const RAKUTEN_ENDPOINT = "https://openapi.rakuten.co.jp/ichibams/api/IchibaItem/Search/20260701";
export const YAHOO_ENDPOINT = "https://shopping.yahooapis.jp/ShoppingWebService/V3/itemSearch";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lastCall = new Map();
async function pace(kind, minGapMs) {
  const prev = lastCall.get(kind) || 0;
  const wait = prev + minGapMs - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall.set(kind, Date.now());
}

async function fetchJson(url, { timeoutMs = 20000, headers = {} } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal, headers: { Accept: "application/json", ...headers } });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, bytes: text.length };
  } catch (e) {
    return { status: 0, json: null, error: e && e.name === "AbortError" ? "TIMEOUT" : "NETWORK_ERROR" };
  } finally {
    clearTimeout(timer);
  }
}

// ── 楽天：結果1件を共通形式へ ──
export function normalizeRakutenItem(raw) {
  const it = raw && (raw.Item || raw.item) ? raw.Item || raw.item : raw; // formatVersion=1/2 両対応
  if (!it || !it.itemName || !it.itemUrl) return null;
  const price = Number(it.itemPrice);
  const min = Number(it.itemPriceMin1), max = Number(it.itemPriceMax1);
  const variantRange = Number.isFinite(min) && Number.isFinite(max) && min > 0 && max > 0 && min !== max;
  const img = Array.isArray(it.mediumImageUrls) && it.mediumImageUrls[0]
    ? typeof it.mediumImageUrls[0] === "string" ? it.mediumImageUrls[0] : it.mediumImageUrls[0].imageUrl
    : "";
  return {
    source: "rakuten_api",
    offerKey: `rakuten:${it.itemCode || it.itemUrl}`,
    name: String(it.itemName).slice(0, 160),
    price: Number.isFinite(price) && price > 0 ? Math.round(price) : null,
    priceSource: "RAKUTEN_API_itemPrice",
    priceStructured: true,
    taxIncluded: it.taxFlag == null ? null : Number(it.taxFlag) === 0,
    link: it.itemUrl,
    image: img || "",
    shopName: it.shopName || null,
    sellerId: it.shopCode || null,
    jan: null, // 楽天APIはJANを返さない
    inStock: it.availability == null ? null : Number(it.availability) === 1,
    // 送料: 0=送料込み→仕入送料0円(確認済み) / 1=送料別→金額は不明
    shipping: it.postageFlag == null ? { status: "UNKNOWN" } : Number(it.postageFlag) === 0
      ? { status: "KNOWN", amount: 0, source: "楽天API postageFlag=0(送料込み)" }
      : { status: "UNKNOWN", source: "楽天API postageFlag=1(送料別・金額不明)" },
    variantUnresolved: variantRange,
    pointRate: it.pointRate != null ? Number(it.pointRate) : null,
    genreId: it.genreId != null ? String(it.genreId) : null, // 商品種別（サービス出品の判定に使う）
    condition: "new", // 楽天APIはフリマ・中古C2Cを含まない（公式資料）。状態語は商品名で別途判定
  };
}

// ── Yahoo!：結果1件を共通形式へ ──
export function normalizeYahooItem(h) {
  if (!h || !h.name || !h.url) return null;
  const price = Number(h.price);
  const ship = h.shipping && h.shipping.code != null ? Number(h.shipping.code) : null;
  return {
    source: "yahoo_api",
    offerKey: `yahoo:${(h.seller && h.seller.sellerId) || ""}:${h.code || h.url}`,
    name: String(h.name).slice(0, 160),
    price: Number.isFinite(price) && price > 0 ? Math.round(price) : null,
    priceSource: "YAHOO_API_price",
    priceStructured: true,
    taxIncluded: h.priceLabel && h.priceLabel.taxable === false ? null : true,
    link: h.url,
    image: (h.image && (h.image.medium || h.image.small)) || "",
    shopName: (h.seller && h.seller.name) || null,
    sellerId: (h.seller && h.seller.sellerId) || null,
    jan: h.janCode && /^\d{8}$|^\d{13}$/.test(String(h.janCode)) ? String(h.janCode) : null,
    janSource: h.janCode ? "YAHOO_API_janCode" : null,
    // 出品者が登録した構造化データのJAN（商品ページのJSON-LD gtin と同等の扱い）
    janConfidence: h.janCode ? "high" : null,
    inStock: h.inStock == null ? null : Boolean(h.inStock),
    shipping: ship === 2
      ? { status: "KNOWN", amount: 0, source: "Yahoo API shipping.code=2(送料無料)" }
      : { status: "UNKNOWN", source: `Yahoo API shipping.code=${ship ?? "なし"}(送料不明)` },
    variantUnresolved: false,
    condition: h.condition === "used" ? "used" : h.condition === "new" ? "new" : null,
    pointAmount: h.point && h.point.amount != null ? Number(h.point.amount) : null,
    genreId: h.genreCategory && h.genreCategory.id != null ? String(h.genreCategory.id) : null,
    genreName: h.genreCategory && h.genreCategory.name ? String(h.genreCategory.name) : null,
  };
}

// 検索1ページ。戻り値: { outcome, items, total, httpStatus, error }
//   outcome: OK（1件以上）/ EMPTY_RESULT（APIが0件と明示）/ FAILED（通信・認証・上限・想定外）
export async function searchRakuten(keyword, page = 1, env = process.env, { itemCode = null } = {}) {
  const appId = String(env.RAKUTEN_APP_ID || "").trim();
  const accessKey = String(env.RAKUTEN_ACCESS_KEY || "").trim();
  if (!appId || !accessKey) return { outcome: "FAILED", error: "CREDENTIALS_MISSING", items: [] };
  await pace("rakuten", 1100);
  const q = new URLSearchParams({
    applicationId: appId,
    accessKey,
    page: String(page),
    hits: "30",
    // 再確認（itemCode指定）では在庫なしも返してもらい「売切れ」を判定できるようにする
    availability: itemCode ? "0" : "1",
    formatVersion: "2",
  });
  if (itemCode) q.set("itemCode", itemCode);
  else {
    q.set("keyword", String(keyword).slice(0, 128));
    q.set("sort", "standard");
  }
  const r = await fetchJson(`${RAKUTEN_ENDPOINT}?${q}`);
  if (r.status === 404 && r.json && r.json.error === "not_found") return { outcome: "EMPTY_RESULT", items: [], httpStatus: 404, total: 0 };
  if (r.status !== 200 || !r.json) return { outcome: "FAILED", error: r.error || `HTTP_${r.status}`, httpStatus: r.status, items: [] };
  // 実際の応答は "Items"（2026-09-25 実測）。資料の表記 "items" にも対応する。
  const list = Array.isArray(r.json.Items) ? r.json.Items : Array.isArray(r.json.items) ? r.json.items : null;
  if (!list) return { outcome: "FAILED", error: "UNEXPECTED_STRUCTURE", httpStatus: 200, items: [] };
  const items = list.map(normalizeRakutenItem).filter(Boolean);
  const total = Number(r.json.count) || 0;
  // 最終ページを越えた（page×30 が総件数を超える）ときの0件は正当な0件
  if (items.length === 0) return total === 0 || (page - 1) * 30 >= total ? { outcome: "EMPTY_RESULT", items, total, httpStatus: 200 } : { outcome: "FAILED", error: "PARSE_ZERO", items, total, httpStatus: 200 };
  return { outcome: "OK", items, total, pageCount: Number(r.json.pageCount) || null, httpStatus: 200 };
}

export async function searchYahoo(query, start = 1, env = process.env, { janCode = null } = {}) {
  const appid = String(env.YAHOO_CLIENT_ID || "").trim();
  if (!appid) return { outcome: "FAILED", error: "CREDENTIALS_MISSING", items: [] };
  await pace("yahoo", 1100); // 1クエリー/秒
  const q = new URLSearchParams({ appid, results: "50", start: String(start), in_stock: "true", condition: "new" });
  if (janCode) q.set("jan_code", janCode);
  else q.set("query", String(query));
  const r = await fetchJson(`${YAHOO_ENDPOINT}?${q}`);
  if (r.status !== 200 || !r.json) return { outcome: "FAILED", error: r.error || `HTTP_${r.status}`, httpStatus: r.status, items: [] };
  if (!Array.isArray(r.json.hits)) return { outcome: "FAILED", error: "UNEXPECTED_STRUCTURE", httpStatus: 200, items: [] };
  const items = r.json.hits.map(normalizeYahooItem).filter(Boolean);
  const total = Number(r.json.totalResultsAvailable) || 0;
  // 最終ページを越えた（start が総件数を超える／start+results の上限1,000を越える）ときの0件は正当な0件（2026-09-26）
  if (items.length === 0) return total === 0 || start > total || start > 950 ? { outcome: "EMPTY_RESULT", items, total, httpStatus: 200 } : { outcome: "FAILED", error: "PARSE_ZERO", items, total, httpStatus: 200 };
  return { outcome: "OK", items, total, httpStatus: 200 };
}

// 既存タスクのURLから検索語を取り出す（楽天 /search/mall/<語>/ ・ Yahoo ?p=）。
export function keywordFromTaskUrl(url, fallbackName = "") {
  try {
    const u = new URL(url);
    if (/rakuten\.co\.jp$/.test(u.hostname)) {
      const m = u.pathname.match(/\/search\/mall\/([^/]+)/);
      if (m) return decodeURIComponent(m[1]).replace(/\s+/g, " ").trim();
    }
    const p = u.searchParams.get("p") || u.searchParams.get("keyword") || u.searchParams.get("query");
    if (p) return p.trim();
  } catch {}
  return String(fallbackName || "").replace(/^(特価\s*)?(楽天|Yahoo!?)\s*/i, "").trim();
}
