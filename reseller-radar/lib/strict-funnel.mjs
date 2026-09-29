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
// ★2026-09-29夜 本人指定: 順番に絞るのは「購入可能」まで。その先は各商品について
//   費用（費用確認済み／費用待ち）と 出品区分（出品可能／申請必要／出品不可／確認不能）を別々に記録・表示する
//   （費用待ちだからといって申請候補や出品不可が表から消えないようにする）。継続供給も別の軸（継続／単発／未確認）。
const STAGES = ["取得", "正確な商品一致", "現在価格で利益基準通過", "購入可能"];
export const LISTING = { ALLOWED: "出品可能", APPROVAL_REQUIRED: "申請必要", RESTRICTED: "出品不可" };
export const listingLabel = (s) => LISTING[s] || "確認不能";
export const costLabel = (r) => (r.cat === "VERIFIED_PROFIT" && !r.unknown_costs ? "費用確認済み" : "費用待ち");
export const supplyLabel = (r) => (r.one_off || r.supply_type === "ONE_OFF" ? "単発" : r.monthly_profit > 0 ? "継続供給" : "継続未確認");

// 1件ずつ、購入可能までのどの段階まで進んだかと、止まった理由を決める（純粋関数）
export function stageOf(r) {
  const drop = (stage, why) => ({ reached: stage, why });
  if (r.result === "STALE_PRICE") return drop(0, "価格の期限切れで照合せず");
  if (!VERIFIED_MATCH.includes(r.last_match_status)) return drop(0, `一致せず・未確定（${r.result || "結果なし"}${r.last_match_status ? "/" + r.last_match_status : ""}）`);
  if (!r.f_id) return drop(1, `候補にならず（${r.result}）`);
  if (r.expired_at || r.cat === "EXPIRED" || r.cat === "EXCLUDED") return drop(1, `失効（${r.status_reason_code || "理由なし"}）`);
  const passes = r.profit >= CRITERIA.minProfit && r.profit_rate >= CRITERIA.minRate && (r.roi == null || r.roi >= CRITERIA.minRoi) && r.stress_drop10_ok !== 0 && r.stress_fee500_ok !== 0;
  if (!passes) return drop(1, "現在価格で利益基準に届かない");
  if (r.in_stock !== 1) return drop(2, r.in_stock === 0 ? "在庫なし" : "在庫不明");
  return { reached: 3, why: null, cost: costLabel(r), listing: listingLabel(r.listing_status), supply: supplyLabel(r) };
}

