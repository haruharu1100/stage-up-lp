// =====================================================================
// Amazon SP-API での商品照合（Keepa の代わり）― 2026-12-14
// ---------------------------------------------------------------------
//  Keepa 契約切れのため、JAN/名前/ASIN から商品を引く部分を SP-API で行う。
//  戻り値は lib/amazon.js の parseProduct と「同じ形」。埋められない値は null（0で握りつぶさない）:
//    rankDrops30 / monthlySales / avg30New / avg90New / priceRisk* / marketMonthlySold /
//    keepaReferralRate / keepaFbaFee / amazonPrice / amazonPresent
//  価格は competitivePrice の「New Buy Box（CompetitivePriceId=1）」。Buy Box が無ければ価格は null。
//  切替: 設定 amazon_provider = "spapi"（未設定/それ以外は keepa）。Keepa へ黙って落ちない。
//  秘密（client_secret / refresh_token）は絶対にログ・エラー文言へ出さない。
// =====================================================================
import { getSetting, get, run, getKeepaCache, setKeepaCache } from "./db.js";
import { getAccessToken, REGION_ENDPOINT } from "./spapi-fees.mjs";
import { packageDims } from "./breakeven.mjs";
import { computeConservativeSalePrice } from "./price-risk.mjs";

const INCLUDED = "summaries,salesRanks,identifiers,images,dimensions,classifications,attributes";

// ── 照合先の選択 ────────────────────────────────────────────
export async function amazonProvider() {
  const v = String((await getSetting("amazon_provider")) || "").trim().toLowerCase();
  return v === "spapi" ? "spapi" : "keepa";
}

// ── 時計（テストで差し替える）と間隔制御 ────────────────────
const clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
export function _setClock(c) { Object.assign(clock, c); }
export function _resetClock() { clock.now = () => Date.now(); clock.sleep = (ms) => new Promise((r) => setTimeout(r, ms)); _next.catalog = 0; _next.price = 0; }

// 公式モデルの既定値（getCatalogItems 2/秒、getCompetitivePricing 0.5/秒）に余裕を足した最短間隔(ms)。
// 実際の上限は応答ヘッダ x-amzn-RateLimit-Limit（実測: catalog 2.0 / price 0.5）。
export const MIN_GAP_MS = { catalog: 600, price: 2200 };
const MAX_WAIT_FACTOR = 5; // 並行3件＋余裕。これを超える先約は時計の巻き戻しとみなして捨てる
const _next = { catalog: 0, price: 0 };
const RETRY_WAITS_MS = [5000, 10000, 20000];

async function throttle(kind) {
  const now = clock.now();
  // 時計が巻き戻って _next が遠い未来に残っても、待ちは間隔の数倍までに抑える
  if (_next[kind] - now > MAX_WAIT_FACTOR * MIN_GAP_MS[kind]) _next[kind] = now;
  const start = Math.max(now, _next[kind]); // 同期的に枠を確保（並行呼び出しでも間隔が詰まらない）
  _next[kind] = start + MIN_GAP_MS[kind];
  if (start > now) await clock.sleep(start - now);
}

// ── 設定 ────────────────────────────────────────────────────
function notConfigured() {
  const e = new Error("SP-API の設定（SP_CLIENT_ID / SP_CLIENT_SECRET / SP_REFRESH_TOKEN）が足りません（SPAPI_NOT_CONFIGURED）。Keepa には切り替えません。");
  e.code = "SPAPI_NOT_CONFIGURED";
  return e;
}
// 照合用の設定。feature_spapi_fees（手数料）のフラグとは独立。不足なら SPAPI_NOT_CONFIGURED で止める。
async function providerConfig() {
  const clientId = (process.env.SP_CLIENT_ID || "").trim();
  const clientSecret = (process.env.SP_CLIENT_SECRET || "").trim();
  const refreshToken = (process.env.SP_REFRESH_TOKEN || "").trim();
  if (!clientId || !clientSecret || !refreshToken) throw notConfigured();
  const region = ((await getSetting("sp_marketplace")) || "JP").trim().toUpperCase();
  const ep = REGION_ENDPOINT[region] || REGION_ENDPOINT.JP;
  return { clientId, clientSecret, refreshToken, ...ep };
}

function redact(msg, cfg) {
  let m = String(msg == null ? "" : msg);
  for (const v of [cfg && cfg.clientSecret, cfg && cfg.refreshToken]) if (v) m = m.split(v).join("***");
  return m;
}

