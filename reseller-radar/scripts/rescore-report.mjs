// Phase3 ⑧⑨：既存findingsを新ゲートで再採点し、区分件数・KPI・priceRisk分布・明細を出す。
// ★読み取り専用（DBは書き換えない。本番表示は再巡回で新区分に置き換わる）。
// 利益は正本 calculateProfit()、判定は正本 classifyDeal() を通す（単一ロジック）。
import { all, get } from "../lib/db.js";
import { calculateProfit } from "../lib/profit.mjs";
import { classifyDeal, computeKpi, categoryLabel } from "../lib/gate.mjs";

const rows = await all(
  `SELECT id, supplier_name, product_name, jan, asin, buy_price, amazon_price, fees,
          profit, profit_rate, monthly_sales, match_type, match_status,
          avg_price_90, price_risk_score
     FROM findings ORDER BY profit DESC`
);
const rr = await get("SELECT value FROM settings WHERE key='referral_rate'");
const refRate = rr && rr.value != null ? Number(rr.value) / 100 : 0.1;

const kpiRows = [];
const table = [];
const risk = [];

for (const r of rows) {
  const salePrice = Number(r.amazon_price);
  const buyPrice = Number(r.buy_price);
  // 保存済み fees から referral を近似分解（履歴行は個別のKeepa率を保存していないため）。
  const fbaApprox = Math.max(0, Number(r.fees) - salePrice * refRate);
  const p = calculateProfit({
    salePrice, buyPrice, referralRate: refRate, shipMethod: "FBA",
    fbaFee: { value: fbaApprox, estimated: true },
    supplierShipping: undefined, inboundShipping: undefined, otherCost: 0,
  });
  const priceRisk = { score: r.price_risk_score, usable: r.price_risk_score != null };
  const gate = classifyDeal({ profit: p, matchStatus: r.match_status, priceRisk });
  if (r.price_risk_score != null) risk.push(r.price_risk_score);

  const d10 = p.stress.priceDrops.find((d) => Math.abs(d.drop - 0.1) < 1e-9);
  const d15 = p.stress.priceDrops.find((d) => Math.abs(d.drop - 0.15) < 1e-9);
  const f500 = p.stress.feeIncreases.find((f) => f.increase === 500);
  kpiRows.push({ display_category: gate.category, match_status: r.match_status, profit: p.grossProfit, roi: p.roi });
  table.push({
    id: r.id, name: (r.product_name || "").slice(0, 20), buy: buyPrice, sale: salePrice,
    ms: r.match_status, net: p.grossProfit, m: p.profitRate, roi: p.roi,
    d10: d10 && d10.profitable ? "OK" : "NG", d15: d15 && d15.profitable ? "OK" : "NG",
    f500: f500 && f500.profitable ? "OK" : "NG", pr: r.price_risk_score,
    cat: gate.category, reason: gate.reasons.join(" / "),
  });
}

const k = computeKpi(kpiRows);
console.log(`=== 既存findings ${rows.length}件 → 新ゲート再採点 ===\n`);
console.log("【区分別 件数】");
console.log(`  利益商品(A/AUTO_PROFIT):       ${k.AUTO_PROFIT}`);
console.log(`  推定利益候補(B/ESTIMATED):     ${k.ESTIMATED_PROFIT}`);
console.log(`  要確認(C/MANUAL_REVIEW):       ${k.MANUAL_REVIEW}`);
console.log(`  赤字/除外(EXCLUDED):           ${k.EXCLUDED}`);
console.log("\n【固定KPI】");
console.log(`  FALSE_PRODUCT（誤商品を利益商品[A/B]に出した数）:      ${k.FALSE_PRODUCT}（必須=0）`);
console.log(`  LOSS_FALSE_POSITIVE（赤字を利益商品[A/B]に出した数）: ${k.LOSS_FALSE_POSITIVE}（必須=0）`);
console.log(`  平均netProfit(A/B): ${k.avgNetProfit == null ? "-" : k.avgNetProfit}  平均ROI(A/B): ${k.avgRoi == null ? "-" : k.avgRoi}`);

console.log("\n【priceRiskScore 分布（高いほど危険・high=70以上）】");
if (risk.length) {
  risk.sort((a, b) => a - b);
  const q = (p) => risk[Math.min(risk.length - 1, Math.floor(p * risk.length))];
  const high = risk.filter((x) => x >= 70).length, mid = risk.filter((x) => x >= 40 && x < 70).length, low = risk.filter((x) => x < 40).length;
  console.log(`  件数=${risk.length} min=${risk[0]} p25=${q(0.25)} 中央=${q(0.5)} p75=${q(0.75)} max=${risk[risk.length - 1]} 平均=${(risk.reduce((a, b) => a + b, 0) / risk.length).toFixed(1)}`);
  console.log(`  low(<40)=${low}  mid(40-69)=${mid}  high(>=70)=${high}`);
} else console.log("  price_risk_score 保存なし");

console.log("\n【明細】仕→売[一致] net 率 ROI d10 d15 f500 pr => 区分（理由）");
for (const t of table) {
  console.log(`#${t.id} ${t.name} ${t.buy}→${t.sale}[${t.ms}] net=${t.net} ${t.m}% roi=${t.roi}% d10=${t.d10} d15=${t.d15} f500=${t.f500} pr=${t.pr} => ${categoryLabel(t.cat)}(${t.cat}) 〔${t.reason}〕`);
}
process.exit(0);
