// JAN_VERIFIED になった実データを、本番と同じ合否ゲート（利益/一致/ストレス/値崩れ）に通し、
// ESTIMATED_PROFIT / AUTO_PROFIT / MANUAL_REVIEW / EXCLUDED の内訳を出す。
// JANはフェーズBでキャッシュ済み＝Keepaトークンを新規消費しない。
import { lookupProduct, judge } from "../lib/amazon.js";
import { classifyDeal, GATE_CATEGORY } from "../lib/gate.mjs";

// フェーズBで JAN_VERIFIED になった実商品（name/price/jan/model）
const ITEMS = [
  ["タニタ 体組成計 BC-768", 7980, "4904785041790", "BC-768"],
  ["タニタ 体組成計 BC-332L", 10980, "4904785047679", "BC-332L"],
  ["タニタ クッキングスケール KJ-305", 4420, "4904785196100", "KJ-305"],
  ["マルコメ タニタ食堂監修のみそ汁 48食", 2562, "4902713129572", null],
  ["タニタ KJ-114-WH", 1707, "4904785717206", "KJ-114-WH"],
  ["タニタ RD-800-BK", 39800, "4904785817029", "RD-800-BK"],
  ["タニタ KJ-213-WH", 1888, "4904785717305", "KJ-213-WH"],
  ["タニタ 手首式 血圧計 BPA11", 2780, "4904785043206", "BP-A11"],
  ["タニタ 体組成計 BC764WH ふるさと納税", 22000, "4904785818378", "BC764WH"],
  ["味の素AGF ブレンディ タニタカフェ カフェオレ", 2886, "4901111756946", null],
  ["アンダーアーマー UA Charged Pursuit 3", 4400, "0195252891817", null],
  ["アンダーアーマー トレーニング", 2200, "4580636849489", null],
  ["ブラウン PRO X XT5300", 8767, "4987176147165", "XT5300"],
  ["ブラウン シリーズ3 310s", 5470, "4210201163473", "310s"],
  ["ブラウン シリーズ5 52-A1200S", 9770, "4987176180292", null],
  ["ブラウン シリーズ5 52-A1200s", 9970, "4987176180292", null],
  ["ブラウン 9350cc シリーズ9", 29800, "4987176283986", null],
  ["ブラウン 8517s-V シリーズ8", 20800, "4987176266965", null],
  ["ブラウン シリーズ3 3020S", 8910, "4902430835794", null],
  ["ブラウン 300S-B シリーズ3", 7980, "4210201163435", null],
  ["ブラウン 9350CC シリーズ9 Sport+", 29800, "4987176283986", null],
];

const counts = { AUTO_PROFIT: 0, ESTIMATED_PROFIT: 0, MANUAL_REVIEW: 0, EXCLUDED: 0, NO_MATCH: 0 };
const rows = [];

for (const [name, price, jan, model] of ITEMS) {
  const it = { name, price, jan, janConfidence: "high", model, modelConfidence: model ? "high" : null };
  let info;
  try {
    info = await lookupProduct(it);
  } catch (e) {
    counts.NO_MATCH++;
    rows.push({ name, cat: "照合失敗", note: (e.message || "").slice(0, 40) });
    continue;
  }
  if (!info) {
    counts.NO_MATCH++;
    rows.push({ name, cat: "該当なし/除外" });
    continue;
  }
  const salePrice = info.conservativeSalePrice;
  if (!salePrice) {
    counts.NO_MATCH++;
    rows.push({ name, cat: "保守売値なし" });
    continue;
  }
  const task = { ship_method: "FBA", rate_min: 10, rate_max: 1000, amount_min: 1500, cond_pattern: "AND" };
  const verdict = await judge(task, price, salePrice, info.monthlySales, {
    referralRate: info.keepaReferralRate,
    fbaFee: info.keepaFbaFee,
  });
  const detail = verdict.detail || null;
  const gate = classifyDeal({
    profit: detail,
    matchStatus: info.matchStatus || null,
    priceRisk: { score: info.priceRiskScore, usable: info.priceRiskUsable, level: info.priceRiskLevel },
  });
  counts[gate.category] = (counts[gate.category] || 0) + 1;
  rows.push({
    name: name.slice(0, 30),
    cat: gate.category,
    buy: price,
    sale: salePrice,
    profit: detail ? detail.grossProfit : null,
    roi: detail ? detail.roi : null,
    ms: info.monthlySales,
    status: info.matchStatus,
    risk: info.priceRiskLevel,
    reasons: (gate.reasons || []).join("/").slice(0, 50),
  });
}

console.log("=== JAN_VERIFIED実データのゲート内訳 ===");
for (const [k, v] of Object.entries(counts)) console.log(`  ${k.padEnd(16)} ${v}`);
console.log("\n--- 明細 ---");
for (const r of rows) {
  if (r.cat === "AUTO_PROFIT" || r.cat === "ESTIMATED_PROFIT") {
    console.log(`★[${r.cat}] ${r.name} 仕入¥${r.buy}→売¥${r.sale} 利益¥${r.profit} ROI${r.roi}% 月販${r.ms} risk=${r.risk}`);
  } else {
    console.log(` [${r.cat}] ${r.name || ""} ${r.reasons || r.note || ""}`);
  }
}
process.exit(0);
