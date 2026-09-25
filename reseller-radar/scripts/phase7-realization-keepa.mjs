// =====================================================================
// 利益“実現”バックテスト（Keepa実履歴・約1000試行・合成データなし）
// ---------------------------------------------------------------------
//  目的：本物のASINの「複数年ぶんの実際の価格・ランキング履歴」を使い、
//        過去の各時点で仕入れて30日で売った場合に、想定した利益が本当に
//        実現したか（値崩れ・売れ残りが起きなかったか）を大量試行で検証する。
//
//  試行の作り方（合成なし・実履歴のみ）：
//   ・58件の本物ASIN × 過去360日を21日おきに区切った“仕入れ判断時点” ≈ 約1000試行。
//   ・各時点 t0 で：
//       予測売価 = min( t0時点の新品最安, t0までの直近30日平均 )  ←アプリと同じ保守価格
//       実現売価 = t0の翌日〜30日後までの新品最安の“時間加重平均”（実際に売れる相場）
//       仕入値   = supplier_price（観測値で固定＝限界として明示）
//       売れたか = t0〜+30日でランキングが下がった回数>0（＝実売の痕跡）
//   ・利益は正本 calculateProfit() で算出（手数料は推定・未取得費用は0にしない）。
//
//  出力：想定利益が実現売価でも黒字で残った割合、値崩れ分布、実売のあった割合。
//  ★Keepaトークンを消費する（有料サブスクの範囲内・約58トークン）。
// =====================================================================
import { readFileSync } from "node:fs";
import { getSetting } from "../lib/db.js";
import { calculateProfit, PROFIT_CONFIG } from "../lib/profit.mjs";

const POOL = process.argv[2] || "/tmp/backtest_pool.json";
const STEP_DAYS = 21; // 仕入れ判断の間隔
const HORIZON_DAYS = 30; // 売り切り想定期間
const LOOKBACK_DAYS = 400; // さかのぼる範囲
const REFERRAL_RATE = 0.1;
const FBA_FEE = 450;
const DAY = 86400000;

const pool = JSON.parse(readFileSync(POOL, "utf8"));

async function getKey() {
  const key = ((await getSetting("keepa_key")) || process.env.KEEPA_KEY || "").trim();
  if (!key) throw new Error("Keepa APIキーが未設定です（設定画面/環境変数）。");
  return key;
}

// Keepa時刻(分) → Unix ms
const kToMs = (kmin) => (kmin + 21564000) * 60000;

// csv配列 [t,v,t,v,...] を {t(ms), v} の昇順配列にする（-1=データ無しは除外）
function toSeries(csv) {
  const out = [];
  if (!Array.isArray(csv)) return out;
  for (let i = 0; i + 1 < csv.length; i += 2) {
    const v = csv[i + 1];
    if (v == null || v < 0) {
      out.push({ t: kToMs(csv[i]), v: null }); // オファー消滅点も刻む
    } else {
      out.push({ t: kToMs(csv[i]), v });
    }
  }
  return out;
}

// 時刻t以前で有効だった値（ステップ関数）
function valueAt(series, t) {
  let val = null;
  for (const p of series) {
    if (p.t <= t) val = p.v;
    else break;
  }
  return val; // null=その時点でオファー無し
}

// (t0, t0+H] の時間加重平均（有効値がある区間だけで平均・無ければnull）
function avgOverWindow(series, t0, t1) {
  let acc = 0,
    dur = 0,
    cur = valueAt(series, t0),
    prevT = t0;
  for (const p of series) {
    if (p.t <= t0) continue;
    if (p.t > t1) break;
    if (cur != null) {
      acc += cur * (p.t - prevT);
      dur += p.t - prevT;
    }
    cur = p.v;
    prevT = p.t;
  }
  if (cur != null && prevT < t1) {
    acc += cur * (t1 - prevT);
    dur += t1 - prevT;
  }
  return dur > 0 ? acc / dur : null;
}

// 直近D日平均（t0まで）
function trailingAvg(series, t0, days) {
  return avgOverWindow(series, t0 - days * DAY, t0);
}

// (t0,t1]でランキングが改善（=数値が下がる）した回数＝実売の痕跡
function rankDrops(series, t0, t1) {
  let drops = 0,
    prev = null;
  for (const p of series) {
    if (p.t <= t0 || p.t > t1) continue;
    if (p.v != null && prev != null && p.v < prev) drops++;
    if (p.v != null) prev = p.v;
  }
  return drops;
}

