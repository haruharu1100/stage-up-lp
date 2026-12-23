// =====================================================================
// Amazon照合の SP-API 切替テスト（鍵なし・通信なし。fetch と時計をスタブ化）
//  固定データは 2026-12-14 に M4 で実測した応答（JAN 4904785041790 / ASIN B07Q2WW8FM）の抜粋。
//  使い捨てDBに隔離する（本番Turso・開発DBに触れない）。
// =====================================================================
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "os";
import path from "path";
import fs from "fs";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "amzspapi-test-"));
process.env.DATA_DIR = TMP;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;
delete process.env.KEEPA_KEY;
delete process.env.SP_CLIENT_ID;
delete process.env.SP_CLIENT_SECRET;
delete process.env.SP_REFRESH_TOKEN;

const { setSetting, get, all } = await import("../lib/db.js");
const sp = await import("../lib/amazon-spapi.mjs");
const amazon = await import("../lib/amazon.js");
const { noMarketActivity, keepaTokensLeft } = await import("../lib/pipeline.mjs");
const { _resetSpapiCaches } = await import("../lib/spapi-fees.mjs");

const SECRET = "DUMMY-SECRET-VALUE-aaa111";
const REFRESH = "DUMMY-REFRESH-VALUE-bbb222";
const realFetch = globalThis.fetch;

// ── 固定データ（実測の抜粋） ─────────────────────────────
const CATALOG_ITEM = {
  asin: "B07Q2WW8FM",
  summaries: [{ marketplaceId: "A1VC38T7YXB528", brand: "TANITA", itemName: "タニタ(Tanita) 体重計 体組成計 スマホ連動 BC-768 ホワイト", manufacturer: "タニタ", modelNumber: "BC768", packageQuantity: 1, partNumber: "BC-768-WH", websiteDisplayGroupName: "ホーム＆キッチン" }],
  salesRanks: [{ marketplaceId: "A1VC38T7YXB528",
    classificationRanks: [{ classificationId: "2145971051", title: "体重・体脂肪・体組成計", rank: 1 }],
    displayGroupRanks: [{ websiteDisplayGroup: "kitchen_display_on_website", title: "ホーム＆キッチン", rank: 57 }] }],
  identifiers: [{ marketplaceId: "A1VC38T7YXB528", identifiers: [{ identifierType: "EAN", identifier: "4904785041790" }] }],
  images: [{ marketplaceId: "A1VC38T7YXB528", images: [
    { variant: "MAIN", link: "https://m.media-amazon.com/images/I/small.jpg", height: 75, width: 75 },
    { variant: "MAIN", link: "https://m.media-amazon.com/images/I/big.jpg", height: 1000, width: 1000 }] }],
  dimensions: [{ marketplaceId: "A1VC38T7YXB528", package: {
    height: { unit: "inches", value: 1.797900260633333 }, length: { unit: "inches", value: 14.113610784254284 },
    weight: { unit: "pounds", value: 3.8801358112 }, width: { unit: "inches", value: 10.3937007768 } } }],
  classifications: [{ marketplaceId: "A1VC38T7YXB528", classifications: [{ displayName: "体重・体脂肪・体組成計", classificationId: "2145971051",
    parent: { displayName: "健康家電", classificationId: "5013071051", parent: { displayName: "家電", classificationId: "124048011" } } }] }],
  attributes: { number_of_items: [{ value: 1, marketplace_id: "A1VC38T7YXB528" }] },
};
const PRICE_ENTRY = { ASIN: "B07Q2WW8FM", status: "Success", Product: { CompetitivePricing: {
  CompetitivePrices: [{ belongsToRequester: false, condition: "New", subcondition: "New", CompetitivePriceId: "1",
    Price: { LandedPrice: { CurrencyCode: "JPY", Amount: 7498 }, ListingPrice: { CurrencyCode: "JPY", Amount: 7498 }, Shipping: { CurrencyCode: "JPY", Amount: 0 } } }],
  NumberOfOfferListings: [{ condition: "New", Count: 25 }, { condition: "Used", Count: 2 }, { condition: "Any", Count: 27 }] } } };
const PRICE_ENTRY_NO_BB = { ASIN: "B07Q2WW8FM", status: "Success", Product: { CompetitivePricing: {
  CompetitivePrices: [], NumberOfOfferListings: [{ condition: "New", Count: 3 }] } } };

