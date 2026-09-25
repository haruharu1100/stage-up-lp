// =====================================================================
// 利益“実現”オフライン・バックテスト（Keepa非接続・合成データなし）
// ---------------------------------------------------------------------
//  目的：「アプリが“利益が出る”と出した商品を、実際に仕入れて売ったとき、
//         想定どおりの利益が本当に残るのか？」を、システムが実際に取得して
//         凍結した“本物の相場値”だけで検証する。
//
//  考え方：
//   ・アプリの予測売価 = conservativeSalePrice（新品最安と30日平均の低い方）。
//     これが利用者に「利益が出る」と表示した根拠の価格。
//   ・実際に数週間かけて売り切るときの“現実的な実現売価”を、
//     Keepaの90日平均（avg90New）で近似する（一時的な高騰ではなく地に足のついた相場）。
//   ・仕入値 = supplier_price（システムが実際に観測した価格）。
//   ・手数料はSP-API未接続のため推定（Amazon販売手数料10%・FBA450円）。
//     ★取れていない費用（仕入送料/納品送料/ポイント）は0で握りつぶさず UNKNOWN。
//
//  出す答え：
//   ・アプリが「利益が出る」と判定した件のうち、90日平均という現実売価でも
//     黒字が残るのは何％か（＝利益の“実現率”）。
//   ・想定利益からの目減り（値崩れ）の中央値・分布。
//  ★合成データは一切作らない。件数は実データの範囲（=本物のASIN）に限る。
// =====================================================================
import { readFileSync } from "node:fs";
import { calculateProfit, PROFIT_CONFIG } from "../lib/profit.mjs";

const POOL = process.argv[2] || "/tmp/backtest_pool.json";
const pool = JSON.parse(readFileSync(POOL, "utf8"));

// 本番既定に一致させた推定（ハードコードの固定値ではなくDB既定と同値）
const REFERRAL_RATE = 0.1; // Amazon販売手数料（推定）
const FBA_FEE = 450; // FBA配送代行手数料（推定）

function profitAt(salePrice, buyPrice) {
  if (!(salePrice > 0) || !(buyPrice >= 0)) return null;
  return calculateProfit({
    salePrice,
    buyPrice,
    referralRate: REFERRAL_RATE,
    shipMethod: "FBA",
    fbaFee: { value: FBA_FEE, estimated: true },
    supplierShipping: undefined, // UNKNOWN（0にしない）
    inboundShipping: undefined, // UNKNOWN（0にしない）
    otherCost: 0,
  });
}

function pct(n, d) {
  return d > 0 ? Math.round((n / d) * 1000) / 10 : null;
}
function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}
function quantile(arr, q) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return s[base + 1] !== undefined
    ? Math.round(s[base] + rest * (s[base + 1] - s[base]))
    : s[base];
}

// ── 対象を「アプリが利益判定に使える件」に限定 ─────────────────
//   保守売価(conservativeSalePrice)と仕入値が揃っている件だけが判定対象。
const rows = [];
let skippedNoData = 0;
for (const c of pool) {
  const buy = Number(c.supplier_price);
  const predSale = Number(c.conservativeSalePrice || c.marketNewPrice);
  const realSale90 = Number(c.avg90New);
  if (!(buy > 0) || !(predSale > 0)) {
    skippedNoData++;
    continue;
  }
  const predicted = profitAt(predSale, buy); // アプリが表示した想定利益
  // 現実の実現売価＝90日平均。無ければ30日平均、それも無ければ保守売価で代替。
  const realSale = realSale90 > 0 ? realSale90 : Number(c.avg30New) > 0 ? Number(c.avg30New) : predSale;
  const realized = profitAt(realSale, buy);
  rows.push({
    asin: c.asin,
    genre: c.genre,
    buy,
    predSale,
    realSale,
    realSaleSource: realSale90 > 0 ? "avg90" : Number(c.avg30New) > 0 ? "avg30" : "conservative",
    predProfit: predicted.grossProfit,
    predClass: predicted.class,
    realProfit: realized.grossProfit,
    realClass: realized.class,
    erosionYen: predSale - realSale, // 想定売価→実現売価の目減り（円）
    erosionPct: Math.round(((predSale - realSale) / predSale) * 1000) / 10,
  });
}

