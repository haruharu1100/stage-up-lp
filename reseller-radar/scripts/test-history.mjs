// 探索履歴ロジックの単体テスト（DB非依存の純粋関数のみ）
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyNearProfit,
  computeNextCheckAt,
  supplierProductIdFromUrl,
  sourceUrlScore,
  RECHECK_HOURS,
} from "../lib/history.mjs";

test("NEAR_PROFIT: 一致確認済み＋利益あと少し(+500円以内)は near=true", () => {
  const r = classifyNearProfit({
    gateCategory: "EXCLUDED",
    profit: { grossProfit: 1200, roi: 12, profitRate: 9 },
    matchStatus: "JAN_VERIFIED",
    buyPrice: 8000,
  });
  assert.equal(r.near, true);
  assert.ok(r.reason);
});

test("NEAR_PROFIT: 商品一致が未確認なら near=false（誤商品を優遇しない）", () => {
  const r = classifyNearProfit({
    gateCategory: "EXCLUDED",
    profit: { grossProfit: 1200, roi: 12 },
    matchStatus: "NAME_UNVERIFIED",
    buyPrice: 8000,
  });
  assert.equal(r.near, false);
});

test("NEAR_PROFIT: すでに利益候補(A/B)なら near=false", () => {
  const r = classifyNearProfit({
    gateCategory: "ESTIMATED_PROFIT",
    profit: { grossProfit: 3000, roi: 30 },
    matchStatus: "JAN_VERIFIED",
    buyPrice: 8000,
  });
  assert.equal(r.near, false);
});

test("NEAR_PROFIT: 赤字（利益<=0）は near=false", () => {
  const r = classifyNearProfit({
    gateCategory: "EXCLUDED",
    profit: { grossProfit: -500, roi: -5 },
    matchStatus: "JAN_VERIFIED",
    buyPrice: 8000,
  });
  assert.equal(r.near, false);
});

test("再確認間隔: 過去利益は12h・大幅赤字は14日・在庫切れは5日", () => {
  const now = new Date("2026-09-06T00:00:00Z");
  const profit = computeNextCheckAt({ profitStatus: "PROFIT", net: 3000 }, now);
  assert.equal(profit, new Date(now.getTime() + RECHECK_HOURS.PROFIT_RECENT * 3600e3).toISOString());
  const bigLoss = computeNextCheckAt({ profitStatus: "LOSS", net: -3000 }, now);
  assert.equal(bigLoss, new Date(now.getTime() + RECHECK_HOURS.LOSS_LARGE * 3600e3).toISOString());
  const oos = computeNextCheckAt({ profitStatus: "OUT_OF_STOCK" }, now);
  assert.equal(oos, new Date(now.getTime() + RECHECK_HOURS.OUT_OF_STOCK * 3600e3).toISOString());
});

test("再確認間隔: 価格変動大の利益品は短周期(6h)", () => {
  const now = new Date("2026-09-06T00:00:00Z");
  const v = computeNextCheckAt({ profitStatus: "PROFIT", net: 3000, priceVolatile: true }, now);
  assert.equal(v, new Date(now.getTime() + RECHECK_HOURS.PROFIT_VOLATILE * 3600e3).toISOString());
});

test("supplierProductId: 楽天/Yahooの店舗+商品コードを抽出", () => {
  assert.equal(supplierProductIdFromUrl("https://item.rakuten.co.jp/tanita/bc705n/"), "rakuten:tanita:bc705n");
  assert.equal(
    supplierProductIdFromUrl("https://store.shopping.yahoo.co.jp/shop/xt5300.html"),
    "yahoo:shop:xt5300.html"
  );
});

test("sourceUrlScore: 利益成果を強く重み付けする", () => {
  const low = sourceUrlScore({ checked_count: 10, verified_count: 2, estimated_profit_count: 0, near_profit_count: 0 });
  const high = sourceUrlScore({ checked_count: 10, verified_count: 2, estimated_profit_count: 3, near_profit_count: 1 });
  assert.ok(high > low);
});
