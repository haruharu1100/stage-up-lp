// =====================================================================
// リーファが出している「中古の3か月販売数」から売れ行きを判定する純粋関数（通信・DBなし）
// ---------------------------------------------------------------------
//  ・判定はリーファの数字をそのまま使う。実際の販売冊数ではない（caveats に必ず明記）。
//  ・設定は book-judge-config.mjs と同じ { value, confirmed, note } の形。confirmed:false は本人未確認の仮の値。
//  ・戻し方: lib/leafer-*.mjs・scripts/leafer-book.mjs・scripts/test-leafer-book.mjs・scripts/fixtures/leafer/
//    を消せば完全に元に戻る（既存ファイルは無変更）。
// =====================================================================
import { BOOK_JUDGE_CONFIG } from "./book-judge-config.mjs";

const CHECKED = "2026-12-22";
const item = (o) => Object.freeze({ source: null, checkedAt: CHECKED, note: null, ...o });

export const LEAFER_SIGNAL_CONFIG = Object.freeze({
  minUsedSales3m: item({ value: 3, confirmed: false, note: "中古が3か月で何個売れていれば『売れている』とみなすか。本人未確認の仮の値" }),
});

export const LEAFER_CAVEATS = Object.freeze([
  "リーファの販売数は前回調査時からのランキング変動幅による推定値であり、実際の販売冊数ではない",
  "中古の販売数は全ての中古状態の合算であり、『ほぼ新品』だけの売れ行きではない",
  "リーファの中古最安値は全ての中古状態の最安値であり、『ほぼ新品』だけの最安値ではない。1000円の足切りはこの近似値に対してかけている",
]);

const isCount = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;

const isPrice = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;

// 価格の足切り。下限は book-judge-config.mjs の minPrimePrice を同じ参照で使う（複製しない）。ちょうど下限は合格。
function priceGateOf(usedLowest) {
  const minPrimePrice = BOOK_JUDGE_CONFIG.minPrimePrice.value;
  const low = isPrice(usedLowest) ? usedLowest : null;
  if (low == null) return { usedLowest: null, minPrimePrice, pass: null, reason: "USED_PRICE_UNKNOWN" };
  if (low < minPrimePrice) return { usedLowest: low, minPrimePrice, pass: false, reason: "BELOW_MIN_PRIME_PRICE" };
  return { usedLowest: low, minPrimePrice, pass: true, reason: null };
}

function verdictOf(priceGate, status) {
  if (priceGate.pass === false) return "対象外";
  if (priceGate.pass === null) return "不明";
  if (status === "SOLD") return "候補";
  if (status === "NOT_SOLD" || status === "FEW") return "見送り";
  return "不明";
}

// overrides 例: { minUsedSales3m: 5 }。不正な値は CONFIG_INVALID として UNKNOWN を返す（黙って既定に戻さない）。
// 戻り値の verdict: 対象外（価格が下限未満）/ 不明 / 候補 / 見送り。
export function judgeLeaferSales(parsed, overrides = {}) {
  const r = judgeSales(parsed, overrides);
  const used = parsed && parsed.ok === true && parsed.conditions && parsed.conditions.used ? parsed.conditions.used : {};
  const priceGate = priceGateOf(used.price);
  return { verdict: verdictOf(priceGate, r.status), priceGate, ...r };
}

function judgeSales(parsed, overrides = {}) {
  const cfg = { ...LEAFER_SIGNAL_CONFIG };
  const bad = [];
  for (const [k, v] of Object.entries(overrides || {})) {
    if (!(k in cfg) || v === undefined) continue;
    if (k === "minUsedSales3m" && !(isCount(v) && Number.isInteger(v) && v >= 1)) { bad.push(k); continue; }
    cfg[k] = Object.freeze({ ...cfg[k], value: v, overridden: true });
  }
  const assumptions = Object.entries(cfg)
    .filter(([, c]) => c.confirmed === false)
    .map(([key, c]) => ({ key, value: c.value, note: c.note }));
  const base = { usedSales3m: null, usedSellerCount: null, salesPerSeller: null, caveats: [...LEAFER_CAVEATS], assumptions };

  if (bad.length) return { ...base, status: "UNKNOWN", reason: "CONFIG_INVALID", invalidKeys: bad };
  if (!parsed || parsed.ok !== true) return { ...base, status: "UNKNOWN", reason: "PARSE_FAILED" };

  const used = parsed.conditions && parsed.conditions.used ? parsed.conditions.used : {};
  const sales = isCount(used.sales3m) ? used.sales3m : null;
  const sellers = isCount(used.sellerCount) ? used.sellerCount : null;
  const salesPerSeller = sales != null && sellers != null && sellers > 0 ? sales / sellers : null;
  const out = { ...base, usedSales3m: sales, usedSellerCount: sellers, salesPerSeller };

  if (sales == null) return { ...out, status: "UNKNOWN", reason: "USED_SALES_UNKNOWN" };
  if (sales === 0) return { ...out, status: "NOT_SOLD", reason: null };
  if (sales >= cfg.minUsedSales3m.value) return { ...out, status: "SOLD", reason: null };
  return { ...out, status: "FEW", reason: null };
}
