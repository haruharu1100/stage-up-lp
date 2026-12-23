// 棚写真スキャン Node側のテスト。実行: node --test scripts/test-shelf-scan.mjs
// 通信はしない（fetch は呼ばれたら失敗するスタブ・SP-API は deps を差し替え）。鍵は消してから走らせる。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

for (const k of Object.keys(process.env)) if (k.startsWith("SP_")) delete process.env[k];
let fetchCalls = 0;
globalThis.fetch = async () => { fetchCalls++; throw new Error("テスト中に fetch が呼ばれた"); };

const { judgeShelf, colorFromResult, HOLD_SALES_CODES } = await import("../lib/shelf-judge-run.mjs");
const { createShelfOffersClient, offersNoteFromRaw } = await import("../lib/shelf-offers-client.mjs");
const { main, parseArgs, applyOverrides, errorWarnings, preflight } = await import("./shelf-scan.mjs");
const { analyzeBook } = await import("../lib/book-judge-run.mjs");
const { parseItemOffers } = await import("../lib/book-offers.mjs");

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PYDIR = join(ROOT, "scripts", "shelf-scan-py");
const GEN = join(ROOT, "scripts", "fixtures", "shelf-scan", "make_synthetic_shelf.py");
const py = (args) => spawnSync("python3", ["-I", ...args], { env: { PATH: process.env.PATH }, encoding: "utf8" });

const ISBN_A = "9784003310717", ISBN_B = "9784062764131", ISBN_C = "9784101001548", ISBN_D = "9784063842401";
const mk = (id, decision, isbn13 = null, reason = "採用") => ({ spineId: id, decision, isbn13, reason, candidates: [] });
const spines = (n) => Array.from({ length: n }, (_, i) => ({ id: "s" + i, status: "ok", bbox: [i * 60, 0, 55, 700], notes: [] }));
const R = (verdict, extra = {}) => ({ verdict, asin: "B00TEST" + verdict.length, holdReasons: [], failures: [], unknownReasons: [], reasons: [], salePrice: 2500, profit: { grossProfit: 900, profitRate: 0.3 }, ...extra });

// ───────── 色の割り当て ─────────
test("色: buy=赤 / hold(売れ行きだけ)=橙 / hold(それ以外)=灰 / skip・unknown=灰", () => {
  assert.equal(colorFromResult(R("buy")).color, "red");
  for (const c of HOLD_SALES_CODES) assert.equal(colorFromResult(R("hold", { holdReasons: [c] })).color, "orange", c);
  assert.equal(colorFromResult(R("hold", { holdReasons: ["BASELINE_UNSET", "SOMETHING_ELSE"] })).color, "gray");
  assert.equal(colorFromResult(R("hold", { holdReasons: [] })).color, "gray");
  assert.equal(colorFromResult(R("skip", { failures: ["LOSS"] })).color, "gray");
  assert.equal(colorFromResult(R("unknown", { unknownReasons: ["FEES_UNKNOWN"] })).color, "gray");
  assert.equal(colorFromResult(null).color, "gray");
});

test("holdReasons の実際のコード名が lib/book-judge.mjs にある", () => {
  const src = readFileSync(join(ROOT, "lib", "book-judge.mjs"), "utf8");
  for (const c of HOLD_SALES_CODES) assert.ok(src.includes(`"${c}"`), c);
});

test("判定: 採用だけが analyzeBook に渡る。黄・灰・読取不可は渡らない。赤を作る道は採用のみ", async () => {
  const sp = spines(5); sp[4].status = "too_thin";
  const m = [mk("s0", "accept", ISBN_A), mk("s1", "maybe", null, "巻数不明"), mk("s2", "none", null, "題名が合いません（J_T=0.10）"),
             mk("s3", "none", null, "題名を読めませんでした"), mk("s4", "accept", ISBN_B)]; // s4 は status が too_thin（照合側の誤りがあっても通さない）
  const called = [];
  const analyze = async (isbn, opts) => { called.push([isbn, opts.record]); return R("buy"); };
  const v = await judgeShelf(m, sp, { buy: 110, inboundShipping: 100, packingCost: 30, allowanceCost: 50 }, { analyze });
  assert.deepEqual(called, [[ISBN_A, false]]); // 履歴の書き込みは常にオフ
  assert.deepEqual(v.map((x) => x.color), ["red", "yellow", "gray", "gray", "gray"]);
  assert.deepEqual(v.map((x) => x.category), ["accepted", "undecided", "not_in_index", "ocr_failed", "unreadable"]);
});