async function fetchTimeout(url, opts, ms = 15000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ac.signal }); } finally { clearTimeout(t); }
}

// GET。429 は 5秒→10秒→20秒で最大3回再試行、それでも駄目なら一時失敗。404 は null。
async function spGet(kind, cfg, path) {
  for (let attempt = 0; ; attempt++) {
    await throttle(kind);
    let res;
    try {
      const token = await getAccessToken(cfg);
      res = await fetchTimeout(`${cfg.host}${path}`, { headers: { "x-amz-access-token": token } });
    } catch (e) {
      const err = new Error(redact(e && e.name === "AbortError" ? "SP-API 照合がタイムアウトしました（15秒）。" : e && e.message ? e.message : e, cfg));
      err.code = e && e.code;
      throw err;
    }
    if (res.status === 429) {
      if (attempt >= RETRY_WAITS_MS.length) {
        const err = new Error("SP-API が混雑しています（HTTP 429・3回待っても回復せず）。この1件は一時失敗。");
        err.code = "SPAPI_RATE_LIMITED";
        throw err;
      }
      await clock.sleep(RETRY_WAITS_MS[attempt]);
      continue;
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`SP-API エラー（HTTP ${res.status}）が発生しました。`);
    try {
      return await res.json();
    } catch {
      // 壊れた応答。本文は出さない（秘密や内部情報が混ざり得る）
      const err = new Error(redact("SP-API の応答を読めませんでした（SPAPI_BAD_RESPONSE）。", cfg));
      err.code = "SPAPI_BAD_RESPONSE";
      throw err;
    }
  }
}

