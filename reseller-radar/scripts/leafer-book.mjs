// =====================================================================
// リーファの商品ページ（人が貼り付けたテキスト）から、本の売れ行きの目安を日本語で表示するCLI
// ---------------------------------------------------------------------
//  使い方: node scripts/leafer-book.mjs --file <貼り付けテキスト> [--as-of YYYY-MM-DD] [--isbn <ISBN13>]
//  ・通信しない（SP-APIも呼ばない）。DBに触れない。ファイルを読んで表示するだけ。
//  ・--as-of 省略時は日本時間の今日。読めない・引数不足は終了コード1。
//  ・戻し方: lib/leafer-*.mjs・scripts/leafer-book.mjs・scripts/test-leafer-book.mjs・scripts/fixtures/leafer/
//    を消せば完全に元に戻る（既存ファイルは無変更）。
// =====================================================================
import { readFileSync } from "node:fs";
import { parseLeaferPage } from "../lib/leafer-page.mjs";
import { judgeLeaferSales } from "../lib/leafer-book-signal.mjs";
import { computeRankSignal } from "../lib/book-rank-signal.mjs";
import { BOOK_JUDGE_CONFIG } from "../lib/book-judge-config.mjs";
import { validateIsbn } from "../lib/book-judge.mjs";

const USAGE = "使い方: node scripts/leafer-book.mjs --file <貼り付けテキストのパス> [--as-of YYYY-MM-DD] [--isbn <ISBN13>]";
const fail = (msg) => { console.error(`エラー: ${msg}`); console.error(USAGE); process.exitCode = 1; };

function jstToday() {
  const j = new Date(Date.now() + 9 * 3600000);
  return j.toISOString().slice(0, 10);
}

function parseArgs(argv) {
  const out = { file: null, asOf: null, isbn: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--file" || k === "--as-of" || k === "--isbn") {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) return { error: `${k} の値がありません` };
      out[k === "--file" ? "file" : k === "--as-of" ? "asOf" : "isbn"] = v;
      i++;
    } else return { error: `知らない引数です: ${k}` };
  }
  return out;
}

const yen = (v) => (v == null ? "不明" : `${v}円`);
const cnt = (v, u = "") => (v == null ? "不明" : `${v}${u}`);

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) return fail(args.error);
  if (!args.file) return fail("--file が必要です");
  let text;
  try { text = readFileSync(args.file, "utf8"); } catch (e) { return fail(`ファイルを読めません: ${args.file}（${e.code || e.message}）`); }
  const asOf = args.asOf || jstToday();
  const parsed = parseLeaferPage(text, { asOf });
  if (!parsed.ok) {
    const why = parsed.reason === "AS_OF_INVALID" ? `--as-of が日付として読めません（${asOf}）` : parsed.reason === "TEXT_EMPTY" ? "ファイルの中身が空です" : parsed.reason;
    return fail(why);
  }
  if (parsed.title == null && parsed.ranking.rank == null && parsed.rankHistory.length === 0) {
    return fail("リーファの貼り付けとして読めません（商品名・ランキング・順位履歴のどれも見つかりませんでした）。商品ページ全体をコピーして貼り付けてください");
  }
  const judge = judgeLeaferSales(parsed);
  // 判定の基準時刻は「貼り付けた日の23:59（日本時間）」。実行日に依らず同じ結果になる。
  const rank = computeRankSignal(parsed.rankHistory, BOOK_JUDGE_CONFIG, Date.parse(`${asOf}T23:59:00+09:00`));

  const L = [];
  L.push(`【リーファ貼り付け解析】基準日 ${asOf}（日本時間）`);
  L.push(`商品名: ${parsed.title ?? "不明"}`);
  if (args.isbn != null) {
    const v = validateIsbn(args.isbn);
    L.push(`ISBN: ${v.ok ? `${v.isbn}（形式OK・見た目の検証のみ）` : `${args.isbn}（形式NG: ${v.code}）`}`);
  }
  L.push(`総合ランキング: ${cnt(parsed.ranking.rank, "位")}（${parsed.ranking.category ?? "カテゴリ不明"}）`);
  L.push(`カテゴリ: ${parsed.categoryPath ?? "不明"}${parsed.subCategoryRank != null ? `（${parsed.subCategoryRank}位）` : ""}`);
  L.push("");
  const u = parsed.conditions.used;
  const g = judge.priceGate;
  if (g.pass === false) {
    L.push(`■ 判定: ${judge.verdict}（中古プライム${g.minPrimePrice}円以上の条件に満たない）`);
    L.push(`  中古最安値 ${g.usedLowest}円 < 下限 ${g.minPrimePrice}円`);
  } else if (g.pass === true) {
    L.push(`■ 判定: ${judge.verdict}（中古最安値は下限を満たす。売れ行きの判定を反映）`);
    L.push(`  中古最安値 ${g.usedLowest}円 ≧ 下限 ${g.minPrimePrice}円`);
  } else {
    L.push(`■ 判定: ${judge.verdict}（中古最安値が読み取れず、足切りを確認できない）`);
    L.push(`  中古最安値 不明 / 下限 ${g.minPrimePrice}円`);
  }
  L.push("");
  L.push("■ 中古");
  L.push(`  価格 ${yen(u.price)} / 入金 ${yen(u.payout)} / 出品者 ${cnt(u.sellerCount, "人")} / 3か月の販売数 ${cnt(u.sales3m, "個")}`);
  const jp = { SOLD: "売れている", FEW: "売れ行きは少ない", NOT_SOLD: "3か月で売れていない", UNKNOWN: "判定できない" };
  L.push(`  売れ行き判定: ${jp[judge.status] ?? judge.status}（${judge.status}${judge.reason ? ` / ${judge.reason}` : ""}）`);
  L.push(`  出品者1人あたりの販売数: ${judge.salesPerSeller == null ? "不明" : judge.salesPerSeller.toFixed(2)}`);
  L.push("");
  L.push("■ 順位履歴");
  L.push(`  件数 ${rank.sampleCount}件 / カバー日数 ${rank.coverageDays.toFixed(1)}日（必要 ${rank.requiredDays}日）/ 状態 ${rank.status}`);
  if (rank.status !== "INSUFFICIENT_HISTORY" || rank.sampleCount > 0) {
    L.push(`  順位が良くなった回数 ${rank.rankDrops}回 / 30日あたり ${rank.rankDropsPer30d == null ? "不明" : rank.rankDropsPer30d.toFixed(1)}回 / 中央値 ${cnt(rank.medianRank, "位")}`);
  }
  L.push(`  読めた履歴 ${parsed.rankHistory.length}行 / 捨てた行 ${parsed.skipped.length}行`);
  const byReason = {};
  for (const s of parsed.skipped) byReason[s.reason] = (byReason[s.reason] || 0) + 1;
  for (const [r, n] of Object.entries(byReason)) L.push(`    - ${r}: ${n}行`);
  for (const w of parsed.warnings) L.push(`  注意: ${w}`);
  L.push("");
  L.push("■ 注意（必ず読むこと）");
  for (const c of judge.caveats) L.push(`  ・${c}`);
  L.push("■ 仮の前提（本人未確認）");
  for (const a of judge.assumptions) L.push(`  ・${a.key} = ${a.value}（${a.note}）`);
  console.log(L.join("\n"));
}

main();
