// 中古カメラ・レンズ仕入れ判定のテスト。実行: node --test scripts/test-used-camera-judge.mjs
// 戻し方: lib/used-camera-*.mjs・scripts/used-camera-judge.mjs・scripts/test-used-camera-judge.mjs・scripts/fixtures/used-camera-ledger.example.jsonl の6ファイルを消せば完全に元に戻る（既存ファイルは無変更）。
// 条件1〜3（相場の5状態／判定の優先順と理由の全列挙／台帳の不正行を黙って捨てない）と
// 条件4（基準値は正本から取る）、条件5（通信・鍵・DB・売買をしない）に対応させる。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { USED_CAMERA_CONFIG } from "../lib/used-camera-config.mjs";
import { parseLedger, validateLedgerRecord, summarizeMarket, normalizeModel } from "../lib/used-camera-market.mjs";
import { judgeUsedCamera, formatVerdictJa } from "../lib/used-camera-judge.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NOW = new Date("2026-12-19T12:00:00+09:00");
const ledgerText = readFileSync(resolve(ROOT, "scripts/fixtures/used-camera-ledger.example.jsonl"), "utf8");
const { records, skipped } = parseLedger(ledgerText, { now: NOW });

const goodLens = {
  kind: "lens", model: "SEL24F18Z", buyPrice: 28000, grade: "B", working: "ok",
  fungus: "none", haze: "none", balsam: "none",
  ship: { method: "takkyubin", size: 80 }, supplierShipping: 0, packingCost: 300, allowanceCost: 500,
};
const judge = (over = {}, ctx = {}) => judgeUsedCamera({ ...goodLens, ...over }, { records, now: NOW, ...ctx });
const codes = (r) => r.reasons.map((x) => x.code);

// ───────── 条件3：台帳 ─────────
test("見本台帳: 全行を読める（読めなかった行0）", () => {
  assert.equal(skipped.length, 0);
  assert.equal(records.length, 24);
});

test("不正な行は黙って捨てず、行番号と理由を返す", () => {
  const text = [
    "# 説明行", "", "{壊れたJSON",
    JSON.stringify({ schema: 1, kind: "sold", category: "lens", model: "", grade: "B", price: 1000, soldOn: "2026-12-01", source: "mercari-screen-manual", recordedBy: "x", checkedAt: "2026-12-01" }),
    JSON.stringify({ schema: 1, kind: "sold", category: "lens", model: "A", grade: "B", price: 0, soldOn: "2026-12-01", source: "mercari-screen-manual", recordedBy: "x", checkedAt: "2026-12-01" }),
    JSON.stringify({ schema: 1, kind: "sold", category: "lens", model: "A", grade: "B", price: 1000, soldOn: "2027-01-01", source: "mercari-screen-manual", recordedBy: "x", checkedAt: "2026-12-01" }),
    JSON.stringify({ schema: 1, kind: "sold", category: "lens", model: "A", grade: "B", price: 1000, soldOn: "2026-12-01", source: "mercari-screen-manual", recordedBy: "x", checkedAt: "2026-12-01" }),
  ].join("\n");
  const r = parseLedger(text, { now: NOW });
  assert.equal(r.records.length, 1);
  assert.deepEqual(r.skipped.map((s) => s.line), [3, 4, 5, 6]);
  assert.match(r.skipped[1].reason, /model/);
  assert.match(r.skipped[2].reason, /price/);
  assert.match(r.skipped[3].reason, /未来日付/);
  assert.equal(r.lineCount, 5);
});

test("validateLedgerRecord は listed に listedOn を要求する", () => {
  const base = { schema: 1, kind: "listed", category: "body", model: "X", grade: "A", price: 100, source: "mercari-screen-manual", recordedBy: "x", checkedAt: "2026-12-01" };
  assert.equal(validateLedgerRecord(base, { now: NOW }).ok, false);
  assert.equal(validateLedgerRecord({ ...base, listedOn: "2026-12-01" }, { now: NOW }).ok, true);
});

