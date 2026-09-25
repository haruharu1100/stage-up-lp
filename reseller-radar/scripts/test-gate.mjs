// Phase3 合否ゲート（lib/gate.mjs）のテスト。
//   仕様⑩の全ケース＋境界。calculateProfit() 連携も1件確認する。
import { classifyDeal, GATE_CATEGORY, computeKpi } from "../lib/gate.mjs";
import { calculateProfit } from "../lib/profit.mjs";

let pass = 0, fail = 0;
function eq(name, got, want) {
  if (got === want) { pass++; console.log(`  ok  ${name} => ${got}`); }
  else { fail++; console.log(`  NG  ${name} => ${got}（期待:${want}）`); }
}

// 利益オブジェクトのスタブ（gateの各ゲートを個別に検証するため）
function mkProfit({
  net, margin, roi, cls = "PROFIT_ESTIMATED", feeStatus = "ESTIMATED",
  drop5 = true, drop10 = true, drop15 = true, fee300 = true, fee500 = true,
}) {
  return {
    grossProfit: net, profitRate: margin, roi, class: cls, feeStatus,
    stress: {
      priceDrops: [
        { drop: 0.05, profitable: drop5 },
        { drop: 0.1, profitable: drop10 },
        { drop: 0.15, profitable: drop15 },
      ],
      feeIncreases: [
        { increase: 300, profitable: fee300 },
        { increase: 500, profitable: fee500 },
      ],
    },
  };
}
const okRisk = { score: 20, usable: true };

console.log("=== 合否ゲート・仕様⑩ ===");

// 1) 利益1499 → AUTO不可（EXCLUDED）
eq("net=1499 verified",
  classifyDeal({ profit: mkProfit({ net: 1499, margin: 20, roi: 30, cls: "PROFIT_CONFIRMED", feeStatus: "KNOWN" }), matchStatus: "JAN_VERIFIED", priceRisk: okRisk }).category,
  GATE_CATEGORY.EXCLUDED);

// 2) 利益1500・他OK・手数料確定 → 利益商品(A)
eq("net=1500 confirmed verified",
  classifyDeal({ profit: mkProfit({ net: 1500, margin: 20, roi: 30, cls: "PROFIT_CONFIRMED", feeStatus: "KNOWN" }), matchStatus: "JAN_VERIFIED", priceRisk: okRisk }).category,
  GATE_CATEGORY.VERIFIED_PROFIT);

// 2b) 利益1500・他OK・手数料推定 → 推定利益候補(B)
eq("net=1500 estimated verified",
  classifyDeal({ profit: mkProfit({ net: 1500, margin: 20, roi: 30 }), matchStatus: "MODEL_VERIFIED", priceRisk: okRisk }).category,
  GATE_CATEGORY.VERIFIED_PROFIT);

// 3) 利益率9.9% → 不可
eq("margin=9.9",
  classifyDeal({ profit: mkProfit({ net: 5000, margin: 9.9, roi: 30, cls: "PROFIT_CONFIRMED", feeStatus: "KNOWN" }), matchStatus: "JAN_VERIFIED", priceRisk: okRisk }).category,
  GATE_CATEGORY.EXCLUDED);

// 4) ROI14.9% → 不可
eq("roi=14.9",
  classifyDeal({ profit: mkProfit({ net: 5000, margin: 20, roi: 14.9, cls: "PROFIT_CONFIRMED", feeStatus: "KNOWN" }), matchStatus: "JAN_VERIFIED", priceRisk: okRisk }).category,
  GATE_CATEGORY.EXCLUDED);

// 5) 価格-10%で赤字 → 不可
eq("drop-10% loss",
  classifyDeal({ profit: mkProfit({ net: 5000, margin: 20, roi: 30, drop10: false, cls: "PROFIT_CONFIRMED", feeStatus: "KNOWN" }), matchStatus: "JAN_VERIFIED", priceRisk: okRisk }).category,
  GATE_CATEGORY.EXCLUDED);

