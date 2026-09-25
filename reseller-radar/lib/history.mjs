// =====================================================================
// 探索履歴（product_history）と探索候補URL（candidate_source_url）の
// 読み書き・スコアリング・再確認間隔（next_check_at）を1か所に集約する。
//
// 設計方針（ユーザー指示に準拠）:
//   - 安全ゲート（gate.mjs / match.mjs）は一切ゆるめない。ここは“探索効率”だけを担う。
//   - 再確認間隔は最初はルールベース（AIが勝手に条件を変えない）。
//   - NEAR_PROFIT（あと少しで利益）は保存だけして、価格下落時の優先再確認に使う。
//     ＝ NEAR_PROFIT を「利益商品(A/B)」として画面に出すことは絶対にしない。
//   - candidate_source_url は無制限自動追加しない（重複チェック後 priority 付きで貯める）。
// =====================================================================

import { run, get, all } from "./db.js";
import { GATE_CATEGORY } from "./gate.mjs";
import { AUTO_ELIGIBLE_STATUSES } from "./match.mjs";

// ── 再確認間隔（時間）: ルールベース。過去実績・惜しさ・赤字の深さで変える。 ──
export const RECHECK_HOURS = Object.freeze({
  PROFIT_RECENT: 12, // 過去に利益が出た → 6〜24hの中間
  PROFIT_VOLATILE: 6, // 過去利益＋価格変動が大きい → 短周期
  NEAR_PROFIT: 48, // 惜しい → 1〜3日
  LOSS_SMALL: 7 * 24, // 赤字（小） → 7日
  LOSS_LARGE: 14 * 24, // 大幅赤字 → 14〜30日の下限
  OUT_OF_STOCK: 5 * 24, // 在庫切れ → 3〜7日
  DEFAULT: 3 * 24, // その他（未照合・情報不足） → 3日
});

// NEAR_PROFIT 判定のしきい値（gate.mjs の本ゲートより「甘い側」だが保存専用）。
export const NEAR_PROFIT_CONFIG = Object.freeze({
  profitWithin: 500, // 利益があと +500円 で最低利益(1500)に届く
  minRoi: 10, // ROI 10%以上（本ゲートは15%）
  priceGapPct: 0.1, // 仕入があと10%下がれば利益ゲート通過見込み
});

/**
 * NEAR_PROFIT かどうかを判定する（保存専用・画面表示には使わない）。
 * 前提: 商品一致は確認済み（AUTO_ELIGIBLE）であること。未確認は NEAR にしない（誤商品を優遇しないため）。
 * @param {object} args
 *   - gateCategory  classifyDeal の category
 *   - profit        calculateProfit 結果（grossProfit/roi/profitRate）
 *   - matchStatus   match_status
 *   - buyPrice      仕入価格
 *   - config        しきい値上書き
 * @returns {{near:boolean, reason:string|null}}
 */
export function classifyNearProfit({ gateCategory, profit, matchStatus, buyPrice } = {}, config = {}) {
  const c = { ...NEAR_PROFIT_CONFIG, ...config };
  // すでに利益候補(A/B)ならNEARではない。
  if (gateCategory === GATE_CATEGORY.AUTO_PROFIT || gateCategory === GATE_CATEGORY.ESTIMATED_PROFIT) {
    return { near: false, reason: null };
  }
  // 商品一致が未確認なら NEAR にしない（誤商品を再確認優先にしても危険なだけ）。
  if (!AUTO_ELIGIBLE_STATUSES.has(matchStatus)) return { near: false, reason: null };
  const p = profit || {};
  if (p.grossProfit == null) return { near: false, reason: null };
  const net = Number(p.grossProfit);
  const roi = p.roi == null ? null : Number(p.roi);
  const reasons = [];

  // ① 利益があと少し（+500円以内）で最低利益に届く（ただし現状で黒字方向であること）。
  if (net > 0 && net < 1500 && net >= 1500 - c.profitWithin) {
    reasons.push(`利益あと${1500 - net}円`);
  }
  // ② ROIは基準(10%)以上あるが本ゲート(15%)未満 → 価格次第で届く。
  if (roi != null && roi >= c.minRoi && roi < 15) {
    reasons.push(`ROI${roi}%(基準未満)`);
  }
  // ③ 仕入があと10%下がれば最低利益に届く見込み（買値×10% が不足額を上回る）。
  if (net > 0 && net < 1500 && buyPrice && buyPrice * c.priceGapPct >= 1500 - net) {
    reasons.push("あと10%値下げで到達見込み");
  }

  if (!reasons.length) return { near: false, reason: null };
  return { near: true, reason: reasons.join("/").slice(0, 80) };
}

