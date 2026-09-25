// =====================================================================
// 新規探索「4経路」の配線（Ver3.0 §14）。既存の探索部品（explore.mjs /
// history.mjs / product-catalog.mjs）を、実データ起点で自動的に回す。
// ---------------------------------------------------------------------
// 4経路:
//   1) DEMAND   … Amazon需要の逆引き。よく売れている商品(月販多)の名前を種に、
//                 それを安く売っていそうな仕入れ先の検索URLを作る。
//   2) SALE     … セール/型落ち/在庫処分/アウトレット（explore.buildSaleCandidates）。
//   3) BOUNDARY … 境界の再確認。惜しい(NEAR_PROFIT)や在庫切れ間近など、
//                 状況が変われば利益になり得る候補を優先的に再確認対象に選ぶ。
//   4) SUCCESS  … 成功隣接。過去に利益が出たブランド/ジャンルを種に、近傍を広げる。
//
// 設計方針（ユーザー指示・Ver3.0準拠）:
//   - 安全ゲート（gate.mjs / match.mjs）は一切ゆるめない。ここは“探索の入口”だけ。
//   - 無制限自動追加はしない（cap＋重複排除）。取れない値は0/推測で埋めない。
//   - 追記専用。findings は「売切れ/古い」候補の掃除以外は触らない（本番非破壊）。
//   - 種(seed)は必ず実データ由来（products/product_history）。静的ジャンル固定はしない。
// =====================================================================

import { all, run } from "./db.js";
import { buildSaleCandidates, PRIORITY_SUPPLIERS } from "./explore.mjs";
import { addCandidateSourceUrl } from "./history.mjs";

export const EXPLORE_ROUTE = Object.freeze({
  DEMAND: "demand",
  SALE: "sale",
  BOUNDARY: "boundary",
  SUCCESS: "success",
});

// ── 純粋関数（DB非依存・テスト対象）──