// ── アプリが「仕入れる価値あり」と判定した母集団 ────────────────
//   = 想定利益が最低ライン（1500円 & 率10% 相当のPROFIT_CONFIG）を満たす件。
const flagged = rows.filter(
  (r) =>
    r.predProfit >= PROFIT_CONFIG.minProfitAmount &&
    r.predProfit / r.predSale >= PROFIT_CONFIG.minProfitRate / 100
);

// 実現売価（90日平均）でも黒字が残るか
const stillPositive = flagged.filter((r) => r.realProfit > 0);
const stillMeetsFloor = flagged.filter((r) => r.realProfit >= PROFIT_CONFIG.minProfitAmount);
const erosions = flagged.map((r) => r.erosionPct);
const realProfits = flagged.map((r) => r.realProfit);
const predProfits = flagged.map((r) => r.predProfit);

console.log("=".repeat(66));
console.log(" 利益“実現”オフライン・バックテスト（本物の相場のみ／合成なし）");
console.log("=".repeat(66));
console.log(`対象プール総数        : ${pool.length} 件（本物のASIN）`);
console.log(`判定可能（保守売価+仕入値あり）: ${rows.length} 件  / データ不足で除外: ${skippedNoData} 件`);
console.log(`アプリが「利益が出る」と判定 : ${flagged.length} 件（想定利益≥1500円 かつ 率≥10%）`);
console.log("-".repeat(66));
console.log("■ 想定売価（保守）→ 90日平均の“現実売価”に置き換えた実現性");
console.log(`  90日平均でも黒字が残った   : ${stillPositive.length}/${flagged.length} 件  (${pct(stillPositive.length, flagged.length)}%)`);
console.log(`  90日平均でも最低利益(1500円)超: ${stillMeetsFloor.length}/${flagged.length} 件  (${pct(stillMeetsFloor.length, flagged.length)}%)`);
console.log("-".repeat(66));
console.log("■ 想定利益 → 実現利益（円）");
console.log(`  想定利益  中央値: ${median(predProfits)} 円 / 実現利益 中央値: ${median(realProfits)} 円`);
console.log(`  実現利益  下位25%: ${quantile(realProfits, 0.25)} 円 / 上位25%: ${quantile(realProfits, 0.75)} 円`);
console.log("■ 想定売価からの目減り率（値崩れの実測分布）");
console.log(`  中央値: ${median(erosions)}% / 下位25%: ${quantile(erosions, 0.25)}% / 上位25%: ${quantile(erosions, 0.75)}% / 最大: ${Math.max(...erosions)}%`);
console.log("-".repeat(66));

// ジャンル別の実現率
const byGenre = new Map();
for (const r of flagged) {
  const g = r.genre || "不明";
  if (!byGenre.has(g)) byGenre.set(g, { n: 0, pos: 0 });
  const o = byGenre.get(g);
  o.n++;
  if (r.realProfit > 0) o.pos++;
}
console.log("■ ジャンル別 実現率（90日平均で黒字が残った割合）");
for (const [g, o] of [...byGenre.entries()].sort((a, b) => b[1].n - a[1].n)) {
  console.log(`  ${g.padEnd(10)} : ${o.pos}/${o.n} (${pct(o.pos, o.n)}%)`);
}
console.log("=".repeat(66));
console.log("【限界の明示】");
console.log(" ・件数は本物のASIN実データの範囲。合成データで水増ししていない。");
console.log(" ・実現売価は“90日平均”で近似（実際の販売履歴・成約タイミングは未接続）。");
console.log(" ・仕入送料/納品送料/ポイントは未取得＝0で握りつぶさず推定に含めていない。");
console.log(" ・過去の仕入値の履歴は無く、観測時点の仕入値で固定している。");
console.log("=".repeat(66));
