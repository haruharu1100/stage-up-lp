// 本の仕入れ判定のテスト。実行: node --test scripts/test-book-judge.mjs
// 戻し方: lib/book-*.mjs・scripts/book-judge.mjs・scripts/test-book-judge.mjs・scripts/fixtures/book-judge/ を消せば完全に元に戻る（既存ファイルは無変更）。
// 鍵と通信は使わない。固定データ（scripts/fixtures/book-judge/*.json とこのファイル内の組み立て）は
// 「公式スキーマに沿った手書き」であり、Amazonの実応答ではない。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// 鍵を消し、fetch は呼ばれたら失敗するスタブに差し替える（通信が1回でも起きたらテストが落ちる）
for (const k of Object.keys(process.env)) if (k.startsWith("SP_")) delete process.env[k];
let fetchCalls = 0;
globalThis.fetch = async () => { fetchCalls++; throw new Error("テスト中に fetch が呼ばれた"); };

const { BOOK_JUDGE_CONFIG, withOverrides } = await import("../lib/book-judge-config.mjs");
const { PROFIT_CONFIG } = await import("../lib/profit.mjs");
const { parseItemOffers, pickLowestPrimeMint, pickNewBuyBox } = await import("../lib/book-offers.mjs");
const { computeRankSignal } = await import("../lib/book-rank-signal.mjs");
const { judgeBook, validateIsbn } = await import("../lib/book-judge.mjs");
const { formatBookResultJa } = await import("../lib/book-judge-format.mjs");
const { createBookSpapiClient } = await import("../lib/book-spapi-client.mjs");
const { analyzeBook } = await import("../lib/book-judge-run.mjs");

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// 既存の手書き fixture は SubCondition が "Mint"（旧既定）。実応答の値（like_new）に読み替えて使う。fixture ファイル自体は変更しない
// 戻し方: 既定値 primeSubConditions を ["Mint"] に戻すときは、この読み替え（と offer() の既定値）も必ず一緒に戻すこと
const fx = (n) => JSON.parse(readFileSync(resolve(ROOT, "scripts/fixtures/book-judge", n), "utf8").replaceAll('"SubCondition":"Mint"', '"SubCondition":"like_new"'));
const ISBN = "9784003310717";
const DAY = 86400000;
const NOW = Date.parse("2026-12-21T00:00:00Z");

// 手書きの出品を作る
const offer = (over = {}) => ({ SellerId: "T", SubCondition: "like_new", IsFulfilledByAmazon: true, PrimeInformation: { IsPrime: true, IsNationalPrime: true }, ListingPrice: { CurrencyCode: "JPY", Amount: 4000 }, Shipping: { CurrencyCode: "JPY", Amount: 0 }, IsBuyBoxWinner: false, ...over });
const usedJson = (offers) => ({ payload: { ASIN: "4003310713", Identifier: { ItemCondition: "Used", ASIN: "4003310713" }, Offers: offers } });
const used = (price) => parseItemOffers(usedJson([offer({ ListingPrice: { CurrencyCode: "JPY", Amount: price } })]));
const newOffers = parseItemOffers(fx("offers-new.json"));
const costs = { buyPrice: 500, supplierShipping: 0, inboundShipping: 100, packingCost: 30, allowanceCost: 50 };
const fees = { referralFee: 400, fbaFee: 300 };
// 履歴: n 日分・1日1点。順位は毎日 10% 以上良くなる/悪くなるを交互にする
const rows = (days, { end = NOW, rank = (i) => (i % 2 ? 900 : 1000), cat = "本" } = {}) =>
  Array.from({ length: days + 1 }, (_, i) => ({ observed_at: new Date(end - (days - i) * DAY).toISOString().slice(0, 19).replace("T", " "), sales_rank: rank(i), rank_category: cat }));
const J = (over = {}) => judgeBook({ isbn: ISBN, asin: "4003310713", usedOffers: used(4000), newOffers, fees, costs, rankRows: rows(90), now: NOW, ...over });

// ───────── 1 ISBN ─────────
test("1 ISBN: チェックデジット不正/10桁/ハイフン付き/978・979", () => {
  assert.deepEqual(J({ isbn: "9784003310710" }).reasons, ["ISBN_INVALID"]);
  assert.equal(J({ isbn: "9784003310710" }).verdict, "unknown");
  assert.deepEqual(J({ isbn: "4003310713" }).reasons, ["ISBN_NOT_13"]);
  assert.equal(validateIsbn("978-4-00-331071-7").ok, true);
  assert.equal(validateIsbn("9791234567896").ok, true);
  assert.equal(validateIsbn("4006000000007").ok, false); // 頭が978/979でない
  assert.equal(validateIsbn("abc").ok, false);
  assert.equal(validateIsbn(null).ok, false);
});

// ───────── 2 ASIN ─────────
const fakeClient = (o = {}) => ({
  isConfigured: () => true,
  lookupAsinByIsbn: async () => ({ status: "found", asin: "4003310713", candidates: ["4003310713"], salesRank: 123, rankCategory: "本" }),
  getItemOffers: async (asin, cond) => (cond === "Used" ? usedJson([offer()]) : fx("offers-new.json")),
  ...o,
});
const run = (client, opts = {}, deps = {}) => analyzeBook(ISBN, { ...costs, now: NOW, ...opts }, { client, getConfirmedFees: async () => fees, loadRankRows: async () => rows(90), ...deps });

