// =====================================================================
// 経路別の漏斗（2026-09-29 作り直し）: 同一期間・同一オファー集合・重複なしで、段階は必ず前の段階の部分集合
//   取得 → 正確な商品一致 → 現在価格で利益基準通過 → 購入可能 → 費用確認済み → 出品可能／申請必要 → 継続供給できる利益商品
//   ★旧集計（scripts/route-funnel.mjs 初版）の矛盾:
//     ・「利益基準通過」を照合結果(SAVED_*)だけで数え、正確な一致を条件にしていなかった（楽天特価: 一致0件なのに通過1件）
//     ・原因分析（overcap-by-group）は照合結果と価格データの有無で別の絞り込みをしていた（1,083件 ↔ 1,052件）
//     ・通過後の脱落理由を出していなかった
//   集合: crawl_queue の processed_at が期間内の行（offer_key ごとに1行＝重複なし）。
//   ★キューは最新の処理結果だけを持つため、期間後に再処理された商品は後の期間に移る。過去の「当時の値」は再計算不能。
// =====================================================================
import { all, get } from "./db.js";

export const VERIFIED_MATCH = ["JAN_VERIFIED", "MODEL_VERIFIED"];
export const CRITERIA = { minProfit: 1500, minRate: 10, minRoi: 15 };
export function routeLabel(source, route) {
  const s = source === "rakuten_api" ? "楽天" : source === "yahoo_api" ? "Yahoo!" : source === "wholesale" ? "卸" : source || "不明";
  if (route === "REVERSE") return "逆引き";
  if (route === "WHOLESALE") return "卸CSV";
  if (route === "SALE") return `${s} 特価検索`;
  if (route === "OUTLET") return `${s} アウトレット（在庫処分）`;
  return `${s} 通常検索`;
}
const STAGES = ["取得", "正確な商品一致", "現在価格で利益基準通過", "購入可能", "費用確認済み", "出品可能", "出品申請が必要", "継続供給できる利益商品"];

// 1件ずつ、どの段階まで進んだかと、止まった理由を決める（純粋関数）
export function stageOf(r) {
  const drop = (stage, why) => ({ reached: stage, why });
  if (r.result === "STALE_PRICE") return drop(0, "価格の期限切れで照合せず");
  if (!VERIFIED_MATCH.includes(r.last_match_status)) return drop(0, `一致せず・未確定（${r.result || "結果なし"}${r.last_match_status ? "/" + r.last_match_status : ""}）`);
  if (!r.f_id) return drop(1, `候補にならず（${r.result}）`);
  if (r.expired_at || r.cat === "EXPIRED" || r.cat === "EXCLUDED") return drop(1, `失効（${r.status_reason_code || "理由なし"}）`);
  const passes = r.profit >= CRITERIA.minProfit && r.profit_rate >= CRITERIA.minRate && (r.roi == null || r.roi >= CRITERIA.minRoi) && r.stress_drop10_ok !== 0 && r.stress_fee500_ok !== 0;
  if (!passes) return drop(1, "現在価格で利益基準に届かない");
  if (r.in_stock !== 1) return drop(2, r.in_stock === 0 ? "在庫なし" : "在庫不明");
  if (r.cat !== "VERIFIED_PROFIT" || r.unknown_costs) return drop(3, `費用確認待ち（${r.cat}${r.listing_status ? "・出品制限=" + r.listing_status : ""}）`);
  if (r.listing_status !== "ALLOWED" && r.listing_status !== "APPROVAL_REQUIRED") return drop(4, `出品不可・確認不能（${r.listing_status || "未確認"}）`);
  const listingStage = r.listing_status === "ALLOWED" ? 5 : 6;
  if (!(r.monthly_profit > 0)) return { reached: listingStage, why: "継続供給が未確認（数量不明＝月間利益0円）" };
  return { reached: 7, why: null, listingStage };
}