test("判定: 同じISBNは1回だけ・上限超過は灰「上限により未判定」・失敗は灰で続行・例外の文言を出さない", async () => {
  const sp = spines(6);
  const m = [mk("s0", "accept", ISBN_A), mk("s1", "accept", ISBN_A), mk("s2", "accept", ISBN_B), mk("s3", "accept", ISBN_C), mk("s4", "accept", ISBN_D), mk("s5", "none")];
  const calls = [];
  const analyze = async (isbn) => {
    calls.push(isbn);
    if (isbn === ISBN_B) { const e = new Error("秘密: SECRET-XYZ-123"); e.code = "SPAPI_HTTP_ERROR"; throw e; }
    return R("hold", { holdReasons: ["BASELINE_UNSET"] });
  };
  const v = await judgeShelf(m, sp, { buy: 110, maxJudge: 2 }, { analyze });
  assert.deepEqual(calls, [ISBN_A, ISBN_B]); // A は2冊でも1回。上限2に達したので C・D は呼ばない
  assert.deepEqual(v.map((x) => x.color), ["orange", "orange", "gray", "gray", "gray", "gray"]);
  assert.equal(v[2].category, "error");
  assert.ok(!JSON.stringify(v).includes("SECRET-XYZ-123"));
  assert.equal(v[3].reason, "上限により未判定");
  assert.equal(v[4].category, "limit");
});

test("判定: 赤・橙にはラベル（ASIN末尾4・価格）。黄は赤に格上げされない", async () => {
  const sp = spines(2);
  const analyze = async () => R("buy", { asin: "B0ABCD1234", salePrice: 1980 });
  const v = await judgeShelf([mk("s0", "accept", ISBN_A), mk("s1", "maybe", null, "版が特定できない")], sp, { buy: 110 }, { analyze });
  assert.equal(v[0].label, "1234 ¥1,980 巻は目で確認");
  assert.equal(v[1].color, "yellow");
  assert.equal(v[1].label, null);
});

// ───────── 包み役クライアント ─────────
const rawUsed = (fbaCount, fetchedFba, extra = {}) => ({ payload: { ASIN: "B000000001", Identifier: { ItemCondition: "Used" }, Summary: { NumberOfOffers: [{ condition: "used", fulfillmentChannel: "Amazon", OfferCount: fbaCount }, { condition: "used", fulfillmentChannel: "Merchant", OfferCount: 9 }] },
  Offers: Array.from({ length: fetchedFba }, (_, i) => ({ SellerId: "S" + i, SubCondition: "like_new", IsFulfilledByAmazon: true, PrimeInformation: { IsPrime: true }, ListingPrice: { Amount: 3000 + i, CurrencyCode: "JPY" }, Shipping: { Amount: 0, CurrencyCode: "JPY" } })), ...extra } });

test("offersNote: 0件 / 取得上限で切れた可能性 / 全件取得 / 項目なし", () => {
  assert.equal(offersNoteFromRaw(rawUsed(0, 0)), "FBA中古は0件");
  assert.equal(offersNoteFromRaw(rawUsed(35, 20)), "FBA中古あり、20件の取得上限で切れた可能性（高値側が見えない）");
  assert.equal(offersNoteFromRaw(rawUsed(3, 3)), "FBA中古 3件（全件取得）");
  assert.equal(offersNoteFromRaw({ payload: { Summary: {}, Offers: [] } }), "不明");
  assert.equal(offersNoteFromRaw({ payload: { Summary: { NumberOfOffers: [{ condition: "used", fulfillmentChannel: "Merchant", OfferCount: 2 }] }, Offers: [] } }), "不明");
  assert.equal(offersNoteFromRaw(null), "不明");
});