test("2 ASIN: 引けない→ASIN_NOT_FOUND／複数→ASIN_AMBIGUOUS（推測で選ばない）", async () => {
  const c1 = fakeClient({ lookupAsinByIsbn: async () => ({ status: "not_found", asin: null, candidates: [] }) });
  const r1 = await run(c1);
  assert.equal(r1.verdict, "unknown"); assert.deepEqual(r1.reasons, ["ASIN_NOT_FOUND"]);
  let offersCalled = 0;
  const c2 = fakeClient({ lookupAsinByIsbn: async () => ({ status: "ambiguous", asin: null, candidates: ["A", "B"] }), getItemOffers: async () => { offersCalled++; return {}; } });
  const r2 = await run(c2);
  assert.deepEqual(r2.reasons, ["ASIN_AMBIGUOUS"]); assert.equal(r2.asin, null); assert.equal(offersCalled, 0);
});

test("2b クライアント: catalog-empty/ambiguous の固定応答から状態を出す", async () => {
  for (const [file, status] of [["catalog-empty.json", "not_found"], ["catalog-ambiguous.json", "ambiguous"], ["catalog-found.json", "found"]]) {
    const cl = createBookSpapiClient({ env: ENV, getToken: async () => "tok", fetchImpl: async () => ({ ok: true, status: 200, json: async () => fx(file) }), clock: fakeClock() });
    const r = await cl.lookupAsinByIsbn(ISBN);
    assert.equal(r.status, status);
    if (status === "found") { assert.equal(r.asin, "4003310713"); assert.equal(r.salesRank, 12345); }
  }
});

// ───────── 3 鍵なし ─────────
test("3 鍵なし→SPAPI_NOT_CONFIGURED→unknown。通信は1回も発生しない", async () => {
  const before = fetchCalls;
  const r = await analyzeBook(ISBN, { ...costs, now: NOW }); // 既定クライアント・SP_* は削除済み
  assert.equal(r.verdict, "unknown"); assert.deepEqual(r.reasons, ["SPAPI_NOT_CONFIGURED"]);
  assert.equal(fetchCalls, before);
});

// ───────── 4 新品Buy Box ─────────
test("4 新品Buy Boxがnullでも落ちず、参考値nullのまま出る。判定に影響しない", () => {
  const nb = parseItemOffers(fx("offers-new-nobuybox.json"));
  assert.equal(pickNewBuyBox(nb), null);
  const a = J({ newOffers: nb }), b = J({ newOffers: newOffers });
  assert.equal(a.reference.newBuyBox, null);
  assert.equal(b.reference.newBuyBox.total, 1500);
  assert.equal(a.verdict, b.verdict);
  const c = J({ newOffers: null });
  assert.equal(c.reference.newBuyBox, null); assert.equal(c.verdict, a.verdict);
});

// ───────── 5 プライムほぼ新品0件 ─────────
test("5 プライムの中古ほぼ新品0件→unknown(NO_PRIME_MINT_OFFER)。参考情報は出る・0円や空欄にならない", () => {
  const u = parseItemOffers(fx("offers-used-no-prime-mint.json"));
  const r = J({ usedOffers: u });
  assert.equal(r.verdict, "unknown"); assert.deepEqual(r.reasons, ["NO_PRIME_MINT_OFFER"]);
  assert.equal(r.salePrice, null); assert.equal(r.profit, null);
  assert.equal(r.reference.usedOfferCount, 2);
  assert.deepEqual(r.reference.usedSubConditionCounts, { Good: 1, like_new: 1 });
  assert.equal(r.reference.newBuyBox.total, 1500);
  const text = formatBookResultJa(r);
  assert.match(text, /2件/); assert.match(text, /1500円|1,500円/);
  const bad = J({ usedOffers: { ok: false, reason: "x" } });
  assert.deepEqual(bad.reasons, ["OFFERS_RESPONSE_INVALID"]);
});

// ───────── 6 選別 ─────────
test("6 Mintだが非プライム/プライムだがMFN/プライムだがMintでない は除外。残りは送料込み最安", () => {
  const p = parseItemOffers(fx("offers-used.json"));
  assert.equal(p.ok, true);
  const best = pickLowestPrimeMint(p, BOOK_JUDGE_CONFIG);
  assert.equal(best.sellerId, "S6"); assert.equal(best.total, 1150); // 1100 + 送料50
  assert.deepEqual(p.usedSubConditionCounts, { like_new: 5, Good: 1 });
  // 最安(S3 800・S4 700・S5 500)は条件外
  const only = parseItemOffers(usedJson([offer({ IsFulfilledByAmazon: false }), offer({ PrimeInformation: { IsPrime: false } }), offer({ SubCondition: "Good" })]));
  assert.equal(pickLowestPrimeMint(only, BOOK_JUDGE_CONFIG), null);
  // 設定で候補を広げたときだけ Good も入る
  assert.equal(pickLowestPrimeMint(only, withOverrides(BOOK_JUDGE_CONFIG, { primeSubConditions: ["like_new", "Good"] })).subCondition, "Good");
  // 条件が応答に無い（Identifier無し）なら使わない
  assert.equal(pickLowestPrimeMint(parseItemOffers({ payload: { Offers: [offer()] } }), BOOK_JUDGE_CONFIG), null);
});

