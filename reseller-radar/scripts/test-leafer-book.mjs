// =====================================================================
// リーファ貼り付け解析（lib/leafer-page.mjs・lib/leafer-book-signal.mjs・scripts/leafer-book.mjs）の試験
// 実行: node --test scripts/test-leafer-book.mjs
// 戻し方: lib/leafer-*.mjs・scripts/leafer-book.mjs・scripts/test-leafer-book.mjs・scripts/fixtures/leafer/ を消せば元に戻る。
// =====================================================================
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLeaferPage } from "../lib/leafer-page.mjs";
import { judgeLeaferSales, LEAFER_SIGNAL_CONFIG } from "../lib/leafer-book-signal.mjs";
import { computeRankSignal } from "../lib/book-rank-signal.mjs";
import { BOOK_JUDGE_CONFIG } from "../lib/book-judge-config.mjs";

const FIX = fileURLToPath(new URL("./fixtures/leafer/book-hito-wo-ugokasu.txt", import.meta.url));
const CLI = fileURLToPath(new URL("./leafer-book.mjs", import.meta.url));
const text = readFileSync(FIX, "utf8");
const real = parseLeaferPage(text, { asOf: "2026-12-22" });
const small = (rows) => `▼最安値一覧▼\n調査日 ランキング 新品出品者数 新品最安値 中古出品者数 中古最安値\n${rows.join("\n")}\n`;

