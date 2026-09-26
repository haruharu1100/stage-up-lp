// =====================================================================
// 探索経路と照合の優先順位（2026-09-26）
//   経路: 検索語で分ける。SALE=在庫処分・特価・セール等 / OUTLET=アウトレット・訳あり・展示品 / NORMAL
//   優先順位: JANや型番で商品を特定できる・特価経路・採算まで近い商品を先に照合する。
//   （古い順の「探索枠」は claimBatch 側で必ず残す）
// =====================================================================
import { extractModelCandidates } from "./match.mjs";

const OUTLET_RE = /アウトレット|訳あり|わけあり|展示品|箱潰れ|箱つぶれ|B品|難あり/i;
const SALE_RE = /在庫処分|在庫一掃|処分|特価|セール|値下げ|タイムセール|赤字|半額|型落ち|旧モデル|決算/;

export function routeOf(text) {
  const t = String(text || "");
  if (OUTLET_RE.test(t)) return "OUTLET";
  if (SALE_RE.test(t)) return "SALE";
  return "NORMAL";
}

// 数値が大きいほど先に照合する。economics: asin_economics の行（無ければ null）
export function priorityOf(it, route, economics = null) {
  let p = 0;
  if (it.jan) p += 40; // JAN照合はKeepa 1トークン（名前検索は10トークン）
  else if (extractModelCandidates(it.name || "", null).some((c) => c.confidence !== "low" && c.value.length >= 6)) p += 20;
  if (route === "SALE") p += 15;
  if (route === "OUTLET") p -= 10; // 状態の確認が必要な商品が多く、再確認済み候補になりにくい
  if (economics) {
    const cap = priceCap(economics);
    if (cap != null && it.price != null) {
      const gap = Number(it.price) - cap; // 0以下＝未確認費用0円なら基準を満たす範囲
      if (gap <= 0) p += 30;
      else if (gap <= 1500) p += 15;
    }
  }
  return p;
}

// 直近の採算から「未確認費用を0円としても利益基準を満たせる仕入値の上限」を出す（下限見積なので安全側）。
//   利益 = S − 費用(仕入値除く) − 仕入値 ≥ 1500 かつ 利益 ≥ S×10%
export function priceCap(e, cfg = { minProfitAmount: 1500, minProfitRate: 10 }) {
  if (!e || !(Number(e.sale_price) > 0) || e.costs_ex_buy == null) return null;
  const S = Number(e.sale_price);
  const C = Number(e.costs_ex_buy);
  // 判定側は利益率を小数1桁に丸めるため、率の条件は0.05%ぶん緩めて「判定なら通る商品」を保留しない
  return Math.floor(Math.min(S - C - cfg.minProfitAmount, S * (1 - (cfg.minProfitRate - 0.05) / 100) - C));
}