export async function strictFunnel(from, to) {
  const rows = await all(
    `SELECT q.offer_key, q.source, q.route, q.result, q.last_match_status, q.keepa_tokens, q.process_ms,
            f.id AS f_id, f.display_category AS cat, f.expired_at, f.status_reason_code, f.profit, f.profit_rate, f.roi, f.stress_drop10_ok, f.stress_fee500_ok,
            f.in_stock, f.listing_status, f.unknown_costs,
            (SELECT monthly_profit FROM supply_metrics s WHERE s.finding_id = f.id ORDER BY s.computed_at DESC LIMIT 1) AS monthly_profit
       FROM crawl_queue q LEFT JOIN findings f ON f.offer_key = q.offer_key
      WHERE q.processed_at >= ? AND q.processed_at < ?`,
    [from, to]
  );
  const by = {};
  for (const r of rows) {
    const k = routeLabel(r.source, r.route);
    const o = (by[k] ||= { counts: Object.fromEntries(STAGES.map((s) => [s, 0])), drops: {}, keepa: 0, ms: 0, msMissing: 0, monthlyProfit: 0 });
    o.keepa += Number(r.keepa_tokens || 0);
    if (r.process_ms == null) o.msMissing++; else o.ms += Number(r.process_ms);
    const st = stageOf(r);
    // 段階は入れ子: reached 以下の段階すべてに数える（出品可能と申請必要は枝分かれ）
    o.counts["取得"]++;
    if (st.reached >= 1) o.counts["正確な商品一致"]++;
    if (st.reached >= 2) o.counts["現在価格で利益基準通過"]++;
    if (st.reached >= 3) o.counts["購入可能"]++;
    if (st.reached >= 4) o.counts["費用確認済み"]++;
    const ls = st.reached === 7 ? st.listingStage : st.reached;
    if (ls === 5) o.counts["出品可能"]++;
    if (ls === 6) o.counts["出品申請が必要"]++;
    if (st.reached === 7) { o.counts["継続供給できる利益商品"]++; o.monthlyProfit += Number(r.monthly_profit || 0); }
    if (st.why) {
      const stageName = STAGES[Math.min(st.reached, 4)];
      (o.drops[stageName] ||= {})[st.why] = ((o.drops[stageName] ||= {})[st.why] || 0) + 1;
    }
  }
  for (const o of Object.values(by)) {
    o.hours = o.msMissing ? null : Math.round((o.ms / 3.6e6) * 100) / 100;
    o.timeNote = o.msMissing ? `再計算不能（処理時間の記録がない${o.msMissing}件を含む）` : null;
    o.per100Tokens = o.keepa ? Object.fromEntries(Object.entries(o.counts).map(([k, v]) => [k, Math.round((v / o.keepa) * 10000) / 100])) : null;
    o.perHour = o.hours ? Object.fromEntries(Object.entries(o.counts).map(([k, v]) => [k, Math.round((v / o.hours) * 100) / 100])) : null;
    // 検算: 段階は減っていく（出品可能＋申請必要 ≦ 費用確認済み）
    const c = o.counts;
    o.monotonic = c["取得"] >= c["正確な商品一致"] && c["正確な商品一致"] >= c["現在価格で利益基準通過"] && c["現在価格で利益基準通過"] >= c["購入可能"] && c["購入可能"] >= c["費用確認済み"] && c["費用確認済み"] >= c["出品可能"] + c["出品申請が必要"] && c["出品可能"] + c["出品申請が必要"] >= c["継続供給できる利益商品"];
  }
  const ws = await get("SELECT SUM(COALESCE(is_test,0)=0) AS real FROM wholesale_items").catch(() => null);
  if (!by["卸CSV"]) by["卸CSV"] = { note: Number(ws?.real || 0) ? "この期間の処理なし" : "実績0（実データ未接続）" };
  return { from, to, stages: STAGES, routes: by };
}