// ───────── 条件1：相場の5状態 ─────────
test("見本台帳: 相場 ok：件数・期間・中央値・最安最高・除外件数が出る（外れ値150000を除外）", () => {
  const m = summarizeMarket(records, { model: "SEL24F18Z", grade: "B", now: NOW });
  assert.equal(m.status, "ok");
  assert.equal(m.count, 7);
  assert.equal(m.excluded, 1);
  assert.deepEqual(m.excludedPrices, [150000]);
  assert.equal(m.median, 54000);
  assert.equal(m.min, 50000);
  assert.equal(m.max, 58000);
  assert.equal(m.periodFrom, "2026-11-02");
  assert.equal(m.periodTo, "2026-12-12");
});

test("見本台帳: 相場 ok：90日より古い記録は入らない（ILCE-7M3 は6件・120000は除外対象外で窓外）", () => {
  const m = summarizeMarket(records, { model: "ilce－7m3", grade: "B", now: NOW });
  assert.equal(m.status, "ok");
  assert.equal(m.count, 6);
  assert.equal(m.median, 100500); // (100000+101000)/2 = 100500
});

test("中央値：偶数件は中央2値の平均を切り捨て", () => {
  const cfg = { ...USED_CAMERA_CONFIG, minSamples: { value: 2 } };
  const mk = (p) => ({ modelKey: "M", grade: "B", category: "lens", kind: "sold", price: p, date: "2026-12-01" });
  const m = summarizeMarket([mk(1000), mk(1001)], { model: "M", grade: "B", now: NOW, config: cfg });
  assert.equal(m.median, 1000); // floor(1000.5)
});

test("見本台帳: 相場 few：件数不足は中央値null・件数と必要件数を併記", () => {
  const m = summarizeMarket(records, { model: "SEL35F14GM", grade: "B", now: NOW });
  assert.equal(m.status, "few");
  assert.equal(m.count, 3);
  assert.equal(m.needed, 5);
  assert.equal(m.median, null);
});

test("見本台帳: 別ランクは混ぜない：SEL24F18Z のAは2件で件数不足（Bの7件を足さない）", () => {
  const m = summarizeMarket(records, { model: "SEL24F18Z", grade: "A", now: NOW });
  assert.equal(m.status, "few");
  assert.equal(m.count, 2);
});

test("見本台帳: 外れ値を除いて minSamples を割ったら件数不足", () => {
  const cfg = { ...USED_CAMERA_CONFIG, minSamples: { value: 8 } };
  const m = summarizeMarket(records, { model: "SEL24F18Z", grade: "B", now: NOW, config: cfg });
  assert.equal(m.status, "few");
  assert.equal(m.excluded, 1);
  assert.equal(m.median, null);
});

test("見本台帳: 相場 no-sold：記録が全く無い型番", () => {
  const m = summarizeMarket(records, { model: "NOPE", grade: "B", now: NOW });
  assert.equal(m.status, "no-sold");
  assert.equal(m.median, null);
});

test("見本台帳: 相場 listed-only：出品中の値段しか無いときは中央値にしない", () => {
  const m = summarizeMarket(records, { model: "ILCE-7CM2", grade: "A", now: NOW });
  assert.equal(m.status, "listed-only");
  assert.equal(m.listedCount, 2);
  assert.equal(m.median, null);
});

test("相場 unavailable：ledger-missing / ledger-unreadable / model-missing", () => {
  assert.equal(summarizeMarket(null, { model: "X", grade: "B", now: NOW }).reason, "ledger-missing");
  assert.equal(summarizeMarket(null, { model: "X", grade: "B", now: NOW, ledgerError: "ledger-unreadable" }).reason, "ledger-unreadable");
  const m = summarizeMarket(records, { model: "  ", grade: "B", now: NOW });
  assert.equal(m.status, "unavailable");
  assert.equal(m.reason, "model-missing");
});

test("見本台帳: 型番の照合は大文字小文字・全角半角・空白をそろえる", () => {
  assert.equal(normalizeModel(" ｓｅｌ24f18z "), "SEL24F18Z");
  assert.equal(summarizeMarket(records, { model: "sel 24f18z", grade: "B", now: NOW }).status, "ok");
});