/**
 * 次回いつ再確認するか（ISO文字列）をルールベースで決める。
 * @param {object} args
 *   - profitStatus  "PROFIT"|"NEAR_PROFIT"|"LOSS"|"OUT_OF_STOCK"|null
 *   - net           純利益（赤字の深さ判定用）
 *   - priceVolatile 価格変動が大きいか（真なら短周期）
 * @param {Date} now 基準時刻（テスト用）
 * @returns {string} datetime('now', ...) 相当のISO
 */
export function computeNextCheckAt({ profitStatus, net, priceVolatile } = {}, now = new Date()) {
  let hours = RECHECK_HOURS.DEFAULT;
  switch (profitStatus) {
    case "PROFIT":
      hours = priceVolatile ? RECHECK_HOURS.PROFIT_VOLATILE : RECHECK_HOURS.PROFIT_RECENT;
      break;
    case "NEAR_PROFIT":
      hours = RECHECK_HOURS.NEAR_PROFIT;
      break;
    case "OUT_OF_STOCK":
      hours = RECHECK_HOURS.OUT_OF_STOCK;
      break;
    case "LOSS":
      // 大幅赤字（-2000円超）は長く寝かせる。
      hours = net != null && Number(net) <= -2000 ? RECHECK_HOURS.LOSS_LARGE : RECHECK_HOURS.LOSS_SMALL;
      break;
    default:
      hours = RECHECK_HOURS.DEFAULT;
  }
  return new Date(now.getTime() + hours * 3600 * 1000).toISOString();
}

