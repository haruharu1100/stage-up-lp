import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldSkipAsDuplicate, cheaperBuyPrice } from "../lib/offer-dedup.mjs";

// 仕様書Ver3.0 §14 受入試験#1：同ASINで店舗A=8,000円、後続B=6,000円 → Bを捨てない。
test("先着8000円の後に6000円が来たら採用（捨てない）", () => {
  // 既存最安=8000、新候補=6000 → スキップしない（=採用して置き換える）
  assert.equal(shouldSkipAsDuplicate(8000, 6000), false);
});

test("先着6000円の後に8000円が来たらスキップ（安い方を残す）", () => {
  assert.equal(shouldSkipAsDuplicate(6000, 8000), true);
});

test("同額はスキップ（無駄な再挿入を避ける）", () => {
  assert.equal(shouldSkipAsDuplicate(6000, 6000), true);
});

test("既存が無ければ初出として必ず処理する", () => {
  assert.equal(shouldSkipAsDuplicate(null, 6000), false);
  assert.equal(shouldSkipAsDuplicate(undefined, 6000), false);
});

test("新候補の価格が不明なら既存（価格あり）を優先してスキップ", () => {
  assert.equal(shouldSkipAsDuplicate(6000, null), true);
});

test("cheaperBuyPrice は安い方を返す（null耐性あり）", () => {
  assert.equal(cheaperBuyPrice(8000, 6000), 6000);
  assert.equal(cheaperBuyPrice(6000, 8000), 6000);
  assert.equal(cheaperBuyPrice(null, 6000), 6000);
  assert.equal(cheaperBuyPrice(6000, null), 6000);
  assert.equal(cheaperBuyPrice(null, null), null);
});