// ───────── 条件2：判定 ─────────
// 手計算（黒字）: 売価=相場中央値54000
//  販売手数料=floor(54000×0.1)=5400／送料 宅急便80=850／振込手数料200／仕入れ送料0／梱包300／引当500
//  経費=5400+850+200+0+300+500=7250
//  利益=54000−7250−28000=18750／利益率=18750/54000=34.7%／ROI=18750/(28000+0+300)=66.3%
//  損益分岐の仕入れ上限=28000+18750=46750
test("見本台帳: 手計算（黒字）：買う。利益18750円・34.7%・ROI66.3%", () => {
  const r = judge();
  assert.equal(r.verdict, "buy");
  assert.equal(r.medianPrice, 54000);
  assert.equal(r.grossProfit, 18750);
  assert.equal(r.profitRate, 34.7);
  assert.equal(r.roi, 66.3);
  assert.equal(r.maxBuyPrice, 46750);
  assert.equal(r.costs.totalExBuy, 7250);
});

// 手計算（赤字）: 仕入れ50000 → 利益=54000−7250−50000=−3250／利益率=−3250/54000=−6.0%／ROI=−3250/50300=−6.5%
test("見本台帳: 手計算（赤字）：見送り。基準未達の理由を全部列挙する", () => {
  const r = judge({ buyPrice: 50000 });
  assert.equal(r.verdict, "skip");
  assert.equal(r.grossProfit, -3250);
  assert.equal(r.profitRate, -6);
  assert.equal(r.roi, -6.5);
  for (const c of ["profit-amount-low", "profit-rate-low", "roi-low", "buy-over-breakeven"]) assert.ok(codes(r).includes(c), c);
});

// 手計算（費用不明）: 仕入れ送料が未入力 → 0円扱いにせず見送り。利益は null
test("見本台帳: 手計算（費用不明）：仕入れ送料が未入力なら見送り・利益はnull", () => {
  const { supplierShipping, ...rest } = goodLens;
  const r = judgeUsedCamera(rest, { records, now: NOW });
  assert.equal(r.verdict, "skip");
  assert.ok(codes(r).includes("cost-unknown-supplierShipping"));
  assert.equal(r.grossProfit, null);
  assert.equal(r.profitRate, null);
  assert.equal(r.roi, null);
});

test("安すぎる仕入れ値（中央値の最低比率未満）は見送り", () => {
  const r = judge({ buyPrice: 5000 });
  assert.equal(r.verdict, "skip");
  assert.ok(codes(r).includes("buy-too-cheap"));
});

test("相場が ok 以外なら no-market。中央値・利益・利益率はnull（0や空文字にしない）", () => {
  for (const model of ["SEL35F14GM", "NOPE", "ILCE-7CM2"]) {
    const r = judge({ model });
    assert.equal(r.verdict, "no-market", model);
    assert.equal(r.medianPrice, null);
    assert.equal(r.grossProfit, null);
    assert.equal(r.profitRate, null);
    assert.equal(r.roi, null);
  }
  const r = judgeUsedCamera(goodLens, { records: null, now: NOW, ledgerError: "ledger-missing" });
  assert.equal(r.verdict, "no-market");
  assert.equal(r.market.reason, "ledger-missing");
});

test("不明は全部列挙：送料不明・動作不明・カビ不明を同時に出す", () => {
  const r = judge({ ship: { method: "takkyubin", size: 999 }, working: "unknown", fungus: undefined });
  assert.equal(r.verdict, "skip");
  for (const c of ["ship-unknown", "working-unknown", "fungus-unknown"]) assert.ok(codes(r).includes(c), c);
});

test("状態の不良：カビありは見送り／ボディはシャッター未入力で見送り", () => {
  assert.ok(codes(judge({ fungus: "slight" })).includes("fungus-present"));
  const body = judgeUsedCamera(
    { kind: "body", model: "ILCE-7M3", buyPrice: 70000, grade: "B", working: "ok", ship: { method: "takkyubin", size: 80 }, supplierShipping: 0, packingCost: 300, allowanceCost: 500 },
    { records, now: NOW });
  assert.equal(body.verdict, "skip");
  assert.ok(codes(body).includes("shutter-unknown"));
});

