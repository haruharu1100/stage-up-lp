import { test } from "node:test";
import assert from "node:assert/strict";
import { stripInstallment, stripPromo } from "../lib/price-clean.mjs";

// 楽天カードと同じ抽出手順（stripInstallment→stripPromo→最初の妥当金額）を再現し、
// 販促金額を仕入れ値と誤認しないことを保証する回帰テスト。
function pick(t) {
  const s = stripPromo(stripInstallment(String(t)));
  const ms = [...s.matchAll(/[¥￥]\s?(\d{3,6})|(\d{3,6})\s?円/g)]
    .map((m) => parseInt(m[1] || m[2], 10))
    .filter((n) => n >= 200);
  return ms.length ? ms[0] : null;
}

// §9監査：分割払い表示を仕入れ値として誤認しないことを保証する（誤仕入れ防止＝最重要）。

test("月々○円×N回 は除去され、本体価格だけが残る", () => {
  const out = stripInstallment("本体価格 12,800円 月々1,200円×12回");
  assert.ok(out.includes("12,800円"));
  assert.ok(!/1,200/.test(out));
});

test("『1,200円×12回』の分割は金額ごと除去される", () => {
  const out = stripInstallment("1,200円×12回");
  assert.ok(!/1,200/.test(out));
});

test("『24回払い』『分割払い』の語は除去される", () => {
  assert.ok(!/24回払い/.test(stripInstallment("24回払い可能")));
  assert.ok(!/分割払い/.test(stripInstallment("分割払いOK")));
});

test("分割表示しか無いテキストは金額が残らない（→呼び出し側でnull＝候補から外す）", () => {
  const out = stripInstallment("月々3,000円").replace(/,/g, "");
  const m = out.match(/[¥￥]\s?(\d{3,7})|(\d{3,7})\s?円/);
  assert.equal(m, null);
});

test("通常の価格テキストは壊さない", () => {
  const out = stripInstallment("¥9,980 税込 送料無料");
  assert.ok(out.includes("¥9,980"));
});

test("空文字・null耐性", () => {
  assert.equal(stripInstallment(""), "");
  assert.equal(stripInstallment(null), "");
  assert.equal(stripInstallment(undefined), "");
});

// ── 販促金額の誤認防止（重大バグ回帰）─────────────────────────────
// 実際に本番で「200円オフ」を仕入れ値¥200と誤認しJBLを偽の利益で表示した事故の回帰。

test("『200円オフ』を仕入れ値と誤認しない（実事故：JBL PARTYBOX）", () => {
  assert.equal(
    pick("【9月1日ー9月15日まで200円オフ】JBL PARTYBOX Encore 本体 39800円"),
    39800,
  );
});

test("『最大3000円CP』を仕入れ値と誤認しない（実事故：バルミューダ）", () => {
  assert.equal(pick("◆最大3000円CP＋P3倍！！9/15◆バルミューダ 25800円"), 25800);
});

test("『クーポンで1900円オフ』を仕入れ値と誤認しない", () => {
  assert.equal(pick("【クーポンで1900円オフ】2026新モデル イヤホン 6980円"), 6980);
});

test("『53%OFF＋クーポン』でも本体価格を返す", () => {
  assert.equal(pick("【53%OFF + 先着クーポン】公式 Roomba 59800円"), 59800);
});

test("『500円OFFクーポン』を仕入れ値と誤認しない", () => {
  assert.equal(pick("500円OFFクーポン配布中 12800円"), 12800);
});

test("『200ポイント還元』の直後の本体価格を消さない", () => {
  assert.equal(pick("ポイント10倍 200ポイント還元 8980円 送料無料"), 8980);
});

test("『1000円割引』を仕入れ値と誤認しない", () => {
  assert.equal(pick("1000円割引 対象 15800円"), 15800);
});

test("『キャッシュバック2000円』（数字が後）を仕入れ値と誤認しない", () => {
  assert.equal(pick("キャッシュバック2000円 ノートPC 89800円"), 89800);
});

test("『3000円分ポイントバック』を仕入れ値と誤認しない", () => {
  assert.equal(pick("3000円分ポイントバック 対象 34800円"), 34800);
});

test("販促の無い通常価格は素通しする", () => {
  assert.equal(pick("ただの商品名 12345円"), 12345);
  assert.equal(pick("通常 4980円 送料無料"), 4980);
});

test("分割＋販促が混在しても本体価格を返す", () => {
  assert.equal(pick("【月々1980円×24回】500円オフ スマホ本体 47520円"), 47520);
});

test("販促しか無いテキストは null（＝候補から外す＝安全側）", () => {
  assert.equal(pick("200円オフクーポン配布中！"), null);
});

test("stripPromo 空文字・null耐性", () => {
  assert.equal(stripPromo(""), "");
  assert.equal(stripPromo(null), "");
  assert.equal(stripPromo(undefined), "");
});
