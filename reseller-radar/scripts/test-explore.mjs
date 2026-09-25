// セール探索URL生成の単体テスト（純粋関数）
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSaleCandidates, SALE_MODIFIERS } from "../lib/explore.mjs";

test("cap で件数が頭打ちになる", () => {
  const c = buildSaleCandidates({ cap: 10 });
  assert.ok(c.length <= 10);
  assert.ok(c.length > 0);
});

test("URLは重複しない", () => {
  const c = buildSaleCandidates({ cap: 200 });
  const urls = c.map((x) => x.url);
  assert.equal(new Set(urls).size, urls.length);
});

test("priority昇順（良い仕入れ先が先頭）", () => {
  const c = buildSaleCandidates({ cap: 200 });
  for (let i = 1; i < c.length; i++) assert.ok(c[i].priority >= c[i - 1].priority);
  // 先頭は最優先(Yahoo=1)
  assert.equal(c[0].priority, 1);
});

test("既定ではフリマ/オークションを含めない", () => {
  const c = buildSaleCandidates({ cap: 200 });
  assert.ok(!c.some((x) => /ヤフオク|メルカリ|ラクマ/.test(x.supplierName)));
});

test("includeLowPriority で少量だけフリマ/オークションを含む", () => {
  const c = buildSaleCandidates({ cap: 500, includeLowPriority: true });
  assert.ok(c.some((x) => /ヤフオク|メルカリ/.test(x.supplierName)));
});

test("中古語を含む起点ブランドは除外", () => {
  const c = buildSaleCandidates({ brands: ["タニタ 中古", "タニタ"], cap: 200 });
  assert.ok(!c.some((x) => /中古/.test(decodeURIComponent(x.url))));
});

test("kind=sale、discoveredFromに起点が入る", () => {
  const c = buildSaleCandidates({ brands: ["タニタ"], modifiers: ["アウトレット"], cap: 20 });
  assert.ok(c.every((x) => x.kind === "sale"));
  assert.ok(c.every((x) => x.discoveredFrom.includes("タニタ")));
});