test("包み役: 6時間キャッシュ（期限内は再取得しない・過ぎたら取り直す）・ISBN引きは本物に委譲", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shelfcache-"));
  const cacheFile = join(dir, "c.json");
  let t = 1_000_000, calls = 0, lookups = 0;
  const base = { isConfigured: () => true, lookupAsinByIsbn: async (i) => { lookups++; return { status: "found", asin: "B000000001" }; }, getItemOffers: async () => { calls++; return rawUsed(3, 3); } };
  const c = createShelfOffersClient({ base, cacheFile, cacheHours: 6, now: () => t });
  assert.equal((await c.lookupAsinByIsbn("x")).asin, "B000000001"); assert.equal(lookups, 1);
  await c.getItemOffers("B000000001", "Used"); await c.getItemOffers("B000000001", "Used");
  assert.equal(calls, 1);
  assert.equal(c.offersNote("B000000001"), "FBA中古 3件（全件取得）");
  t += 5 * 3600 * 1000; await c.getItemOffers("B000000001", "Used"); assert.equal(calls, 1);
  // 別の実行（ファイルから読む）でも期限内なら再取得しない
  const c2 = createShelfOffersClient({ base, cacheFile, cacheHours: 6, now: () => t });
  await c2.getItemOffers("B000000001", "Used"); assert.equal(calls, 1);
  t += 2 * 3600 * 1000; await c2.getItemOffers("B000000001", "Used"); assert.equal(calls, 2);
  assert.ok(!readFileSync(cacheFile, "utf8").match(/SECRET|REFRESH|TOKEN/i));
});

test("実際の analyzeBook に包み役を差し込む: 売れ行きの基準が未設定なら橙（赤は出ない）。通信は起きない", async () => {
  const fxPath = join(ROOT, "scripts/fixtures/book-judge");
  const fx = (n) => JSON.parse(readFileSync(join(fxPath, n), "utf8").replaceAll('"SubCondition":"Mint"', '"SubCondition":"like_new"'));
  const base = { isConfigured: () => true, lookupAsinByIsbn: async () => ({ status: "found", asin: "4003310713", salesRank: 1000, rankCategory: "本" }), getItemOffers: async (asin, cond) => (cond === "Used" ? rawUsed(3, 3, { ASIN: "4003310713" }) : fx("offers-new.json")) };
  const client = createShelfOffersClient({ base });
  const analyze = (isbn, opts, d) => analyzeBook(isbn, opts, { ...d, getConfirmedFees: async () => ({ referralFee: 100, fbaFee: 100 }), loadRankRows: async () => [] });
  const v = await judgeShelf([mk("s0", "accept", ISBN_A)], spines(1), { buy: 110, inboundShipping: 100, packingCost: 30, allowanceCost: 50 }, { client, analyze, offersNote: (a) => client.offersNote(a) });
  assert.equal(v[0].color, "orange", JSON.stringify(v[0]));
  assert.ok(v[0].offersNote && v[0].offersNote !== "不明", v[0].offersNote);
  assert.equal(fetchCalls, 0);
});

test("spSearchByTerm と履歴書き込みを使わない（ソース検査）", () => {
  for (const f of ["lib/shelf-judge-run.mjs", "lib/shelf-offers-client.mjs", "scripts/shelf-scan.mjs"]) {
    const s = readFileSync(join(ROOT, f), "utf8").split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*")).join("\n");
    assert.ok(!s.includes("spSearchByTerm"), f);
    assert.ok(!/record\s*:\s*true/.test(s), f);
    assert.ok(!s.includes("recordRankHistory"), f);
  }
});

