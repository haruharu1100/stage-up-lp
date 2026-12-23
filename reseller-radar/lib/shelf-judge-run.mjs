// =====================================================================
// 棚写真スキャン S4: 採用された ISBN を analyzeBook に渡し、色を割り当てる
// ---------------------------------------------------------------------
//  色:
//    赤   = 採用 かつ verdict が buy
//    橙   = 採用 かつ verdict が hold で、理由が売れ行き側（HISTORY_SHORT / HISTORY_STALE / BASELINE_UNSET）だけ
//           （hold に来る時点で価格・利益は合格している＝lib/book-judge.mjs の末尾）
//    黄   = 照合で決められなかったもの（巻数不明・版が特定できない・取り消し など）。判定はしない。黄を赤にする道は無い
//    灰   = 読取不可・索引に無い・skip・unknown・上限超過・失敗
//  ・同じISBNは1回だけ判定。上限（既定60）を超えた分は灰「上限により未判定」。
//  ・失敗した背表紙は灰にして続行。
//  ・analyzeBook の deps（client など）は差し替え可能。spSearchByTerm は使わない。履歴の書き込み（record）はしない。
// =====================================================================
import { analyzeBook } from "./book-judge-run.mjs";

export const HOLD_SALES_CODES = Object.freeze(["HISTORY_SHORT", "HISTORY_STALE", "BASELINE_UNSET"]);

export const REASON_JA = Object.freeze({
  HISTORY_SHORT: "売れ行きの履歴が足りません",
  HISTORY_STALE: "売れ行きの履歴が古いです",
  BASELINE_UNSET: "売れ行きの基準が未設定です",
  SPAPI_NOT_CONFIGURED: "Amazonの接続設定がありません",
  ASIN_NOT_FOUND: "AmazonでこのISBNが見つかりません",
  ASIN_AMBIGUOUS: "AmazonでこのISBNの商品が複数あり決められません",
  LOSS: "赤字です",
  PROFIT_BELOW_MIN: "利益が基準に届きません",
  RATE_BELOW_MIN: "利益率が基準に届きません",
  ROI_BELOW_MIN: "ROIが基準に届きません",
  SALES_BELOW_BASELINE: "売れ行きが基準に届きません",
  FEES_UNKNOWN: "手数料が分かりません",
  COSTS_UNKNOWN: "費用が分かりません",
  NO_PRIME_MINT: "売価の基準になる出品がありません",
});
const ja = (c) => REASON_JA[c] || c;

export const CATEGORY_JA = Object.freeze({
  accepted: "採用",
  undecided: "読めたが決められなかった",
  unreadable: "読めなかった（切り分け不可）",
  ocr_failed: "読めなかった（文字）",
  not_in_index: "索引に該当なし",
  judge_gray: "判定の結果、買わない／不明",
  limit: "上限により未判定",
  match_error: "照合でエラー（システムの不具合）",
  error: "判定に失敗",
});

const yen = (n) => (typeof n === "number" ? "¥" + Math.round(n).toLocaleString("en-US") : "");

// 照合の結果1件（matches.json の要素）と spines.json の status から、判定前の色と区分を決める
export function baseColor(m, spineStatus) {
  if (spineStatus && spineStatus !== "ok") return { color: "gray", category: "unreadable", reason: `読取不可（${spineStatus}）` };
  if (m.decision === "skipped") return { color: "gray", category: "unreadable", reason: m.reason };
  if (m.matchError) return { color: "gray", category: "match_error", reason: m.reason };
  if (m.decision === "accept" && m.isbn13) return { color: null, category: "accepted", reason: m.reason };
  if (m.decision === "maybe") return { color: "yellow", category: "undecided", reason: m.reason };
  // none: 文字が読めなかったのか、索引に無いのか
  if (/読めません|信頼度が低/.test(m.reason || "")) return { color: "gray", category: "ocr_failed", reason: m.reason };
  return { color: "gray", category: "not_in_index", reason: m.reason };
}

