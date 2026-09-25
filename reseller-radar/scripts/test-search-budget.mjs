import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createSearchBudget,
  recordHttp,
  recordTaskDone,
  observeTokens,
  shouldStop,
  remainingMs,
  summarizeBudget,
} from "../lib/search-budget.mjs";

test("時間超過で停止する", () => {
  const t0 = 1_000_000;
  const b = createSearchBudget({ maxMs: 1000, tokenFloor: 0 }, t0);
  assert.equal(shouldStop(b, { now: t0 + 500 }).stop, false);
  const r = shouldStop(b, { now: t0 + 1000 });
  assert.equal(r.stop, true);
  assert.equal(r.reason, "time");
});

test("タスク数超過で停止する", () => {
  const b = createSearchBudget({ maxTasks: 2, maxMs: 0, tokenFloor: 0 }, 0);
  recordTaskDone(b);
  assert.equal(shouldStop(b, { now: 1 }).stop, false);
  recordTaskDone(b);
  assert.equal(shouldStop(b, { now: 1 }).reason, "tasks");
});

test("HTTP超過で停止する", () => {
  const b = createSearchBudget({ maxHttp: 3, maxMs: 0, tokenFloor: 0 }, 0);
  recordHttp(b, 2);
  assert.equal(shouldStop(b, { now: 1 }).stop, false);
  recordHttp(b, 1);
  assert.equal(shouldStop(b, { now: 1 }).reason, "http");
});

test("トークンfloor割れで停止する", () => {
  const b = createSearchBudget({ tokenFloor: 40, maxMs: 0 }, 0);
  assert.equal(shouldStop(b, { now: 1, tokensLeft: 100 }).stop, false);
  assert.equal(shouldStop(b, { now: 1, tokensLeft: 39 }).reason, "tokens");
});

test("トークン取得不可(null)ではトークン理由で止めない（不明は継続）", () => {
  const b = createSearchBudget({ tokenFloor: 40, maxMs: 0 }, 0);
  const r = shouldStop(b, { now: 1, tokensLeft: null });
  assert.equal(r.stop, false);
  assert.equal(b.tokensLeftLast, null);
});

test("remainingMs は負にならない／無制限はInfinity", () => {
  const b = createSearchBudget({ maxMs: 1000 }, 0);
  assert.equal(remainingMs(b, 400), 600);
  assert.equal(remainingMs(b, 5000), 0);
  const b2 = createSearchBudget({ maxMs: 0 }, 0);
  assert.equal(remainingMs(b2, 5000), Infinity);
});

test("summarizeBudget は要約を返す", () => {
  const b = createSearchBudget({ maxMs: 1000, maxTasks: 5 }, 0);
  recordTaskDone(b, 2);
  recordHttp(b, 7);
  observeTokens(b, 88);
  const s = summarizeBudget(b, 300);
  assert.equal(s.tasksDone, 2);
  assert.equal(s.httpCount, 7);
  assert.equal(s.tokensLeftLast, 88);
  assert.equal(s.elapsedMs, 300);
  assert.equal(s.remainingMs, 700);
});