// ───────── 7 価格の境目 ─────────
test("7 999円→skip(PRICE_BELOW_MIN)／1000円→価格は合格", () => {
  const a = J({ usedOffers: used(999) });
  assert.equal(a.verdict, "skip"); assert.ok(a.failures.includes("PRICE_BELOW_MIN"));
  const b = J({ usedOffers: used(1000) });
  assert.ok(!b.failures.includes("PRICE_BELOW_MIN"));
});

// ───────── 8 利益 ─────────
test("8 利益が基準未満→skip（該当理由を全部）／赤字→LOSS", () => {
  const low = J({ costs: { ...costs, buyPrice: 3000 } }); // 利益 4000-400-300-100-30-50-3000=120
  assert.equal(low.verdict, "skip");
  assert.deepEqual(low.failures.sort(), ["PROFIT_BELOW_MIN", "RATE_BELOW_MIN", "ROI_BELOW_MIN"].sort());
  assert.equal(low.profit.grossProfit, 120);
  const loss = J({ costs: { ...costs, buyPrice: 4000 } });
  assert.equal(loss.verdict, "skip"); assert.ok(loss.failures.includes("LOSS")); assert.ok(loss.failures.includes("PROFIT_BELOW_MIN"));
  // 価格不足と利益不足が同時なら両方並ぶ
  const both = J({ usedOffers: used(999), costs: { ...costs, buyPrice: 900 } });
  assert.ok(both.failures.includes("PRICE_BELOW_MIN") && both.failures.includes("LOSS"));
});

// ───────── 9 手数料null ─────────
test("9 手数料null→unknown(FEES_UNKNOWN)。0円扱いでbuyにならない", () => {
  for (const f of [null, { referralFee: 400, fbaFee: null }, { referralFee: null, fbaFee: 300 }]) {
    const r = J({ fees: f, rankRows: rows(90) });
    assert.equal(r.verdict, "unknown"); assert.ok(r.reasons.includes("FEES_UNKNOWN"));
    assert.equal(r.profit.grossProfit, null);
  }
  const r2 = J({ fees, costs: { buyPrice: 500 } }); // 送料等が未指定
  assert.equal(r2.verdict, "unknown"); assert.deepEqual(r2.reasons, ["COSTS_UNKNOWN"]);
  assert.equal(J({ costs: {} }).reasons[0], "BUY_PRICE_MISSING");
});

// ───────── 10〜14 売れ行き ─────────
const BASE = { salesBaseline: 3 };
test("10 価格・利益合格で履歴30日→hold。「30日分・あと60日必要」と出る", () => {
  const r = J({ rankRows: rows(30) });
  assert.equal(r.verdict, "hold"); assert.deepEqual(r.holdReasons, ["HISTORY_SHORT"]);
  assert.equal(r.signal.status, "INSUFFICIENT_HISTORY"); assert.equal(r.signal.daysShort, 60);
  const t = formatBookResultJa(r);
  assert.match(t, /30日分/); assert.match(t, /あと60日/);
  assert.equal(J({ rankRows: [] }).verdict, "hold");
});

test("11 履歴90日あっても基準null→hold(BASELINE_UNSET)。順位の分布は出る", () => {
  const r = J();
  assert.equal(r.verdict, "hold"); assert.deepEqual(r.holdReasons, ["BASELINE_UNSET"]);
  assert.equal(r.signal.status, "BASELINE_UNSET");
  assert.ok(r.signal.medianRank > 0 && r.signal.minRank === 900 && r.signal.maxRank === 1000);
  assert.match(formatBookResultJa(r), /中央値/);
});

test("12 最新観測が8日前→hold(STALE)", () => {
  const r = J({ rankRows: rows(95, { end: NOW - 8 * DAY }), overrides: BASE });
  assert.equal(r.verdict, "hold"); assert.deepEqual(r.holdReasons, ["HISTORY_STALE"]);
  assert.equal(r.signal.status, "STALE");
  assert.equal(J({ rankRows: rows(95, { end: NOW - 6 * DAY }), overrides: BASE }).verdict, "buy"); // 6日前は新しい扱い
});

test("13 基準を上書きで与えたときだけbuy。既定設定ではbuyにならない", () => {
  assert.notEqual(J().verdict, "buy");
  assert.equal(J({ overrides: { salesBaseline: 3 } }).verdict, "buy");
  assert.equal(BOOK_JUDGE_CONFIG.salesBaseline.value.value, null); // 既定は書き換わらない
});

test("14 基準を与えて下回る→skip(SALES_BELOW_BASELINE)", () => {
  const flat = rows(90, { rank: () => 1000 }); // 順位が良くなった回数 0
  const r = J({ rankRows: flat, overrides: { salesBaseline: 1 } });
  assert.equal(r.verdict, "skip"); assert.deepEqual(r.failures, ["SALES_BELOW_BASELINE"]);
});

