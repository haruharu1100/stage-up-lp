// =====================================================================
// 未確認費用の損益分岐（2026-09-26）
// ---------------------------------------------------------------------
//  納品送料・梱包費・返品引当など「まだ実額が分からない費用」を 0円や一律割合で
//  埋めずに、「その合計が何円までなら利益基準（PROFIT_CONFIG）を満たすか」を逆算する。
//  ・入力は calculateProfit() の結果（未確認分は0円で計算された上限の見込み）。
//  ・ROIは安全側に倒し、未確認費用はすべて投下資金（ROIの分母）に入る前提で解く。
//  ・この値は判定を「再確認済み」に上げる根拠には使わない（条件付き候補のまま表示）。
// =====================================================================

import { PROFIT_CONFIG } from "./profit.mjs";

const floor = (n) => Math.floor(n);

export function breakevenUnknownCosts(p, config = {}) {
  const cfg = { ...PROFIT_CONFIG, ...config };
  if (!p || p.grossProfit == null || !p.costItems) return null;
  const unknown = Array.isArray(p.unknownItems) ? p.unknownItems : [];
  const G = Number(p.grossProfit);
  const S = Number(p.costItems.salePrice);
  const c = p.costItems;
  const invested = Number(c.buyPrice) + (c.supplierShipping?.amount || 0) + (c.inboundShipping?.amount || 0) + (c.packingCost?.amount || 0);
  const drop10 = p.stress?.priceDrops?.find((d) => Math.abs(d.drop - 0.1) < 1e-9);
  const feeMax = Math.max(0, ...((p.stress?.feeIncreases || []).map((f) => f.increase)));

  // 各基準を満たす「未確認費用の合計X」の上限（X以下なら合格）
  const limits = [
    { key: "amount", label: `利益${cfg.minProfitAmount}円以上`, max: G - cfg.minProfitAmount },
    { key: "rate", label: `利益率${cfg.minProfitRate}%以上`, max: G - (S * cfg.minProfitRate) / 100 },
    // (G-X)/(I+X) >= r  →  X <= (G - r·I)/(1+r)
    { key: "roi", label: `ROI${cfg.minRoi}%以上`, max: (G - (cfg.minRoi / 100) * invested) / (1 + cfg.minRoi / 100) },
  ];
  if (drop10) limits.push({ key: "drop10", label: "販売価格-10%でも黒字", max: drop10.grossProfit - 1 });
  if (feeMax > 0) limits.push({ key: "fee" + feeMax, label: `手数料+${feeMax}円でも黒字`, max: G - feeMax - 1 });
  for (const l of limits) l.max = floor(l.max);
  const binding = limits.reduce((a, b) => (b.max < a.max ? b : a));
  return {
    unknownItems: unknown,
    maxUnknownTotal: Math.max(binding.max, -1), // -1 以下＝費用0円でも基準未達
    passesAtZero: binding.max >= 0,
    bindingRule: binding.label,
    limits,
    basis: { grossProfitAtZero: G, salePrice: S, invested },
  };
}

// Keepa の梱包寸法（mm/g）から 3辺合計・重量を出す。無ければ null（推測しない）。
export function packageDims(product) {
  if (!product) return null;
  const L = Number(product.packageLength), W = Number(product.packageWidth), H = Number(product.packageHeight);
  const g = Number(product.packageWeight);
  const hasDims = L > 0 && W > 0 && H > 0;
  if (!hasDims && !(g > 0)) return null;
  return {
    lengthMm: hasDims ? L : null,
    widthMm: hasDims ? W : null,
    heightMm: hasDims ? H : null,
    sumCm: hasDims ? Math.round((L + W + H) / 10) : null,
    weightG: g > 0 ? g : null,
  };
}