test("実物: 中古の価格・入金・出品者数・3か月販売数", () => {
  assert.equal(real.ok, true);
  assert.deepEqual(real.conditions.used, { price: 517, payout: 9, sellerCount: 43, sales3m: 15 });
});
test("実物: 新品の行", () => {
  assert.deepEqual(real.conditions.new, { price: 2344, payout: 1555, sellerCount: 2, sales3m: 47 });
});
test("実物: 総合ランキングと商品名とカテゴリ", () => {
  assert.deepEqual(real.ranking, { rank: 37509, category: "本" });
  assert.equal(real.title, "人を動かす 文庫版");
  assert.equal(real.categoryPath, "本 > 人文・思想 > 倫理学・道徳 > 人生論・教訓");
});
test("実物: 月ごとの販売数", () => {
  assert.deepEqual(real.monthlySales.used, { m1: 5, m2: 5, m3: 5, avg: 5, sum3m: 15 });
  assert.deepEqual(real.monthlySales.total, { m1: 25, m2: 22, m3: 15, avg: 20.7, sum3m: 62 });
  assert.deepEqual(real.monthlySales.new, { m1: 20, m2: 17, m3: 10, avg: 15.7, sum3m: 47 });
});
test("実物: カートとAmazonの「-」は null で 0 にならない", () => {
  for (const k of ["cart", "amazon"]) assert.deepEqual(real.conditions[k], { price: null, payout: null, sellerCount: null, sales3m: null });
});
test("実物: 履歴の件数・昇順・先頭11/08・末尾12/22 18:08", () => {
  const h = real.rankHistory;
  const expected = text.split("\n").filter((l) => /^\d{2}\/\d{2} \d{2}:\d{2} /.test(l)).length;
  assert.equal(h.length, expected);
  assert.equal(real.skipped.length, 0);
  for (let i = 1; i < h.length; i++) assert.ok(Date.parse(h[i - 1].observed_at) <= Date.parse(h[i].observed_at));
  assert.equal(h[0].observed_at, "2026-11-08T20:31:00+09:00");
  assert.equal(h.at(-1).observed_at, "2026-12-22T18:08:00+09:00");
  assert.equal(h.at(-1).sales_rank, 37509);
});
test("実物: ↑付きの順位が数値で取れる（24767）", () => {
  const r = real.rankHistory.find((x) => x.observed_at === "2026-12-22T05:00:00+09:00");
  assert.equal(r.sales_rank, 24767);
  assert.equal(typeof r.sales_rank, "number");
});
test("実物: 履歴の他の列と rank_category", () => {
  const r = real.rankHistory.find((x) => x.observed_at === "2026-11-08T20:31:00+09:00");
  assert.equal(r.newSellerCount, 5);
  assert.equal(r.newLowest, 1800);
  assert.equal(r.usedSellerCount, 54);
  assert.equal(r.usedLowest, 423);
  assert.ok(real.rankHistory.every((x) => x.rank_category === "本"));
});
test("実物: ASIN/JAN は戻り値に含めない", () => {
  assert.ok(!("asin" in real) && !("jan" in real) && !("ASIN" in real) && !("JAN" in real));
});
test("年またぎ: asOf 2027-01-03 で 01/02 の次の 12/30 は 2026年", () => {
  const p = parseLeaferPage(small(["01/02 10:00 100 1 1000 2 500", "12/30 10:00 200 1 1000 2 500", "12/29 09:00 300 1 1000 2 500"]), { asOf: "2027-01-03" });
  const t = p.rankHistory.map((r) => r.observed_at);
  assert.deepEqual(t, ["2026-12-29T09:00:00+09:00", "2026-12-30T10:00:00+09:00", "2027-01-02T10:00:00+09:00"]);
});
test("年またぎ: 先頭行が asOf の月日より後で遠ければ前年", () => {
  const p = parseLeaferPage(small(["12/30 10:00 200 1 1000 2 500"]), { asOf: "2027-01-03" });
  assert.equal(p.rankHistory[0].observed_at, "2026-12-30T10:00:00+09:00");
});
test("未来日付: asOf より後の行は skipped に入り rankHistory に入らない", () => {
  const p = parseLeaferPage(small(["12/24 10:00 100 1 1000 2 500", "12/22 10:00 200 1 1000 2 500", "12/21 10:00 300 1 1000 2 500"]), { asOf: "2026-12-22" });
  assert.equal(p.rankHistory.length, 2);
  assert.equal(p.skipped.length, 1);
  assert.equal(p.skipped[0].reason, "FUTURE_DATE");
  assert.equal(p.rankHistory.at(-1).observed_at, "2026-12-22T10:00:00+09:00");
});
test("asOf の当日 23:59 は含める", () => {
  const p = parseLeaferPage(small(["12/22 23:59 100 1 1000 2 500"]), { asOf: "2026-12-22" });
  assert.equal(p.rankHistory.length, 1);
});
test("asOf が無い／不正なら ok:false", () => {
  assert.deepEqual(parseLeaferPage(text, {}), { ok: false, reason: "AS_OF_INVALID" });
  assert.deepEqual(parseLeaferPage(text), { ok: false, reason: "AS_OF_INVALID" });
  for (const bad of ["2026-13-01", "2026/12/22", "2026-02-30", "", 20261222, null]) {
    assert.equal(parseLeaferPage(text, { asOf: bad }).ok, false, String(bad));
  }
});
test("最安値一覧が無くても ok:true で warnings が付く", () => {
  const p = parseLeaferPage("人を動かす\nランキング 100位(本)\n", { asOf: "2026-12-22" });
  assert.equal(p.ok, true);
  assert.equal(p.rankHistory.length, 0);
  assert.ok(p.warnings.some((w) => w.includes("最安値一覧")));
});
test("履歴の列数不足・不正な日付は捨てて理由を残す", () => {
  const p = parseLeaferPage(small(["12/22 10:00 100 1 1000", "13/22 10:00 100 1 1000 2 500", "12/21 10:00 100 1 1000 2 500"]), { asOf: "2026-12-22" });
  assert.equal(p.rankHistory.length, 1);
  assert.deepEqual(p.skipped.map((s) => s.reason), ["COLUMN_COUNT", "DATE_INVALID"]);
});
test("履歴の順位が「-」なら null（0にしない）", () => {
  const p = parseLeaferPage(small(["12/22 10:00 - 1 1000 2 500"]), { asOf: "2026-12-22" });
  assert.equal(p.rankHistory[0].sales_rank, null);
});
test("判定: sales3m が 0 / 2 / 15 / null → NOT_SOLD / FEW / SOLD / UNKNOWN", () => {
  const mk = (s) => ({ ok: true, conditions: { used: { price: 500, payout: 9, sellerCount: 10, sales3m: s } } });
  assert.equal(judgeLeaferSales(mk(0)).status, "NOT_SOLD");
  assert.equal(judgeLeaferSales(mk(2)).status, "FEW");
  assert.equal(judgeLeaferSales(mk(3)).status, "SOLD");
  assert.equal(judgeLeaferSales(mk(15)).status, "SOLD");
  const u = judgeLeaferSales(mk(null));
  assert.equal(u.status, "UNKNOWN");
  assert.equal(u.reason, "USED_SALES_UNKNOWN");
});
test("判定: 実物は SOLD・出品者1人あたり 15/43", () => {
  const j = judgeLeaferSales(real);
  assert.equal(j.status, "SOLD");
  assert.equal(j.usedSales3m, 15);
  assert.equal(j.usedSellerCount, 43);
  assert.equal(j.salesPerSeller, 15 / 43);
});
test("判定: 出品者0/null なら salesPerSeller は null", () => {
  const mk = (n) => ({ ok: true, conditions: { used: { sellerCount: n, sales3m: 5 } } });
  assert.equal(judgeLeaferSales(mk(0)).salesPerSeller, null);
  assert.equal(judgeLeaferSales(mk(null)).salesPerSeller, null);
});
test("判定: caveats 2つと assumptions（未確認設定）が入る", () => {
  const j = judgeLeaferSales(real);
  assert.equal(j.caveats.length, 3);
  assert.ok(j.caveats[0].includes("実際の販売冊数ではない"));
  assert.ok(j.caveats[1].includes("ほぼ新品"));
  assert.equal(j.assumptions[0].key, "minUsedSales3m");
  assert.equal(LEAFER_SIGNAL_CONFIG.minUsedSales3m.confirmed, false);
});
test("判定: 上書きで基準が変わる／不正な上書きは UNKNOWN", () => {
  assert.equal(judgeLeaferSales(real, { minUsedSales3m: 20 }).status, "FEW");
  const bad = judgeLeaferSales(real, { minUsedSales3m: 0 });
  assert.equal(bad.status, "UNKNOWN");
  assert.equal(bad.reason, "CONFIG_INVALID");
  assert.equal(bad.caveats.length, 3);
});
test("判定: 解析失敗の入力は UNKNOWN（例外にしない）", () => {
  assert.equal(judgeLeaferSales({ ok: false }).status, "UNKNOWN");
  assert.equal(judgeLeaferSales(null).status, "UNKNOWN");
});
test("computeRankSignal に渡せて、カバー日数が40日以上", () => {
  const nowMs = Date.parse("2026-12-22T23:59:00+09:00");
  const r = computeRankSignal(real.rankHistory, BOOK_JUDGE_CONFIG, nowMs);
  assert.ok(r.coverageDays >= 40, String(r.coverageDays));
  assert.equal(r.sampleCount, real.rankHistory.length);
  assert.equal(r.latestRank, 37509);
  assert.equal(r.category, "本");
});
test("CLI: 実物を通すと終了コード0で日本語が出る", () => {
  const r = spawnSync(process.execPath, [CLI, "--file", FIX, "--as-of", "2026-12-22", "--isbn", "9784422100074"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("売れ行き判定"));
  assert.ok(r.stdout.includes("517円"));
});
test("CLI: 引数不足・ファイル無し・不正な日付は終了コード1", () => {
  for (const args of [[], ["--file"], ["--file", "/nonexistent/x.txt"], ["--file", FIX, "--as-of", "2026-99-99"], ["--bogus"]]) {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
    assert.equal(r.status, 1, args.join(" "));
    assert.ok(r.stderr.includes("エラー"));
    assert.ok(!r.stderr.includes("at "), "スタックトレースを出さない");
  }
});

test("年ずれ(1): asOf 2026-11-01 で実物を読むと、黙らず警告が付く", () => {
  const p = parseLeaferPage(text, { asOf: "2026-11-01" });
  assert.ok(p.warnings.some((w) => w.includes("年がずれている可能性")), JSON.stringify(p.warnings));
  const c = spawnSync(process.execPath, [CLI, "--file", FIX, "--as-of", "2026-11-01"], { encoding: "utf8" });
  assert.ok(c.stdout.includes("年がずれている可能性"));
});
test("年ずれ(2): asOf 2026-12-28 で先頭が翌年の 01/02 なら未来として捨て、12/20 は2026年", () => {
  const p = parseLeaferPage(small(["01/02 10:00 100 1 1000 2 500", "12/20 10:00 200 1 1000 2 500", "12/19 10:00 300 1 1000 2 500"]), { asOf: "2026-12-28" });
  assert.deepEqual(p.skipped.map((s) => s.reason), ["FUTURE_DATE"]);
  assert.deepEqual(p.rankHistory.map((r) => r.observed_at), ["2026-12-19T10:00:00+09:00", "2026-12-20T10:00:00+09:00"]);
  assert.ok(!p.warnings.some((w) => w.includes("年がずれている")));
});
test("日本時間の補正: observed_at は UTC の9時間前と一致し、経過日数も具体値になる", () => {
  const last = real.rankHistory.at(-1);
  assert.equal(Date.parse(last.observed_at), Date.UTC(2026, 11, 22, 9, 8));
  const r = computeRankSignal(real.rankHistory, BOOK_JUDGE_CONFIG, Date.parse("2026-12-22T23:59:00+09:00"));
  assert.ok(Math.abs(r.latestObservedAgeDays - (5 * 60 + 51) / 1440) < 1e-9, String(r.latestObservedAgeDays));
});
test("判定: 壊れた入力でも例外にならず UNKNOWN", () => {
  const mk = (s) => ({ ok: true, conditions: { used: { sellerCount: 10, sales3m: s } } });
  for (const bad of ["15", NaN, -1, Infinity]) {
    const j = judgeLeaferSales(mk(bad));
    assert.equal(j.status, "UNKNOWN", String(bad));
    assert.equal(j.usedSales3m, null);
  }
  for (const bad of [null, [], { ok: true }, undefined]) {
    assert.equal(judgeLeaferSales(bad).status, "UNKNOWN");
  }
});
test("順位が 0 なら null（履歴も総合ランキングも）", () => {
  const p = parseLeaferPage("ランキング 0位(本)\n" + small(["12/22 10:00 0 1 1000 2 500"]), { asOf: "2026-12-22" });
  assert.equal(p.rankHistory[0].sales_rank, null);
  assert.equal(p.ranking.rank, null);
});
test("CLI: hello だけのファイルは終了コード1で日本語エラー", () => {
  const f = join(mkdtempSync(join(tmpdir(), "leafer-")), "hello.txt");
  writeFileSync(f, "hello\n");
  const r = spawnSync(process.execPath, [CLI, "--file", f, "--as-of", "2026-12-22"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes("リーファの貼り付けとして読めません"));
});

const withPrice = (price, sales3m, sellerCount = 10) => ({ ok: true, conditions: { used: { price, sellerCount, sales3m } } });
test("足切り: 実物(517円)は 対象外・BELOW_MIN_PRIME_PRICE", () => {
  const j = judgeLeaferSales(real);
  assert.equal(j.priceGate.pass, false);
  assert.equal(j.priceGate.reason, "BELOW_MIN_PRIME_PRICE");
  assert.equal(j.priceGate.usedLowest, 517);
  assert.equal(j.verdict, "対象外");
  assert.equal(j.status, "SOLD"); // 売れ行き判定は残す
});
test("足切り: ちょうど1000円は合格、999円は不合格", () => {
  assert.equal(judgeLeaferSales(withPrice(1000, 15)).priceGate.pass, true);
  assert.equal(judgeLeaferSales(withPrice(999, 15)).priceGate.pass, false);
});
test("足切り: 中古最安値が null なら pass:null・不明", () => {
  const j = judgeLeaferSales(withPrice(null, 15));
  assert.equal(j.priceGate.pass, null);
  assert.equal(j.priceGate.reason, "USED_PRICE_UNKNOWN");
  assert.equal(j.verdict, "不明");
});
test("足切り: 1000円以上で販売数15なら 候補", () => {
  assert.equal(judgeLeaferSales(withPrice(1480, 15)).verdict, "候補");
});
test("足切り: 1000円以上で販売数0なら 見送り（少数も見送り・不明は不明）", () => {
  assert.equal(judgeLeaferSales(withPrice(1480, 0)).verdict, "見送り");
  assert.equal(judgeLeaferSales(withPrice(1480, 2)).verdict, "見送り");
  assert.equal(judgeLeaferSales(withPrice(1480, null)).verdict, "不明");
});
test("足切り: 下限は BOOK_JUDGE_CONFIG の値を同じ参照で使う", () => {
  assert.equal(judgeLeaferSales(real).priceGate.minPrimePrice, BOOK_JUDGE_CONFIG.minPrimePrice.value);
});
test("足切り: 中古最安値の近似に関する caveat が入る", () => {
  const j = judgeLeaferSales(real);
  assert.ok(j.caveats.some((c) => c.includes("中古最安値は全ての中古状態の最安値") && c.includes("1000円の足切り")));
});
test("足切り: 壊れた入力でも priceGate と verdict は不明", () => {
  for (const bad of [null, { ok: false }, { ok: true }]) {
    const j = judgeLeaferSales(bad);
    assert.equal(j.verdict, "不明");
    assert.equal(j.priceGate.pass, null);
  }
});
test("CLI: 実物は「判定: 対象外」と「517円 < 下限 1000円」が出る", () => {
  const r = spawnSync(process.execPath, [CLI, "--file", FIX, "--as-of", "2026-12-22"], { encoding: "utf8" });
  assert.ok(r.stdout.includes("■ 判定: 対象外（中古プライム1000円以上の条件に満たない）"));
  assert.ok(r.stdout.includes("中古最安値 517円 < 下限 1000円"));
  assert.ok(r.stdout.includes("売れ行き判定"));
});
