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
  const primary_kpi = await n(
    `SELECT COUNT(DISTINCT asin) FROM findings WHERE display_category = 'VERIFIED_PROFIT' AND expired_at IS NULL AND ${inDay("first_found_at")}`
  );

  const rec = {
    day, fetch_ok, fetch_failed, fetch_empty, fetch_waiting, new_products, rediscovered_products, matched,
    queue_pending, queue_oldest_wait_min, verified_candidates, conditional_candidates,
    conditional_breakdown: JSON.stringify(breakdown), expected_profit_sum, purchasable_qty_known,
    keepa_tokens, keepa_cache_hit_rate, expired_price, expired_mismatch, expired_cost, expired_other,
    first_result_sec, primary_kpi, detail_json: JSON.stringify({ fetchOutcomes: fo, expiredByCode: exMap }),
  };
  const keys = Object.keys(rec);
  await run(
    `INSERT INTO kpi_daily (${keys.join(",")}, computed_at) VALUES (${keys.map(() => "?").join(",")}, datetime('now'))
     ON CONFLICT(day) DO UPDATE SET ${keys.filter((k) => k !== "day").map((k) => `${k}=excluded.${k}`).join(", ")}, computed_at=excluded.computed_at`,
    keys.map((k) => rec[k])
  );
  return rec;
}
