// =====================================================================
// 検索1回ぶんの「共有予算」（Ver3.0 §11/§15）。
// ---------------------------------------------------------------------
// 目的:
//   1ボタン検索は複数タスク（楽天/Yahoo/セブン/ヤフオク…）を続けて巡回する。
//   タスクごとの内部上限とは別に、「検索1回の合計」でトークン/時間/タスク数の
//   予算を管理し、Keepaトークンの枯渇や長時間化を全体で止められるようにする。
//
// 設計方針（ユーザー指示・Ver3.0準拠）:
//   - 取れない値（tokensLeft=null 等）で勝手に止めない／勝手に続けない＝“不明は継続、
//     ただし floor を割ったと分かったら停止”。でっち上げない。
//   - 純粋関数中心でテスト可能に。安全ゲートには一切触れない（実行の入れ物だけ）。
//   - 既定値は控えめ（無料/低額運用を壊さない）。env で調整可能。
// =====================================================================

// 既定の予算（env で上書き可能）。
export function defaultBudget(env = process.env) {
  return {
    tokenFloor: intOr(env.SEARCH_TOKEN_FLOOR, 40), // 残トークンがこれを下回ったら停止
    maxMs: intOr(env.SEARCH_MAX_MS, 10 * 60 * 1000), // 検索1回の総時間上限（既定10分）
    maxTasks: intOr(env.SEARCH_MAX_TASKS, 0), // 0=無制限（タスク数で切らない）
    maxHttp: intOr(env.SEARCH_MAX_HTTP, 0), // 0=無制限（HTTP回数で切らない）
  };
}

function intOr(v, dflt) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

// 予算の状態を作る。startedAt は基準時刻（テスト用に注入可能）。
export function createSearchBudget(limits = {}, startedAt = Date.now()) {
  const base = defaultBudget();
  return {
    limits: { ...base, ...limits },
    startedAt,
    httpCount: 0,
    tasksDone: 0,
    tokensLeftLast: null, // 直近に観測した残トークン（null=未観測/取得不可）
  };
}

// HTTP呼び出しを1回記録する。
export function recordHttp(state, n = 1) {
  state.httpCount += Math.max(0, Number(n) || 0);
  return state;
}

// タスク完了を1件記録する。
export function recordTaskDone(state, n = 1) {
  state.tasksDone += Math.max(0, Number(n) || 0);
  return state;
}

// 残トークン観測を記録する（null は「取得不可」として保持）。
export function observeTokens(state, tokensLeft) {
  state.tokensLeftLast = tokensLeft == null ? null : Number(tokensLeft);
  return state;
}

// これ以上続けるべきでないか（次のタスクに入る前に呼ぶ）。
//   返り値: { stop:boolean, reason:string|null }
//   ・時間超過／タスク数超過／HTTP超過／トークンfloor割れ で停止。
//   ・tokensLeft が null（取得不可）のときはトークン理由では止めない（不明は継続）。
export function shouldStop(state, { now = Date.now(), tokensLeft } = {}) {
  const L = state.limits;
  if (tokensLeft !== undefined) observeTokens(state, tokensLeft);

  if (L.maxMs > 0 && now - state.startedAt >= L.maxMs) {
    return { stop: true, reason: "time" };
  }
  if (L.maxTasks > 0 && state.tasksDone >= L.maxTasks) {
    return { stop: true, reason: "tasks" };
  }
  if (L.maxHttp > 0 && state.httpCount >= L.maxHttp) {
    return { stop: true, reason: "http" };
  }
  if (L.tokenFloor > 0 && state.tokensLeftLast != null && state.tokensLeftLast < L.tokenFloor) {
    return { stop: true, reason: "tokens" };
  }
  return { stop: false, reason: null };
}

// 残り時間（ms）。負にはならない。
export function remainingMs(state, now = Date.now()) {
  const L = state.limits;
  if (!L.maxMs || L.maxMs <= 0) return Infinity;
  return Math.max(0, L.maxMs - (now - state.startedAt));
}

// 人が読める要約（ログ/レポート用）。
export function summarizeBudget(state, now = Date.now()) {
  return {
    elapsedMs: now - state.startedAt,
    remainingMs: remainingMs(state, now),
    tasksDone: state.tasksDone,
    httpCount: state.httpCount,
    tokensLeftLast: state.tokensLeftLast,
    limits: state.limits,
  };
}
