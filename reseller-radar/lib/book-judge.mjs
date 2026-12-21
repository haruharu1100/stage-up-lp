// =====================================================================
// 本の仕入れ判定の本体（純粋関数。通信・DBに触れない）
// ---------------------------------------------------------------------
//  判定は4値: buy / skip / hold / unknown
//   1 何も評価できない → unknown（理由コード）
//   2 不合格が1つでもある → skip（不合格理由を全部並べる）
//   3 不合格が無く利益が判定不能 → unknown（FEES_UNKNOWN / COSTS_UNKNOWN）
//   4 価格・利益が合格で売れ行きが判定不能 → hold（何日分たまっていてあと何日必要か）
//   5 すべて合格 → buy
//  ・利益は新たに計算せず lib/profit.mjs の calculateProfit を呼ぶ。しきい値は PROFIT_CONFIG（config経由の同じ参照）。
//  ・取れない値は null＋理由コード。0円や空欄にしない。
//  ・費用の入力は暗黙の型変換をしない。number・有限・0以上だけ受け付け、それ以外は cost-invalid-<項目> で利益を出さない。
//  ・「◯冊売れた」と断定しない。売れ行きは「順位が良くなった回数」＝売れた可能性の目安として扱う。
// =====================================================================
import { calculateProfit, PROFIT_CLASS } from "./profit.mjs";
import { isValidJan13 } from "./identifiers.mjs";
import { BOOK_JUDGE_CONFIG, withOverrides, validateConfig } from "./book-judge-config.mjs";
import { pickLowestPrimeMint, pickNewBuyBox } from "./book-offers.mjs";
import { computeRankSignal } from "./book-rank-signal.mjs";

export const isMoneyInput = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;

// ISBN検証。ハイフン・空白は除く。13桁で頭が978/979でチェックデジットが合うものだけ通す。ISBN-10は変換しない。
export function validateIsbn(raw) {
  const s = typeof raw === "string" ? raw.trim() : typeof raw === "number" ? String(raw) : "";
  if (!s || /[^0-9Xx\-\s]/.test(s)) return { ok: false, code: "ISBN_INVALID", isbn: null };
  const d = s.replace(/[-\s]/g, "");
  if (/^\d{9}[\dXx]$/.test(d)) return { ok: false, code: "ISBN_NOT_13", isbn: d };
  if (!/^\d{13}$/.test(d)) return { ok: false, code: "ISBN_INVALID", isbn: d };
  if (!/^97[89]/.test(d) || !isValidJan13(d)) return { ok: false, code: "ISBN_INVALID", isbn: d };
  return { ok: true, code: null, isbn: d };
}

// 売値の決定。basis に応じて { price, offer, basis, reason } を返す。決まらなければ price:null。
export function selectSalePrice(usedParsed, newParsed, cfg) {
  const basis = cfg.sellPriceBasis.value;
  if (basis === "new_buybox") {
    const bb = pickNewBuyBox(newParsed);
    return bb ? { price: bb.total, offer: bb, basis, reason: null } : { price: null, offer: null, basis, reason: "NO_NEW_BUYBOX" };
  }
  const o = pickLowestPrimeMint(usedParsed, cfg);
  return o ? { price: o.total, offer: o, basis: "prime_mint_lowest", reason: null } : { price: null, offer: null, basis: "prime_mint_lowest", reason: "NO_PRIME_MINT_OFFER" };
}

const COST_KEYS = ["buyPrice", "supplierShipping", "inboundShipping", "packingCost", "allowanceCost"];

function buildAssumptions(cfg, saleInfo) {
  const list = [];
  for (const [k, e] of Object.entries(cfg)) {
    if (k === "profitThresholds" || !e || e.confirmed !== false) continue;
    list.push({ key: k, usedValue: e.value, confirmed: false, overridden: e.overridden === true, source: e.source, note: e.note });
  }
  list.push({ key: "sellPriceBasis", usedValue: saleInfo && saleInfo.basis ? saleInfo.basis : cfg.sellPriceBasis.value, confirmed: cfg.sellPriceBasis.confirmed, overridden: cfg.sellPriceBasis.overridden === true, source: null, note: cfg.sellPriceBasis.note });
  return list;
}

function referenceOf(usedParsed, newParsed) {
  const bb = pickNewBuyBox(newParsed);
  return {
    usedOfferCount: usedParsed && usedParsed.ok ? usedParsed.offerCount : null,
    usedSubConditionCounts: usedParsed && usedParsed.ok ? usedParsed.usedSubConditionCounts : null,
    newBuyBox: bb ? { total: bb.total, listingPrice: bb.listingPrice, shipping: bb.shipping } : null,
  };
}