// 6) 手数料+500円で赤字 → 不可
eq("fee+500 loss",
  classifyDeal({ profit: mkProfit({ net: 5000, margin: 20, roi: 30, fee500: false, cls: "PROFIT_CONFIRMED", feeStatus: "KNOWN" }), matchStatus: "JAN_VERIFIED", priceRisk: okRisk }).category,
  GATE_CATEGORY.EXCLUDED);

// 7) NAME_UNVERIFIED・高利益 → AUTO不可（要確認C）
eq("NAME_UNVERIFIED high profit",
  classifyDeal({ profit: mkProfit({ net: 10000, margin: 40, roi: 100, cls: "PROFIT_CONFIRMED", feeStatus: "KNOWN" }), matchStatus: "NAME_UNVERIFIED", priceRisk: okRisk }).category,
  GATE_CATEGORY.MANUAL_REVIEW);

// 7b) ATTRIBUTE_REVIEW・高利益 → 要確認C
eq("ATTRIBUTE_REVIEW high profit",
  classifyDeal({ profit: mkProfit({ net: 10000, margin: 40, roi: 100, cls: "PROFIT_CONFIRMED", feeStatus: "KNOWN" }), matchStatus: "ATTRIBUTE_REVIEW", priceRisk: okRisk }).category,
  GATE_CATEGORY.MANUAL_REVIEW);

// 7c) JAN_VERIFIED_ASIN_REVIEW（ASIN選択が不確実）→ AUTO不可（要確認C）
eq("JAN_VERIFIED_ASIN_REVIEW",
  classifyDeal({ profit: mkProfit({ net: 10000, margin: 40, roi: 100, cls: "PROFIT_CONFIRMED", feeStatus: "KNOWN" }), matchStatus: "JAN_VERIFIED_ASIN_REVIEW", priceRisk: okRisk }).category,
  GATE_CATEGORY.MANUAL_REVIEW);

// 8) MODEL_VERIFIED・利益条件合格 → 利益候補（B）
eq("MODEL_VERIFIED pass",
  classifyDeal({ profit: mkProfit({ net: 3000, margin: 20, roi: 30 }), matchStatus: "MODEL_VERIFIED", priceRisk: okRisk }).category,
  GATE_CATEGORY.VERIFIED_PROFIT);

// 9) priceRisk usable=false → AUTO不可（要確認C）
eq("priceRisk usable=false",
  classifyDeal({ profit: mkProfit({ net: 5000, margin: 20, roi: 30, cls: "PROFIT_CONFIRMED", feeStatus: "KNOWN" }), matchStatus: "JAN_VERIFIED", priceRisk: { score: 20, usable: false } }).category,
  GATE_CATEGORY.MANUAL_REVIEW);

// 9b) priceRisk 高(score80=high) → 要確認C
eq("priceRisk high score",
  classifyDeal({ profit: mkProfit({ net: 5000, margin: 20, roi: 30, cls: "PROFIT_CONFIRMED", feeStatus: "KNOWN" }), matchStatus: "JAN_VERIFIED", priceRisk: { score: 80, usable: true } }).category,
  GATE_CATEGORY.MANUAL_REVIEW);

// 10) コスト不明（REVIEW_REQUIRED）→ CONFIRMED(=A)禁止。黒字&一致&他OKなら B。
eq("cost unknown -> not AUTO",
  classifyDeal({ profit: mkProfit({ net: 5000, margin: 20, roi: 30, cls: "REVIEW_REQUIRED", feeStatus: "FEE_UNKNOWN" }), matchStatus: "JAN_VERIFIED", priceRisk: okRisk }).category,
  GATE_CATEGORY.VERIFIED_PROFIT);

// 11) 赤字 → EXCLUDED
eq("loss",
  classifyDeal({ profit: mkProfit({ net: -100, margin: -1, roi: -1, cls: "LOSS", feeStatus: "KNOWN" }), matchStatus: "JAN_VERIFIED", priceRisk: okRisk }).category,
  GATE_CATEGORY.EXCLUDED);

// 12) 前提欠落（INSUFFICIENT）→ EXCLUDED
eq("insufficient",
  classifyDeal({ profit: { grossProfit: null, class: "INSUFFICIENT_DATA" }, matchStatus: "JAN_VERIFIED", priceRisk: okRisk }).category,
  GATE_CATEGORY.EXCLUDED);