// ── スタブ（fetch・時計） ─────────────────────────────────
let vt = 0;
const calls = []; // { kind, t, url }
let catalogStatuses = []; // 先頭から順に返すHTTP状態（空なら200）
let priceEntry = PRICE_ENTRY;
let lwaStatus = 200;
const logs = [];
const origLog = { log: console.log, warn: console.warn, error: console.error };
function stubAll() {
  vt = 0; calls.length = 0; catalogStatuses = []; priceEntry = PRICE_ENTRY; lwaStatus = 200; logs.length = 0;
  sp._setClock({ now: () => vt, sleep: async (ms) => { calls.push({ kind: "sleep", ms }); vt += ms; } });
  _resetSpapiCaches();
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes("api.amazon.com/auth/o2/token")) {
      calls.push({ kind: "lwa", t: vt });
      return lwaStatus === 200
        ? new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 })
        : new Response("denied", { status: lwaStatus });
    }
    if (u.includes("keepa.com")) { calls.push({ kind: "keepa", t: vt }); return new Response(JSON.stringify({ tokensLeft: 123 }), { status: 200 }); }
    if (u.includes("/catalog/2022-04-01/items")) {
      calls.push({ kind: "catalog", t: vt, url: u });
      const st = catalogStatuses.length ? catalogStatuses.shift() : 200;
      if (st !== 200) return new Response("{}", { status: st });
      if (/\/items\/[A-Z0-9]+\?/.test(u)) return new Response(JSON.stringify(CATALOG_ITEM), { status: 200 });
      return new Response(JSON.stringify({ numberOfResults: 1, items: [CATALOG_ITEM] }), { status: 200 });
    }
    if (u.includes("/products/pricing/v0/competitivePrice")) {
      calls.push({ kind: "price", t: vt, url: u });
      return new Response(JSON.stringify({ payload: [priceEntry] }), { status: 200 });
    }
    throw new Error("想定外のURL: " + u);
  };
  for (const k of ["log", "warn", "error"]) console[k] = (...a) => { logs.push(a.map(String).join(" ")); };
}
function unstub() {
  globalThis.fetch = realFetch;
  sp._resetClock();
  Object.assign(console, origLog);
}
function setKeys() { process.env.SP_CLIENT_ID = "TEST-ID"; process.env.SP_CLIENT_SECRET = SECRET; process.env.SP_REFRESH_TOKEN = REFRESH; }
function clearKeys() { delete process.env.SP_CLIENT_ID; delete process.env.SP_CLIENT_SECRET; delete process.env.SP_REFRESH_TOKEN; }
async function clearCache() { const { run } = await import("../lib/db.js"); await run("DELETE FROM keepa_cache WHERE cache_key LIKE 'sp:%'"); await run("DELETE FROM amazon_rank_history"); }

// 1
test("1. amazon_provider 未設定 → keepa 経路（既存挙動）", async () => {
  stubAll();
  try {
    assert.equal(await sp.amazonProvider(), "keepa");
    await setSetting("amazon_provider", "なんでもない値");
    assert.equal(await sp.amazonProvider(), "keepa"); // spapi 以外は keepa
    await setSetting("amazon_provider", "");
    await assert.rejects(() => amazon.lookupByJan("4904785041790"), /Keepa APIキーが未設定/); // Keepaのコードが走っている
    assert.equal(calls.filter((c) => c.kind === "catalog" || c.kind === "lwa").length, 0);
  } finally { unstub(); }
});

// 2
test("2. spapi で鍵が無い → Keepa へ落ちず SPAPI_NOT_CONFIGURED", async () => {
  stubAll(); clearKeys(); process.env.KEEPA_KEY = "dummy-keepa";
  try {
    await setSetting("amazon_provider", "spapi");
    for (const fn of [() => amazon.lookupByJan("111"), () => amazon.lookupByAsin("B000000001"), () => amazon.fetchImageByAsin("B000000002"), () => amazon.searchCandidatesByName("タニタ 体組成計 BC-768")]) {
      await assert.rejects(fn, (e) => e.code === "SPAPI_NOT_CONFIGURED");
    }
    assert.equal(calls.filter((c) => c.kind === "keepa").length, 0);
  } finally { delete process.env.KEEPA_KEY; unstub(); }
});

// 3
test("3. カタログ固定データから asin/title/salesRank/入数/カテゴリ/画像/寸法/EAN が取れる", () => {
  const c = sp.parseCatalogItem(CATALOG_ITEM);
  assert.equal(c.asin, "B07Q2WW8FM");
  assert.match(c.title, /BC-768/);
  assert.equal(c.salesRank, 57); // 表示グループの順位（トップカテゴリ）
  assert.equal(c.numberOfItems, 1);
  assert.deepEqual(c.categoryTree, ["家電", "健康家電", "体重・体脂肪・体組成計"]);
  assert.deepEqual(c.eanList, ["4904785041790"]);
  assert.equal(c.imageUrl, "https://m.media-amazon.com/images/I/big.jpg");
  assert.equal(c.packageDims.lengthMm, 14.113610784254284 * 25.4);
  assert.ok(Math.abs(c.packageDims.weightG - 1760) < 1);
  assert.equal(sp.parseCatalogItem(null), null);
});

