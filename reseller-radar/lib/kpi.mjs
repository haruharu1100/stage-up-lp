// =====================================================================
// KPI（日別・日本時間）— 2026-09-25〜
//   主指標 primary_kpi = その日に初めて見つかり、日の終わり時点でも「再確認済み利益候補」のまま
//   （失効していない）重複なし商品（ASIN）の数。要確認・条件付き・失効・古い結果は含めない。
//   取れない値は null（0で埋めない）。
// =====================================================================
import { get, all, run } from "./db.js";
import { maxBuyPrice } from "./breakeven.mjs";
import { isServiceListing } from "./service-listing.mjs";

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
  const method_metrics = await computeMethodMetrics(day);
  method_metrics.funnel = await computeFunnel({ day });
  const alloc_metrics = await computeAllocMetrics(`date(processed_at, '+9 hours') = '${day}'`, `date(f.first_found_at, '+9 hours') = '${day}'`);
  const report = await dailyReport(day, { primary_kpi, keepa_tokens, queue_pending });

  const rec = {
    day, fetch_ok, fetch_failed, fetch_empty, fetch_waiting, new_products, rediscovered_products, matched,
    queue_pending, queue_oldest_wait_min, verified_candidates, conditional_candidates,
    conditional_breakdown: JSON.stringify(breakdown), expected_profit_sum, purchasable_qty_known,
    keepa_tokens, keepa_cache_hit_rate, expired_price, expired_mismatch, expired_cost, expired_other,
    first_result_sec, primary_kpi, detail_json: JSON.stringify({ fetchOutcomes: fo, expiredByCode: exMap }),
    route_metrics_json: JSON.stringify(route_metrics), report_json: JSON.stringify(report), alloc_metrics_json: JSON.stringify(alloc_metrics), method_metrics_json: JSON.stringify(method_metrics),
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
  const activeNow = await get(`SELECT COUNT(*) AS c FROM findings WHERE display_category IN ('VERIFIED_PROFIT','CONDITIONAL','MANUAL_REVIEW','APPLY_CANDIDATE') AND expired_at IS NULL`);
  const staleQueue = await get(`SELECT COUNT(*) AS c FROM crawl_queue WHERE status = 'stale' AND ${JSTd("processed_at")}`, [day]);
  const savedCond = await get(`SELECT COUNT(DISTINCT asin) AS c FROM findings WHERE display_category = 'CONDITIONAL' AND expired_at IS NULL AND ${JSTd("first_found_at")}`, [day]);
  const savedManual = await get(`SELECT COUNT(DISTINCT asin) AS c FROM findings WHERE display_category = 'MANUAL_REVIEW' AND expired_at IS NULL AND ${JSTd("first_found_at")}`, [day]);
  const ex = Number(expiredToday?.c || 0), act = Number(activeNow?.c || 0);
  // ★2026-09-28 本人方針の別集計（利益確定・購入推奨ではない）
  //   申請候補 = 商品一致・価格確認済みで利益基準に届き、この出品アカウントでは出品申請が必要（APPLY_CANDIDATE）
  //   費用確認待ち = 出品申請は不要（今すぐ出品可能・確認不能）で、利益基準に届くが必要費用が未確認（CONDITIONAL）
  const applyAll = await get(`SELECT COUNT(DISTINCT asin) AS c FROM findings WHERE display_category = 'APPLY_CANDIDATE' AND expired_at IS NULL`);
  const applyNew = await get(`SELECT COUNT(DISTINCT asin) AS c FROM findings WHERE display_category = 'APPLY_CANDIDATE' AND expired_at IS NULL AND ${JSTd("first_found_at")}`, [day]);
  const costAll = await get(`SELECT COUNT(DISTINCT asin) AS c FROM findings WHERE display_category = 'CONDITIONAL' AND expired_at IS NULL`);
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
    applyCandidates: Number(applyAll?.c || 0),
    newApplyCandidates: Number(applyNew?.c || 0),
    costWaiting: Number(costAll?.c || 0),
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

// 探索方法の比較（2026-09-27〜 7日間）: 従来（店舗で大量取得→照合）と 逆引き（出品可能ASIN→仕入れ先を検索）
//   同じKeepa消費量で比べるため「100トークンあたり」を併記する。古いキューの消化件数や保存数は成果にしない。
export async function computeMethodMetrics(day = todayJst(), { since = null } = {}) {
  // since（UTCの "YYYY-MM-DD HH:MM:SS"）を渡すと、その時刻からの累計（7日比較用）
  const JSTd = (c) => (since ? `${c} >= '${since}'` : `date(${c}, '+9 hours') = '${day}'`);
  const method = `CASE WHEN COALESCE(q.route,'') = 'REVERSE' THEN 'REVERSE' ELSE 'FORWARD' END`;
  const q = await all(
    `SELECT ${method} AS m, COUNT(*) AS processed, SUM(COALESCE(q.keepa_tokens,0)) AS tokens,
            SUM(q.result LIKE 'SAVED_%' OR q.result IN ('EXCLUDED','NO_MARKET_ACTIVITY') OR q.result LIKE 'HOLD%') AS matched,
            SUM((q.result LIKE 'SAVED_%' OR q.result IN ('EXCLUDED','NO_MARKET_ACTIVITY') OR q.result LIKE 'HOLD%') AND q.last_match_status IN ('JAN_VERIFIED','MODEL_VERIFIED')) AS accurate,
            SUM((q.result LIKE 'SAVED_%' OR q.result IN ('EXCLUDED','NO_MARKET_ACTIVITY') OR q.result LIKE 'HOLD%') AND l.status = 'ALLOWED') AS listable
     FROM crawl_queue q LEFT JOIN asin_listing l ON l.asin = q.last_asin
     WHERE q.status IN ('done','failed') AND q.result IS NOT NULL AND ${JSTd("q.processed_at")} GROUP BY 1`
  );
  const f = await all(
    `SELECT CASE WHEN COALESCE(f.route,'') = 'REVERSE' THEN 'REVERSE' ELSE 'FORWARD' END AS m,
            COUNT(DISTINCT CASE WHEN f.display_category='CONDITIONAL' THEN f.asin END) AS cost_waiting,
            COUNT(DISTINCT CASE WHEN f.display_category='VERIFIED_PROFIT' AND f.listing_status='ALLOWED' AND COALESCE(f.unknown_costs,'')='' THEN f.asin END) AS primary_items,
            COUNT(DISTINCT CASE WHEN f.supply_type='ONE_OFF' THEN f.asin END) AS one_off,
            COUNT(DISTINCT CASE WHEN f.supply_type IN ('REAPPEARED','RECURRING') THEN f.asin END) AS reappeared
     FROM findings f WHERE f.expired_at IS NULL AND ${JSTd("f.first_found_at")} GROUP BY 1`
  );
  const rv = await all(`SELECT reason FROM source_fetch_log WHERE outcome = 'REVERSE_SEARCH' AND ${JSTd("fetched_at")}`);
  const entry = {};
  const agg = rv.reduce((a, r) => { try { const j = JSON.parse(r.reason || "{}"); for (const [k, v] of Object.entries(j)) if (typeof v === "number") a[k] = (a[k] || 0) + v; } catch {} return a; }, {});
  for (const m of ["FORWARD", "REVERSE"]) {
    const a = q.find((x) => x.m === m) || {};
    const b = f.find((x) => x.m === m) || {};
    const tokens = Number(a.tokens || 0), matched = Number(a.matched || 0);
    const per100 = (n) => (tokens ? Math.round((n / tokens) * 10000) / 100 : null);
    entry[m] = {
      method: m === "REVERSE" ? "逆引き" : "従来",
      processed: Number(a.processed || 0), keepaTokens: tokens, matched,
      accurateMatchRate: matched ? Math.round((Number(a.accurate || 0) / matched) * 1000) / 10 : null,
      listableRate: matched ? Math.round((Number(a.listable || 0) / matched) * 1000) / 10 : null,
      costWaiting: Number(b.cost_waiting || 0), primary: Number(b.primary_items || 0),
      oneOffCandidates: Number(b.one_off || 0), reappearedCandidates: Number(b.reappeared || 0),
      per100Tokens: { accurate: per100(Number(a.accurate || 0)), listable: per100(Number(a.listable || 0)), costWaiting: per100(Number(b.cost_waiting || 0)), primary: per100(Number(b.primary_items || 0)) },
    };
  }
  entry.REVERSE.entrance = agg; // 逆引きの入口（検索した対象・見つかったオファー・上限以下・上限超え・不一致・状態で除外）
  return entry;
}

// 段階別の歩留まり（2026-09-28 本人指定・10/4比較用）: 従来と逆引きを同じKeepa消費量あたりに換算
//   ①正確な一致（JAN/型番）→②仕入れ上限以下→③処理時点で購入可能（在庫あり）→④出品可能（ASIN単位）→⑤費用確認済み→⑥主指標
//   ⑤で必要費用が未入力の商品は「判定不能」として件数と理由（未入力の費用項目）を別に数える
const MATCHED_RESULTS = (r) => /^SAVED_/.test(r) || r === "EXCLUDED" || r === "NO_MARKET_ACTIVITY" || /^HOLD/.test(r);
export async function computeFunnel({ since = null, until = null, day = null, retro = true } = {}) {
  const rng = (c) => (since ? `${c} >= '${since}'${until ? ` AND ${c} < '${until}'` : ""}` : `date(${c}, '+9 hours') = '${day}'`);
  const where = rng("q.processed_at");
  const rows = await all(
    `SELECT q.route, q.result, COALESCE(q.keepa_tokens,0) AS tokens, q.price, q.last_match_status AS ms,
            json_extract(q.payload_json,'$.inStock') AS in_stock, json_extract(q.payload_json,'$.name') AS name, json_extract(q.payload_json,'$.shipping.status') AS ship_st, json_extract(q.payload_json,'$.shipping.amount') AS ship_amt,
            e.sale_price, e.costs_ex_buy, l.status AS listing, f.display_category AS cat, f.unknown_costs, f.listing_status AS f_listing
     FROM crawl_queue q
     LEFT JOIN asin_economics e ON e.asin = q.last_asin
     LEFT JOIN asin_listing l ON l.asin = q.last_asin
     LEFT JOIN findings f ON f.offer_key = q.offer_key AND f.asin = q.last_asin
     WHERE q.status IN ('done','failed') AND q.result IS NOT NULL AND ${where}`
  );
  const out = {};
  for (const r of rows) {
    const m = r.route === "REVERSE" ? "REVERSE" : r.route === "WHOLESALE" ? "WHOLESALE" : "FORWARD";
    const o = (out[m] ||= { method: { REVERSE: "逆引き", WHOLESALE: "卸データ", FORWARD: "従来" }[m], keepaTokens: 0, processed: 0, s1_accurate: 0, s2_underCap: 0, s2_capUnknown: 0, s3_purchasable: 0, s4_listable: 0, s5_costConfirmed: 0, s5_undeterminable: 0, s5_reasons: {}, s6_primary: 0 });
    o.keepaTokens += Number(r.tokens || 0);
    o.processed++;
    // 商品ではない出品（修理・保証加入料など）は、過去に照合されたものも①に数えない
    if (retro && isServiceListing(r.name)) { o.serviceExcluded = (o.serviceExcluded || 0) + 1; continue; }
    if (!(MATCHED_RESULTS(r.result || "") && (r.ms === "JAN_VERIFIED" || r.ms === "MODEL_VERIFIED"))) continue;
    o.s1_accurate++;
    if (!(r.sale_price > 0) || r.costs_ex_buy == null) { o.s2_capUnknown++; continue; }
    const cap = maxBuyPrice(r.sale_price, r.costs_ex_buy);
    const ship = r.ship_st === "KNOWN" ? Number(r.ship_amt) || 0 : 0;
    if (Number(r.price) + ship > cap) continue;
    o.s2_underCap++;
    if (r.result === "SOLD_OUT" || r.in_stock === 0 || r.in_stock === false) continue;
    o.s3_purchasable++;
    if (r.listing !== "ALLOWED") continue;
    o.s4_listable++;
    if (!r.cat) { o.s5_reasons[`候補にならず（${r.result}）`] = (o.s5_reasons[`候補にならず（${r.result}）`] || 0) + 1; continue; }
    if (r.unknown_costs) {
      o.s5_undeterminable++;
      for (const k of String(r.unknown_costs).split(",").filter(Boolean)) o.s5_reasons[`未入力: ${k}`] = (o.s5_reasons[`未入力: ${k}`] || 0) + 1;
      continue;
    }
    o.s5_costConfirmed++;
    if (r.cat === "VERIFIED_PROFIT" && r.f_listing === "ALLOWED") o.s6_primary++;
  }
  // 取得商品数（その期間に各経路が取ってきた件数）
  for (const m of ["FORWARD", "REVERSE", "WHOLESALE"]) out[m] ||= { method: { REVERSE: "逆引き", WHOLESALE: "卸データ", FORWARD: "従来" }[m], keepaTokens: 0, processed: 0, s1_accurate: 0, s2_underCap: 0, s2_capUnknown: 0, s3_purchasable: 0, s4_listable: 0, s5_costConfirmed: 0, s5_undeterminable: 0, s5_reasons: {}, s6_primary: 0 };
  const fw = await get(`SELECT COALESCE(SUM(items),0) AS n FROM source_fetch_log WHERE method IN ('api','html') AND ${rng("fetched_at")}`);
  out.FORWARD.acquired = Number(fw?.n || 0);
  const rv = await all(`SELECT reason FROM source_fetch_log WHERE outcome = 'REVERSE_SEARCH' AND ${rng("fetched_at")}`);
  out.REVERSE.acquired = rv.reduce((a, x) => { try { return a + (JSON.parse(x.reason || "{}").offers || 0); } catch { return a; } }, 0);
  const ws = await get(`SELECT COUNT(*) AS n FROM wholesale_items WHERE ${rng("imported_at")}`);
  out.WHOLESALE.acquired = Number(ws?.n || 0);
  for (const o of Object.values(out)) {
    const per = (n) => (o.keepaTokens ? Math.round((n / o.keepaTokens) * 10000) / 100 : null);
    o.per100Tokens = { s1: per(o.s1_accurate), s2: per(o.s2_underCap), s3: per(o.s3_purchasable), s4: per(o.s4_listable), s5: per(o.s5_costConfirmed), s6: per(o.s6_primary) };
  }
  return out;
}