export async function strictFunnel(from, to) {
  const rows = await all(
    `SELECT q.offer_key, q.source, q.route, q.result, q.last_match_status, q.keepa_tokens, q.process_ms,
            f.id AS f_id, f.display_category AS cat, f.expired_at, f.status_reason_code, f.profit, f.profit_rate, f.roi, f.stress_drop10_ok, f.stress_fee500_ok,
            f.in_stock, f.listing_status, f.unknown_costs, f.product_name, f.supply_type, f.purchasable_qty,
            (SELECT reappear_days_7d FROM supply_metrics s WHERE s.finding_id = f.id ORDER BY s.day DESC LIMIT 1) AS reappear_days,
            (SELECT shops_same_band FROM supply_metrics s WHERE s.finding_id = f.id ORDER BY s.day DESC LIMIT 1) AS shops,
            (SELECT unit_profit_confirmed FROM supply_metrics s WHERE s.finding_id = f.id ORDER BY s.day DESC LIMIT 1) AS unit_profit,
            (SELECT monthly_profit FROM supply_metrics s WHERE s.finding_id = f.id ORDER BY s.day DESC LIMIT 1) AS monthly_profit,
            (SELECT one_off FROM supply_metrics s WHERE s.finding_id = f.id ORDER BY s.day DESC LIMIT 1) AS one_off
       FROM crawl_queue q LEFT JOIN findings f ON f.offer_key = q.offer_key
      WHERE q.processed_at >= ? AND q.processed_at < ?`,
    [from, to]
  );
  const by = {};
  for (const r of rows) {
    const k = routeLabel(r.source, r.route);
    const o = (by[k] ||= { counts: Object.fromEntries(STAGES.map((s) => [s, 0])), matrix: {}, supply: {}, items: [], drops: {}, keepa: 0, ms: 0, msMissing: 0, monthlyProfit: 0 });
    o.keepa += Number(r.keepa_tokens || 0);
    if (r.process_ms == null) o.msMissing++; else o.ms += Number(r.process_ms);
    const st = stageOf(r);
    for (let i = 0; i <= st.reached; i++) o.counts[STAGES[i]]++;
    if (st.reached === 3) {
      // 購入可能な商品は、費用×出品区分の表に必ず1回だけ入る（どちらかが未確定でも消えない）
      const key = `${st.cost}×${st.listing}`;
      o.matrix[key] = (o.matrix[key] || 0) + 1;
      o.supply[st.supply] = (o.supply[st.supply] || 0) + 1;
      if (st.supply === "継続供給") o.monthlyProfit += Number(r.monthly_profit || 0);
      o.items.push({ id: r.f_id, name: String(r.product_name || "").slice(0, 30), cost: st.cost, listing: st.listing, supply: st.supply,
        費用込み利益: r.unit_profit ?? "未確認", 今買える数量: r.purchasable_qty ?? "不明", 継続の根拠: r.reappear_days != null ? `7日中${r.reappear_days}日見えた・上限以下の店${r.shops}（継続の証明ではない）` : "記録なし" });
    } else {
      const stageName = STAGES[st.reached];
      (o.drops[stageName] ||= {})[st.why] = ((o.drops[stageName] ||= {})[st.why] || 0) + 1;
    }
  }
  for (const o of Object.values(by)) {
    o.hours = o.msMissing ? null : Math.round((o.ms / 3.6e6) * 100) / 100;
    o.timeNote = o.msMissing ? `再計算不能（処理時間の記録がない${o.msMissing}件を含む）` : null;
    const c = o.counts;
    const sum = (m) => Object.values(m).reduce((a, b) => a + b, 0);
    // 検算: 段階は減っていく／購入可能の件数＝費用×出品区分の表の合計＝継続供給の軸の合計（どの商品も消えない）
    o.monotonic = c["取得"] >= c["正確な商品一致"] && c["正確な商品一致"] >= c["現在価格で利益基準通過"] && c["現在価格で利益基準通過"] >= c["購入可能"] && sum(o.matrix) === c["購入可能"] && sum(o.supply) === c["購入可能"];
    const extra = { 費用確認済み: sumWhere(o.matrix, "費用確認済み"), 出品可能: sumWhere(o.matrix, "出品可能"), 申請必要: sumWhere(o.matrix, "申請必要"), 継続供給: o.supply["継続供給"] || 0 };
    const all4 = { ...c, ...extra };
    o.per100Tokens = o.keepa ? Object.fromEntries(Object.entries(all4).map(([k, v]) => [k, Math.round((v / o.keepa) * 10000) / 100])) : null;
    o.perHour = o.hours ? Object.fromEntries(Object.entries(all4).map(([k, v]) => [k, Math.round((v / o.hours) * 100) / 100])) : null;
  }
  const ws = await get("SELECT SUM(COALESCE(is_test,0)=0) AS real FROM wholesale_items").catch(() => null);
  if (!by["卸CSV"]) by["卸CSV"] = { note: Number(ws?.real || 0) ? "この期間の処理なし" : "実績0（実データ未接続）" };
  return { from, to, stages: STAGES, routes: by };
}
function sumWhere(m, word) {
  return Object.entries(m).filter(([k]) => k.includes(word)).reduce((a, [, v]) => a + v, 0);
}
