// ブランド別の「出品許可の申請候補表」（2026-09-27〜）
//   出品許可が必要なブランドのうち、許可さえあれば利益条件（利益1,500円・利益率10%）を数字の上で満たした商品が
//   どれだけあったかを並べる。★未確認費用（送料・梱包・返品引当）は0円とした上限の見込み＝利益の確定ではない。
//   出力: 画面 + docs/仕入れセンサー_ブランド申請候補表.md（上書き）
import fs from "node:fs";
import { all } from "../lib/db.js";
import { PROFIT_CONFIG } from "../lib/profit.mjs";

const rows = await all(`
  SELECT l.brand_key, b.brand_label, b.status AS brand_status, b.allowed, b.approval, b.restricted,
         l.asin, l.status AS asin_status, e.sale_price, e.costs_ex_buy, e.match_status,
         (SELECT MIN(q.price) FROM crawl_queue q WHERE q.last_asin = l.asin AND q.processed_at > datetime('now','-7 days')) AS best_buy,
         (SELECT COUNT(*) FROM crawl_queue q WHERE q.last_asin = l.asin AND q.processed_at > datetime('now','-7 days')) AS offers,
         (SELECT MAX(f.rank_drops_30) FROM findings f WHERE f.asin = l.asin) AS rank_drops,
         (SELECT MAX(f.market_monthly_sold) FROM findings f WHERE f.asin = l.asin) AS monthly_sold
  FROM asin_listing l JOIN brand_listing b ON b.brand_key = l.brand_key
  LEFT JOIN asin_economics e ON e.asin = l.asin
  WHERE b.status IN ('APPROVAL_REQUIRED','MIXED')`);
const by = {};
for (const r of rows) {
  const g = (by[r.brand_key] ||= { brand: r.brand_label || r.brand_key, status: r.brand_status, allowed: r.allowed, approval: r.approval, restricted: r.restricted, asins: 0, priced: 0, pass: 0, bestProfit: null, bestAsin: null, demand: 0, offers: 0 });
  g.asins++;
  g.offers += Number(r.offers || 0);
  if (r.rank_drops) g.demand = Math.max(g.demand, Number(r.rank_drops));
  if (r.sale_price && r.costs_ex_buy != null && r.best_buy) {
    g.priced++;
    const profit = Number(r.sale_price) - Number(r.costs_ex_buy) - Number(r.best_buy);
    const rate = (profit / Number(r.sale_price)) * 100;
    if (profit >= PROFIT_CONFIG.minProfitAmount && rate >= PROFIT_CONFIG.minProfitRate) g.pass++;
    if (g.bestProfit == null || profit > g.bestProfit) { g.bestProfit = Math.round(profit); g.bestAsin = r.asin; }
  }
}
const list = Object.values(by).sort((a, b) => b.pass - a.pass || (b.bestProfit ?? -1e9) - (a.bestProfit ?? -1e9));
const now = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
const lines = [
  `# 仕入れセンサー ブランド申請候補表（${now} 時点・自動生成）`,
  "",
  "- 対象: この出品アカウントで「出品許可が必要」と判定されたブランド（Amazon SP-APIの出品制限を読み取りで確認）",
  "- 「利益条件を満たした商品」= 直近7日に見つかった最安の仕入れ値で、利益1,500円以上かつ利益率10%以上（**未確認費用〈仕入送料・納品送料・梱包・返品引当〉を0円とした上限の見込み**。ROI・値下がり耐性は未判定）",
  "- ★利益の確定ではありません。許可が取れても、費用の実額を入れて再確認するまで「再確認済み利益商品」にはなりません。",
  "- 申請に必要な書類（請求書の枚数・期間など）はブランドごとに違い、セラーセントラルの申請画面に表示されます。",
  "",
  "| 順位 | ブランド | 状態 | 確認した商品 | 許可が必要 | 出品可能 | 価格が分かった商品 | 利益条件を満たした商品 | 最大の見込み利益(上限) | 代表ASIN | 30日ランキング変動(最大) |",
  "|---|---|---|---|---|---|---|---|---|---|---|",
  ...list.map((g, i) => `| ${i + 1} | ${g.brand} | ${g.status === "MIXED" ? "商品により異なる" : "許可が必要"} | ${g.asins} | ${g.approval} | ${g.allowed} | ${g.priced} | ${g.pass} | ${g.bestProfit != null ? g.bestProfit.toLocaleString() + "円" : "—"} | ${g.bestAsin || "—"} | ${g.demand || "—"} |`),
  "",
  `ブランド数: ${list.length}（うち利益条件を満たした商品があるブランド: ${list.filter((g) => g.pass > 0).length}）`,
];
fs.mkdirSync("docs", { recursive: true });
fs.writeFileSync("docs/仕入れセンサー_ブランド申請候補表.md", lines.join("\n") + "\n");
console.log(lines.slice(0, 40).join("\n"));
process.exit(0);