// 4
test("4. 価格固定データから Buy Box新品価格7498・出品数New25。Buy Boxが空なら価格 null", () => {
  const p = sp.parseCompetitivePrice(PRICE_ENTRY);
  assert.equal(p.priceNew, 7498);
  assert.equal(p.newOfferCount, 25);
  const e = sp.parseCompetitivePrice(PRICE_ENTRY_NO_BB);
  assert.equal(e.priceNew, null);
  assert.equal(e.newOfferCount, 3);
  assert.equal(sp.parseCompetitivePrice({ ASIN: "X", status: "ClientError" }).priceNew, null);
  // 価格がまったく無ければ商品として返さない（Keepaと同じ）
  assert.equal(sp.buildProduct(sp.parseCatalogItem(CATALOG_ITEM), e), null);
});

// 5
test("5. rankDrops30・avg30New・avg90New などは null（0に握りつぶさない）", () => {
  const prod = sp.buildProduct(sp.parseCatalogItem(CATALOG_ITEM), sp.parseCompetitivePrice(PRICE_ENTRY));
  for (const k of ["rankDrops30", "avg30New", "avg90New", "avg30", "avg90", "monthlySales", "marketMonthlySold", "keepaReferralRate", "keepaFbaFee", "priceRiskScore", "priceRiskUsable"]) {
    assert.equal(prod[k], null, k);
  }
  assert.equal(prod.priceNew, 7498);
  assert.equal(prod.conservativeSalePrice, 7498);
  assert.equal(prod.salesRank, 57);
  assert.equal(prod.newOfferCount, 25);
});

// 6
test("6. spapi は salesRank あり=通過・なし=NO_MARKET_ACTIVITY。keepa は従来どおり", async () => {
  await setSetting("amazon_provider", "spapi");
  assert.equal(await noMarketActivity({ salesRank: 57, rankDrops30: null }), false);
  assert.equal(await noMarketActivity({ salesRank: null, rankDrops30: 9 }), true);
  await setSetting("amazon_provider", "keepa");
  assert.equal(await noMarketActivity({ salesRank: 57, rankDrops30: null }), true);
  assert.equal(await noMarketActivity({ salesRank: 57, rankDrops30: 0 }), true);
  assert.equal(await noMarketActivity({ salesRank: null, rankDrops30: 3 }), false);
});

// 7
test("7. spapi のとき keepaTokensLeft() は null（Keepaを呼ばない）／keepa のときは従来どおり", async () => {
  stubAll(); process.env.KEEPA_KEY = "dummy-keepa";
  try {
    await setSetting("amazon_provider", "spapi");
    assert.equal(await keepaTokensLeft(), null);
    assert.equal(calls.filter((c) => c.kind === "keepa").length, 0);
    await setSetting("amazon_provider", "keepa");
    assert.equal(await keepaTokensLeft(), 123);
  } finally { delete process.env.KEEPA_KEY; unstub(); }
});

// 8
test("8. 呼び出し間隔（価格2秒以上・カタログ0.5秒以上）／429は5→10→20秒で3回再試行して諦める", async () => {
  stubAll(); setKeys(); await clearCache();
  try {
    await setSetting("amazon_provider", "spapi");
    for (const jan of ["4900000000011", "4900000000028", "4900000000035", "4900000000042"]) await amazon.lookupByJan(jan);
    const gaps = (kind) => { const t = calls.filter((c) => c.kind === kind).map((c) => c.t); return t.slice(1).map((x, i) => x - t[i]); };
    assert.equal(calls.filter((c) => c.kind === "price").length, 4);
    for (const g of gaps("price")) assert.ok(g >= 2000, `価格の間隔 ${g}ms`);
    for (const g of gaps("catalog")) assert.ok(g >= 500, `カタログの間隔 ${g}ms`);

    // 429 → 待って再試行 → 成功
    calls.length = 0; catalogStatuses = [429, 200];
    const ok = await amazon.lookupByJan("4900000000059");
    assert.equal(ok.asin, "B07Q2WW8FM");
    assert.deepEqual(calls.filter((c) => c.kind === "sleep" && c.ms >= 5000).map((c) => c.ms), [5000]);

    // 429 が続く → 3回待って諦め、その1件は一時失敗
    calls.length = 0; catalogStatuses = [429, 429, 429, 429];
    await assert.rejects(() => amazon.lookupByJan("4900000000066"), (e) => e.code === "SPAPI_RATE_LIMITED");
    assert.deepEqual(calls.filter((c) => c.kind === "sleep" && c.ms >= 5000).map((c) => c.ms), [5000, 10000, 20000]);
    assert.equal(calls.filter((c) => c.kind === "catalog").length, 4);
  } finally { unstub(); clearKeys(); }
});

