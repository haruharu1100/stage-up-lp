// product_history / candidate_source_url のDB書き込みを、隔離したローカルDBで検証する。
// 本番（共有クラウドDB）には一切触れない：TURSO未設定＋一時DATA_DIRで起動すること。
//   実行例: DATA_DIR=$(mktemp -d) node scripts/test-history-db.mjs
import assert from "node:assert/strict";
import {
  upsertProductHistory,
  isDueForRecheck,
  addCandidateSourceUrl,
  recordSourceUrlOutcome,
  computeSupplierScores,
} from "../lib/history.mjs";
import { all } from "../lib/db.js";

if (process.env.TURSO_DATABASE_URL) {
  console.error("！中止：TURSO_DATABASE_URLが設定されています（共有クラウドDBに書き込む恐れ）。ローカルで実行してください。");
  process.exit(1);
}

// 1) 新規insert
let r = await upsertProductHistory({
  supplier: "楽天",
  supplierUrl: "https://item.rakuten.co.jp/tanita/bc768/",
  title: "タニタ BC-768",
  jan: "4904785041790",
  janConfidence: "high",
  matchStatus: "JAN_VERIFIED",
  profitStatus: "LOSS",
  profit: -300,
  roi: -3,
  supplierPrice: 7980,
});
assert.ok(r.inserted, "1件目はinsert");

// 2) 同一URLはupdate（重複行を作らない）＋check_count加算
r = await upsertProductHistory({
  supplier: "楽天",
  supplierUrl: "https://item.rakuten.co.jp/tanita/bc768/",
  title: "タニタ BC-768",
  matchStatus: "JAN_VERIFIED",
  profitStatus: "PROFIT",
  profit: 2000,
  roi: 25,
  supplierPrice: 6980,
});
assert.ok(r.updated, "2回目はupdate");
const rows = await all("SELECT * FROM product_history WHERE supplier_url = ?", ["https://item.rakuten.co.jp/tanita/bc768/"]);
assert.equal(rows.length, 1, "重複行なし");
assert.equal(Number(rows[0].check_count), 2, "check_count=2");
assert.equal(rows[0].last_profit_status, "PROFIT", "最新の利益状態が反映");

// 3) next_check_at が未来（利益品→12h後付近）で、再確認はまだ不要
const due = await isDueForRecheck("https://item.rakuten.co.jp/tanita/bc768/");
assert.equal(due, false, "利益品は12h後まで再確認不要");

// 4) NEAR_PROFIT 保存
await upsertProductHistory({
  supplier: "Yahoo",
  supplierUrl: "https://store.shopping.yahoo.co.jp/x/near1.html",
  title: "惜しい商品",
  matchStatus: "JAN_VERIFIED",
  profitStatus: "NEAR_PROFIT",
  profit: 1200,
  roi: 12,
  nearProfit: true,
  nearReason: "利益あと300円",
});
const near = await all("SELECT * FROM product_history WHERE near_profit = 1");
assert.equal(near.length, 1, "NEAR_PROFIT 1件保存");

// 5) 候補URL：追加と重複スキップ
let c = await addCandidateSourceUrl({ url: "https://search.rakuten.co.jp/search/mall/?f=1&sale", supplierName: "楽天", kind: "sale", priority: 3 });
assert.ok(c.inserted, "候補URL insert");
c = await addCandidateSourceUrl({ url: "https://search.rakuten.co.jp/search/mall/?f=1&sale" });
assert.ok(c.duplicate, "重複はスキップ");

// 6) 候補URLの成果反映→scoreが上がる
await recordSourceUrlOutcome("https://search.rakuten.co.jp/search/mall/?f=1&sale", { checked: 10, verified: 4, estimatedProfit: 2, nearProfit: 1 });
const cand = await all("SELECT * FROM candidate_source_url WHERE url = ?", ["https://search.rakuten.co.jp/search/mall/?f=1&sale"]);
assert.ok(Number(cand[0].score) > 0, "成果でscore>0");
assert.equal(Number(cand[0].estimated_profit_count), 2, "estimated_profit_count=2");

// 7) supplier別スコア集計
const scores = await computeSupplierScores();
assert.ok(scores.length >= 2, "supplier別スコアが集計される");

console.log("test-history-db: 全チェック合格 ✅");
for (const s of scores) console.log(`  supplier=${s.supplier} checked=${s.checked} verified=${s.verified} profit=${s.profit} score=${s.score}`);
process.exit(0);