test("ネコポスはサイズ区分なしで210円（サイズ未入力でも決まる）", () => {
  const r = judge({ ship: { method: "nekopos" } });
  assert.equal(r.shipping.fee, 210);
  assert.equal(r.verdict, "buy");
});

test("payoutFee:0 で振込手数料を外せる（利益が200円増える）", () => {
  assert.equal(judge({ payoutFee: 0 }).grossProfit, 18950);
});

test("未入力の任意項目は「不明」と表示される（良好扱いしない）", () => {
  const text = formatVerdictJa(judge());
  assert.match(text, /付属品:不明/);
  assert.match(text, /ショット数:不明/);
  assert.match(text, /【買う】/);
});

// ───────── 条件4：基準値は正本から取る ─────────
test("ソースに 1500 と 0.2 の数値リテラルを書いていない", () => {
  for (const f of ["lib/used-camera-config.mjs", "lib/used-camera-market.mjs", "lib/used-camera-judge.mjs", "scripts/used-camera-judge.mjs"]) {
    const src = readFileSync(resolve(ROOT, f), "utf8");
    assert.doesNotMatch(src, /(?<![\d.])1500(?![\d.])/, f + " に 1500");
    assert.doesNotMatch(src, /(?<![\d.])0\.2(?![\d])/, f + " に 0.2");
  }
});

test("MIN_BUY_RATIO と PROFIT_CONFIG を import している", () => {
  const src = readFileSync(resolve(ROOT, "lib/used-camera-judge.mjs"), "utf8");
  assert.match(src, /import\s*\{[^}]*MIN_BUY_RATIO[^}]*\}\s*from\s*"\.\/reverse-search\.mjs"/);
  assert.match(src, /import\s*\{[^}]*calculateProfit[^}]*PROFIT_CONFIG[^}]*\}\s*from\s*"\.\/profit\.mjs"/);
});

test("ふるまい：config で minProfitAmount を引き上げると buy→skip に変わる", () => {
  assert.equal(judge().verdict, "buy");
  const r = judge({}, { config: { ...USED_CAMERA_CONFIG, minProfitAmount: 30000 } });
  assert.equal(r.verdict, "skip");
  assert.ok(codes(r).includes("profit-amount-low"));
  assert.equal(r.thresholds.minProfitAmount, 30000);
});