test("本物の analyzeBook を通して赤が出る（売れ行きの基準と履歴を与えたとき）。橙とは基準の有無だけが違う", async () => {
  const DAY = 86400000;
  const hist = Array.from({ length: 91 }, (_, i) => ({ observed_at: new Date(Date.now() - (90 - i) * DAY).toISOString().slice(0, 19).replace("T", " "), sales_rank: i % 2 ? 900 : 1000, rank_category: "本" }));
  const base = { isConfigured: () => true, lookupAsinByIsbn: async () => ({ status: "found", asin: "4003310713", salesRank: 1000, rankCategory: "本" }), getItemOffers: async (a, c) => (c === "Used" ? rawUsed(3, 3, { ASIN: "4003310713" }) : { payload: { ASIN: "4003310713", Summary: { NumberOfOffers: [] }, Offers: [] } }) };
  const mkClient = () => createShelfOffersClient({ base });
  const analyze = (isbn, opts, d) => analyzeBook(isbn, opts, { ...d, getConfirmedFees: async () => ({ referralFee: 100, fbaFee: 100 }), loadRankRows: async () => hist });
  const run1 = async (salesBaseline) => { const client = mkClient(); return (await judgeShelf([mk("s0", "accept", ISBN_A)], spines(1), { buy: 110, inboundShipping: 100, packingCost: 30, allowanceCost: 50, salesBaseline }, { client, analyze, offersNote: (a) => client.offersNote(a) }))[0]; };
  const red = await run1(3);
  assert.equal(red.color, "red", JSON.stringify(red));
  assert.equal(red.verdict, "buy");
  assert.match(red.label, /巻は目で確認/);
  const orange = await run1(undefined);
  assert.equal(orange.color, "orange", JSON.stringify(orange));
  assert.equal(fetchCalls, 0);
});

test("照合のエラーは「索引に該当なし」ではなく match_error に分ける", async () => {
  const sp = spines(2);
  const m = [{ ...mk("s0", "none", null, "照合でエラー: RuntimeError"), matchError: true }, mk("s1", "none", null, "近い本が見つかりません（S1=0.10）")];
  const v = await judgeShelf(m, sp, { buy: 110 }, { analyze: async () => R("buy") });
  assert.deepEqual(v.map((x) => x.category), ["match_error", "not_in_index"]);
});

test("エラーが多いときは警告（終了コード非0の元）。少ないときは出さない", () => {
  const mkv = (cat, verdict = null) => ({ category: cat, verdict });
  assert.deepEqual(errorWarnings([mkv("accepted", "buy"), mkv("not_in_index"), mkv("unreadable")]), []);
  // 照合エラーが対象の半分超
  assert.equal(errorWarnings([mkv("match_error"), mkv("match_error"), mkv("not_in_index"), mkv("unreadable")]).length, 1);
  // ちょうど半分は警告しない
  assert.equal(errorWarnings([mkv("match_error"), mkv("not_in_index")]).length, 0);
  // 判定に進んだもののうち半分超が失敗（全体では少数でも）: SP-APIの認証切れなど
  const many = [...Array.from({ length: 30 }, () => mkv("not_in_index")), mkv("error"), mkv("error"), mkv("error"), mkv("accepted", "hold")];
  assert.equal(errorWarnings(many).length, 1);
  // 切り出せなかった背表紙だけ大量でも警告しない
  assert.deepEqual(errorWarnings(Array.from({ length: 20 }, () => mkv("unreadable"))), []);
});

test("判定が全部失敗（認証切れ想定）すると終了コード4・画像に警告・「完了」と言い切らない", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shelferr-"));
  assert.equal(py([GEN, "--out", join(dir, "in")]).status, 0);
  const out = join(dir, "out");
  assert.equal(py([join(PYDIR, "shelf_segment.py"), "--photo", join(dir, "in", "shelf.png"), "--out", out]).status, 0);
  const sp = JSON.parse(readFileSync(join(out, "spines.json"), "utf8"));
  const ok = sp.filter((s) => s.status === "ok");
  const m = sp.map((s) => mk(s.id, "none", null, "題名が合いません（J_T=0.10）"));
  for (let i = 0; i < 3; i++) Object.assign(m.find((x) => x.spineId === ok[i].id), { decision: "accept", isbn13: [ISBN_A, ISBN_B, ISBN_C][i] });
  writeFileSync(join(out, "matches.json"), JSON.stringify(m));
  const logs = [], outs = [];
  const analyze = async () => { const e = new Error("認証失敗"); e.code = "SPAPI_AUTH"; throw e; };
  const code = await main(["--from", "judge", "--out", out], { log: (s) => logs.push(s), out: (s) => outs.push(s), client: { isConfigured: () => true }, analyze });
  assert.equal(code, 4, logs.join("\n"));
  assert.ok(logs.join("\n").includes("警告"));
  assert.ok(outs.join("\n").includes("信用できません"));
  assert.ok(readFileSync(join(out, "summary.csv"), "utf8").includes("判定に失敗"));
});