// ───────── 15 履歴の読み方 ─────────
test("15 履歴: カテゴリ混在は直近のみ／null除外／UTC解釈／10%以上良くなる点だけ数える", () => {
  const cfg = BOOK_JUDGE_CONFIG;
  const mixed = [
    { observed_at: "2026-12-01 00:00:00", sales_rank: 5, rank_category: "別カテゴリ" },
    { observed_at: "2026-12-10 00:00:00", sales_rank: 1000, rank_category: "本" },
    { observed_at: "2026-12-11 00:00:00", sales_rank: null, rank_category: "本" },
    { observed_at: "2026-12-12 00:00:00", sales_rank: 900, rank_category: "本" },  // -10% → 数える
    { observed_at: "2026-12-13 00:00:00", sales_rank: 850, rank_category: "本" },  // -5.5% → 数えない
    { observed_at: "2026-12-14 00:00:00", sales_rank: 900, rank_category: "本" },  // 悪化
    { observed_at: "2026-12-15 00:00:00", sales_rank: 700, rank_category: "本" },  // -22% → 数える
  ];
  // 数えるのは 1000→900（NULL行を飛ばして連続）と 900→700
  const s = computeRankSignal(mixed, cfg, Date.parse("2026-12-16T00:00:00Z"));
  assert.equal(s.category, "本"); assert.equal(s.sampleCount, 5);
  assert.equal(s.rankDrops, 2); assert.equal(s.coverageDays, 5);
  assert.equal(s.minRank, 700); assert.equal(s.maxRank, 1000); assert.equal(s.latestRank, 700);
  assert.ok(Math.abs(s.rankDropsPer30d - 12) < 1e-9);
  assert.ok(Math.abs(s.latestObservedAgeDays - 1) < 1e-9); // UTCとして解釈（ローカル時刻ならずれる）
  // 1日未満は per30d が null
  const short = computeRankSignal([{ observed_at: "2026-12-15 00:00:00", sales_rank: 10, rank_category: "本" }, { observed_at: "2026-12-15 06:00:00", sales_rank: 5, rank_category: "本" }], cfg, NOW);
  assert.equal(short.rankDropsPer30d, null);
  assert.equal(computeRankSignal([], cfg, NOW).status, "INSUFFICIENT_HISTORY");
});

// ───────── 16 断定文言 ─────────
test("16 4値すべての日本語出力に「◯冊売れた」系の断定が無い", () => {
  const outs = [
    J({ overrides: { salesBaseline: 3 } }),                       // buy
    J({ usedOffers: used(999) }),                                  // skip
    J(),                                                           // hold
    J({ isbn: "123" }),                                            // unknown
    J({ fees: null }),
  ].map((r) => formatBookResultJa(r, { debug: true }));
  assert.deepEqual(["buy", "skip", "hold", "unknown"], [J({ overrides: { salesBaseline: 3 } }), J({ usedOffers: used(999) }), J(), J({ isbn: "123" })].map((r) => r.verdict));
  for (const t of outs) {
    assert.doesNotMatch(t, /冊.{0,12}売れ|売れ.{0,12}冊|\d+\s*冊/);
    assert.doesNotMatch(t, /ヶ月で|か月で|ヵ月で|3ヶ月/);
  }
  assert.match(outs[2], /売れた可能性の目安/);
  // 理由コードは debug のときだけ
  assert.doesNotMatch(formatBookResultJa(J({ usedOffers: used(999) })), /PRICE_BELOW_MIN/);
  assert.match(outs[1], /PRICE_BELOW_MIN/);
  // 解釈の明記
  assert.match(formatBookResultJa(J()), /この解釈|本人の条件の解釈/);
});

// ───────── 17 設定 ─────────
test("17 全設定が value/source/checkedAt/confirmed を持つ。未確認項目は confirmed:false", () => {
  for (const [k, e] of Object.entries(BOOK_JUDGE_CONFIG)) {
    if (k === "profitThresholds") continue;
    for (const f of ["value", "source", "checkedAt", "confirmed"]) assert.ok(f in e, `${k}.${f}`);
    assert.ok(Object.isFrozen(e), k);
  }
  for (const k of ["primeSubConditions", "primeRule", "requiredHistoryDays", "historyWindowDays", "salesBaseline", "dropMinRatio", "maxStaleDays"]) assert.equal(BOOK_JUDGE_CONFIG[k].confirmed, false, k);
  assert.equal(BOOK_JUDGE_CONFIG.minPrimePrice.confirmed, true);
  // 結果の assumptions に未確認項目と実際に使った値が載る
  const a = J({ overrides: { salesBaseline: 3 } }).assumptions;
  const sb = a.find((x) => x.key === "salesBaseline");
  assert.equal(sb.confirmed, false); assert.equal(sb.usedValue.value, 3); assert.equal(sb.overridden, true);
  assert.ok(a.find((x) => x.key === "primeSubConditions"));
  assert.equal(a.find((x) => x.key === "sellPriceBasis").usedValue, "prime_mint_lowest");
  // 推測のURLを入れていない（出典は公式API定義のURLか null）
  for (const e of Object.values(BOOK_JUDGE_CONFIG)) if (e && e.source) assert.match(e.source, /^https:\/\/github\.com\/amzn\/selling-partner-api-models\//);
});

// ───────── 18 しきい値 ─────────
test("18 しきい値が PROFIT_CONFIG と同じ参照で、別の数字が置かれていない", () => {
  assert.equal(BOOK_JUDGE_CONFIG.profitThresholds, PROFIT_CONFIG);
  for (const f of ["book-judge.mjs", "book-judge-run.mjs", "book-judge-format.mjs", "book-offers.mjs", "book-rank-signal.mjs", "book-spapi-client.mjs"]) {
    const src = readFileSync(resolve(ROOT, "lib", f), "utf8").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(src, /\b1500\b|\b0\.10\b|\b15\b\s*[;,)]/, f);
  }
  // 境目: 利益額ちょうど minProfitAmount は合格
  const r = J({ costs: { ...costs, buyPrice: 4000 - 400 - 300 - 100 - 30 - 50 - PROFIT_CONFIG.minProfitAmount } });
  assert.equal(r.profit.grossProfit, PROFIT_CONFIG.minProfitAmount);
  assert.ok(!r.failures.includes("PROFIT_BELOW_MIN"));
});

