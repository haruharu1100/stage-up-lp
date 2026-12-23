// =====================================================================
// 区切り理由コードの読み替えと見出し引き（画面とワーカーで共通）
//
// 2026-12-24: 区切り理由 KEEPA_TOKENS を KEEPA_QUOTA_LOW に改名した。
//   「Keepaの残量（API呼び出しの持ち点）が少ない」という意味で、鍵・トークンとは無関係。
//   search_runs.stop_reason には古い名前のまま残っている記録があるので、
//   表示するときだけ読み替える。DBの値は書き換えない（戻すときも移行作業は要らない）。
// =====================================================================

// 左が古い名前、右が今の名前
export const STOP_ALIAS = new Map([["KEEPA_TOKENS", "KEEPA_QUOTA_LOW"]]);

export function resolveStopCode(code) {
  return STOP_ALIAS.get(code) || code;
}

// labels = { コード: 見出し } の表。知らないコードはそのまま返す（見出しを作らない）
export function stopLabel(labels, code) {
  if (!code) return "";
  return labels[resolveStopCode(code)] || code;
}