// 仕入れ元URLから商品IDらしき部分を抜く（重複判定の補助）。
export function supplierProductIdFromUrl(url) {
  const u = String(url || "");
  // 楽天: item.rakuten.co.jp/{shop}/{code}/
  let m = u.match(/item\.rakuten\.co\.jp\/([^/]+)\/([^/?#]+)/i);
  if (m) return `rakuten:${m[1]}:${m[2]}`;
  // Yahoo: store.shopping.yahoo.co.jp/{shop}/{code}.html
  m = u.match(/shopping\.yahoo\.co\.jp\/([^/]+)\/([^/?#]+)/i);
  if (m) return `yahoo:${m[1]}:${m[2]}`;
  // 汎用: 末尾のパス
  m = u.match(/\/([^/?#]+)\/?(?:[?#]|$)/);
  return m ? m[1] : u.slice(0, 120);
}

/**
 * 探索履歴を1件 upsert する（supplier_url をキーに）。
 * @param {object} rec
 */
export async function upsertProductHistory(rec = {}) {
  const url = rec.supplierUrl || rec.supplier_url;
  if (!url) return { skipped: true };
  const spid = rec.supplierProductId || supplierProductIdFromUrl(url);
  const now = new Date();
  const nextCheck = rec.nextCheckAt || computeNextCheckAt({
    profitStatus: rec.profitStatus,
    net: rec.profit,
    priceVolatile: rec.priceVolatile,
  }, now);

  const existing = await get("SELECT id, check_count, first_seen_at FROM product_history WHERE supplier_url = ?", [url]);
  if (existing) {
    await run(
      `UPDATE product_history SET
         supplier=?, supplier_product_id=?, title=?, jan=?, jan_confidence=?,
         model=?, model_confidence=?, asin=?, last_checked_at=datetime('now'),
         last_supplier_price=?, last_amazon_price=?, last_conservative_price=?,
         last_match_status=?, last_profit_status=?, last_profit=?, last_roi=?,
         near_profit=?, near_reason=?, check_count=check_count+1, next_check_at=?
       WHERE supplier_url=?`,
      [
        rec.supplier || null, spid, rec.title || null, rec.jan || null, rec.janConfidence || null,
        rec.model || null, rec.modelConfidence || null, rec.asin || null,
        rec.supplierPrice ?? null, rec.amazonPrice ?? null, rec.conservativePrice ?? null,
        rec.matchStatus || null, rec.profitStatus || null, rec.profit ?? null, rec.roi ?? null,
        rec.nearProfit ? 1 : 0, rec.nearReason || null, nextCheck, url,
      ]
    );
    return { updated: true, id: existing.id };
  }
  const res = await run(
    `INSERT INTO product_history
       (supplier, supplier_url, supplier_product_id, title, jan, jan_confidence,
        model, model_confidence, asin, last_checked_at,
        last_supplier_price, last_amazon_price, last_conservative_price,
        last_match_status, last_profit_status, last_profit, last_roi,
        near_profit, near_reason, check_count, next_check_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'),
             ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    [
      rec.supplier || null, url, spid, rec.title || null, rec.jan || null, rec.janConfidence || null,
      rec.model || null, rec.modelConfidence || null, rec.asin || null,
      rec.supplierPrice ?? null, rec.amazonPrice ?? null, rec.conservativePrice ?? null,
      rec.matchStatus || null, rec.profitStatus || null, rec.profit ?? null, rec.roi ?? null,
      rec.nearProfit ? 1 : 0, rec.nearReason || null, nextCheck,
    ]
  );
  return { inserted: true, id: res.lastId };
}

// この商品を今すぐ再確認すべきか（next_check_at が過ぎている or 未記録なら true）。
export async function isDueForRecheck(url, now = new Date()) {
  const row = await get("SELECT next_check_at FROM product_history WHERE supplier_url = ?", [url]);
  if (!row || !row.next_check_at) return true;
  const t = Date.parse(row.next_check_at);
  return !isFinite(t) || t <= now.getTime();
}

// ── 探索候補URL（candidate_source_url） ──

// 候補URLを1件足す（重複はスキップ）。無制限自動追加を避けるため、呼び出し側で件数を絞る前提。
export async function addCandidateSourceUrl(rec = {}) {
  if (!rec.url) return { skipped: true };
  const existing = await get("SELECT id FROM candidate_source_url WHERE url = ?", [rec.url]);
  if (existing) return { duplicate: true, id: existing.id };
  const res = await run(
    `INSERT INTO candidate_source_url
       (url, supplier_name, kind, discovered_from, priority, status)
     VALUES (?, ?, ?, ?, ?, 'candidate')`,
    [rec.url, rec.supplierName || null, rec.kind || null, rec.discoveredFrom || null, rec.priority ?? 5]
  );
  return { inserted: true, id: res.lastId };
}

// 候補URLの探索成果を反映してスコアを更新する。
//   score = profit_rate*100 + estimated_profit_count*20 + verified_count*3 + near_profit_count*1
//   （利益に直結する成果を強く重み付け。検索枠の配分に使う）
export async function recordSourceUrlOutcome(url, { checked = 0, verified = 0, estimatedProfit = 0, nearProfit = 0 } = {}) {
  if (!url) return { skipped: true };
  const row = await get("SELECT * FROM candidate_source_url WHERE url = ?", [url]);
  if (!row) {
    await addCandidateSourceUrl({ url, kind: "observed" });
  }
  await run(
    `UPDATE candidate_source_url SET
       checked_count = checked_count + ?,
       verified_count = verified_count + ?,
       estimated_profit_count = estimated_profit_count + ?,
       near_profit_count = near_profit_count + ?,
       last_crawled_at = datetime('now')
     WHERE url = ?`,
    [checked, verified, estimatedProfit, nearProfit, url]
  );
  const cur = await get("SELECT * FROM candidate_source_url WHERE url = ?", [url]);
  const score = sourceUrlScore(cur);
  await run("UPDATE candidate_source_url SET score = ? WHERE url = ?", [score, url]);
  return { score };
}

// URLスコア（利益成果を重視）。
export function sourceUrlScore(row = {}) {
  const checked = Number(row.checked_count || 0);
  const verified = Number(row.verified_count || 0);
  const est = Number(row.estimated_profit_count || 0);
  const near = Number(row.near_profit_count || 0);
  const profitRate = checked > 0 ? est / checked : 0;
  return Math.round((profitRate * 100 + est * 20 + verified * 3 + near * 1) * 10) / 10;
}

// supplier別スコア（product_history から集計）。source_url同様、利益成果を重視。
export async function computeSupplierScores() {
  const rows = await all(
    `SELECT supplier,
            COUNT(*) AS checked,
            SUM(CASE WHEN last_match_status IN ('JAN_VERIFIED','MODEL_VERIFIED') THEN 1 ELSE 0 END) AS verified,
            SUM(CASE WHEN last_profit_status='PROFIT' THEN 1 ELSE 0 END) AS profit,
            SUM(near_profit) AS near,
            AVG(CASE WHEN last_profit_status='PROFIT' THEN last_profit END) AS avg_profit,
            AVG(CASE WHEN last_profit_status='PROFIT' THEN last_roi END) AS avg_roi
     FROM product_history
     WHERE supplier IS NOT NULL
     GROUP BY supplier`
  );
  return rows.map((r) => {
    const checked = Number(r.checked || 0);
    const profit = Number(r.profit || 0);
    const profitRate = checked > 0 ? profit / checked : 0;
    const score = Math.round((profitRate * 100 + profit * 20 + Number(r.verified || 0) * 3 + Number(r.near || 0)) * 10) / 10;
    return {
      supplier: r.supplier,
      checked,
      verified: Number(r.verified || 0),
      profit,
      near: Number(r.near || 0),
      profitRate: Math.round(profitRate * 1000) / 10,
      avgProfit: r.avg_profit != null ? Math.round(Number(r.avg_profit)) : null,
      avgRoi: r.avg_roi != null ? Math.round(Number(r.avg_roi) * 10) / 10 : null,
      score,
    };
  }).sort((a, b) => b.score - a.score);
}