// ───────── 19 クライアント ─────────
const ENV = { SP_CLIENT_ID: "test-id", SP_CLIENT_SECRET: "dummy-secret-xyz", SP_REFRESH_TOKEN: "dummy-refresh-abc" };
function fakeClock() { const c = { t: 1000, sleeps: [], now: () => c.t, sleep: async (ms) => { c.sleeps.push(ms); c.t += ms; } }; return c; }

test("19 クライアント: URLに ItemCondition=Used と MarketplaceId／429を再試行／404はnull", async () => {
  const urls = []; let n = 0;
  const clock = fakeClock();
  const cl = createBookSpapiClient({ env: ENV, clock, getToken: async () => "tok", fetchImpl: async (u) => { urls.push(u); n++; return n <= 2 ? { ok: false, status: 429 } : { ok: true, status: 200, json: async () => usedJson([offer()]) }; } });
  const j = await cl.getItemOffers("4003310713", "Used");
  assert.ok(j.payload);
  assert.match(urls[0], /\/products\/pricing\/v0\/items\/4003310713\/offers\?/);
  assert.match(urls[0], /ItemCondition=Used/); assert.match(urls[0], /MarketplaceId=A1VC38T7YXB528/);
  assert.equal(urls.length, 3);
  assert.ok(clock.sleeps.includes(5000) && clock.sleeps.includes(10000));
  // 404
  const cl404 = createBookSpapiClient({ env: ENV, clock: fakeClock(), getToken: async () => "tok", fetchImpl: async () => ({ ok: false, status: 404 }) });
  assert.equal(await cl404.getItemOffers("X", "New"), null);
  // 429 が続けば一時失敗（3回待つ）
  const clk = fakeClock();
  const clAll = createBookSpapiClient({ env: ENV, clock: clk, getToken: async () => "tok", fetchImpl: async () => ({ ok: false, status: 429 }) });
  await assert.rejects(clAll.getItemOffers("X", "Used"), (e) => e.code === "SPAPI_RATE_LIMITED");
  assert.deepEqual(clk.sleeps.filter((x) => [5000, 10000, 20000].includes(x)), [5000, 10000, 20000]);
  // 間隔制御: 2回目の価格呼び出しの前に2200ms空ける
  const clk2 = fakeClock();
  const cl2 = createBookSpapiClient({ env: ENV, clock: clk2, getToken: async () => "tok", fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }) });
  await cl2.getItemOffers("A", "Used"); await cl2.getItemOffers("A", "New");
  assert.ok(clk2.sleeps.includes(2200));
  // 鍵の値がエラー文に出ない
  const clLeak = createBookSpapiClient({ env: ENV, clock: fakeClock(), getToken: async () => { throw new Error(`bad ${ENV.SP_CLIENT_SECRET} and ${ENV.SP_REFRESH_TOKEN}`); }, fetchImpl: async () => ({}) });
  await assert.rejects(clLeak.getItemOffers("A", "Used"), (e) => !e.message.includes(ENV.SP_CLIENT_SECRET) && !e.message.includes(ENV.SP_REFRESH_TOKEN));
  // 鍵なし
  const clNone = createBookSpapiClient({ env: {}, clock: fakeClock() });
  assert.equal(clNone.isConfigured(), false);
  await assert.rejects(clNone.getItemOffers("A", "Used"), (e) => e.code === "SPAPI_NOT_CONFIGURED");
  assert.equal(fetchCalls, 0);
});

