// 巡回計測(crawl_run_metrics)の要約レポート（仕様書Ver3.0 §13の比較土台）。
// 直近N日ぶんの「抽出/照合/識別子取得率/重複率/脱落理由/トークン概算」を集計して表示する。
// ★これは“観測”を出すだけ。効果の断定はしない（未測定を達成と言わない）。
//
// 実行:  node scripts/report-metrics.mjs [日数(既定7)]

import { all } from "../lib/db.js";

const days = Math.max(1, parseInt(process.argv[2] || "7", 10) || 7);

const rows = await all(
  `SELECT * FROM crawl_run_metrics
   WHERE created_at >= datetime('now', ?)
   ORDER BY created_at DESC`,
  [`-${days} days`]
);

if (!rows.length) {
  console.log(`直近${days}日の巡回計測はまだありません（巡回が回るとここに溜まります）。`);
  process.exit(0);
}

const sum = (k) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
const pct = (num, den) => (den > 0 ? ((num / den) * 100).toFixed(1) + "%" : "―");

const extracted = sum("extracted");
const candidates = sum("candidates");
const lookedUp = sum("looked_up");
const matched = sum("matched");
const identified = sum("identified");
const saved = sum("saved");
const notified = sum("notified");
const dupDrop = sum("drop_dup_asin");

// トークン概算は取れた行だけで合計（null行は除外＝でっち上げない）。
const tokenRows = rows.filter((r) => r.keepa_tokens_used_est != null);
const tokenUsed = tokenRows.reduce((a, r) => a + Number(r.keepa_tokens_used_est), 0);

console.log(`==== 巡回計測レポート（直近${days}日 / 巡回${rows.length}回）====`);
console.log(`抽出総数        : ${extracted}`);
console.log(`照合対象(候補)  : ${candidates}`);
console.log(`Keepa照合試行   : ${lookedUp}`);
console.log(`一致(matched)   : ${matched}  （一致率 ${pct(matched, lookedUp)}）`);
console.log(`識別子取得      : ${identified}  （取得率 ${pct(identified, candidates)}）`);
console.log(`保存(findings)  : ${saved}`);
console.log(`通知(A/B)       : ${notified}`);
console.log(`重複ASINで棄却  : ${dupDrop}  （重複率 ${pct(dupDrop, matched)}）`);
console.log(`----`);
console.log("脱落理由の内訳:");
console.log(`  照合エラー        : ${sum("drop_lookup_error")}`);
console.log(`  Amazon未一致      : ${sum("drop_no_match")}`);
console.log(`  新品と確認できず  : ${sum("drop_not_new")}`);
console.log(`  販売価格なし      : ${sum("drop_no_saleprice")}`);
console.log(`  ゲート除外        : ${sum("drop_excluded")}`);
console.log(`  月販不足(<1)      : ${sum("drop_low_sales")}`);
console.log(`  同ASIN重複        : ${dupDrop}`);
console.log(`----`);
if (tokenRows.length) {
  console.log(
    `Keepaトークン概算消費: ${tokenUsed}  （計測できた ${tokenRows.length}/${rows.length} 巡回ぶん・refill補正込みの概算）`
  );
} else {
  console.log("Keepaトークン概算消費: 計測不可（キー未設定/取得失敗の巡回のみ）");
}

// ゲート除外の細目（赤字/マージン不足 等）を合算して上位を表示。
const gateBreakdown = {};
for (const r of rows) {
  if (!r.gate_reason_counts) continue;
  try {
    const o = JSON.parse(r.gate_reason_counts);
    for (const [k, v] of Object.entries(o)) gateBreakdown[k] = (gateBreakdown[k] || 0) + Number(v);
  } catch {}
}
const gateTop = Object.entries(gateBreakdown).sort((a, b) => b[1] - a[1]);
if (gateTop.length) {
  console.log("----");
  console.log("ゲート除外の細目:");
  for (const [k, v] of gateTop) console.log(`  ${k}: ${v}`);
}

process.exit(0);