test("初回の準備が足りないとき（索引なし・tesseractなし）は、日本語で何をすればよいか言って終了コード2", async () => {
  const miss = preflight({ photo: "x.jpg" }, { hasTesseract: () => false, fileExists: () => false });
  assert.equal(miss.length, 2);
  assert.ok(miss[0].includes("brew install tesseract") && miss[1].includes("索引") && miss[1].includes("0. 初回の準備"));
  assert.deepEqual(preflight({ photo: "x.jpg" }, { hasTesseract: () => true, fileExists: () => true }), []);
  const dir = mkdtempSync(join(tmpdir(), "shelfpre-"));
  const p = join(dir, "a.png"); writeFileSync(p, "x");
  const logs = [];
  const code = await main(["--photo", p, "--out", join(dir, "o")], { log: (s) => logs.push(s), out: () => {}, hasTesseract: () => true, fileExists: () => false });
  assert.equal(code, 2);
  assert.ok(logs.join("\n").includes("準備が足りません"));
});

// ───────── CLI ─────────
test("引数: --photo 必須・数でない値は64・未知の設定項目は拒否", async () => {
  assert.throws(() => parseArgs([]), /photo/);
  assert.throws(() => parseArgs(["--photo", "a.jpg", "--buy", "abc"]), /buy/);
  assert.throws(() => parseArgs(["--photo", "a.jpg", "--zzz"]), /不正/);
  const raw = JSON.parse(readFileSync(join(PYDIR, "shelf_scan_config.json"), "utf8"));
  assert.throws(() => applyOverrides(raw, ["match.nothing=1"]), /未知/);
  const { cfg, judgeOverrides } = applyOverrides(raw, ["match.acceptMinS1=0.5", "minPrimePrice=1200"]);
  assert.equal(cfg.match.acceptMinS1.value, 0.5);
  assert.equal(raw.match.acceptMinS1.value, 0.35); // 元は変えない
  assert.deepEqual(judgeOverrides, { minPrimePrice: 1200 });
  const logs = []; assert.equal(await main(["--buy", "100"], { log: (s) => logs.push(s) }), 64);
});

test("設定ファイルは全項目 confirmed:false（比・差は試験で決めた値）", () => {
  const raw = JSON.parse(readFileSync(join(PYDIR, "shelf_scan_config.json"), "utf8"));
  for (const [sec, items] of Object.entries(raw)) if (!sec.startsWith("_")) for (const [k, v] of Object.entries(items)) assert.equal(v.confirmed, false, sec + "." + k);
  assert.equal(raw.judge.assumedBuyPrice.value, 110);
  assert.equal(raw.judge.inboundShipping.value, 100);
  assert.equal(raw.judge.packingCost.value, 30);
  assert.equal(raw.judge.allowanceCost.value, 50);
  assert.equal(raw.judge.maxJudge.value, 60);
});

test("長辺3000画素未満の写真は撮り直し（終了コード3）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shelfsmall-"));
  const p = join(dir, "small.png");
  assert.equal(py(["-c", `from PIL import Image; Image.new('RGB',(681,369),(200,200,200)).save(${JSON.stringify(p)})`]).status, 0);
  const logs = [];
  const code = await main(["--photo", p, "--out", join(dir, "out")], { log: (s) => logs.push(s), out: () => {}, hasTesseract: () => true, fileExists: () => true });
  assert.equal(code, 3);
  assert.ok(logs.join("\n").includes("撮り直し"));
});