/**
 * @param {object} input
 *  - isbn          入力されたISBN
 *  - failure       { code, detail } 呼び出し側で起きた失敗（SPAPI_NOT_CONFIGURED / ASIN_NOT_FOUND / ASIN_AMBIGUOUS / ASIN_LOOKUP_FAILED / OFFERS_FETCH_FAILED）
 *  - asin
 *  - usedOffers    parseItemOffers の結果（ItemCondition=Used）
 *  - newOffers     parseItemOffers の結果（ItemCondition=New）。参考値。無くてよい
 *  - fees          { referralFee, fbaFee } 確定手数料（getConfirmedFees の結果）。取れなければ null
 *  - costs         { buyPrice, supplierShipping, inboundShipping, packingCost, allowanceCost }
 *  - rankRows      amazon_rank_history の行
 *  - now           基準時刻（ミリ秒）
 *  - overrides     設定の上書き（withOverrides 参照）
 */
export function judgeBook(input = {}) {
  const cfg = withOverrides(BOOK_JUDGE_CONFIG, input.overrides);
  const now = typeof input.now === "number" ? input.now : input.now instanceof Date ? input.now.getTime() : Date.now();
  const base = { verdict: null, isbn: null, asin: input.asin || null, reasons: [], failures: [], unknownReasons: [], holdReasons: [], detail: {}, salePrice: null, saleBasis: cfg.sellPriceBasis.value, profit: null, signal: null, reference: referenceOf(input.usedOffers, input.newOffers), assumptions: buildAssumptions(cfg, null), invalidCosts: [], warnings: [] };
  const done = (verdict, extra = {}) => ({ ...base, ...extra, verdict });
  const unknown = (code, detail) => done("unknown", { reasons: [code], unknownReasons: [code], detail: { ...base.detail, message: detail || null } });

  // 1. 何も評価できない
  const v = validateIsbn(input.isbn);
  base.isbn = v.isbn || (typeof input.isbn === "string" ? input.isbn : null);
  if (!v.ok) return unknown(v.code);
  const badCfg = validateConfig(cfg);
  if (badCfg.length) return done("unknown", { reasons: ["CONFIG_INVALID"], unknownReasons: ["CONFIG_INVALID"], detail: { message: "設定値が不正: " + badCfg.join(", "), invalidConfig: badCfg } });
  // 既定（["Mint"]）以外の状態条件は黙って通さず、読める文で警告する
  const subs = cfg.primeSubConditions.value;
  if (JSON.stringify(subs) !== JSON.stringify(BOOK_JUDGE_CONFIG.primeSubConditions.value)) base.warnings.push(`中古の状態の条件を既定から変更しています（指定: ${subs.join("、")}）。ほぼ新品より状態の悪いものを含む可能性があります`);
  // 通信の前の事前検査: 仕入値・費用が不正なら出品情報なしで止める（無駄な通信をしない）
  if (input.precheck) {
    const c = input.costs || {};
    if (c.buyPrice === undefined || c.buyPrice === null) return unknown("BUY_PRICE_MISSING");
    const inv = COST_KEYS.filter((k) => c[k] !== undefined && c[k] !== null && !isMoneyInput(c[k])).map((k) => `cost-invalid-${k}`);
    return done("unknown", { reasons: ["COSTS_UNKNOWN"], unknownReasons: ["COSTS_UNKNOWN"], invalidCosts: inv });
  }
  if (input.failure && input.failure.code) return unknown(input.failure.code, input.failure.detail);

  const used = input.usedOffers;
  if (!used || used.ok !== true) return unknown("OFFERS_RESPONSE_INVALID", used && used.reason);

  // 読めない出品があると本当の最安を見落とすので、判定しない（「0件」とも区別する）
  const relevant = cfg.sellPriceBasis.value === "new_buybox" ? input.newOffers : used;
  if (relevant && relevant.ok && relevant.skipped > 0) return unknown("OFFERS_PARTIALLY_UNREADABLE", `読めない出品が${relevant.skipped}件あります（全${relevant.offerCount + relevant.skipped}件中）`);
  if (cfg.sellPriceBasis.value !== "new_buybox" && input.newOffers && input.newOffers.ok && input.newOffers.skipped > 0) base.warnings.push(`新品の出品に読めないものが${input.newOffers.skipped}件あります（参考値のBuy Boxに影響する可能性）`);

  const sale = selectSalePrice(used, input.newOffers, cfg);
  base.assumptions = buildAssumptions(cfg, sale);
  base.saleBasis = sale.basis;
  if (sale.price == null) return unknown(sale.reason);
  base.salePrice = sale.price;
  base.salePriceDetail = { listingPrice: sale.offer.listingPrice, shipping: sale.offer.shipping, shippingKnown: sale.offer.shippingKnown, subCondition: sale.offer.subCondition };

  const costs = input.costs || {};
  if (costs.buyPrice === undefined || costs.buyPrice === null) return unknown("BUY_PRICE_MISSING");

  // 2. 不合格を全部集める
  const failures = [];
  if (!(sale.price >= cfg.minPrimePrice.value)) failures.push("PRICE_BELOW_MIN");

  // 金額の入力検証（暗黙の型変換をしない）
  const invalid = [];
  for (const k of COST_KEYS) {
    const x = costs[k];
    if (x !== undefined && x !== null && !isMoneyInput(x)) invalid.push(`cost-invalid-${k}`);
  }
  base.invalidCosts = invalid;

  const unknownReasons = [];
  let profit = null;
  if (invalid.length) {
    unknownReasons.push("COSTS_UNKNOWN");
  } else {
    const fees = input.fees && typeof input.fees === "object" ? input.fees : null;
    const referralOk = fees && isMoneyInput(fees.referralFee);
    const fbaOk = fees && isMoneyInput(fees.fbaFee);
    const p = calculateProfit({
      salePrice: sale.price,
      buyPrice: costs.buyPrice,
      shipMethod: "FBA",
      referralFee: referralOk ? fees.referralFee : null,
      referralConfirmed: !!referralOk,
      fbaFee: fbaOk ? fees.fbaFee : null,
      fbaConfirmed: !!fbaOk,
      supplierShipping: costs.supplierShipping ?? null,
      inboundShipping: costs.inboundShipping ?? null,
      packingCost: costs.packingCost ?? null,
      allowanceCost: costs.allowanceCost ?? null,
      requireFullCosts: true,
    }, cfg.profitThresholds);
    const unk = p.unknownItems || [];
    const unkFees = unk.filter((x) => x === "referralFee" || x === "fbaFee");
    const unkCosts = unk.filter((x) => x !== "referralFee" && x !== "fbaFee");
    profit = { class: p.class, grossProfit: p.grossProfit, profitRate: p.profitRate, roi: p.roi, unknownItems: unk, estimatedItems: p.estimatedItems || [], fees: p.fees, breakevenSalePrice: p.breakevenSalePrice };
    if (p.class === PROFIT_CLASS.INSUFFICIENT) {
      profit = { ...profit, grossProfit: null, profitRate: null, roi: null };
      unknownReasons.push("COSTS_UNKNOWN");
    } else if (p.class === PROFIT_CLASS.LOSS) {
      // 不明な費用は0円で数えているので、赤字は不明があっても確定（実際の費用はもっと重い）
      failures.push("LOSS");
      if (!unk.length) {
        const t = cfg.profitThresholds;
        failures.push("PROFIT_BELOW_MIN");
        if (p.profitRate < t.minProfitRate) failures.push("RATE_BELOW_MIN");
        if (p.roi != null && p.roi < t.minRoi) failures.push("ROI_BELOW_MIN");
      }
    } else if (unk.length) {
      if (unkFees.length) unknownReasons.push("FEES_UNKNOWN");
      if (unkCosts.length) unknownReasons.push("COSTS_UNKNOWN");
      profit = { ...profit, grossProfit: null, profitRate: null, roi: null }; // 不明な費用があるので数字は出さない
    } else {
      const t = cfg.profitThresholds;
      if (!(p.grossProfit >= t.minProfitAmount)) failures.push("PROFIT_BELOW_MIN");
      if (!(p.profitRate >= t.minProfitRate)) failures.push("RATE_BELOW_MIN");
      if (p.roi != null && !(p.roi >= t.minRoi)) failures.push("ROI_BELOW_MIN");
    }
  }
  base.profit = profit;

  // 売れ行き
  const signal = computeRankSignal(input.rankRows, cfg, now);
  base.signal = signal;
  if (signal.status === "BELOW") failures.push("SALES_BELOW_BASELINE");

  if (failures.length) return done("skip", { reasons: failures, failures, unknownReasons: [], invalidCosts: invalid });
  if (unknownReasons.length) return done("unknown", { reasons: unknownReasons, unknownReasons, invalidCosts: invalid });
  if (signal.status !== "MEETS") {
    const code = signal.status === "INSUFFICIENT_HISTORY" ? "HISTORY_SHORT" : signal.status === "STALE" ? "HISTORY_STALE" : "BASELINE_UNSET";
    return done("hold", { reasons: [code], holdReasons: [code] });
  }
  return done("buy", { reasons: [] });
}
