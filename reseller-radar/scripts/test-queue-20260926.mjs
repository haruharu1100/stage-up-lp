// 2026-09-26 回帰試験：未確認費用の損益分岐・経路・優先度・Keepa前の保留上限
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rr-test-q-"));
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;
delete process.env.KEEPA_KEY;
process.env.DATA_DIR = tmp;
import assert from "node:assert/strict";
import { calculateProfit } from "../lib/profit.mjs";
import { classifyDeal, GATE_CATEGORY } from "../lib/gate.mjs";
import { breakevenUnknownCosts, packageDims } from "../lib/breakeven.mjs";
import { routeOf, priorityOf, priceCap } from "../lib/route.mjs";

const base = { salePrice: 22000, buyPrice: 15650, referralRate: 0.1, fbaFee: 1100, supplierShipping: 0, requireFullCosts: true };
const withUnknown = (x) => calculateProfit({ ...base, inboundShipping: x, packingCost: 0, allowanceCost: 0 });
const passes = (p) => {
  const g = classifyDeal({ profit: p, matchStatus: "JAN_VERIFIED", priceRisk: { score: 10, usable: true } });
  return g.category === GATE_CATEGORY.VERIFIED_PROFIT;
};

test("損益分岐: 未確認費用が上限ちょうどなら基準を満たし、1円超えると満たさない", () => {
  const p0 = calculateProfit(base); // 納品送料・梱包・引当が未確認
  assert.deepEqual(p0.unknownItems.sort(), ["allowanceCost", "inboundShipping", "packingCost"]);
  const be = breakevenUnknownCosts(p0);
  assert.ok(be.passesAtZero);
  assert.ok(be.maxUnknownTotal > 0);
  assert.equal(passes(withUnknown(be.maxUnknownTotal)), true);
  // ゲートはROIを小数1桁に丸めて判定するため、表示する上限は数円だけ安全側になる
  assert.equal(passes(withUnknown(be.maxUnknownTotal + 20)), false);
});

test("損益分岐: 未確認費用を0円としても基準に届かないときは passesAtZero=false", () => {
  const p = calculateProfit({ ...base, buyPrice: 19000 });
  const be = breakevenUnknownCosts(p);
  assert.equal(be.passesAtZero, false);
  assert.ok(be.maxUnknownTotal < 0);
});

test("損益分岐: ゲートは未確認費用があれば条件付き候補のまま（再確認済みに上げない）", () => {
  const g = classifyDeal({ profit: calculateProfit(base), matchStatus: "JAN_VERIFIED", priceRisk: { score: 10, usable: true } });
  assert.equal(g.category, GATE_CATEGORY.CONDITIONAL);
});

test("梱包寸法: 無い値は推測せず null", () => {
  assert.equal(packageDims({}), null);
  const d = packageDims({ packageLength: 600, packageWidth: 300, packageHeight: 200, packageWeight: 5200 });
  assert.equal(d.sumCm, 110);
  assert.equal(d.weightG, 5200);
  assert.equal(packageDims({ packageWeight: 900 }).sumCm, null);
});

test("経路: 在庫処分/特価はSALE、アウトレット/訳ありはOUTLET、それ以外はNORMAL", () => {
  assert.equal(routeOf("象印 在庫処分"), "SALE");
  assert.equal(routeOf("SanDisk 特価"), "SALE");
  assert.equal(routeOf("セール"), "SALE");
  assert.equal(routeOf("Anker アウトレット"), "OUTLET");
  assert.equal(routeOf("訳あり 家電"), "OUTLET");
  assert.equal(routeOf("Anker モバイルバッテリー"), "NORMAL");
});

test("優先度: JANあり > 型番あり > どちらもなし、特価経路は加点、アウトレットは減点", () => {
  const jan = priorityOf({ jan: "4901234567890", name: "x" }, "NORMAL");
  const model = priorityOf({ name: "ソニー WH-1000XM5 ヘッドホン" }, "NORMAL");
  const none = priorityOf({ name: "かわいい 収納 ボックス" }, "NORMAL");
  assert.ok(jan > model && model > none);
  assert.ok(priorityOf({ name: "かわいい 収納 ボックス" }, "SALE") > none);
  assert.ok(priorityOf({ name: "かわいい 収納 ボックス" }, "OUTLET") < none);
});

test("保留上限: 未確認費用0円の下限で計算し、上限以下は保留しない（安い他店は捨てない）", () => {
  const e = { sale_price: 22000, costs_ex_buy: 3300 };
  const cap = priceCap(e);
  // 利益 >= 1500 かつ 利益率 >= 9.95%（判定の丸めぶん緩める）→ cap = 16511
  assert.equal(cap, 16511);
  const at = (buy) => calculateProfit({ salePrice: 22000, buyPrice: buy, referralFee: 2200, fbaFee: 1100, supplierShipping: 0 });
  // 上限より安い価格は判定で合格しうる（保留しない側）
  assert.ok(at(cap - 11).profitRate >= 10 && at(cap - 11).grossProfit >= 1500);
  // 上限を超える価格は、未確認費用0円でも判定で不合格
  assert.ok(at(cap + 1).profitRate < 10);
  assert.equal(priceCap({ sale_price: null, costs_ex_buy: 1 }), null);
  // 採算に近い商品は優先度が上がる
  assert.ok(priorityOf({ name: "x", price: 16000 }, "NORMAL", e) > priorityOf({ name: "x", price: 30000 }, "NORMAL", e));
});

test("Keepa前の保留: 同じJANの直近採算で上限を超える価格は保留、上限以下は照合へ進む", async () => {
  const db = await import("../lib/db.js");
  await db.getSetting("x"); // 初期化とマイグレーション
  await db.run("INSERT INTO asin_economics (asin, jan, match_status, sale_price, costs_ex_buy, observed_at) VALUES ('B0TEST', '4900000000001', 'JAN_VERIFIED', 22000, 3300, datetime('now'))");
  const { processQueueItem } = await import("../lib/pipeline.mjs");
  const mk = (price) => ({ task_id: 1, supplier_id: 4, payload_json: JSON.stringify({ offerKey: "t" + price, name: "テスト商品 ABC-12345", jan: "4900000000001", price, inStock: true, shipping: { status: "KNOWN", amount: 0 } }) });
  const hold = await processQueueItem(mk(17000));
  assert.equal(hold.code, "HOLD_PRICE_ABOVE_CAP");
  assert.match(hold.error, /上限16511円/);
  const go = await processQueueItem(mk(16000));
  assert.notEqual(go.code, "HOLD_PRICE_ABOVE_CAP");
  // 再確認（skipEconomics）では保留を使わず必ず照合し直す
  const rv = await processQueueItem(mk(17000), { skipEconomics: true });
  assert.notEqual(rv.code, "HOLD_PRICE_ABOVE_CAP");
  // 12時間より古い採算は使わない
  await db.run("UPDATE asin_economics SET observed_at = datetime('now', '-13 hours')");
  const old = await processQueueItem(mk(17000));
  assert.notEqual(old.code, "HOLD_PRICE_ABOVE_CAP");
});
