// =====================================================================
// 取得したページが「本物の検索結果か」を判定する（2026-09-25 監査の実例に基づく）。
// ---------------------------------------------------------------------
//   HTTP 200 でもブロック画面・エラーページ・想定外の構造なら FAILED とし、
//   「本当に商品0件」(EMPTY_RESULT) と区別する。0件を正常終了として黙って流さない。
//   実例:
//     Yahoo!  中継経由 → 「ご覧になろうとしているページは現在表示できません」(約3.7KB)
//     楽天     中継経由 → "<html><head></head><body>Reference #18.xxxx</body></html>"(82B, Akamai)
// =====================================================================

export const FETCH_OUTCOME = Object.freeze({
  OK: "OK",
  EMPTY_RESULT: "EMPTY_RESULT", // 正当な0件（検索結果ページの構造があり、0件と明示）
  BLOCKED: "BLOCKED", // ブロック・アクセス拒否・CAPTCHA
  ERROR_PAGE: "ERROR_PAGE", // エラーページ・メンテナンス
  NO_STRUCTURE: "NO_STRUCTURE", // 想定した構造が無い（改装・取得不完全）
  FETCH_ERROR: "FETCH_ERROR", // 通信失敗・タイムアウト・HTTPエラー
});

const BLOCK_PATTERNS = [
  /ご覧になろうとしているページは現在表示できません/,
  /Reference\s*#\d+\.[0-9a-f]+\.\d+/i, // Akamai
  /Access Denied/i,
  /Request blocked/i,
  /アクセスが集中|アクセスを制限/,
  /captcha|ロボットではありません|私はロボットではありません/i,
  /unusual traffic/i,
  /Attention Required! \| Cloudflare/i,
];
const ERROR_PATTERNS = [
  /ただいまメンテナンス中|システムメンテナンス/,
  /ページが見つかりません|お探しのページは見つかりませんでした/,
  /(^|\D)(500|502|503|504) (Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)/i,
  /エラーが発生しました/,
];
const EMPTY_PATTERNS = [
  /該当する商品が(見つかりません|ありません)/,
  /検索結果は0件/,
  /に一致する商品は見つかりませんでした/,
  /条件に一致する商品はありません/,
  /0件の商品/,
];

// ホストごとの「検索結果ページらしさ」の目印（無ければ構造なし）
function structureMarker(host) {
  if (/shopping\.yahoo\.co\.jp$/.test(host)) return /__NEXT_DATA__/;
  if (/rakuten\.co\.jp$/.test(host)) return /item\.rakuten\.co\.jp/;
  if (/omni7\.jp$/.test(host)) return /(検索結果|商品一覧|search)/i;
  if (/auctions\.yahoo\.co\.jp$/.test(host)) return /(Product|検索結果|auctions)/i;
  return null;
}

// html と抽出件数から結果を分類する。
export function classifyFetchedPage({ url, httpStatus = 200, html = "", extractedCount = 0 } = {}) {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {}
  const text = String(html || "");
  if (!httpStatus || httpStatus >= 400) return { outcome: FETCH_OUTCOME.FETCH_ERROR, reason: `HTTP ${httpStatus || "接続失敗"}` };
  for (const p of BLOCK_PATTERNS) if (p.test(text.slice(0, 20000))) return { outcome: FETCH_OUTCOME.BLOCKED, reason: `ブロック画面: ${p.source.slice(0, 40)}` };
  if (text.length < 2000 && extractedCount === 0) return { outcome: FETCH_OUTCOME.BLOCKED, reason: `応答が小さすぎる(${text.length}バイト)` };
  for (const p of ERROR_PATTERNS) if (p.test(text.slice(0, 20000)) && extractedCount === 0) return { outcome: FETCH_OUTCOME.ERROR_PAGE, reason: `エラーページ: ${p.source.slice(0, 40)}` };
  if (extractedCount > 0) return { outcome: FETCH_OUTCOME.OK, reason: null };
  const marker = structureMarker(host);
  const hasStructure = marker ? marker.test(text) : true;
  const saysEmpty = EMPTY_PATTERNS.some((p) => p.test(text));
  if (saysEmpty && hasStructure) return { outcome: FETCH_OUTCOME.EMPTY_RESULT, reason: "検索結果0件と明示" };
  if (!hasStructure) return { outcome: FETCH_OUTCOME.NO_STRUCTURE, reason: "想定した検索結果の構造が無い" };
  return { outcome: FETCH_OUTCOME.NO_STRUCTURE, reason: "構造はあるが商品を1件も抽出できず、0件表示も無い" };
}

export function isFailure(outcome) {
  return outcome !== FETCH_OUTCOME.OK && outcome !== FETCH_OUTCOME.EMPTY_RESULT;
}