// ── calculateProfit() 連携（本物の計算→ゲート）─────────
console.log("=== calculateProfit連携 ===");
{
  // 手数料確定・全費用KNOWNで CONFIRMED を作る（SP-API接続後の理想ケース）
  const p = calculateProfit({
    salePrice: 10000, buyPrice: 8000,
    referralFee: 0, referralConfirmed: true,
    shipMethod: "FBA", fbaFee: 0, fbaConfirmed: true,
    supplierShipping: 0, inboundShipping: 0, otherCost: 0,
  });
  // net=2000, margin20%, roi25% → verified+confirmed → A
  eq("calcProfit confirmed -> A",
    classifyDeal({ profit: p, matchStatus: "JAN_VERIFIED", priceRisk: okRisk }).category,
    GATE_CATEGORY.VERIFIED_PROFIT);
}
{
  // 2026-09-25 までの本番設定（手数料推定・送料UNKNOWN）を再現。
  //   旧仕様では送料を0円扱いで「推定利益候補」にしていた（＝今回の修正対象）。→ 条件付き候補が正しい。
  const p = calculateProfit({
    salePrice: 24799, buyPrice: 14980,
    referralRate: 0.10, shipMethod: "FBA",
    fbaFee: { value: 450, estimated: true },
    supplierShipping: undefined, inboundShipping: undefined, otherCost: 0,
  });
  eq("calcProfit 送料不明 -> 条件付き候補",
    classifyDeal({ profit: p, matchStatus: "MODEL_VERIFIED", priceRisk: okRisk }).category,
    GATE_CATEGORY.CONDITIONAL);
}

// ── 2026-09-25: 必要費用に未確認があれば「条件付き候補」（0円で利益を成立させない） ──
eq("unknown costs → CONDITIONAL",
  classifyDeal({ profit: { ...mkProfit({ net: 5000, margin: 20, roi: 30 }), unknownItems: ["supplierShipping", "inboundShipping"] }, matchStatus: "JAN_VERIFIED", priceRisk: okRisk }).category,
  GATE_CATEGORY.CONDITIONAL);
eq("unknown costs → isDeal 0",
  classifyDeal({ profit: { ...mkProfit({ net: 5000, margin: 20, roi: 30 }), unknownItems: ["packingCost"] }, matchStatus: "JAN_VERIFIED", priceRisk: okRisk }).isDeal,
  0);
eq("unknown costs でも赤字なら EXCLUDED",
  classifyDeal({ profit: { ...mkProfit({ net: -100, margin: -1, roi: -1, cls: "LOSS" }), unknownItems: ["packingCost"] }, matchStatus: "JAN_VERIFIED", priceRisk: okRisk }).category,
  GATE_CATEGORY.EXCLUDED);

// ── computeKpi ────────────────────────────────────────
console.log("=== computeKpi ===");
{
  const rows = [
    { display_category: "AUTO_PROFIT", match_status: "JAN_VERIFIED", profit: 3000, roi: 30 },
    { display_category: "ESTIMATED_PROFIT", match_status: "MODEL_VERIFIED", profit: 2000, roi: 20 },
    { display_category: "MANUAL_REVIEW", match_status: "ATTRIBUTE_REVIEW", profit: 5000, roi: 40 },
    { display_category: "MANUAL_REVIEW", match_status: "NAME_UNVERIFIED", profit: 1000, roi: 15 },
  ];
  const k = computeKpi(rows);
  eq("kpi AUTO_PROFIT", k.AUTO_PROFIT, 1);
  eq("kpi ESTIMATED_PROFIT", k.ESTIMATED_PROFIT, 1);
  eq("kpi MANUAL_REVIEW", k.MANUAL_REVIEW, 2);
  eq("kpi FALSE_PRODUCT=0", k.FALSE_PRODUCT, 0);
  eq("kpi LOSS_FALSE_POSITIVE=0", k.LOSS_FALSE_POSITIVE, 0);
  eq("kpi avgNetProfit(A/Bのみ)", k.avgNetProfit, 2500);
}

console.log(`\n=== 合計 pass=${pass} fail=${fail} ===`);
process.exit(fail ? 1 : 0);