// ── 純粋関数：応答 → 内部の形 ───────────────────────────────
const posNum = (v) => (v != null && isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
const firstFor = (arr) => (Array.isArray(arr) ? arr[0] : null) || null;

function toMm(v) {
  const x = v && Number(v.value);
  if (!(x > 0)) return null;
  const u = String(v.unit || "").toLowerCase();
  if (u === "inches") return x * 25.4;
  if (u === "centimeters") return x * 10;
  if (u === "millimeters") return x;
  return null; // 単位が不明なら使わない
}
function toG(v) {
  const x = v && Number(v.value);
  if (!(x > 0)) return null;
  const u = String(v.unit || "").toLowerCase();
  if (u === "pounds") return x * 453.592;
  if (u === "kilograms") return x * 1000;
  if (u === "grams") return x;
  if (u === "ounces") return x * 28.3495;
  return null;
}

// カタログ(2022-04-01)の1商品 → 価格を除く部分。
export function parseCatalogItem(item) {
  if (!item || !item.asin) return null;
  const sm = firstFor(item.summaries) || {};
  const rk = firstFor(item.salesRanks) || {};
  const dg = firstFor(rk.displayGroupRanks);
  const cr = firstFor(rk.classificationRanks);
  const rankObj = dg || cr || null;
  const salesRank = rankObj ? posNum(rankObj.rank) : null;
  const rankCategory = rankObj ? String(rankObj.title || rankObj.websiteDisplayGroup || "") || null : null;

  const codes = (firstFor(item.identifiers) || {}).identifiers || [];
  const eanList = codes.filter((c) => c && c.identifierType === "EAN").map((c) => String(c.identifier));
  const upcList = codes.filter((c) => c && c.identifierType === "UPC").map((c) => String(c.identifier));

  const imgs = ((firstFor(item.images) || {}).images || []).filter((i) => i && i.link);
  const mains = imgs.filter((i) => i.variant === "MAIN");
  const pool = mains.length ? mains : imgs;
  pool.sort((a, b) => (Number(b.width) || 0) - (Number(a.width) || 0));
  const imageUrl = pool.length ? pool[0].link : null;

  const pk = ((firstFor(item.dimensions) || {}).package) || null;
  const dims = pk
    ? packageDims({
        packageLength: toMm(pk.length), packageWidth: toMm(pk.width),
        packageHeight: toMm(pk.height), packageWeight: toG(pk.weight),
      })
    : null;

  // カテゴリー: 葉→親を辿り、根→葉の順の名前配列にする（Keepa の categoryTree と同じ向き）
  const names = [];
  let node = firstFor((firstFor(item.classifications) || {}).classifications);
  while (node) { if (node.displayName) names.push(String(node.displayName)); node = node.parent; }
  names.reverse();

  const attrs = item.attributes || {};
  const attrVal = (k) => { const a = firstFor(attrs[k]); return a ? posNum(a.value) : null; };

  return {
    asin: item.asin,
    title: sm.itemName || "",
    brand: sm.brand || null,
    model: sm.modelNumber || null,
    partNumber: sm.partNumber || null,
    productGroup: sm.websiteDisplayGroupName || null,
    salesRank, rankCategory,
    eanList, upcList, imageUrl,
    packageDims: dims,
    categoryTree: names,
    numberOfItems: attrVal("number_of_items"),
    packageQuantity: posNum(sm.packageQuantity) || attrVal("item_package_quantity"),
  };
}

// competitivePrice の1商品 → Buy Box 新品価格と出品数。Buy Box が無ければ priceNew は null。
export function parseCompetitivePrice(entry) {
  const empty = { priceNew: null, priceUsed: null, newOfferCount: null };
  if (!entry || (entry.status && entry.status !== "Success")) return empty;
  const cp = (entry.Product || {}).CompetitivePricing || {};
  const list = Array.isArray(cp.CompetitivePrices) ? cp.CompetitivePrices : [];
  const landed = (c) => {
    const p = c && c.Price;
    if (!p) return null;
    const l = posNum(p.LandedPrice && p.LandedPrice.Amount);
    if (l != null) return Math.round(l);
    const lp = posNum(p.ListingPrice && p.ListingPrice.Amount);
    return lp == null ? null : Math.round(lp + (Number(p.Shipping && p.Shipping.Amount) || 0));
  };
  const bbNew = list.find((c) => String(c.CompetitivePriceId) === "1" && String(c.condition || "New") === "New");
  const bbUsed = list.find((c) => String(c.CompetitivePriceId) === "2");
  const nOff = Array.isArray(cp.NumberOfOfferListings) ? cp.NumberOfOfferListings.find((x) => x.condition === "New") : null;
  return {
    priceNew: bbNew ? landed(bbNew) : null,
    priceUsed: bbUsed ? landed(bbUsed) : null,
    newOfferCount: nOff && Number(nOff.Count) >= 0 ? Number(nOff.Count) : null,
  };
}

// カタログ＋価格 → parseProduct と同じ形。価格がまったく無ければ null（Keepa と同じ扱い）。
export function buildProduct(cat, pr) {
  if (!cat) return null;
  const price = pr && pr.priceNew != null ? pr.priceNew : pr && pr.priceUsed != null ? pr.priceUsed : null;
  if (price == null) return null;
  const marketNewPrice = pr.priceNew != null ? pr.priceNew : null;
  return {
    asin: cat.asin,
    price,
    priceNew: marketNewPrice,
    priceUsed: pr.priceUsed,
    conservativeSalePrice: computeConservativeSalePrice(marketNewPrice, null),
    marketNewPrice,
    amazonPrice: null, // SP-API では本体価格を別に取れない＝不明
    amazonOfferPresent: null,
    monthlySales: null,
    rankDrops30: null, // Keepa専用。0で握りつぶさない
    marketMonthlySold: null,
    numberOfItems: cat.numberOfItems,
    packageQuantity: cat.packageQuantity,
    packageDims: cat.packageDims,
    brand: cat.brand, model: cat.model, partNumber: cat.partNumber,
    salesRank: cat.salesRank,
    rankCategory: cat.rankCategory,
    imageUrl: cat.imageUrl,
    productUrl: `https://www.amazon.co.jp/dp/${cat.asin}`,
    title: cat.title,
    categoryTree: cat.categoryTree,
    rootCategory: null,
    productGroup: cat.productGroup,
    avg30: null, avg90: null, avg30New: null, avg90New: null,
    newOfferCount: pr.newOfferCount,
    amazonPresent: null,
    priceRiskScore: null, priceRiskLevel: null, priceRiskUsable: null,
    eanList: cat.eanList, upcList: cat.upcList,
    keepaReferralRate: null, keepaReferralPercentage: null, keepaFbaFee: null,
    source: "spapi",
  };
}

// ── 履歴（6時間に1行まで・貯めるだけ） ───────────────────────
export async function recordRankHistory(asin, { salesRank, rankCategory, priceBuybox, offersNew }) {
  if (!asin) return false;
  // 「6時間以内に無ければ入れる」を1文で行う（並行して呼ばれても同じASINが重複しない）
  const r = await run(
    `INSERT INTO amazon_rank_history (asin, sales_rank, rank_category, price_buybox, offers_new)
     SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (
       SELECT 1 FROM amazon_rank_history WHERE asin = ? AND observed_at > datetime('now','-6 hours'))`,
    [asin, salesRank ?? null, rankCategory ?? null, priceBuybox ?? null, offersNew ?? null, asin]
  );
  return r.changes > 0;
}

// ── API 呼び出し ────────────────────────────────────────────
// 価格を最大20件まとめて取得 → ASIN→パース結果の Map
async function fetchPrices(cfg, asins) {
  const out = new Map();
  for (let i = 0; i < asins.length; i += 20) {
    const part = asins.slice(i, i + 20);
    const j = await spGet("price", cfg, `/products/pricing/v0/competitivePrice?MarketplaceId=${cfg.marketplaceId}&Asins=${part.map(encodeURIComponent).join(",")}&ItemType=Asin`);
    for (const e of (j && Array.isArray(j.payload) ? j.payload : [])) if (e && e.ASIN) out.set(e.ASIN, parseCompetitivePrice(e));
  }
  return out;
}

async function assemble(cfg, cats) {
  const list = cats.map(parseCatalogItem).filter(Boolean);
  if (!list.length) return [];
  const prices = await fetchPrices(cfg, list.map((c) => c.asin));
  const out = [];
  for (const c of list) {
    const pr = prices.get(c.asin) || { priceNew: null, priceUsed: null, newOfferCount: null };
    await recordRankHistory(c.asin, { salesRank: c.salesRank, rankCategory: c.rankCategory, priceBuybox: pr.priceNew, offersNew: pr.newOfferCount });
    const p = buildProduct(c, pr);
    if (p) out.push(p);
  }
  return out;
}

const catalogPath = (q) => `/catalog/2022-04-01/items?${q}&includedData=${INCLUDED}`;

export async function spLookupByJan(jan) {
  const cacheKey = `sp:jan:${jan}`;
  const cached = await getKeepaCache(cacheKey);
  if (cached !== undefined) return cached;
  const cfg = await providerConfig();
  const type = /^\d{12}$/.test(String(jan)) ? "UPC" : "EAN";
  const j = await spGet("catalog", cfg, catalogPath(`identifiers=${encodeURIComponent(jan)}&identifiersType=${type}&marketplaceIds=${cfg.marketplaceId}`));
  const items = j && Array.isArray(j.items) ? j.items.slice(0, 1) : [];
  const parsed = (await assemble(cfg, items))[0] || null;
  await setKeepaCache(cacheKey, parsed);
  return parsed;
}

export async function spSearchByTerm(term, cacheKey) {
  const ck = `sp:${cacheKey}`;
  const cached = await getKeepaCache(ck);
  if (cached !== undefined) return Array.isArray(cached) ? cached : [];
  const cfg = await providerConfig();
  const words = String(term).split(/\s+/).filter(Boolean).slice(0, 20); // 公式上限: 20語
  const j = await spGet("catalog", cfg, catalogPath(`keywords=${encodeURIComponent(words.join(","))}&marketplaceIds=${cfg.marketplaceId}&pageSize=10`));
  const list = await assemble(cfg, j && Array.isArray(j.items) ? j.items : []);
  await setKeepaCache(ck, list);
  return list;
}

export async function spLookupByAsin(asin, { fresh = false } = {}) {
  const cacheKey = `sp:asin:${asin}`;
  if (!fresh) {
    const cached = await getKeepaCache(cacheKey);
    if (cached !== undefined) return cached;
  }
  const cfg = await providerConfig();
  const j = await spGet("catalog", cfg, `/catalog/2022-04-01/items/${encodeURIComponent(asin)}?marketplaceIds=${cfg.marketplaceId}&includedData=${INCLUDED}`);
  const parsed = (await assemble(cfg, j && j.asin ? [j] : []))[0] || null;
  await setKeepaCache(cacheKey, parsed);
  return parsed;
}

export async function spFetchImageByAsin(asin) {
  const cacheKey = `sp:img2:${asin}`;
  const cached = await getKeepaCache(cacheKey);
  if (cached !== undefined) return cached;
  const cfg = await providerConfig();
  const j = await spGet("catalog", cfg, `/catalog/2022-04-01/items/${encodeURIComponent(asin)}?marketplaceIds=${cfg.marketplaceId}&includedData=images`);
  const cat = j && j.asin ? parseCatalogItem(j) : null;
  const img = cat ? cat.imageUrl : null;
  await setKeepaCache(cacheKey, img);
  return img;
}
