import { test } from "node:test";
import assert from "node:assert/strict";
import os from "os";
import path from "path";
import fs from "fs";

// テスト専用の使い捨てローカルDBに隔離する（本番Turso・開発DBに触れない）。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-test-"));
process.env.DATA_DIR = TMP;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;

const {
  roiFrom,
  computeBestOffer,
  recordOfferObservation,
  cheapestOffer,
  listOffersForProduct,
  offerHistory,
  getProductByAsin,
  markOfferOutOfStock,
} = await import("../lib/product-catalog.mjs");

// ── 純粋関数 ──

test("roiFrom: 仕入れ0/欠損はnull（でっち上げない）", () => {
  assert.equal(roiFrom(500, 0), null);
  assert.equal(roiFrom(500, null), null);
  assert.equal(roiFrom(null, 1000), null);
  assert.equal(roiFrom(300, 1000), 30);
  assert.equal(roiFrom(333, 1000), 33.3);
});

test("computeBestOffer: 在庫あり最安を選ぶ／空はnull", () => {
  assert.equal(computeBestOffer([]), null);
  const best = computeBestOffer([
    { last_price: 1200, supplier_name: "A", source_url: "u1", last_in_stock: 1 },
    { last_price: 900, supplier_name: "B", source_url: "u2", last_in_stock: 1 },
    { last_price: 800, supplier_name: "C", source_url: "u3", last_in_stock: 0 }, // 在庫なしは無視
  ]);
  assert.equal(best.price, 900);
  assert.equal(best.supplier, "B");
});

test("computeBestOffer: 全て在庫なしなら在庫問わず最安", () => {
  const best = computeBestOffer([
    { last_price: 1200, supplier_name: "A", source_url: "u1", last_in_stock: 0 },
    { last_price: 800, supplier_name: "C", source_url: "u3", last_in_stock: 0 },
  ]);
  assert.equal(best.price, 800);
  assert.equal(best.inStock, false);
});

// ── DBライフサイクル ──

test("record: 商品＋オファー＋観測を作る", async () => {
  const r = await recordOfferObservation({
    asin: "B000TEST01",
    jan: "4900000000001",
    title: "テスト商品",
    supplier_name: "楽天",
    source_url: "https://rakuten.example/item/1",
    product_name: "テスト商品 楽天版",
    buy_price: 1000,
    amazon_price: 2000,
    profit: 600,
    monthly_sales: 30,
  });
  assert.equal(r.skipped, false);
  assert.ok(r.productId);
  assert.ok(r.offerId);
  assert.equal(r.roi, 60);

  const prod = await getProductByAsin("B000TEST01");
  assert.equal(prod.title, "テスト商品");
  assert.equal(prod.offer_count, 1);
  assert.equal(prod.best_offer_price, 1000);
});

test("record: 同じURLの再観測は追記され、オファーは更新される", async () => {
  await recordOfferObservation({
    asin: "B000TEST01",
    supplier_name: "楽天",
    source_url: "https://rakuten.example/item/1",
    buy_price: 950, // 値下がり
    amazon_price: 2000,
    profit: 650,
  });
  const offers = await listOffersForProduct("B000TEST01");
  const offer = offers.find((o) => o.source_url === "https://rakuten.example/item/1");
  assert.equal(offer.last_price, 950);
  assert.equal(offer.observation_count, 2);
  const hist = await offerHistory(offer.id);
  assert.equal(hist.length, 2); // 消さずに2件残る（値動きが見える）
});

test("複数店の最安値比較：安い店が最安に反映される", async () => {
  await recordOfferObservation({
    asin: "B000TEST01",
    supplier_name: "Yahoo",
    source_url: "https://yahoo.example/item/9",
    buy_price: 800, // より安い別店
    amazon_price: 2000,
    profit: 800,
  });
  const prod = await getProductByAsin("B000TEST01");
  assert.equal(prod.offer_count, 2);
  assert.equal(prod.best_offer_price, 800);
  assert.equal(prod.best_offer_supplier, "Yahoo");
  const best = await cheapestOffer("B000TEST01");
  assert.equal(best.price, 800);
});

test("在庫なし化：売切れ店は最安から外れる", async () => {
  const ok = await markOfferOutOfStock("https://yahoo.example/item/9");
  assert.equal(ok, true);
  const best = await cheapestOffer("B000TEST01");
  assert.equal(best.price, 950); // 楽天(在庫あり)が最安に戻る
  const prod = await getProductByAsin("B000TEST01");
  assert.equal(prod.best_offer_price, 950);
});

test("record: source_url が無ければ記録しない", async () => {
  const r = await recordOfferObservation({ asin: "B000TEST01", buy_price: 100 });
  assert.equal(r.skipped, true);
  assert.equal(r.reason, "no_source_url");
});

test("record: ASIN無しはオファーのみ記録し商品は作らない", async () => {
  const r = await recordOfferObservation({
    supplier_name: "セブン",
    source_url: "https://7net.example/item/x",
    buy_price: 500,
    amazon_price: 900,
    profit: 200,
  });
  assert.equal(r.skipped, false);
  assert.equal(r.productId, null); // 商品は作らない
  assert.ok(r.offerId); // オファーは残す
});