async function fetchHistory(asins, key) {
  const url = `https://api.keepa.com/product?key=${encodeURIComponent(
    key
  )}&domain=5&asin=${asins.join(",")}&stats=30&history=1`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Keepa HTTP ${res.status}`);
  const data = await res.json();
  return { products: (data && data.products) || [], tokensLeft: data.tokensLeft };
}

function profitGross(salePrice, buyPrice) {
  const p = calculateProfit({
    salePrice,
    buyPrice,
    referralRate: REFERRAL_RATE,
    shipMethod: "FBA",
    fbaFee: { value: FBA_FEE, estimated: true },
    otherCost: 0,
  });
  return p.grossProfit;
}

function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}
function quantile(a, q) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const pos = (s.length - 1) * q,
    b = Math.floor(pos),
    r = pos - b;
  return s[b + 1] !== undefined ? Math.round(s[b] + r * (s[b + 1] - s[b])) : s[b];
}
const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);

// ── 実行 ──────────────────────────────────────────────────────────
const key = await getKey();
const buyByAsin = new Map(pool.map((c) => [c.asin, Number(c.supplier_price)]));
const genreByAsin = new Map(pool.map((c) => [c.asin, c.genre || "不明"]));
const asins = [...buyByAsin.keys()];

const products = [];
let tokensLeft = null;
for (let i = 0; i < asins.length; i += 50) {
  const batch = asins.slice(i, i + 50);
  const r = await fetchHistory(batch, key);
  products.push(...r.products);
  tokensLeft = r.tokensLeft;
}

const trials = [];
let asinsWithHistory = 0;
for (const prod of products) {
  if (!prod || !prod.csv) continue;
  const buy = buyByAsin.get(prod.asin);
  if (!(buy > 0)) continue;
  const priceSeries = toSeries(prod.csv[1]); // Marketplace New（円）
  const rankSeries = toSeries(prod.csv[3]); // Sales Rank
  if (priceSeries.filter((p) => p.v != null).length < 5) continue;
  asinsWithHistory++;
  const last = priceSeries[priceSeries.length - 1].t;
  const start = last - LOOKBACK_DAYS * DAY;
  for (let t0 = start; t0 <= last - HORIZON_DAYS * DAY; t0 += STEP_DAYS * DAY) {
    const spot = valueAt(priceSeries, t0);
    if (!(spot > 0)) continue; // その時点でオファー無し＝仕入れ判断が成立しない
    const tr30 = trailingAvg(priceSeries, t0, 30);
    const predSale = tr30 > 0 ? Math.min(spot, tr30) : spot; // アプリと同じ保守価格
    const realSale = avgOverWindow(priceSeries, t0, t0 + HORIZON_DAYS * DAY);
    if (!(realSale > 0)) continue; // 先30日オファー無し＝実現不能
    const predProfit = profitGross(predSale, buy);
    const realProfit = profitGross(realSale, buy);
    const drops = rankDrops(rankSeries, t0, t0 + HORIZON_DAYS * DAY);
    trials.push({
      asin: prod.asin,
      genre: genreByAsin.get(prod.asin),
      predSale,
      realSale,
      predProfit,
      realProfit,
      erosionPct: Math.round(((predSale - realSale) / predSale) * 1000) / 10,
      sold: drops > 0,
      flagged:
        predProfit >= PROFIT_CONFIG.minProfitAmount &&
        predProfit / predSale >= PROFIT_CONFIG.minProfitRate / 100,
    });
  }
}

// アプリが「利益が出る」と判定した試行だけを実現性の母集団にする
const flagged = trials.filter((t) => t.flagged);
const held = flagged.filter((t) => t.realSale >= t.predSale);
const stillPos = flagged.filter((t) => t.realProfit > 0);
const stillFloor = flagged.filter((t) => t.realProfit >= PROFIT_CONFIG.minProfitAmount);
const sold = flagged.filter((t) => t.sold);
const erosions = flagged.map((t) => t.erosionPct);
const realProfits = flagged.map((t) => t.realProfit);
const predProfits = flagged.map((t) => t.predProfit);

console.log("=".repeat(70));
console.log(" 利益“実現”バックテスト（Keepa実履歴・合成なし）");
console.log("=".repeat(70));
console.log(`ASIN数(履歴取得成功) : ${asinsWithHistory}/${asins.length}`);
console.log(`総試行数(実履歴の時点) : ${trials.length}  （目標≈1000）`);
console.log(`うちアプリが利益判定  : ${flagged.length}（想定利益≥1500円 & 率≥10%）`);
console.log("-".repeat(70));
console.log("■ 想定 → 実現（先30日の実相場で売った場合）");
console.log(`  実現売価が想定以上(値崩れ無し) : ${held.length}/${flagged.length}  (${pct(held.length, flagged.length)}%)`);
console.log(`  実現利益でも黒字が残った        : ${stillPos.length}/${flagged.length}  (${pct(stillPos.length, flagged.length)}%)`);
console.log(`  実現利益でも最低利益(1500円)超  : ${stillFloor.length}/${flagged.length}  (${pct(stillFloor.length, flagged.length)}%)`);
console.log(`  期間内に実売の痕跡(ランク下落)  : ${sold.length}/${flagged.length}  (${pct(sold.length, flagged.length)}%)`);
console.log("-".repeat(70));
console.log("■ 利益(円)  想定中央値=" + median(predProfits) + " / 実現中央値=" + median(realProfits));
console.log(`  実現利益 下位25%=${quantile(realProfits, 0.25)} 円 / 上位25%=${quantile(realProfits, 0.75)} 円`);
console.log("■ 値崩れ率  中央値=" + median(erosions) + "% / 上位25%=" + quantile(erosions, 0.75) + "% / 最大=" + (erosions.length ? Math.max(...erosions) : "-") + "%");
console.log("-".repeat(70));
console.log(`Keepa残トークン: ${tokensLeft != null ? tokensLeft : "不明"}`);
console.log("【限界】仕入値は観測時点で固定（過去の仕入値履歴は無い）／実現売価は先30日の相場平均で近似／手数料は推定。");
console.log("=".repeat(70));
