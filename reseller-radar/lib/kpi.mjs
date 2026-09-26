// =====================================================================
// KPI（日別・日本時間）— 2026-09-25〜
//   主指標 primary_kpi = その日に初めて見つかり、日の終わり時点でも「再確認済み利益候補」のまま
//   （失効していない）重複なし商品（ASIN）の数。要確認・条件付き・失効・古い結果は含めない。
//   取れない値は null（0で埋めない）。
// =====================================================================
import { get, all, run } from "./db.js";

const JST = "'+9 hours'";

export function todayJst(now = new Date()) {
  return new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

export async function computeKpiForDay(day = todayJst()) {
  const inDay = (col) => `date(${col}, ${JST}) = ?`;
  const n = async (sql, args = [day]) => {
    const r = await get(sql, args);
    const v = r ? Object.values(r)[0] : null;
    return v == null ? 0 : Number(v);
  };

  // 取得（正常・失敗・正当な0件・認証/規約待ち）
  // task_count があれば（まとめて記録した行）そのタスク数で数える
  const fetchRows = await all(`SELECT outcome, SUM(COALESCE(task_count, 1)) AS c FROM source_fetch_log WHERE ${inDay("fetched_at")} GROUP BY outcome`, [day]);
  const fo = Object.fromEntries(fetchRows.map((r) => [r.outcome, Number(r.c)]));
  const waitingKeys = ["WAITING_CREDENTIALS", "TERMS_UNVERIFIED", "PROHIBITED"];
  const fetch_ok = fo.OK || 0;
  const fetch_empty = fo.EMPTY_RESULT || 0;
  const fetch_waiting = waitingKeys.reduce((a, k) => a + (fo[k] || 0), 0);
  const fetch_failed = Object.entries(fo).filter(([k]) => !["OK", "EMPTY_RESULT", ...waitingKeys].includes(k)).reduce((a, [, v]) => a + v, 0);

  // 新規・再発見（店舗オファー単位で保存したうち、ASINで重複を除く）
  const new_products = await n(`SELECT COUNT(DISTINCT asin) FROM findings WHERE offer_key IS NOT NULL AND ${inDay("first_found_at")}`);
  const rediscovered_products = await n(
    `SELECT COUNT(DISTINCT asin) FROM findings WHERE offer_key IS NOT NULL AND rediscovered = 1 AND ${inDay("found_at")} AND date(first_found_at, ${JST}) < ?`,
    [day, day]
  );

  // 照合とキュー
  const matched = await n(`SELECT COUNT(*) FROM crawl_queue WHERE ${inDay("processed_at")}`);
  const qs = await get(`SELECT SUM(status='pending') AS p, MIN(CASE WHEN status='pending' THEN enqueued_at END) AS o FROM crawl_queue`);
  const queue_pending = Number(qs?.p || 0);
  const queue_oldest_wait_min = qs && qs.o ? Math.round((Date.now() - Date.parse(String(qs.o).replace(" ", "T") + "Z")) / 60000) : null;

  // 候補（現在の状態）
  const verified = await all(
    `SELECT asin, profit, purchasable_qty FROM findings WHERE display_category = 'VERIFIED_PROFIT' AND expired_at IS NULL`
  , []);
  const verified_candidates = new Set(verified.map((r) => r.asin)).size;
  const expected_profit_sum = verified.reduce((a, r) => a + (Number(r.profit) || 0), 0);
  const purchasable_qty_known = verified.filter((r) => r.purchasable_qty != null).length;
  const cond = await all(`SELECT unknown_costs, gate_reasons, asin FROM findings WHERE display_category = 'CONDITIONAL' AND expired_at IS NULL`, []);
  const conditional_candidates = new Set(cond.map((r) => r.asin)).size;
  const breakdown = {};
  for (const r of cond) {
    for (const k of String(r.unknown_costs || "").split(",").filter(Boolean)) breakdown[k] = (breakdown[k] || 0) + 1;
    if (/在庫を確認できない/.test(r.gate_reasons || "")) breakdown.inStock = (breakdown.inStock || 0) + 1;
  }

  // Keepa（実消費・キャッシュ命中）
  const ku = await get(`SELECT tokens_consumed, cache_hits, cache_misses FROM keepa_usage_daily WHERE day = ?`, [day]);
  const keepa_tokens = ku ? Number(ku.tokens_consumed) : null;
  const hm = ku ? Number(ku.cache_hits) + Number(ku.cache_misses) : 0;
  const keepa_cache_hit_rate = hm ? Math.round((Number(ku.cache_hits) / hm) * 1000) / 10 : null;

  // 失効の内訳
  const ex = await all(`SELECT reason_code, COUNT(*) AS c FROM candidate_status_log WHERE new_status = 'EXPIRED' AND ${inDay("decided_at")} GROUP BY reason_code`, [day]);
  const exMap = Object.fromEntries(ex.map((r) => [r.reason_code, Number(r.c)]));
  const pick = (codes) => codes.reduce((a, c) => a + (exMap[c] || 0), 0);
  const expired_price = pick(["PRICE_MISREAD", "PRICE_UP", "AMAZON_PRICE_DOWN"]);
  const expired_mismatch = pick(["MISMATCH", "SET_MISMATCH", "CONDITION"]);
  const expired_cost = pick(["MARGIN_FAIL", "COST_UNKNOWN"]);
  const expired_other = Object.values(exMap).reduce((a, v) => a + v, 0) - expired_price - expired_mismatch - expired_cost;

  // 初回結果表示時間（検索ボタン）
  const fr = await get(
    `SELECT MIN((julianday(first_result_at) - julianday(started_at)) * 86400) AS s FROM search_runs WHERE first_result_at IS NOT NULL AND ${inDay("started_at")}`,
    [day]
  );
  const first_result_sec = fr && fr.s != null ? Math.round(Number(fr.s)) : null;

  // 主指標
  // ★2026-09-26 本人指定の主指標: 再確認済み・出品可能・必要費用を反映済み（未確認費用なし）の新規利益商品数（重複なしASIN）
  const primary_kpi = await n(
    `SELECT COUNT(DISTINCT asin) FROM findings WHERE display_category = 'VERIFIED_PROFIT' AND expired_at IS NULL
       AND listing_status = 'ALLOWED' AND COALESCE(unknown_costs, '') = '' AND ${inDay("first_found_at")}`
  );

  const route_metrics = await computeRouteMetrics(day);
  const alloc_metrics = await computeAllocMetrics(`date(processed_at, '+9 hours') = '${day}'`, `date(f.first_found_at, '+9 hours') = '${day}'`);
  const report = await dailyReport(day, { primary_kpi, keepa_tokens, queue_pending });

  const rec = {
    day, fetch_ok, fetch_failed, fetch_empty, fetch_waiting, new_products, rediscovered_products, matched,
    queue_pending, queue_oldest_wait_min, verified_candidates, conditional_candidates,
    conditional_breakdown: JSON.stringify(breakdown), expected_profit_sum, purchasable_qty_known,
    keepa_tokens, keepa_cache_hit_rate, expired_price, expired_mismatch, expired_cost, expired_other,
    first_result_sec, primary_kpi, detail_json: JSON.stringify({ fetchOutcomes: fo, expiredByCode: exMap }),
    route_metrics_json: JSON.stringify(route_metrics), report_json: JSON.stringify(report), alloc_metrics_json: JSON.stringify(alloc_metrics),
  };
  const keys = Object.keys(rec);
  await run(
    `INSERT INTO kpi_daily (${keys.join(",")}, computed_at) VALUES (${keys.map(() => "?").join(",")}, datetime('now'))
     ON CONFLICT(day) DO UPDATE SET ${keys.filter((k) => k !== "day").map((k) => `${k}=excluded.${k}`).join(", ")}, computed_at=excluded.computed_at`,
    keys.map((k) => rec[k])
  );
  return rec;
}

// その日の経過時間（時間）。過去日は24、今日は0時からの経過。
function hoursOf(day) {
  if (day !== todayJst()) return 24;
  const now = new Date(Date.now() + 9 * 3600 * 1000);
  return Math.max(0.25, now.getUTCHours() + now.getUTCMinutes() / 60);
}
const per = (a, b, k = 100) => (b ? Math.round((a / b) * k * 100) / 100 : null);

// 経路（SALE/OUTLET/NORMAL）× 取得元ごとの流入・処理・待ち・歩留まり（2026-09-26〜）
//   verified = その日に初めて見つかり、今も「再確認済み利益候補」の重複なしASIN（要確認・条件付きは数えない）
export async function computeRouteMetrics(day = todayJst()) {
  const JSTd = (c) => `date(${c}, '+9 hours') = ?`;
  const h = hoursOf(day);
  const key = "COALESCE(route,'UNKNOWN') AS route, COALESCE(source,'?') AS source";
  const inflow = await all(`SELECT ${key}, COUNT(*) AS c FROM crawl_queue WHERE ${JSTd("first_enqueued_at")} GROUP BY 1,2`, [day]);
  const requeued = await all(
    `SELECT ${key}, COUNT(*) AS c FROM crawl_queue WHERE ${JSTd("enqueued_at")} AND (first_enqueued_at IS NULL OR date(first_enqueued_at,'+9 hours') < ?) GROUP BY 1,2`,
    [day, day]
  );
  const processed = await all(
    `SELECT ${key}, COUNT(*) AS c, SUM(COALESCE(keepa_tokens,0)) AS tokens FROM crawl_queue WHERE ${JSTd("processed_at")} AND result IS NOT NULL AND status IN ('done','failed') GROUP BY 1,2`,
    [day]
  );
  const results = await all(
    `SELECT ${key}, result, COUNT(*) AS c FROM crawl_queue WHERE ${JSTd("processed_at")} AND result IS NOT NULL GROUP BY 1,2,3`,
    [day]
  );
  const waits = await all(`SELECT ${key}, COUNT(*) AS pending, MIN(enqueued_at) AS oldest FROM crawl_queue WHERE status='pending' GROUP BY 1,2`);
  const verified = await all(
    `SELECT COALESCE(f.route, q.route, 'UNKNOWN') AS route, COALESCE(q.source,'?') AS source, COUNT(DISTINCT f.asin) AS c
     FROM findings f LEFT JOIN crawl_queue q ON q.offer_key = f.offer_key
     WHERE f.display_category = 'VERIFIED_PROFIT' AND f.expired_at IS NULL AND f.listing_status = 'ALLOWED' AND COALESCE(f.unknown_costs,'') = ''
       AND ${JSTd("f.first_found_at")} GROUP BY 1,2`,
    [day]
  );
  const others = await all(
    `SELECT COALESCE(f.route, q.route, 'UNKNOWN') AS route, COALESCE(q.source,'?') AS source, f.display_category AS cat, COUNT(DISTINCT f.asin) AS c
     FROM findings f LEFT JOIN crawl_queue q ON q.offer_key = f.offer_key
     WHERE f.display_category IN ('CONDITIONAL','MANUAL_REVIEW') AND f.expired_at IS NULL AND ${JSTd("f.first_found_at")} GROUP BY 1,2,3`,
    [day]
  );
  const out = {};
  const slot = (r) => (out[`${r.route}|${r.source}`] ||= { route: r.route, source: r.source, newInflow: 0, requeued: 0, processed: 0, keepaTokens: 0, pending: 0, oldestWaitMin: null, verified: 0, conditional: 0, manualReview: 0, results: {} });
  for (const r of inflow) slot(r).newInflow = Number(r.c);
  for (const r of requeued) slot(r).requeued = Number(r.c);
  for (const r of processed) Object.assign(slot(r), { processed: Number(r.c), keepaTokens: Number(r.tokens || 0) });
  for (const r of results) slot(r).results[r.result] = Number(r.c);
  for (const r of waits) Object.assign(slot(r), { pending: Number(r.pending), oldestWaitMin: r.oldest ? Math.round((Date.now() - Date.parse(String(r.oldest).replace(" ", "T") + "Z")) / 60000) : null });
  for (const r of verified) slot(r).verified = Number(r.c);
  for (const r of others) slot(r)[r.cat === "CONDITIONAL" ? "conditional" : "manualReview"] = Number(r.c);
  for (const m of Object.values(out)) {
    m.inflowPerHour = Math.round(((m.newInflow + m.requeued) / h) * 10) / 10;
    m.processedPerHour = Math.round((m.processed / h) * 10) / 10;
    m.verifiedPer100Matches = per(m.verified, m.processed);
    m.verifiedPer100Tokens = per(m.verified, m.keepaTokens);
    m.verifiedPerHour = Math.round((m.verified / h) * 100) / 100;
  }
  return { day, hours: Math.round(h * 10) / 10, rows: Object.values(out).sort((a, b) => (a.route + a.source).localeCompare(b.route + b.source)) };
}

// 毎日の報告の6項目（本人指定 2026-09-26）
//   ⑥ 実際に買える状態だった割合 = その日に再確認した候補のうち、失効せず（在庫あり・価格条件を維持）残った割合
export async function dailyReport(day, { primary_kpi, keepa_tokens, queue_pending }) {
  const JSTd = (c) => `date(${c}, '+9 hours') = ?`;
  // ① 流入 = その日にキューへ入った件数（新規＋価格変更・再確認時期による再投入）。うち初登場は first_enqueued_at（2026-09-26〜記録）
  const inflow = await get(`SELECT COUNT(*) AS c FROM crawl_queue WHERE ${JSTd("enqueued_at")}`, [day]);
  const firstSeen = await get(`SELECT COUNT(*) AS c FROM crawl_queue WHERE ${JSTd("first_enqueued_at")}`, [day]);
  const processed = await get(`SELECT COUNT(*) AS c FROM crawl_queue WHERE ${JSTd("processed_at")} AND result IS NOT NULL AND status IN ('done','failed')`, [day]);
  const rv = await all(
    `SELECT reason_code, new_status FROM candidate_status_log WHERE ${JSTd("decided_at")} AND decided_by IN ('ui','daily-reverify','reverify')`,
    [day]
  );
  const reverified = rv.length;
  // 候補の失効率 = 当日失効した候補 ÷（当日失効 ＋ 日の終わりに有効な候補）
  const expiredToday = await get(`SELECT COUNT(DISTINCT target_id) AS c FROM candidate_status_log WHERE new_status = 'EXPIRED' AND ${JSTd("decided_at")}`, [day]);
  const activeNow = await get(`SELECT COUNT(*) AS c FROM findings WHERE display_category IN ('VERIFIED_PROFIT','CONDITIONAL','MANUAL_REVIEW') AND expired_at IS NULL`);
  const staleQueue = await get(`SELECT COUNT(*) AS c FROM crawl_queue WHERE status = 'stale' AND ${JSTd("processed_at")}`, [day]);
  const savedCond = await get(`SELECT COUNT(DISTINCT asin) AS c FROM findings WHERE display_category = 'CONDITIONAL' AND expired_at IS NULL AND ${JSTd("first_found_at")}`, [day]);
  const savedManual = await get(`SELECT COUNT(DISTINCT asin) AS c FROM findings WHERE display_category = 'MANUAL_REVIEW' AND expired_at IS NULL AND ${JSTd("first_found_at")}`, [day]);
  const ex = Number(expiredToday?.c || 0), act = Number(activeNow?.c || 0);
  const stillBuyable = rv.filter((r) => r.reason_code === "REVERIFIED" && r.new_status && r.new_status !== "EXPIRED").length;
  return {
    newInflow: Number(inflow?.c || 0),
    firstSeenInflow: Number(firstSeen?.c || 0),
    processed: Number(processed?.c || 0),
    queueRemaining: queue_pending,
    newVerifiedCandidates: primary_kpi,
    keepaTokensPerCandidate: primary_kpi ? Math.round(keepa_tokens / primary_kpi) : null,
    keepaTokens: keepa_tokens,
    reverified,
    buyableRatio: reverified ? Math.round((stillBuyable / reverified) * 1000) / 10 : null,
    inflowMinusProcessed: Number(inflow?.c || 0) - Number(processed?.c || 0),
    queueStaled: Number(staleQueue?.c || 0),
    candidatesExpired: ex,
    candidateExpiryRate: ex + act ? Math.round((ex / (ex + act)) * 1000) / 10 : null,
    newConditional: Number(savedCond?.c || 0),
    newManualReview: Number(savedManual?.c || 0),
  };
}

// 配分クラス（SALE_OK/APPLY/EXPLORE/OK_NORMAL/BLOCKED）ごとの 処理件数・Keepa消費・主指標の商品・条件付き・要確認（2026-09-27〜）
//   qWhere / fWhere は期間の条件（日次 or 配分開始からの累計）
export async function computeAllocMetrics(qWhere, fWhere) {
  const q = await all(
    `SELECT COALESCE(alloc_class,'(旧・未分類)') AS cls, COUNT(*) AS processed, SUM(COALESCE(keepa_tokens,0)) AS tokens,
            SUM(alloc_slot IS NOT NULL AND alloc_slot <> COALESCE(alloc_class,'')) AS as_fill,
            SUM(alloc_basis = 'ASIN') AS basis_asin, SUM(alloc_basis = 'BRAND_HINT') AS basis_hint,
            SUM(result LIKE 'HOLD%') AS held, SUM(result='EXCLUDED') AS excluded, SUM(result='NO_MATCH') AS nomatch, SUM(result='CONDITION_SKIP') AS cskip
     FROM crawl_queue WHERE status IN ('done','failed') AND result IS NOT NULL AND ${qWhere} GROUP BY 1`
  );
  const f = await all(
    `SELECT COALESCE(f.alloc_class,'(旧・未分類)') AS cls,
            COUNT(DISTINCT CASE WHEN f.display_category='VERIFIED_PROFIT' AND f.listing_status='ALLOWED' AND COALESCE(f.unknown_costs,'')='' THEN f.asin END) AS primary_items,
            COUNT(DISTINCT CASE WHEN f.display_category='CONDITIONAL' THEN f.asin END) AS conditional,
            COUNT(DISTINCT CASE WHEN f.display_category='MANUAL_REVIEW' THEN f.asin END) AS manual
     FROM findings f WHERE f.expired_at IS NULL AND ${fWhere} GROUP BY 1`
  );
  const out = {};
  for (const r of q) out[r.cls] = { cls: r.cls, processed: Number(r.processed), tokens: Number(r.tokens || 0), asFill: Number(r.as_fill || 0), basisAsin: Number(r.basis_asin || 0), basisHint: Number(r.basis_hint || 0), held: Number(r.held || 0), excluded: Number(r.excluded || 0), nomatch: Number(r.nomatch || 0), conditionSkip: Number(r.cskip || 0), primary: 0, conditional: 0, manual: 0 };
  for (const r of f) Object.assign((out[r.cls] ||= { cls: r.cls, processed: 0, tokens: 0 }), { primary: Number(r.primary_items), conditional: Number(r.conditional), manual: Number(r.manual) });
  const total = Object.values(out).reduce((a, m) => a + m.processed, 0);
  for (const m of Object.values(out)) {
    m.share = total ? Math.round((m.processed / total) * 1000) / 10 : null;
    m.primaryPer100Tokens = m.tokens ? Math.round((m.primary / m.tokens) * 10000) / 100 : null;
  }
  return Object.values(out);
}

// 枠ごとの埋まり方（どの枠で取り出し、実際はどのクラスの商品だったか）。穴埋めは別に数える。
export async function computeSlotFill(qWhere) {
  return all(
    `SELECT alloc_slot AS slot, COALESCE(alloc_class,'?') AS cls, COUNT(*) AS n, SUM(COALESCE(keepa_tokens,0)) AS tokens
     FROM crawl_queue WHERE status IN ('done','failed') AND result IS NOT NULL AND alloc_slot IS NOT NULL AND ${qWhere} GROUP BY 1,2 ORDER BY 1,2`
  );
}