export function colorFromResult(r) {
  if (!r) return { color: "gray", why: "判定結果なし" };
  if (r.verdict === "buy") return { color: "red", why: "買い（価格・利益・売れ行きとも合格）" };
  if (r.verdict === "hold") {
    const codes = r.holdReasons || [];
    if (codes.length && codes.every((c) => HOLD_SALES_CODES.includes(c))) return { color: "orange", why: "価格・利益は合格。売れ行きだけ未判定（" + codes.map(ja).join("・") + "）" };
    return { color: "gray", why: "保留（" + codes.map(ja).join("・") + "）" };
  }
  const codes = (r.verdict === "skip" ? r.failures : r.unknownReasons) || r.reasons || [];
  return { color: "gray", why: (r.verdict === "skip" ? "買わない: " : "不明: ") + (codes.length ? codes.map(ja).join("・") : r.verdict) };
}

/**
 * @param matches  matches.json（Python S3 の出力）
 * @param spines   spines.json
 * @param opts     { buy, supplierShipping, inboundShipping, packingCost, allowanceCost, maxJudge, overrides, salesBaseline, saveRawDir }
 * @param deps     { client, getConfirmedFees, loadRankRows, analyze, offersNote(asin) }
 * @returns verdicts[]
 */
export async function judgeShelf(matches, spines, opts = {}, deps = {}) {
  const analyze = deps.analyze || analyzeBook;
  const maxJudge = opts.maxJudge ?? 60;
  const stat = new Map((spines || []).map((s) => [s.id, s.status]));
  const bySpine = new Map(matches.map((m) => [m.spineId, m]));
  const costs = {
    buyPrice: opts.buy,
    supplierShipping: opts.supplierShipping ?? 0,
    inboundShipping: opts.inboundShipping,
    packingCost: opts.packingCost,
    allowanceCost: opts.allowanceCost,
  };
  const cache = new Map(); // isbn → { r|error }
  let judged = 0;
  const out = [];
  const order = (spines && spines.length ? spines.map((s) => s.id) : matches.map((m) => m.spineId));
  for (const id of order) {
    const m = bySpine.get(id) || { spineId: id, decision: "skipped", reason: "照合に進んでいません", candidates: [] };
    const b = baseColor(m, stat.get(id));
    const v = { spineId: id, color: b.color, category: b.category, reason: b.reason, isbn13: null, asin: null, verdict: null, holdReasons: [], salePrice: null, profit: null, offersNote: null, label: null, candidates: m.candidates || [], decision: m.decision, volumeVerify: !!m.volumeVerify };
    if (b.category !== "accepted") { out.push(v); continue; }
    v.isbn13 = m.isbn13;
    let entry = cache.get(m.isbn13);
    if (!entry) {
      if (judged >= maxJudge) { v.color = "gray"; v.category = "limit"; v.reason = "上限により未判定"; out.push(v); continue; }
      judged++;
      try {
        const r = await analyze(m.isbn13, { ...costs, overrides: opts.overrides, salesBaseline: opts.salesBaseline, saveRawDir: opts.saveRawDir, record: false }, { client: deps.client, getConfirmedFees: deps.getConfirmedFees, loadRankRows: deps.loadRankRows });
        entry = { r, note: r && r.asin && deps.offersNote ? deps.offersNote(r.asin) : null };
      } catch (e) {
        entry = { error: e && e.code ? e.code : "ERROR" }; // 例外の文言には何が入るか分からないので出さない
      }
      cache.set(m.isbn13, entry);
    }
    if (entry.error) { v.color = "gray"; v.category = "error"; v.reason = "判定に失敗しました（" + entry.error + "）"; out.push(v); continue; }
    const c = colorFromResult(entry.r);
    v.color = c.color;
    v.category = c.color === "gray" ? "judge_gray" : "accepted";
    v.reason = c.why;
    v.verdict = entry.r.verdict;
    v.holdReasons = entry.r.holdReasons || [];
    v.asin = entry.r.asin || null;
    v.salePrice = entry.r.salePrice ?? null;
    v.profit = entry.r.profit ? { grossProfit: entry.r.profit.grossProfit, profitRate: entry.r.profit.profitRate } : null;
    v.offersNote = entry.note;
    if (v.color === "red" || v.color === "orange") v.label = `${v.asin ? v.asin.slice(-4) : "----"} ${yen(v.salePrice)} 巻は目で確認`;
    out.push(v);
  }
  return out;
}
