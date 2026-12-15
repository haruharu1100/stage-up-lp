// 逆引き: JANが一致していても中身が違うものを外す検査（2026-12-15 実測の2件から）
import test from "node:test";
import assert from "node:assert/strict";
import { contentMismatchReason, entranceReason, saysCompatiblePart } from "../lib/reverse-search.mjs";

// 実測1: whatnot の「ワイドロールペーパーホルダー 86100007」にクーラーM(86100006)のJANが付いていた
const CLEAR_TARGET = { jan: "4981325614645", model: "86100006", title: "ロゴス（LOGOS） ポケモン 氷点下パック抗菌・デザインクーラーM 86100006 キャンプ アウトドア", max_buy: 2019, sale_price: 4410 };
const HOLDER = { jan: "4981325614645", name: "ロゴス logos ポケモン ワイドロールペーパーホルダー 86100007 ポケモン 30周年 ピカチュウ ティッシュホルダー 吊り下げ式", price: 991, offerKey: "yahoo:whatnot:whatnot_4981325614652" };
const COOLER = { jan: "4981325614645", name: "ロゴス logos ポケモン 氷点下パック抗菌・デザインクーラーM 86100006 ポケモン 30周年 ピカチュウ 容量15L", price: 1900, offerKey: "yahoo:whatnot:whatnot_4981325614645" };

// 実測2: 「ブラーバ 互換品 バッテリー」に正規品と同じJANが付いていた
const GENUINE_TARGET = { jan: "0885155007612", model: "4449273", title: "【正規品】 フロアモッピングロボット ブラーバ 300 シリーズ用 バッテリー 371 / 380 / 390 対応 アイロボット 4449273", max_buy: 4992, sale_price: 7713 };
const COMPAT = { jan: "0885155007612", name: "アイロボット 互換品 ブラーバ iRobot Braava バッテリー 380j 7.2v 互換 交換用 390T 390j 380t", price: 1910, offerKey: "yahoo:nihon-s:nihon-s_380j-1" };

test("型番が1文字違う別商品は modelMismatch", () => {
  assert.equal(contentMismatchReason(HOLDER, CLEAR_TARGET), "modelMismatch");
});

test("狙いと同じ型番の商品は通す", () => {
  assert.equal(contentMismatchReason(COOLER, CLEAR_TARGET), null);
});

test("互換品は compatiblePart", () => {
  assert.equal(contentMismatchReason(COMPAT, GENUINE_TARGET), "compatiblePart");
});

test("狙い自体が互換品なら互換品の表記で外さない", () => {
  assert.equal(contentMismatchReason(COMPAT, { ...GENUINE_TARGET, title: "ブラーバ 互換品 バッテリー 380j 交換用" }), null);
});

test("両方の型番が書いてあるセット出品は外さない", () => {
  assert.equal(contentMismatchReason({ name: "ロゴス ポケモン 86100006 と 86100007 の2点セット" }, CLEAR_TARGET), null);
});

test("狙いに型番が無ければ型番では外さない", () => {
  assert.equal(contentMismatchReason(HOLDER, { ...CLEAR_TARGET, model: null }), null);
});

test("桁数が違う数字（JANなど）では外さない", () => {
  assert.equal(contentMismatchReason({ name: "ロゴス クーラーM 86100006 JAN 4981325614646" }, CLEAR_TARGET), null);
});

test("商品名が空なら判定しない", () => {
  assert.equal(contentMismatchReason({ name: "" }, CLEAR_TARGET), null);
});

test("「対応」「互換性」だけでは互換品にしない", () => {
  assert.equal(contentMismatchReason({ name: "ロゴス クーラーM 86100006 ポケモン対応 互換性あり" }, CLEAR_TARGET), null);
});

test("入口のふるいでも外れる（enqueueまで進まない）", () => {
  assert.equal(entranceReason(HOLDER, CLEAR_TARGET), "modelMismatch");
  assert.equal(entranceReason(COMPAT, GENUINE_TARGET), "compatiblePart");
  assert.equal(entranceReason(COOLER, CLEAR_TARGET), "underCap");
});

test("「互換品ではありません」は互換品と見なさない（純正品を落とさない）", () => {
  assert.equal(saysCompatiblePart("ブラーバ バッテリー 4449273 互換品ではありません"), false);
  assert.equal(contentMismatchReason({ name: "ブラーバ バッテリー 4449273 互換品ではありません 正規品" }, GENUINE_TARGET), null);
});

test("「汎用品ではなく専用設計」も互換品と見なさない", () => {
  assert.equal(saysCompatiblePart("汎用品ではなく専用設計"), false);
  assert.equal(saysCompatiblePart("互換品じゃない"), false);
});

test("打ち消しが1か所あっても別の箇所が互換品なら外す", () => {
  assert.equal(saysCompatiblePart("汎用品ではなく 互換品 の交換用バッテリー"), true);
});

test("狙いの型番が null のときは型番で外さない", () => {
  assert.equal(contentMismatchReason(HOLDER, { title: CLEAR_TARGET.title, model: null }), null);
  assert.equal(contentMismatchReason(HOLDER, {}), null);
  assert.equal(contentMismatchReason(HOLDER, null), null);
});

test("狙いの型番が5桁以下なら型番では外さない（短い番号の取り違えを拾わない）", () => {
  assert.equal(contentMismatchReason({ name: "ロゴス 86101 の商品" }, { model: "86100" }), null);
});