// ───────── 条件5：通信・鍵・DB・売買をしない ─────────
test("ソース走査：通信・.env・鍵・db.js・購入販売の実行が無い", () => {
  const forbidden = [
    [/\bfetch\s*\(/, "fetch"], [/XMLHttpRequest/, "XMLHttpRequest"], [/node:https?["']/, "node:http(s)"],
    [/require\(["']https?["']\)|from\s+["']https?["']/, "http import"],
    [/(?<!help\.)jp\.mercari\.com/, "メルカリ本体への参照"], [/:\/\/(www\.)?mercari\.com/, "mercari.com"],
    [/dotenv|["'`\/]\.env\b/, ".env の読み込み"], [/API_KEY|SECRET|TOKEN|PASSWORD/i, "鍵・秘密"],
    [/db\.js["']/, "db.js の import"], [/placeOrder|purchase\s*\(|buyNow|publish\s*\(|createListing/, "売買の実行"],
    [/child_process|puppeteer|playwright/, "外部プロセス・ブラウザ操作"],
  ];
  for (const f of ["lib/used-camera-config.mjs", "lib/used-camera-market.mjs", "lib/used-camera-judge.mjs", "scripts/used-camera-judge.mjs"]) {
    const src = readFileSync(resolve(ROOT, f), "utf8");
    for (const [re, name] of forbidden) assert.doesNotMatch(src, re, `${f} に ${name}`);
  }
});

test("設定に出典・確認日・confirmed が併記されている", () => {
  const c = USED_CAMERA_CONFIG;
  for (const k of ["windowDays", "minSamples", "outlierIqrK", "mercariFeeRate", "feeRounding", "payoutFee"]) {
    assert.ok("confirmed" in c[k] && "checkedAt" in c[k] && "source" in c[k], k);
  }
  assert.equal(c.windowDays.confirmed, false);
  assert.equal(c.mercariFeeRate.confirmed, true);
  for (const t of Object.values(c.shipping)) assert.ok(t.source && t.checkedAt === "2026-12-19");
  assert.equal(c.gradesMeta.confirmed, false);
  assert.match(c.shippingNote, /入力者の責任/);
});

// ───────── 台帳をテスト内で組み立てる（見本台帳に依存しない）─────────
const rec = (over = {}) => ({
  modelKey: "T1", model: "T1", grade: "B", category: "lens", kind: "sold", price: 100000, date: "2026-12-01", ...over,
});
const five = (over = {}) => [100000, 101000, 102000, 103000, 104000].map((price, i) => rec({ price, ...over }));
const mkt = (recs, over = {}) => summarizeMarket(recs, { model: "T1", grade: "B", now: NOW, ...over });
const cfgSamples = (n) => ({ ...USED_CAMERA_CONFIG, minSamples: { value: n } });

test("組み立て: 件数がちょうど minSamples なら ok・1つ下なら few", () => {
  assert.equal(mkt(five()).status, "ok");
  assert.equal(mkt(five().slice(0, 4)).status, "few");
  assert.equal(mkt(five().slice(0, 4)).median, null);
});

test("組み立て: 期間の端（90日前は入る・91日前は入らない・未来日付は混ざらない）", () => {
  // 今日=2026-12-19(JST)。90日前=2026-09-20、91日前=2026-09-19
  const edge = (date) => mkt([rec({ date })], { config: cfgSamples(1) });
  assert.equal(edge("2026-09-20").status, "ok");
  assert.equal(edge("2026-09-19").status, "no-sold");
  assert.equal(edge("2026-12-19").status, "ok");
  assert.equal(edge("2026-12-20").status, "no-sold"); // 未来日付の記録が紛れても集計に入れない
  // 台帳の読み込みでも未来日付・実在しない日付は弾かれる
  const line = (soldOn) => JSON.stringify({ schema: 1, kind: "sold", category: "lens", model: "T1", grade: "B", price: 1000, soldOn, source: "mercari-screen-manual", recordedBy: "x", checkedAt: "2026-12-01" });
  assert.equal(parseLedger(line("2026-12-20"), { now: NOW }).records.length, 0);
  assert.equal(parseLedger(line("2026-02-30"), { now: NOW }).records.length, 0);
});

test("組み立て: 中央値が1件・2件・奇数件で正しい", () => {
  const c1 = cfgSamples(1);
  assert.equal(mkt([rec({ price: 777 })], { config: c1 }).median, 777);
  assert.equal(mkt([rec({ price: 1000 }), rec({ price: 1003 })], { config: c1 }).median, 1001); // floor(1001.5)=1001
  assert.equal(mkt([1000, 1005, 1010].map((price) => rec({ price })), { config: c1 }).median, 1005);
});

test("組み立て: 同じ型番でも category（body/lens）違いは混ざらない", () => {
  const recs = [...five({ category: "lens" }), ...[200000, 201000, 202000, 203000, 204000].map((price) => rec({ price, category: "body" }))];
  const lens = mkt(recs, { kind: "lens" });
  const body = mkt(recs, { kind: "body" });
  assert.equal(lens.median, 102000);
  assert.equal(lens.count, 5);
  assert.equal(body.median, 202000);
});

// 費用の入力検証：不正値が0円扱いになって偽の利益で「買う」が出てはいけない（回帰テスト）
const invalidCases = [
  ["payoutFee", "x", "cost-invalid-payoutFee"],
  ["payoutFee", -5000, "cost-invalid-payoutFee"],
  ["otherCost", NaN, "cost-invalid-otherCost"],
  ["otherCost", "100", "cost-invalid-otherCost"],
  ["otherCost", -100, "cost-invalid-otherCost"],
  ["supplierShipping", -3000, "cost-invalid-supplierShipping"],
  ["supplierShipping", "0", "cost-invalid-supplierShipping"],
  ["packingCost", "300", "cost-invalid-packingCost"],
  ["packingCost", Infinity, "cost-invalid-packingCost"],
  ["allowanceCost", NaN, "cost-invalid-allowanceCost"],
  ["allowanceCost", -1, "cost-invalid-allowanceCost"],
  ["buyPrice", "28000", "cost-invalid-buyPrice"],
  ["buyPrice", NaN, "cost-invalid-buyPrice"],
  ["buyPrice", -10, "cost-invalid-buyPrice"],
  ["ship", { method: "takkyubin", size: "80" }, "cost-invalid-ship.size"],
  ["ship", { method: "takkyubin", size: -80 }, "cost-invalid-ship.size"],
  ["ship", { method: "takkyubin", size: NaN }, "cost-invalid-ship.size"],
];
for (const [key, val, code] of invalidCases) {
  test(`費用の不正入力: ${key}=${typeof val === "object" && val ? JSON.stringify(val) : String(val)} は「買う」にならず ${code} が出る`, () => {
    const r = judge({ [key]: val });
    assert.notEqual(r.verdict, "buy");
    assert.equal(r.verdict, "skip");
    assert.ok(codes(r).includes(code), codes(r).join(","));
    assert.equal(r.grossProfit, null);
    assert.equal(r.profitRate, null);
    assert.equal(r.roi, null);
  });
}

test("費用が不明でも「安すぎる買値」の理由は出る（全部出す）", () => {
  const { supplierShipping, ...rest } = goodLens;
  const r = judgeUsedCamera({ ...rest, buyPrice: 5000 }, { records, now: NOW });
  assert.equal(r.verdict, "skip");
  assert.ok(codes(r).includes("cost-unknown-supplierShipping"));
  assert.ok(codes(r).includes("buy-too-cheap"));
});

test("表示：既定は日本語の文だけ（内部コードなし）・debug のときだけコードを付ける", () => {
  const r = judge({ buyPrice: 50000 });
  const plain = formatVerdictJa(r);
  assert.doesNotMatch(plain, /\[[a-z-]+\]/);
  assert.match(plain, /利回り/);
  assert.match(formatVerdictJa(r, { debug: true }), /\[profit-amount-low\]/);
  assert.ok(r.reasons.every((x) => x.code && x.text)); // 戻り値の code は機械用に残す
});

test("相場が ok でないときは理由が market-* だけで buy-too-cheap が出ない", () => {
  for (const model of ["SEL35F14GM", "NOPE", "ILCE-7CM2"]) {
    const r = judge({ model, buyPrice: 1000 }); // 相場中央値があれば安すぎになる買値
    assert.equal(r.verdict, "no-market");
    assert.ok(codes(r).length > 0 && codes(r).every((c) => c.startsWith("market-")), codes(r).join(","));
    assert.ok(!codes(r).includes("buy-too-cheap"));
  }
});

test("設定：公式の手数料・送料表に「原文の要旨」が添えてある", () => {
  const c = USED_CAMERA_CONFIG;
  assert.match(c.mercariFeeRate.gist, /10％を販売手数料/);
  assert.match(c.payoutFee.gist, /200円/);
  for (const t of Object.values(c.shipping)) { assert.match(t.gist, /原文の引用ではない/); assert.match(t.note, /改定日/); assert.equal(t.confirmed, true); }
  assert.equal(c.feeRounding.confirmed, false);
  assert.equal(c.windowDays.confirmed, false);
  assert.equal(c.minSamples.confirmed, false);
});

test("import だけでは db.js は接続もファイル書き込みもしない（空の DATA_DIR が空のまま）", () => {
  const dir = mkdtempSync(join(tmpdir(), "uc-db-"));
  const sub = join(dir, "data");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e",
    `await import(${JSON.stringify(resolve(ROOT, "lib/used-camera-judge.mjs"))}); console.log("imported");`],
  { cwd: dir, env: { ...process.env, DATA_DIR: sub }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /imported/);
  assert.equal(existsSync(sub), false, "DATA_DIR が作られた");
  assert.deepEqual(readdirSync(dir), []);
});
