// =====================================================================
// 巡回1回ぶんの「計測」を集める純粋関数群（仕様書Ver3.0 §13：まず計測を追加）。
// ---------------------------------------------------------------------
// 【なぜ計測が先か】§3監査で「抽出件数・識別子取得率・重複率・実消費トークン・
//   脱落理由がどこにも残っていない」と判明した。効果を語る前に、まず“土台となる
//   数字”を毎回記録する。ここは副作用のない純粋関数だけを置き、DB書き込みは
//   crawler.js 側で行う（テスト可能性のため分離）。
//
// 【正直の原則】取れない値は 0 で埋めない（null のまま）。トークン消費は refill
//   （時間経過で自然回復する分）があるため厳密には測れない → あくまで「概算」と
//   明示し、生の before/after/refill も一緒に残して後から検証できるようにする。
// =====================================================================

// 脱落理由コード（各 continue 地点で加算する）。
export const DROP_REASON = Object.freeze({
  LOOKUP_ERROR: "LOOKUP_ERROR", // Keepa照合でエラー（429/通信など）
  NO_MATCH: "NO_MATCH", // Amazon商品と一致できなかった
  NOT_NEW: "NOT_NEW", // 新品として出せない（中古/新品未確認）
  NO_SALEPRICE: "NO_SALEPRICE", // 保守的販売想定価格が取れない
  EXCLUDED: "EXCLUDED", // 合否ゲート除外（赤字/マージン/ストレス/規制カテゴリ）
  MONTHLY_SALES_LOW: "MONTHLY_SALES_LOW", // 月間販売数<1（売れ残りリスク）
  DUPLICATE_ASIN: "DUPLICATE_ASIN", // 同ASINで“安くない”重複
});

/**
 * 空の計測オブジェクトを作る。crawler.js がこれを1巡回に1つ持ち、加算していく。
 */
export function createRunMetrics() {
  return {
    extracted: 0, // ページから抽出できた総数
    candidates: 0, // 照合対象（name&price有り・上限適用後）
    lookedUp: 0, // 実際にKeepa照合を試みた件数
    matched: 0, // Amazon商品と一致できた件数
    identified: 0, // JAN/型番など高信頼の識別子が取れた件数
    saved: 0, // findings に保存した件数
    notified: 0, // 通知(A/B)した件数
    drops: {
      [DROP_REASON.LOOKUP_ERROR]: 0,
      [DROP_REASON.NO_MATCH]: 0,
      [DROP_REASON.NOT_NEW]: 0,
      [DROP_REASON.NO_SALEPRICE]: 0,
      [DROP_REASON.EXCLUDED]: 0,
      [DROP_REASON.MONTHLY_SALES_LOW]: 0,
      [DROP_REASON.DUPLICATE_ASIN]: 0,
    },
    gateReasonCounts: {}, // ゲート除外の細目（"赤字" 等）→ 件数
    timedOut: false,
  };
}

/** 脱落理由を1件加算する（未知コードは無視して壊れないようにする）。 */
export function addDrop(metrics, reason) {
  if (!metrics || !metrics.drops) return;
  if (Object.prototype.hasOwnProperty.call(metrics.drops, reason)) {
    metrics.drops[reason] += 1;
  }
}

/** ゲート除外の細目（gate.reasons の各文字列）を数える。 */
export function addGateReasons(metrics, reasons) {
  if (!metrics || !Array.isArray(reasons)) return;
  for (const r of reasons) {
    if (!r) continue;
    metrics.gateReasonCounts[r] = (metrics.gateReasonCounts[r] || 0) + 1;
  }
}

/**
 * Keepaトークンの実消費「概算」。refill（時間経過での自然回復）を補正する。
 *   概算消費 ≒ before + refill速度×経過分 − after
 * before/after が取れない（null）ときは null を返す＝でっち上げない。
 * 負値は 0 に丸める（計測ノイズで負になることがあるため）。
 */
export function estimateKeepaTokensUsed(before, after, refillRatePerMin, durationMs) {
  const b = numOrNull(before);
  const a = numOrNull(after);
  if (b == null || a == null) return null;
  const rate = numOrNull(refillRatePerMin) || 0;
  const mins = Math.max(0, numOrNull(durationMs) || 0) / 60000;
  const used = b + rate * mins - a;
  return used > 0 ? Math.round(used) : 0;
}

/**
 * 生カウントから“割合”を計算する（識別子取得率・一致率・重複率）。
 * 分母0のときは null（0で割らない・0%とでっち上げない）。
 */
export function computeRunRates(metrics) {
  if (!metrics) return {};
  const cand = metrics.candidates || 0;
  const looked = metrics.lookedUp || 0;
  const dupDrop = metrics.drops ? metrics.drops[DROP_REASON.DUPLICATE_ASIN] || 0 : 0;
  return {
    identifierRate: cand > 0 ? round3(metrics.identified / cand) : null,
    matchRate: looked > 0 ? round3(metrics.matched / looked) : null,
    // 重複率＝一致できた商品のうち「同ASINで安くない」ため捨てた割合。
    duplicateRate:
      metrics.matched > 0 ? round3(dupDrop / metrics.matched) : null,
  };
}

function numOrNull(v) {
  if (v == null) return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}

function round3(x) {
  return Math.round(x * 1000) / 1000;
}
