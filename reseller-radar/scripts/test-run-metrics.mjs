import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createRunMetrics,
  addDrop,
  addGateReasons,
  estimateKeepaTokensUsed,
  computeRunRates,
  DROP_REASON,
} from "../lib/run-metrics.mjs";

test("createRunMetrics は0初期化された計測を返す", () => {
  const m = createRunMetrics();
  assert.equal(m.extracted, 0);
  assert.equal(m.candidates, 0);
  assert.equal(m.matched, 0);
  assert.equal(m.drops[DROP_REASON.NO_MATCH], 0);
  assert.equal(m.timedOut, false);
});

test("addDrop は既知の理由だけ加算し、未知は無視する", () => {
  const m = createRunMetrics();
  addDrop(m, DROP_REASON.DUPLICATE_ASIN);
  addDrop(m, DROP_REASON.DUPLICATE_ASIN);
  addDrop(m, "UNKNOWN_CODE"); // 壊れない
  assert.equal(m.drops[DROP_REASON.DUPLICATE_ASIN], 2);
});

test("addGateReasons はゲート除外の細目を数える", () => {
  const m = createRunMetrics();
  addGateReasons(m, ["赤字", "マージン不足"]);
  addGateReasons(m, ["赤字"]);
  addGateReasons(m, null); // 壊れない
  assert.equal(m.gateReasonCounts["赤字"], 2);
  assert.equal(m.gateReasonCounts["マージン不足"], 1);
});

test("estimateKeepaTokensUsed は refill を補正した概算を返す", () => {
  // before=100, after=80, refill=5/分, 60秒経過 → 100 + 5×1 − 80 = 25
  assert.equal(estimateKeepaTokensUsed(100, 80, 5, 60000), 25);
});

test("estimateKeepaTokensUsed は負値を0に丸める", () => {
  // 100 + 5×1 − 120 = −15 → 0（マイナス消費にしない）
  assert.equal(estimateKeepaTokensUsed(100, 120, 5, 60000), 0);
});

test("estimateKeepaTokensUsed は取れない値なら null（でっち上げない）", () => {
  assert.equal(estimateKeepaTokensUsed(null, 80, 5, 60000), null);
  assert.equal(estimateKeepaTokensUsed(100, null, 5, 60000), null);
});

test("computeRunRates は割合を計算し、分母0は null", () => {
  const m = createRunMetrics();
  m.candidates = 10;
  m.identified = 4;
  m.lookedUp = 10;
  m.matched = 5;
  m.drops[DROP_REASON.DUPLICATE_ASIN] = 1;
  const r = computeRunRates(m);
  assert.equal(r.identifierRate, 0.4);
  assert.equal(r.matchRate, 0.5);
  assert.equal(r.duplicateRate, 0.2); // 1/5

  const empty = computeRunRates(createRunMetrics());
  assert.equal(empty.identifierRate, null);
  assert.equal(empty.matchRate, null);
  assert.equal(empty.duplicateRate, null);
});