// 9
test("9. エラー文言とログに refresh_token・client_secret が出ない", async () => {
  stubAll(); setKeys(); await clearCache();
  try {
    await setSetting("amazon_provider", "spapi");
    await amazon.lookupByJan("4900000000073"); // 成功系のログ
    _resetSpapiCaches(); lwaStatus = 400;
    let msg = "";
    try { await amazon.lookupByJan("4900000000080"); } catch (e) { msg = String(e && e.message) + String(e && e.stack); }
    assert.ok(msg.length > 0, "LWA失敗で例外になる");
    for (const bad of [SECRET, REFRESH]) { assert.ok(!msg.includes(bad), "エラー文言に秘密"); assert.ok(!logs.join("\n").includes(bad), "ログに秘密"); }
  } finally { unstub(); clearKeys(); }
});

// 10
test("10. 同じASINを6時間以内に2回引いても amazon_rank_history は1行", async () => {
  stubAll(); setKeys(); await clearCache();
  try {
    await setSetting("amazon_provider", "spapi");
    await amazon.lookupByAsin("B07Q2WW8FM", { fresh: true });
    await amazon.lookupByAsin("B07Q2WW8FM", { fresh: true });
    const rows = await all("SELECT * FROM amazon_rank_history WHERE asin = ?", ["B07Q2WW8FM"]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sales_rank, 57);
    assert.equal(rows[0].price_buybox, 7498);
    assert.equal(rows[0].offers_new, 25);
    // 6時間より前の行しか無ければ新しい行が入る
    const { run } = await import("../lib/db.js");
    await run("UPDATE amazon_rank_history SET observed_at = datetime('now','-7 hours')");
    await amazon.lookupByAsin("B07Q2WW8FM", { fresh: true });
    assert.equal((await all("SELECT id FROM amazon_rank_history")).length, 2);
    // キャッシュは sp: 接頭辞で Keepa と混ざらない
    const row = await get("SELECT cache_key FROM keepa_cache WHERE cache_key = ?", ["sp:asin:B07Q2WW8FM"]);
    assert.ok(row);
    assert.equal(await get("SELECT cache_key FROM keepa_cache WHERE cache_key = ?", ["asin:B07Q2WW8FM"]), null);
  } finally { unstub(); clearKeys(); }
});

// ── 差し戻し1回目（2026-12-14）の追加テスト ───────────────────
const pipeline = await import("../lib/pipeline.mjs");
const { run } = await import("../lib/db.js");
async function enqueue(offerKey) {
  const payload = { name: "タニタ 体組成計 BC-768 ホワイト", jan: "4904785041790", price: 5000, condition: "new", forceNew: true, inStock: true, source: "rakuten_api" };
  await run("INSERT INTO crawl_queue (offer_key, source, payload_json, price, status, attempts) VALUES (?, 'rakuten_api', ?, 5000, 'pending', 0)", [offerKey, JSON.stringify(payload)]);
  return get("SELECT * FROM crawl_queue WHERE offer_key = ?", [offerKey]);
}

test("11. 鍵なし・spapi・キュー1件 → pending のまま戻り attempts は増えず、巡回は理由つきで止まる", async () => {
  stubAll(); clearKeys(); await clearCache();
  try {
    await run("DELETE FROM crawl_queue");
    await setSetting("amazon_provider", "spapi");
    const row = await enqueue("test:nokey:1");
    const budget = pipeline.createBudget({ maxMs: 60000, waitForTokens: false });
    const out = await pipeline.processQueue(budget);
    assert.equal(out.stopReason, "SPAPI_NOT_CONFIGURED");
    const after = await get("SELECT status, attempts, result, last_error FROM crawl_queue WHERE id = ?", [row.id]);
    assert.equal(after.status, "pending");
    assert.equal(after.attempts, 0);
    assert.equal(after.result, null);
    assert.match(after.last_error, /SPAPI_NOT_CONFIGURED/);
    // 3回巡回しても failed に落ちない
    for (let i = 0; i < 3; i++) await pipeline.processQueue(pipeline.createBudget({ maxMs: 60000 }));
    const again = await get("SELECT status, attempts FROM crawl_queue WHERE id = ?", [row.id]);
    assert.equal(again.status, "pending");
    assert.equal(again.attempts, 0);
    assert.equal(calls.filter((c) => c.kind === "keepa").length, 0);
  } finally { unstub(); await run("DELETE FROM crawl_queue"); }
});