// 商品名から「検索語」を作る（先頭のブランド/型番らしい数語だけ＝広すぎ/狭すぎを避ける）。
// 記号・容量・色などのノイズは落とす。空になれば null。
export function keywordFromTitle(title, maxWords = 3) {
  const t = String(title || "")
    .replace(/[【】\[\]（）()｜|/／,、。！!?？:：;；]/g, " ")
    .replace(/\b\d+(?:\.\d+)?(?:ml|l|g|kg|mm|cm|inch|インチ|枚|個|本|台|色|GB|TB|W)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return null;
  const words = t.split(" ").filter((w) => w && w.length >= 2);
  if (!words.length) return null;
  return words.slice(0, maxWords).join(" ");
}

// Route1 DEMAND：月販が多い商品名 → 検索語（重複排除・cap）。
//   products: [{ title, last_monthly_sales }]
export function buildDemandKeywords(products = [], { minMonthlySales = 10, cap = 20 } = {}) {
  const out = [];
  const seen = new Set();
  for (const p of products) {
    if (Number(p?.last_monthly_sales || 0) < minMonthlySales) continue;
    const kw = keywordFromTitle(p.title);
    if (!kw || seen.has(kw)) continue;
    seen.add(kw);
    out.push(kw);
    if (out.length >= cap) break;
  }
  return out;
}

// Route4 SUCCESS：過去に利益が出た商品名 → 隣接探索の種（検索語）。
//   rows: [{ title, last_profit }]
export function buildSuccessSeeds(rows = [], { cap = 20 } = {}) {
  const out = [];
  const seen = new Set();
  for (const r of rows) {
    const kw = keywordFromTitle(r.title, 2); // 成功隣接は少し広めに（2語）
    if (!kw || seen.has(kw)) continue;
    seen.add(kw);
    out.push(kw);
    if (out.length >= cap) break;
  }
  return out;
}

// Route1 DEMAND の候補URL（種の検索語を、優先仕入れ先の“新品・安い順”検索へ）。
export function buildDemandCandidates(keywords = [], { cap = 40 } = {}) {
  const out = [];
  const seen = new Set();
  outer: for (const kw of keywords) {
    for (const sup of PRIORITY_SUPPLIERS) {
      const url = sup.build(kw);
      if (seen.has(url)) continue;
      seen.add(url);
      out.push({
        url,
        supplierName: sup.name,
        kind: EXPLORE_ROUTE.DEMAND,
        discoveredFrom: `demand:${kw}`,
        priority: sup.priority,
      });
      if (out.length >= cap) break outer;
    }
  }
  return out.sort((a, b) => a.priority - b.priority);
}

// Route3 BOUNDARY：状況が変われば利益になり得る候補を再確認対象に選ぶ（純粋）。
//   items: [{ source_url, near_profit, last_in_stock, last_seen_at }]
//   staleHours 以上見ていない、または near_profit の候補を、優先度順に返す。
export function selectBoundaryTargets(items = [], { staleHours = 24, now = new Date(), limit = 50 } = {}) {
  const cutoff = now.getTime() - staleHours * 3600 * 1000;
  const scored = [];
  for (const it of items) {
    if (!it || !it.source_url) continue;
    const seen = Date.parse(String(it.last_seen_at || "").replace(" ", "T"));
    const stale = !isFinite(seen) || seen <= cutoff;
    const near = Number(it.near_profit) === 1;
    if (!stale && !near) continue;
    // near は最優先、次に古いもの。
    const score = (near ? 1000 : 0) + (isFinite(seen) ? Math.floor((cutoff - seen) / 3600000) : 999);
    scored.push({ source_url: it.source_url, near, stale, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}

// ── DB orchestration ──

// 4経路の候補URLを実データから生成し、candidate_source_url に貯める（重複排除・cap）。
//   ★無制限には増やさない。DEMAND/SUCCESS/SALE をまとめて cap 件までに丸める。
export async function planExploration({ cap = 60 } = {}) {
  // Route1 DEMAND：需要（月販）が高い商品の名前を種にする。
  const demandProducts = await all(
    `SELECT title, last_monthly_sales FROM products
     WHERE title IS NOT NULL AND last_monthly_sales IS NOT NULL
     ORDER BY last_monthly_sales DESC LIMIT 200`
  );
  const demandKeywords = buildDemandKeywords(demandProducts, { minMonthlySales: 10, cap: 15 });
  const demandCandidates = buildDemandCandidates(demandKeywords, { cap: Math.floor(cap / 3) });

  // Route4 SUCCESS：過去に利益が出た商品の名前を種にする（隣接を広げる）。
  const successRows = await all(
    `SELECT title, last_profit FROM product_history
     WHERE last_profit_status = 'PROFIT' AND title IS NOT NULL
     ORDER BY last_profit DESC LIMIT 200`
  );
  const successSeeds = buildSuccessSeeds(successRows, { cap: 15 });

  // Route2 SALE：セール/型落ち/在庫処分。成功ブランドがあればそれを起点に、無ければ既定seed。
  const saleCandidates = buildSaleCandidates({
    brands: successSeeds.length ? successSeeds : undefined,
    cap: Math.floor(cap / 3),
  });

  // まとめて cap 件に丸める（DEMAND→SALE→の順で優先）。
  const all4 = [...demandCandidates, ...saleCandidates].slice(0, cap);

  let inserted = 0;
  let duplicate = 0;
  for (const c of all4) {
    const r = await addCandidateSourceUrl(c);
    if (r.inserted) inserted++;
    else if (r.duplicate) duplicate++;
  }
  return {
    generated: all4.length,
    inserted,
    duplicate,
    routes: {
      demand: demandCandidates.length,
      sale: saleCandidates.length,
      demandKeywords: demandKeywords.length,
      successSeeds: successSeeds.length,
    },
  };
}

// Route3 BOUNDARY：再確認すべき候補（惜しい/古い）を選ぶ（DB）。
export async function selectReverifyTargets({ staleHours = 24, limit = 50 } = {}) {
  const rows = await all(
    `SELECT supplier_url AS source_url, near_profit, last_checked_at AS last_seen_at, 1 AS last_in_stock
     FROM product_history
     WHERE supplier_url IS NOT NULL
     ORDER BY (next_check_at IS NULL) DESC, next_check_at ASC
     LIMIT 500`
  );
  return selectBoundaryTargets(rows, { staleHours, limit });
}

// 売切れ（在庫なし）と分かっている店舗オファーに対応する findings を掃除する（自動脱落）。
//   source_offers.last_in_stock=0 の URL に一致する findings 行を消す。
//   ★findings は表示用スナップショット。売れない/買えない候補を残さない＝誤仕入れ防止。
export async function dropSoldOutFindings() {
  const rows = await all(
    "SELECT source_url FROM source_offers WHERE last_in_stock = 0 AND source_url IS NOT NULL"
  );
  let dropped = 0;
  for (const r of rows) {
    const res = await run("DELETE FROM findings WHERE product_url = ? OR source_url = ?", [
      r.source_url,
      r.source_url,
    ]);
    dropped += res.changes || 0;
  }
  return { checked: rows.length, dropped };
}
