// NETSEA実データの受け入れ（1回の操作で①〜⑩まで）。本人がダウンロードしたZIP/CSVを渡すだけ。
//   試験（既定）: node scripts/netsea-intake.mjs <ZIPまたはCSV…> --supplier "店名" --fetched-at "2026-10-01 10:00"
//     → 先頭1,000行以内だけ・キューに入れない・結果と見本を docs/netsea-trial-*.md に保存
//   全件:         同じコマンドに --full（同じ仕入れ先の試験が済んでいないと動かない）
//   テスト用CSV:  --test（is_test=1。Amazonに問い合わせず、実績に混ぜない）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { get } from "../lib/db.js";
import { importWholesale, decodeCsvBuffer, trialSummary } from "../lib/wholesale.mjs";
import { enqueue } from "../lib/pipeline.mjs";

const a = process.argv.slice(2);
const opt = (k, d) => { const i = a.indexOf(`--${k}`); return i >= 0 ? a[i + 1] : d; };
const VALUED = new Set(["--supplier", "--fetched-at", "--limit", "--keepa"]);
const files = a.filter((x, i) => !x.startsWith("--") && !VALUED.has(a[i - 1]));
const supplier = opt("supplier", "");
const fetchedAt = opt("fetched-at", null);
const full = a.includes("--full"), test = a.includes("--test");
const limit = full ? 0 : Math.min(1000, Number(opt("limit", 1000)) || 1000);
if (!files.length || !supplier) {
  console.log('使い方: node scripts/netsea-intake.mjs <ZIP/CSV> --supplier "仕入れ先名" --fetched-at "ダウンロード日時" [--full] [--test]');
  process.exit(1);
}
if (full && !test) {
  const t = await get("SELECT COUNT(*) AS n FROM wholesale_items WHERE source = 'netsea' AND supplier = ? AND batch LIKE 'trial:%' AND COALESCE(is_test,0) = 0", [supplier]);
  if (!t || !t.n) { console.log(`全件処理の前に試験（1,000行以内）が必要です: ${supplier}`); process.exit(1); }
}
// ZIPは展開してCSVを全部読む
const csvs = [];
for (const f of files) {
  if (/\.zip$/i.test(f)) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "netsea-"));
    execFileSync("unzip", ["-o", "-q", f, "-d", dir]);
    for (const x of fs.readdirSync(dir, { recursive: true })) if (/\.csv$/i.test(x)) csvs.push(path.join(dir, x));
  } else csvs.push(f);
}
if (!csvs.length) { console.log("CSVが見つかりません"); process.exit(1); }
const batch = `${full ? "full" : "trial"}:${new Date().toISOString()}`;
const lines = [`# NETSEA取り込み ${full ? "全件" : "試験"}（${new Date().toISOString()}）`, "", `仕入れ先: ${supplier} / 価格の取得時刻: ${fetchedAt || "不明（再確認済みにしない）"} / テスト: ${test ? "はい（実績に含めない）" : "いいえ"}`, ""];
let left = limit;
for (const f of csvs) {
  if (!full && left <= 0) break;
  const { text, encoding } = decodeCsvBuffer(fs.readFileSync(f));
  const r = await importWholesale(text, { source: test ? "selftest" : "netsea", supplier, batch, dry: !full || test, enqueue, keepaMaxItems: Number(opt("keepa", full ? 2000 : 300)), test, fetchedAt, limit: full ? 0 : left });
  left -= r.rows;
  lines.push(`## ${path.basename(f)}（文字コード ${encoding}）`);
  if (r.missing.length) { lines.push(`**必須列が無いため中止**: ${r.missing.join("・")}`, `読めた列: ${JSON.stringify(r.map)}`, ""); console.log(lines.slice(-3).join("\n")); continue; }
  lines.push(`列の対応: ${JSON.stringify(r.map)}`, `使わなかった列: ${r.unmapped.join("・") || "なし"}`, `判定の内訳: ${JSON.stringify(r.status)}`, `まとめ: ${JSON.stringify(trialSummary(r))}`, "", "### 目視用の見本（利益条件を通った行は全件＋誤一致・入数違い・状態違いを見つけるための抽出）", "※見本は誤りの発見用で、全体の誤一致率を確定するものではない", "| 抽出理由 | JAN | 卸の商品名 | Amazon | 判定 | 理由 | 目視結果（一致/誤一致/入数違い/状態違い） |", "|---|---|---|---|---|---|---|");
  for (const s of r.samples) lines.push(`| ${s.抽出理由} | ${s.jan} | ${String(s.卸の商品名).slice(0, 50)} | ${String(s.amazon).slice(0, 60)} | ${s.判定} | ${s.理由} |  |`);
  lines.push("", "購入推奨に上げる条件: 税込ロット額・最低注文額・送料・1個原価・在庫数・Amazon販売条件（根拠あり）が全部そろった商品だけ。NETSEAのCSVには在庫数と送料の列が無いため、CSVだけでは購入推奨に上がらない", "");
  lines.push("");
}
fs.mkdirSync("docs", { recursive: true });
const out = `docs/netsea-${full ? "full" : "trial"}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}${test ? "-test" : ""}.md`;
fs.writeFileSync(out, lines.join("\n"));
console.log(lines.join("\n"));
console.log(`\n保存: ${out}`);
process.exit(0);