test("12. SPAPI_RATE_LIMITED は KEEPA_RATE_LIMIT と誤表示されない（e.code で分ける）", async () => {
  stubAll(); setKeys(); await clearCache();
  try {
    await setSetting("amazon_provider", "spapi");
    await run("DELETE FROM crawl_queue");
    const row = await enqueue("test:429:1");
    catalogStatuses = [429, 429, 429, 429];
    const res = await pipeline.processQueueItem(row, { skipEconomics: true });
    assert.equal(res.code, "SPAPI_RATE_LIMITED");
  } finally { unstub(); clearKeys(); await run("DELETE FROM crawl_queue"); }
});

test("13. 旧経路 crawler.js は spapi のとき理由つきで止まり、何も処理しない（MONTHLY_SALES_LOW に落とさない）", async () => {
  stubAll(); setKeys();
  try {
    await setSetting("amazon_provider", "spapi");
    const crawler = await import("../lib/crawler.js");
    const a = await crawler.runTask(1);
    assert.equal(a.stopReason, crawler.LEGACY_SPAPI_STOP);
    assert.equal(a.extracted, 0);
    assert.match(a.errors[0], /旧経路は spapi 未対応/);
    const b = await crawler.runEnabledTasksOnce();
    assert.equal(b.budgetStop, crawler.LEGACY_SPAPI_STOP);
    assert.equal(b.totals.total, 0);
    assert.equal((await crawler.startCrawlJob(1)).stopReason, crawler.LEGACY_SPAPI_STOP);
    assert.equal((await crawler.stepCrawlJob(1)).stopReason, crawler.LEGACY_SPAPI_STOP);
    assert.ok(logs.some((l) => l.includes("旧経路は spapi 未対応"))); // ログに残る
    assert.equal(calls.length, 0); // SP-API・Keepa のどちらにも通信していない
    // keepa のときは止めない（従来どおり先へ進む＝タスク無しの応答になる）
    await setSetting("amazon_provider", "keepa");
    const c = await crawler.runTask(999999);
    assert.notEqual(c.stopReason, crawler.LEGACY_SPAPI_STOP);
  } finally { unstub(); clearKeys(); }
});

test("14. 同じASINを3並行で記録しても amazon_rank_history は1行", async () => {
  await clearCache();
  const rec = { salesRank: 57, rankCategory: "x", priceBuybox: 7498, offersNew: 25 };
  const rs = await Promise.all([1, 2, 3].map(() => sp.recordRankHistory("B0CONCURR1", rec)));
  assert.equal(rs.filter(Boolean).length, 1);
  assert.equal((await all("SELECT id FROM amazon_rank_history WHERE asin = 'B0CONCURR1'")).length, 1);
});

test("15. 時計を巻き戻しても待ちは上限（間隔の5倍）を超えない", async () => {
  stubAll(); setKeys(); await clearCache();
  try {
    await setSetting("amazon_provider", "spapi");
    vt = 10 * 3600 * 1000;
    await amazon.lookupByJan("4900000000101");
    vt = 9 * 3600 * 1000; // 1時間巻き戻す
    calls.length = 0;
    await amazon.lookupByJan("4900000000118");
    const maxSleep = Math.max(0, ...calls.filter((c) => c.kind === "sleep").map((c) => c.ms));
    assert.ok(maxSleep <= 5 * sp.MIN_GAP_MS.price, `最大の待ち ${maxSleep}ms`);
  } finally { unstub(); clearKeys(); }
});

test("16. 壊れた応答（HTML等）で本文がエラー文・ログに出ない", async () => {
  stubAll(); setKeys(); await clearCache();
  try {
    await setSetting("amazon_provider", "spapi");
    const orig = globalThis.fetch;
    globalThis.fetch = async (url, o) => String(url).includes("/catalog/")
      ? new Response("<html>SECRETXYZ " + SECRET + "</html>", { status: 200 })
      : orig(url, o);
    let err;
    try { await amazon.lookupByJan("4900000000125"); } catch (e) { err = e; }
    assert.ok(err);
    assert.equal(err.code, "SPAPI_BAD_RESPONSE");
    for (const bad of ["SECRETXYZ", SECRET, "<html>"]) {
      assert.ok(!(err.message + err.stack).includes(bad), bad);
      assert.ok(!logs.join("\n").includes(bad), bad);
    }
  } finally { unstub(); clearKeys(); }
});
