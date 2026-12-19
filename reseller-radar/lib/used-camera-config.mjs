// =====================================================================
// 中古カメラ・レンズ 仕入れ判定の「設定値の置き場」
// ---------------------------------------------------------------------
//  ・メルカリの手数料・送料表・状態区分・相場の集計条件をここに集約する。
//  ・各値に source（出典URL）・checkedAt（確認日）・confirmed（公式で確認できたか）を併記する。
//    confirmed:false の値は「暫定」。本人の確認が済むまで確定値として扱わない。
//  ・戻し方: lib/used-camera-*.mjs・scripts/used-camera-judge.mjs・scripts/test-used-camera-judge.mjs・scripts/fixtures/used-camera-ledger.example.jsonl の6ファイルを消せば完全に元に戻る（既存ファイルは無変更）。
//  ・利益額/利益率/ROIの基準は PROFIT_CONFIG（lib/profit.mjs）、
//    安値の足切りは MIN_BUY_RATIO（lib/reverse-search.mjs）を使う。ここに複製しない。
// =====================================================================

const CHECKED = "2026-12-19";

export const USED_CAMERA_CONFIG = Object.freeze({
  // ── 相場の集計条件 ─────────────────────────────
  windowDays: Object.freeze({ value: 90, confirmed: false, source: null, checkedAt: CHECKED, note: "暫定。根拠なし" }),
  minSamples: Object.freeze({ value: 5, confirmed: false, source: null, checkedAt: CHECKED, note: "暫定。根拠なし" }),
  outlierIqrK: Object.freeze({ value: 1.5, confirmed: false, source: null, checkedAt: CHECKED, note: "IQR法の標準的な係数。除外件数は必ず結果に出す" }),
  representative: "median", // 中央値。偶数件は中央2値の平均を Math.floor

  // ── メルカリの手数料 ───────────────────────────
  mercariFeeRate: Object.freeze({ value: 0.1, confirmed: true, gist: "原文の要旨: 販売価格から10％を販売手数料としていただいております",  source: "https://help.jp.mercari.com/guide/articles/65/", checkedAt: CHECKED }),
  feeRounding: Object.freeze({ value: "floor", confirmed: false, source: "https://help.jp.mercari.com/guide/articles/65/", checkedAt: CHECKED, note: "端数切り捨ては準公式で本文未確認。影響は最大1円" }),
  payoutFee: Object.freeze({ value: 200, confirmed: true, gist: "原文の要旨: 売上金を振り込む申請には1回あたり200円の手数料がかかる",  source: "https://help.jp.mercari.com/guide/articles/65/", checkedAt: CHECKED, note: "振込手数料。入力で payoutFee:0 にすれば外せる" }),

  // ── 送料表（全国一律・税込）──────────────────────
  shipping: Object.freeze({
    takkyubin: Object.freeze({
      label: "らくらくメルカリ便 宅急便",
      gist: "調査部が2026-12-19に公式ヘルプから取った数値。この行の文は実装時の要約で原文の引用ではない", note: "送料表の数値は公式ヘルプ由来。改定日はページに記載がなく不明",
      source: "https://help.jp.mercari.com/guide/articles/136/",
      checkedAt: CHECKED,
      confirmed: true,
      bySize: Object.freeze({ 60: 750, 80: 850, 100: 1050, 120: 1200, 140: 1450, 160: 1700, 180: 2100, 200: 2500 }),
    }),
    yuyu: Object.freeze({
      label: "ゆうゆうメルカリ便 ゆうパック",
      gist: "調査部が2026-12-19に公式ヘルプから取った数値。この行の文は実装時の要約で原文の引用ではない", note: "送料表の数値は公式ヘルプ由来。改定日はページに記載がなく不明",
      source: "https://help.jp.mercari.com/guide/articles/177/",
      checkedAt: CHECKED,
      confirmed: true,
      bySize: Object.freeze({ 60: 750, 80: 870, 100: 1070, 120: 1200, 140: 1450, 160: 1700, 170: 1900 }),
    }),
    nekopos: Object.freeze({
      label: "ネコポス",
      gist: "調査部が2026-12-19に公式ヘルプから取った数値。この行の文は実装時の要約で原文の引用ではない", note: "送料表の数値は公式ヘルプ由来。改定日はページに記載がなく不明",
      source: "https://help.jp.mercari.com/guide/articles/134/",
      checkedAt: CHECKED,
      confirmed: true,
      flat: 210, // サイズ区分なし
    }),
    yupacket: Object.freeze({
      label: "ゆうパケット",
      gist: "調査部が2026-12-19に公式ヘルプから取った数値。この行の文は実装時の要約で原文の引用ではない", note: "送料表の数値は公式ヘルプ由来。改定日はページに記載がなく不明",
      source: "https://help.jp.mercari.com/guide/articles/176/",
      checkedAt: CHECKED,
      confirmed: true,
      flat: 230, // サイズ区分なし
    }),
  }),
  shippingNote: "サイズ条件（容積・厚さ）の自動判定はしない。サイズ条件は未確認・入力者の責任",

  // ── 状態ランク ────────────────────────────────
  grades: Object.freeze({
    S: "新品同様",
    A: "使用感わずか・動作良好",
    B: "通常の使用感・動作良好",
    C: "目立つ傷や汚れあり・動作良好",
    J: "ジャンク",
  }),
  gradesMeta: Object.freeze({ confirmed: false, source: null, checkedAt: CHECKED, note: "状態区分は暫定。本人に確認" }),

  // ── 台帳 ─────────────────────────────────────
  defaultLedgerPath: "data/used-camera-sold-ledger.jsonl",
  ledgerEnv: "USED_CAMERA_LEDGER",
  ledgerSource: "mercari-screen-manual",
});