test("19b --save-raw: 生の応答をJSONで保存できる", async () => {
  const dir = mkdtempSync(join(tmpdir(), "book-raw-"));
  try {
    const cl = createBookSpapiClient({ env: ENV, clock: fakeClock(), getToken: async () => "tok", saveRawDir: dir, fetchImpl: async () => ({ ok: true, status: 200, json: async () => usedJson([offer()]) }) });
    await cl.getItemOffers("4003310713", "Used");
    const files = readdirSync(dir);
    assert.equal(files.length, 1); assert.match(files[0], /offers-Used-4003310713/);
    assert.ok(JSON.parse(readFileSync(join(dir, files[0]), "utf8")).payload);
    assert.doesNotMatch(readFileSync(join(dir, files[0]), "utf8"), /test-secret|test-refresh/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ───────── 20 import の副作用 ─────────
test("20 新規モジュールをimportしてもDB・通信が起きない", () => {
  const dir = mkdtempSync(join(tmpdir(), "book-import-"));
  try {
    const code = `
      let f = 0; globalThis.fetch = async () => { f++; throw new Error("fetch"); };
      for (const m of ["book-judge-config","book-offers","book-rank-signal","book-judge","book-judge-format","book-spapi-client","book-judge-run"]) await import(${JSON.stringify(ROOT)} + "/lib/" + m + ".mjs");
      console.log("fetch=" + f);`;
    const env = { ...process.env, DATA_DIR: dir };
    delete env.TURSO_DATABASE_URL; delete env.VERCEL;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding: "utf8", cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /fetch=0/);
    assert.deepEqual(readdirSync(dir), []); // DBファイルが作られていない
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ───────── 21 金額入力 ─────────
test("21 金額入力: NaN・負数・文字列は cost-invalid になり、利益null・buyにならない", () => {
  for (const [k, bad] of [["buyPrice", NaN], ["buyPrice", -1], ["buyPrice", "500"], ["supplierShipping", "0"], ["inboundShipping", -5], ["packingCost", Infinity], ["allowanceCost", NaN]]) {
    const r = J({ costs: { ...costs, [k]: bad }, overrides: { salesBaseline: 3 } });
    assert.notEqual(r.verdict, "buy", `${k}=${bad}`);
    assert.equal(r.verdict, "unknown", `${k}=${String(bad)}`);
    assert.ok(r.invalidCosts.includes(`cost-invalid-${k}`));
    assert.equal(r.profit, null);
  }
  assert.match(formatBookResultJa(J({ costs: { ...costs, buyPrice: NaN } }), { debug: true }), /cost-invalid-buyPrice/);
  // 正常値は通る（0も有効）
  assert.equal(J({ costs: { ...costs, supplierShipping: 0 }, overrides: { salesBaseline: 3 } }).verdict, "buy");
});

test("22 analyzeBook 通し: 固定応答でbuy／履歴の書き込みは record のときだけ", async () => {
  const rec = [];
  const deps = { recordRankHistory: async (a, v) => { rec.push([a, v]); return true; } };
  const c = fakeClient();
  const r = await run(c, { salesBaseline: 3 }, deps);
  assert.equal(r.verdict, "buy"); assert.equal(rec.length, 0);
  const r2 = await run(c, { salesBaseline: 3, record: true }, deps);
  assert.equal(r2.verdict, "buy"); assert.equal(rec.length, 1); assert.equal(rec[0][1].salesRank, 123);
  // 出品情報の取得失敗
  const r3 = await run(fakeClient({ getItemOffers: async () => { throw new Error("boom"); } }));
  assert.deepEqual(r3.reasons, ["OFFERS_FETCH_FAILED"]);
  // 手数料が取れない
  const r4 = await run(c, {}, { getConfirmedFees: async () => null });
  assert.ok(r4.reasons.includes("FEES_UNKNOWN"));
  assert.equal(fetchCalls, 0);
});

test("23 CLI: 鍵なしで unknown（終了コード2）／引数誤りは64／通信しない", () => {
  const env = { ...process.env }; for (const k of Object.keys(env)) if (k.startsWith("SP_")) delete env[k];
  const r = spawnSync(process.execPath, [resolve(ROOT, "scripts/book-judge.mjs"), "--isbn", ISBN, "--buy", "500"], { env, encoding: "utf8" });
  assert.equal(r.status, 2, r.stderr + r.stdout);
  assert.match(r.stdout, /判定できません/); assert.doesNotMatch(r.stdout, /SPAPI_NOT_CONFIGURED/);
  const d = spawnSync(process.execPath, [resolve(ROOT, "scripts/book-judge.mjs"), "--isbn", ISBN, "--buy", "500", "--debug"], { env, encoding: "utf8" });
  assert.match(d.stdout, /SPAPI_NOT_CONFIGURED/);
  assert.equal(spawnSync(process.execPath, [resolve(ROOT, "scripts/book-judge.mjs"), "--bogus", "1"], { env, encoding: "utf8" }).status, 64);
  assert.equal(spawnSync(process.execPath, [resolve(ROOT, "scripts/book-judge.mjs"), "--buy", "1"], { env, encoding: "utf8" }).status, 64);
});

// ───────── 差し戻し1回目の修正 ─────────
test("24 履歴DBの読み取り失敗は unknown(HISTORY_LOAD_FAILED)。履歴0行(hold)とは別", async () => {
  const r = await run(fakeClient(), { salesBaseline: 3 }, { loadRankRows: async () => { throw new Error("DB down"); } });
  assert.equal(r.verdict, "unknown"); assert.deepEqual(r.reasons, ["HISTORY_LOAD_FAILED"]);
  assert.match(formatBookResultJa(r), /履歴の読み取りに失敗/);
  const zero = await run(fakeClient(), { salesBaseline: 3 }, { loadRankRows: async () => [] });
  assert.equal(zero.verdict, "hold"); assert.deepEqual(zero.holdReasons, ["HISTORY_SHORT"]);
  // 手数料の失敗も unknown
  const f = await run(fakeClient(), { salesBaseline: 3 }, { getConfirmedFees: async () => { throw new Error("x"); } });
  assert.ok(f.reasons.includes("FEES_UNKNOWN"));
});

test("25 順位基準の境目: ちょうど基準値は合格(>=)、わずかに上は不合格", () => {
  const r = rows(90); // 90日で45回 → 30日あたり15回ちょうど
  assert.equal(computeRankSignal(r, BOOK_JUDGE_CONFIG, NOW).rankDropsPer30d, 15);
  assert.equal(J({ rankRows: r, overrides: { salesBaseline: 15 } }).verdict, "buy");
  const over = J({ rankRows: r, overrides: { salesBaseline: 15.001 } });
  assert.equal(over.verdict, "skip"); assert.deepEqual(over.failures, ["SALES_BELOW_BASELINE"]);
});

test("26 不正な設定の上書きは unknown(CONFIG_INVALID)。基準より緩くならない", async () => {
  const flat = rows(90, { rank: () => 1000 });
  const bad = [{ salesBaseline: 0 }, { salesBaseline: -1 }, { salesBaseline: NaN }, { salesBaseline: "3" }, { requiredHistoryDays: 0 }, { dropMinRatio: 0 }, { dropMinRatio: -1 }, { dropMinRatio: 1.5 }, { maxStaleDays: -1 }, { minPrimePrice: 999 }, { primeSubConditions: [] }, { primeSubConditions: "Mint" }];
  for (const o of bad) {
    const r = J({ rankRows: flat, overrides: { salesBaseline: 3, ...o } });
    assert.equal(r.verdict, "unknown", JSON.stringify(o)); assert.deepEqual(r.reasons, ["CONFIG_INVALID"]);
  }
  // analyzeBook は不正な設定のとき通信しない
  let calls = 0;
  const cl = fakeClient({ lookupAsinByIsbn: async () => { calls++; return { status: "not_found" }; } });
  const r = await run(cl, { salesBaseline: 0 });
  assert.deepEqual(r.reasons, ["CONFIG_INVALID"]); assert.equal(calls, 0);
  // 既定値と正しい上書きは通る
  assert.equal(J({ overrides: { salesBaseline: 3, requiredHistoryDays: 30, dropMinRatio: 0.05, maxStaleDays: 0, minPrimePrice: 1200 } }).verdict, "buy");
});

test("27 CLI: --sales-baseline の空文字・空白・0x・指数表記は基準0にならず CONFIG_INVALID", () => {
  const env = { ...process.env }; for (const k of Object.keys(env)) if (k.startsWith("SP_")) delete env[k];
  for (const v of ["", " ", "0x10", "1e3", "abc"]) {
    const r = spawnSync(process.execPath, [resolve(ROOT, "scripts/book-judge.mjs"), "--isbn", ISBN, "--buy", "500", "--sales-baseline", v, "--debug"], { env, encoding: "utf8" });
    assert.equal(r.status, 2, JSON.stringify(v)); assert.match(r.stdout, /CONFIG_INVALID/, JSON.stringify(v));
  }
  const ok = spawnSync(process.execPath, [resolve(ROOT, "scripts/book-judge.mjs"), "--isbn", ISBN, "--buy", "500", "--sales-baseline", "3", "--debug"], { env, encoding: "utf8" });
  assert.match(ok.stdout, /SPAPI_NOT_CONFIGURED/);
  const hex = spawnSync(process.execPath, [resolve(ROOT, "scripts/book-judge.mjs"), "--isbn", ISBN, "--buy", "0x10", "--debug"], { env, encoding: "utf8" });
  assert.match(hex.stdout, /cost-invalid-buyPrice/); // 不正な仕入れ値は通信の前に止まる
});

test("28 読めない出品は黙って捨てず unknown(OFFERS_PARTIALLY_UNREADABLE)。「0件」とも区別する", () => {
  const cheapBroken = offer({ ListingPrice: { CurrencyCode: "JPY", Amount: "1000" } });
  const p = parseItemOffers(usedJson([cheapBroken, offer()]));
  assert.equal(p.skipped, 1);
  const r = J({ usedOffers: p });
  assert.equal(r.verdict, "unknown"); assert.deepEqual(r.reasons, ["OFFERS_PARTIALLY_UNREADABLE"]); assert.equal(r.salePrice, null);
  // 送料が壊れている出品も数える
  assert.equal(parseItemOffers(usedJson([offer({ Shipping: { Amount: "0" } })])).skipped, 1);
  // 全部壊れた応答は NO_PRIME_MINT_OFFER（本当に0件）にならない
  const all = J({ usedOffers: parseItemOffers(usedJson([cheapBroken, offer({ ListingPrice: null })])) });
  assert.deepEqual(all.reasons, ["OFFERS_PARTIALLY_UNREADABLE"]);
  // 本当に0件（Offers が空配列）は NO_PRIME_MINT_OFFER
  assert.deepEqual(J({ usedOffers: parseItemOffers(usedJson([])) }).reasons, ["NO_PRIME_MINT_OFFER"]);
  // 新品側が読めなくても、参考値のみなら判定は止めず注意を出す
  const nb = parseItemOffers({ payload: { Identifier: { ItemCondition: "New" }, Offers: [offer({ ListingPrice: "x" })] } });
  const w = J({ newOffers: nb });
  assert.equal(w.verdict, "hold"); assert.equal(w.warnings.length, 1);
  assert.match(formatBookResultJa(w), /注意/);
});

test("29 金額が不正・未指定なら通信が0回（鍵ありの fake client でも）", async () => {
  for (const c of [{ ...costs, buyPrice: NaN }, { ...costs, packingCost: -1 }, { ...costs, inboundShipping: "100" }, { supplierShipping: 0 }]) {
    let calls = 0;
    const cl = fakeClient({ lookupAsinByIsbn: async () => { calls++; return {}; }, getItemOffers: async () => { calls++; return {}; } });
    let other = 0;
    const r = await analyzeBook(ISBN, { ...c, now: NOW }, { client: cl, getConfirmedFees: async () => { other++; return fees; }, loadRankRows: async () => { other++; return []; } });
    assert.equal(r.verdict, "unknown", JSON.stringify(c));
    assert.equal(calls, 0); assert.equal(other, 0);
    assert.ok(r.reasons[0] === "BUY_PRICE_MISSING" || (r.reasons[0] === "COSTS_UNKNOWN" && r.invalidCosts.length === 1));
  }
});

test("30 primeSubConditions を既定から変えたら warnings に出る（既定出力にも出る）", () => {
  const def = J({ overrides: { salesBaseline: 3 } });
  assert.deepEqual(def.warnings, []);
  const r = J({ overrides: { salesBaseline: 3, primeSubConditions: ["like_new", "Acceptable"] } });
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /中古の状態の条件を既定から変更しています（指定: like_new、Acceptable）。ほぼ新品より状態の悪いものを含む可能性があります/);
  assert.match(formatBookResultJa(r), /既定から変更しています/); // --debug なし
  assert.doesNotMatch(formatBookResultJa(def), /既定から変更/);
});

// ───────── 候補が複数のときの絞り込み／中古SubConditionの実値（2026-12-23 実機確認の反映） ─────────
const catalogWith = (a, b) => ({ items: [a, b] });
const realBook = (extra = {}) => ({ asin: "4478025819", summaries: [{ itemName: "本物の本" }], salesRanks: [{ marketplaceId: "A1VC38T7YXB528", classificationRanks: [], displayGroupRanks: [{ websiteDisplayGroup: "book_display_on_website", title: "本", rank: 129 }], ...extra }] });
const junkBook = () => ({ asin: "B094VHFW2W", summaries: [{ itemName: "なし" }], salesRanks: [{ marketplaceId: "A1VC38T7YXB528", classificationRanks: [], displayGroupRanks: [] }] });
const lookupWith = async (json) => {
  const cl = createBookSpapiClient({ env: ENV, getToken: async () => "tok", fetchImpl: async () => ({ ok: true, status: 200, json: async () => json }), clock: fakeClock() });
  return cl.lookupAsinByIsbn("9784478025819");
};

test("31 2候補で displayGroupRanks に rank>0 があるのは1つだけ→found（本物側）。candidates は2つとも残る", async () => {
  const r = await lookupWith(catalogWith(junkBook(), realBook()));
  assert.equal(r.status, "found");
  assert.equal(r.asin, "4478025819");
  assert.deepEqual(r.candidates, ["B094VHFW2W", "4478025819"]);
  assert.equal(r.salesRank, 129);
});

test("32 2候補で classificationRanks に rank>0 があるのは1つだけ→found（displayGroupRanks が空でも拾う）", async () => {
  const real = { asin: "4478025819", summaries: [{ itemName: "本物の本" }], salesRanks: [{ classificationRanks: [{ classificationId: "x", title: "本", rank: 55 }], displayGroupRanks: [] }] };
  const r = await lookupWith(catalogWith(real, junkBook()));
  assert.equal(r.status, "found");
  assert.equal(r.asin, "4478025819");
  assert.deepEqual(r.candidates, ["4478025819", "B094VHFW2W"]);
  assert.equal(r.salesRank, 55);
});

test("33 2候補とも rank>0 を持つ→ambiguous（推測で選ばない）", async () => {
  const other = { ...realBook(), asin: "B0OTHERBOOK" };
  const r = await lookupWith(catalogWith(realBook(), other));
  assert.equal(r.status, "ambiguous");
  assert.equal(r.asin, null);
  assert.deepEqual(r.candidates, ["4478025819", "B0OTHERBOOK"]);
});

test("34 2候補とも rank を持たない→ambiguous（既存 catalog-ambiguous.json）", async () => {
  const r = await lookupWith(fx("catalog-ambiguous.json"));
  assert.equal(r.status, "ambiguous");
  assert.equal(r.asin, null);
  assert.equal(r.candidates.length, 2);
});

test("35 単独候補はランキングが無くても found のまま", async () => {
  const r = await lookupWith({ items: [junkBook()] });
  assert.equal(r.status, "found");
  assert.equal(r.asin, "B094VHFW2W");
  assert.equal(r.salesRank, null);
});

test("36 primeSubConditions の既定は like_new・confirmed は false のまま（画面表記との対応は未確認）", () => {
  assert.deepEqual([...BOOK_JUDGE_CONFIG.primeSubConditions.value], ["like_new"]);
  assert.equal(BOOK_JUDGE_CONFIG.primeSubConditions.confirmed, false);
  assert.match(BOOK_JUDGE_CONFIG.primeSubConditions.note, /2026-12-23/);
  assert.match(BOOK_JUDGE_CONFIG.primeSubConditions.note, /4003310713/);
});

test("37 不正な順位（0 / null / 文字列 / salesRanks なし）の候補は除かれ、正の順位を持つ側が found になる", async () => {
  const bads = [
    { asin: "B0BADZERO", salesRanks: [{ classificationRanks: [{ rank: 0 }], displayGroupRanks: [{ rank: 0 }] }] },
    { asin: "B0BADNULL", salesRanks: [{ classificationRanks: [{ rank: null }], displayGroupRanks: [{ rank: null }] }] },
    { asin: "B0BADSTR", salesRanks: [{ classificationRanks: [{ rank: "129" }], displayGroupRanks: [{ rank: "129" }] }] },
    { asin: "B0NORANKS" },
  ];
  for (const bad of bads) {
    const r = await lookupWith(catalogWith(bad, realBook()));
    assert.equal(r.status, "found", bad.asin);
    assert.equal(r.asin, "4478025819", bad.asin);
    assert.deepEqual(r.candidates, [bad.asin, "4478025819"], bad.asin);
  }
});

test("38 実応答の acceptable / good / very_good は既定（like_new）で除外され pickLowestPrimeMint は null", () => {
  const p = parseItemOffers(usedJson(["acceptable", "good", "very_good"].map((c) => offer({ SubCondition: c }))));
  assert.equal(p.ok, true);
  assert.equal(pickLowestPrimeMint(p, BOOK_JUDGE_CONFIG), null);
});
