// 安全措置の回帰テスト：楽天由来/店舗SKU型番を AUTO(HIGH)根拠にしない
import { test } from "node:test";
import assert from "node:assert/strict";
import { looksLikeShopSku, downgradeUntrustedModel } from "../lib/crawler.js";

test("店舗SKUパターン(shop:code)を検出する", () => {
  assert.equal(looksLikeShopSku("superdeal:11060bc76820210918"), true);
  assert.equal(looksLikeShopSku("rakuten24:e284398h"), true);
  assert.equal(looksLikeShopSku("asai-tool:kd-321"), true);
  // 通常のメーカー型番はSKU扱いしない
  assert.equal(looksLikeShopSku("XT5300"), false);
  assert.equal(looksLikeShopSku("BC-768"), false);
  assert.equal(looksLikeShopSku("310s"), false);
});

test("楽天ホストのHIGH型番はmediumへ降格（AUTO根拠にしない）", () => {
  const url = "https://item.rakuten.co.jp/tanita/bc705n/";
  assert.equal(downgradeUntrustedModel("BC-705N", "high", url), "medium");
});

test("店舗SKU型番はホスト問わずmediumへ降格", () => {
  const url = "https://store.shopping.yahoo.co.jp/shop/item.html";
  assert.equal(downgradeUntrustedModel("superdeal:11060bc7", "high", url), "medium");
});

test("Yahoo等の正当なメーカー型番HIGHは維持される", () => {
  const url = "https://store.shopping.yahoo.co.jp/shop/xt5300.html";
  assert.equal(downgradeUntrustedModel("XT5300", "high", url), "high");
  assert.equal(downgradeUntrustedModel("310s", "high", url), "high");
});

test("元がmedium/lowなら降格処理で変化しない", () => {
  const url = "https://item.rakuten.co.jp/x/y/";
  assert.equal(downgradeUntrustedModel("BC-768", "medium", url), "medium");
  assert.equal(downgradeUntrustedModel("BC-768", "low", url), "low");
});