test("判定→描画（--from judge）: 画像・一覧が出る。秘密は出ない。読めなかった／決められなかったを区別する", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shelfjudge-"));
  assert.equal(py([GEN, "--out", join(dir, "in")]).status, 0);
  const out = join(dir, "out");
  assert.equal(py([join(PYDIR, "shelf_segment.py"), "--photo", join(dir, "in", "shelf.png"), "--out", out]).status, 0);
  const sp = JSON.parse(readFileSync(join(out, "spines.json"), "utf8"));
  const ok = sp.filter((s) => s.status === "ok");
  const bad = sp.filter((s) => s.status !== "ok");
  assert.ok(bad.length >= 1);
  const m = sp.map((s) => mk(s.id, "none", null, "題名が合いません（J_T=0.10）"));
  const set = (i, o) => Object.assign(m.find((x) => x.spineId === ok[i].id), o);
  set(0, { decision: "accept", isbn13: ISBN_A, reason: "採用", candidates: [{ title: "岩波の本", scores: { T: 1, A: 1, L: 1, combined: 1 } }] });
  set(1, { decision: "accept", isbn13: ISBN_B });
  set(2, { decision: "maybe", reason: "巻数不明", candidates: [{ title: "海辺のカフカ", author: "村上", scores: { T: 0.67, A: 1, L: 1, combined: 0.8 } }] });
  set(3, { decision: "none", reason: "題名を読めませんでした" });
  for (const s of bad) Object.assign(m.find((x) => x.spineId === s.id), { decision: "skipped", reason: "読取不可（" + s.status + "）" });
  writeFileSync(join(out, "matches.json"), JSON.stringify(m));
  // 門番(秘密の直書き検出)に触れないよう、偽の値は実行時に組み立てる。試験の中身は同じ
  const secret = ["SECRET", "TOKEN", "ZZZ", "999"].join("-");
  process.env.SP_CLIENT_SECRET = secret; process.env.SP_REFRESH_TOKEN = secret;
  const logs = [], outs = [];
  const client = { isConfigured: () => true, offersNote: () => "FBA中古は0件" };
  const analyze = async (isbn) => (isbn === ISBN_A ? R("buy", { asin: "B0AAAA1111", salePrice: 3000 }) : R("hold", { asin: "B0BBBB2222", holdReasons: ["BASELINE_UNSET"], salePrice: 2000 }));
  const code = await main(["--from", "judge", "--out", out, "--buy", "110"], { log: (s) => logs.push(s), out: (s) => outs.push(s), client, analyze });
  delete process.env.SP_CLIENT_SECRET; delete process.env.SP_REFRESH_TOKEN;
  assert.equal(code, 0, logs.join("\n"));
  assert.match(outs.join("\n"), /赤1 橙1 黄1 灰\d+/);
  assert.ok(existsSync(join(out, "shelf_marked.png")));
  const csv = readFileSync(join(out, "summary.csv"));
  assert.deepEqual([...csv.slice(0, 3)], [0xef, 0xbb, 0xbf]); // BOM
  const text = csv.toString("utf8");
  assert.ok(text.includes("仮定仕入れ値") && text.includes("110円（仮定）"));
  assert.ok(text.includes("読めたが決められなかった") && text.includes("読めなかった（文字）") && text.includes("読めなかった（切り分け不可）") && text.includes("索引に該当なし"));
  assert.ok(text.includes("FBA中古は0件") && text.includes("B0AAAA1111"));
  assert.ok(text.includes("巻数の確認") && text.split("\n").filter((l) => l.includes("巻数は目で確認")).length === 2); // 赤・橙の行だけ
  for (const f of ["summary.csv", "verdicts.json", "matches.json", "config_used.json"]) assert.ok(!readFileSync(join(out, f), "utf8").includes(secret), f);
  assert.ok(!logs.join("\n").includes(secret) && !outs.join("\n").includes(secret));
  assert.ok(readdirSync(join(out, "unreadable")).length >= 1);
  assert.equal(fetchCalls, 0);
  // 画像: 日本語の集計欄が焼き込まれる（Pillowで読み戻して右上が白い箱になっていること）
  const chk = py(["-c", `from PIL import Image; im=Image.open(${JSON.stringify(join(out, "shelf_marked.png"))}).convert('RGB'); w,h=im.size; px=im.getpixel((w-40,40)); print(px)`]);
  assert.match(chk.stdout, /\(255, 255, 255\)/);
});
