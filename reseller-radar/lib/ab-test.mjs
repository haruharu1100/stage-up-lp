// =====================================================================
// Phase6：新旧エンジンの「7日A/B比較」土台（Ver3.0 §14）。
// ---------------------------------------------------------------------
//   目的：常駐ワーカー経路(new)と旧経路(old)のどちらが良いかを、
//         人手ゼロで7日ぶんの実データを溜めてから公平に比べられるようにする。
//   方針：
//     - 開始時刻(ab_test_started_at)は最初の検索で自動的に刻む（手動不要）。
//     - 集計は crawl_run_metrics を engine_mode で GROUP BY するだけ（追記非破壊）。
//     - データが無い期間は 0 ではなく「まだ判定しない」を返す（取れない値を捏造しない）。
//   注意：SQLite の datetime('now') は "YYYY-MM-DD HH:MM:SS"（UTC・秒精度）。
//         比較は必ず datetime() 同士で行う（JSのISO文字列と混ぜない）。
// =====================================================================

import { get, all, getSetting, setSetting } from "./db.js";

const AB_START_KEY = "ab_test_started_at";
export const AB_WINDOW_DAYS = 7;

// 最初の1回だけ開始時刻を刻む。以降は既存値をそのまま返す（冪等）。
// 返り値：{ startedAt, scheduledAt, justStarted }
export async function ensureAbTestStarted() {
  const existing = (await getSetting(AB_START_KEY)) || "";
  if (existing.trim()) {
    const row = await get(
      `SELECT datetime(?, '+${AB_WINDOW_DAYS} days') AS scheduled`,
      [existing]
    );
    return {
      startedAt: existing,
      scheduledAt: row ? row.scheduled : null,
      justStarted: false,
    };
  }
  // SQLite側で now を確定させ、そのまま設定に保存（フォーマット統一のため）。
  const nowRow = await get(
    `SELECT datetime('now') AS now, datetime('now', '+${AB_WINDOW_DAYS} days') AS scheduled`
  );
  const startedAt = nowRow ? nowRow.now : null;
  if (startedAt) await setSetting(AB_START_KEY, startedAt);
  return {
    startedAt,
    scheduledAt: nowRow ? nowRow.scheduled : null,
    justStarted: true,
  };
}

// 現在の状態：開始からの経過日数と、7日ぶん溜まったか。
export async function abTestStatus() {
  const startedAt = (await getSetting(AB_START_KEY)) || "";
  if (!startedAt.trim()) {
    return {
      started: false,
      startedAt: null,
      scheduledAt: null,
      elapsedDays: null,
      complete: false,
    };
  }
  const row = await get(
    `SELECT
       (julianday('now') - julianday(?)) AS elapsed_days,
       datetime(?, '+${AB_WINDOW_DAYS} days') AS scheduled`,
    [startedAt, startedAt]
  );
  const elapsedDays = row && row.elapsed_days != null ? row.elapsed_days : null;
  return {
    started: true,
    startedAt,
    scheduledAt: row ? row.scheduled : null,
    elapsedDays: elapsedDays != null ? Math.round(elapsedDays * 100) / 100 : null,
    complete: elapsedDays != null && elapsedDays >= AB_WINDOW_DAYS,
  };
}

// 直近 windowDays 日ぶんを engine_mode で集計。
//   - データが1件も無いモードは行を返さない（0埋めしない）。
//   - 返り値：{ windowDays, since, rows:[{engineMode, runs, ...}], status }
export async function aggregate7day({ windowDays = AB_WINDOW_DAYS } = {}) {
  const status = await abTestStatus();
  const sinceRow = await get(
    `SELECT datetime('now', '-${windowDays} days') AS since`
  );
  const since = sinceRow ? sinceRow.since : null;
  const rows = await all(
    `SELECT
       COALESCE(engine_mode, 'unknown') AS engine_mode,
       COUNT(*)                         AS runs,
       COALESCE(SUM(extracted), 0)      AS extracted,
       COALESCE(SUM(candidates), 0)     AS candidates,
       COALESCE(SUM(looked_up), 0)      AS looked_up,
       COALESCE(SUM(matched), 0)        AS matched,
       COALESCE(SUM(saved), 0)          AS saved,
       COALESCE(SUM(notified), 0)       AS notified,
       COALESCE(SUM(keepa_tokens_used_est), 0) AS keepa_tokens_used_est,
       COALESCE(SUM(timed_out), 0)      AS timed_out,
       COALESCE(SUM(drop_lookup_error), 0) AS drop_lookup_error,
       COALESCE(SUM(drop_no_match), 0)  AS drop_no_match,
       COALESCE(SUM(drop_not_new), 0)   AS drop_not_new,
       COALESCE(SUM(drop_no_saleprice), 0) AS drop_no_saleprice,
       COALESCE(SUM(drop_excluded), 0)  AS drop_excluded,
       COALESCE(SUM(drop_low_sales), 0) AS drop_low_sales,
       COALESCE(SUM(drop_dup_asin), 0)  AS drop_dup_asin
     FROM crawl_run_metrics
     WHERE created_at >= datetime('now', '-${windowDays} days')
     GROUP BY COALESCE(engine_mode, 'unknown')
     ORDER BY engine_mode`
  );
  const mapped = (rows || []).map((r) => {
    const runs = Number(r.runs) || 0;
    const saved = Number(r.saved) || 0;
    const tokens = Number(r.keepa_tokens_used_est) || 0;
    return {
      engineMode: r.engine_mode,
      runs,
      extracted: Number(r.extracted) || 0,
      candidates: Number(r.candidates) || 0,
      lookedUp: Number(r.looked_up) || 0,
      matched: Number(r.matched) || 0,
      saved,
      notified: Number(r.notified) || 0,
      keepaTokensUsedEst: tokens,
      timedOut: Number(r.timed_out) || 0,
      drops: {
        lookupError: Number(r.drop_lookup_error) || 0,
        noMatch: Number(r.drop_no_match) || 0,
        notNew: Number(r.drop_not_new) || 0,
        noSalePrice: Number(r.drop_no_saleprice) || 0,
        excluded: Number(r.drop_excluded) || 0,
        lowSales: Number(r.drop_low_sales) || 0,
        dupAsin: Number(r.drop_dup_asin) || 0,
      },
      // 派生指標：1巡回あたりの利益商品数と、利益1件あたりのトークン消費。
      //   データが無い（runs=0 / saved=0）ものは捏造せず null を返す。
      savedPerRun: runs > 0 ? Math.round((saved / runs) * 100) / 100 : null,
      tokensPerSaved: saved > 0 ? Math.round((tokens / saved) * 10) / 10 : null,
    };
  });
  return {
    windowDays,
    since,
    status,
    rows: mapped,
    hasData: mapped.length > 0,
  };
}
