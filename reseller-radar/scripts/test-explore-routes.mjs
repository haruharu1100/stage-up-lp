import { test } from "node:test";
import assert from "node:assert/strict";
import os from "os";
import path from "path";
import fs from "fs";

// テスト専用の使い捨てローカルDBに隔離する（本番Turso・開発DBに触れない）。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "explore-routes-test-"));
process.env.DATA_DIR = TMP;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;

const {
  EXPLORE_ROUTE,
  keywordFromTitle,
  buildDemandKeywords,
  buildSuccessSeeds,
  buildDemandCandidates,
  selectBoundaryTargets,
  planExploration,
  selectReverifyTargets,
  dropSoldOutFindings,
} = await import("../lib/explore-routes.mjs");
const { recordOfferObservation, markOfferOutOfStock } = await import("../lib/product-catalog.mjs");
const { run } = await import("../lib/db.js");

// ── 純粋関数 ──

test("keywordFromTitle: 記号/容量を落とし先頭数語を返す", () => {
  assert.equal(keywordFromTitle("【新品】タニタ 体重計 HD-660 500g ホワイト"), "新品 タニタ 体重計");
  assert.equal(keywordFromTitle(""), null);
  assert.equal(keywordFromTitle(null), null);
});

test("buildDemandKeywords: 月販しきい値未満は除外・重複排除", () => {
  const kws = buildDemandKeywords(
    [
      { title: "タニタ 体重計 HD-660", last_monthly_sales: 50 },
      { title: "タニタ 体重計 HD-660", last_monthly_sales: 40 }, // 重複
      { title: "オムロン 体温計", last_monthly_sales: 3 }, // しきい値未満
    ],
    { minMonthlySales: 10, cap: 20 }
  );
  assert.equal(kws.length, 1);
  assert.ok(kws[0].includes("タニタ"));
});

test("buildSuccessSeeds: 利益商品名から種を作る", () => {
  const seeds = buildSuccessSeeds([{ title: "象印 ポット CV-GB", last_profit: 2000 }]);
  assert.ok(seeds[0].includes("象印"));
});

test("buildDemandCandidates: 優先度昇順・kind=demand", () => {
  const c = buildDemandCandidates(["タニタ 体重計"], { cap: 40 });
  assert.ok(c.length > 0);
  assert.equal(c[0].kind, EXPLORE_ROUTE.DEMAND);
  for (let i = 1; i < c.length; i++) assert.ok(c[i].priority >= c[i - 1].priority);
});

test("selectBoundaryTargets: near最優先・古い順、staleでもnearでもない物は除外", () => {
  const now = new Date("2026-01-10T00:00:00Z");
  const items = [
    { source_url: "u_near", near_profit: 1, last_seen_at: "2026-01-09 23:00:00" }, // 新しいがnear
    { source_url: "u_old", near_profit: 0, last_seen_at: "2026-01-01 00:00:00" }, // 古い
    { source_url: "u_fresh", near_profit: 0, last_seen_at: "2026-01-09 23:30:00" }, // 新しい・not near → 除外
  ];
  const sel = selectBoundaryTargets(items, { staleHours: 24, now });
  const urls = sel.map((s) => s.source_url);
  assert.ok(urls.includes("u_near"));
  assert.ok(urls.includes("u_old"));
  assert.ok(!urls.includes("u_fresh"));
  assert.equal(sel[0].source_url, "u_near"); // near最優先
});

// ── DB ──

test("planExploration: 実データ(products)から候補を生成・貯める", async () => {
  // 需要の高い商品を1件作る（catalog経由）。
  await recordOfferObservation({
    asin: "B000DEMAND1",
    title: "タニタ 体重計 HD-660",
    supplier_name: "楽天",
    source_url: "https://rakuten.example/demand/1",
    buy_price: 1000,
    amazon_price: 2500,
    profit: 900,
    monthly_sales: 80,
  });
  const res = await planExploration({ cap: 30 });
  assert.ok(res.generated > 0, "候補が生成される");
  assert.ok(res.inserted > 0, "candidate_source_url に貯まる");
  assert.ok(res.routes.demandKeywords >= 1, "需要キーワードが実データから出る");
});

test("dropSoldOutFindings: 売切れ店の findings を掃除する", async () => {
  // FK制約のため、supplier→task を用意してから findings を入れる。
  await run("INSERT INTO suppliers (name, base_url) VALUES ('Yahoo検証', '')");
  const t = await run(
    "INSERT INTO tasks (name, supplier_id, url) VALUES ('検証タスク', 1, 'https://yahoo.example/list')"
  );
  await run(
    `INSERT INTO findings (task_id, supplier_name, product_name, asin, buy_price, amazon_price, product_url, is_deal)
     VALUES (?, 'Yahoo', '在庫処分品', 'B000SOLD01', 700, 1500, 'https://yahoo.example/sold/1', 1)`,
    [t.lastId]
  );
  // その店舗オファーを作って在庫なしにする。
  await recordOfferObservation({
    asin: "B000SOLD01",
    supplier_name: "Yahoo",
    source_url: "https://yahoo.example/sold/1",
    buy_price: 700,
    amazon_price: 1500,
    profit: 300,
  });
  await markOfferOutOfStock("https://yahoo.example/sold/1");
  const res = await dropSoldOutFindings();
  assert.ok(res.dropped >= 1, "売切れ候補が findings から消える");
});

test("selectReverifyTargets: DB照会が落ちない（空でも安全）", async () => {
  const targets = await selectReverifyTargets({ staleHours: 1, limit: 10 });
  assert.ok(Array.isArray(targets));
});
