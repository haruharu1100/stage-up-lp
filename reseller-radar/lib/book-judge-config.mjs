// =====================================================================
// 本の仕入れ判定（ISBN → Amazon中古ほぼ新品で売る価値があるか）の「設定値の置き場」
// ---------------------------------------------------------------------
//  ・判定ロジックは持たない。値だけ置く。各項目は { value, source, checkedAt, confirmed, note }。
//  ・confirmed:false は暫定または未確認。本人が確かめるまで確定値として扱わない。
//  ・利益額・利益率・ROIのしきい値は lib/profit.mjs の PROFIT_CONFIG をそのまま参照する（ここへ複製しない）。
//  ・SP-APIの項目名の出典（2026-12-21 に調査部が公式API定義を直接読んで確認）:
//    https://github.com/amzn/selling-partner-api-models/blob/main/models/product-pricing-api-model/productPricingV0.json
//  ・戻し方: lib/book-*.mjs・scripts/book-judge.mjs・scripts/test-book-judge.mjs・scripts/fixtures/book-judge/ を消せば元に戻る（既存ファイルは無変更）。
// =====================================================================
import { PROFIT_CONFIG } from "./profit.mjs";

const CHECKED = "2026-12-21";
const PRICING_SPEC = "https://github.com/amzn/selling-partner-api-models/blob/main/models/product-pricing-api-model/productPricingV0.json";

const item = (o) => Object.freeze({ source: null, checkedAt: CHECKED, note: null, ...o });

export const BOOK_JUDGE_CONFIG = Object.freeze({
  minPrimePrice: item({ value: 1000, confirmed: true, note: "本人指示（2026-12-21）。公式資料ではない。1000円ちょうどは合格" }),
  sellPriceBasis: item({ value: "prime_mint_lowest", confirmed: true, note: "本人の条件の解釈。もう一方は new_buybox（新品Buy Box価格）" }),
  primeSubConditions: item({ value: Object.freeze(["Mint"]), confirmed: false, source: PRICING_SPEC, note: "画面表記「ほぼ新品」とSubConditionの対応表が公式に無い。実応答（--save-raw）で確認するまで未確定" }),
  primeRule: item({ value: "IsFulfilledByAmazon && PrimeInformation.IsPrime", confirmed: false, source: PRICING_SPEC, note: "項目名は公式定義で確認済み。IsNationalPrime を別扱いにするかは未確認" }),
  requiredHistoryDays: item({ value: 90, confirmed: false, note: "暫定" }),
  historyWindowDays: item({ value: 90, confirmed: false, note: "暫定" }),
  salesBaseline: item({ value: Object.freeze({ metric: "rankDropsPer30d", value: null }), confirmed: false, note: "本人が順位の分布を見て決める。null の間は売れ行きを判定できず常に hold" }),
  dropMinRatio: item({ value: 0.10, confirmed: false, note: "暫定。連続2点で順位がこの割合以上良くなったら1回と数える" }),
  maxStaleDays: item({ value: 7, confirmed: false, note: "暫定。最新の観測がこれより古ければ使わない" }),
  // 利益額・利益率・ROIのしきい値。複製せず同じ参照を持つ。
  profitThresholds: PROFIT_CONFIG,
});

// 呼び出し時の上書き。値だけ渡せば value を差し替える。上書きした項目には overridden:true を付ける。
//  例: withOverrides(BOOK_JUDGE_CONFIG, { minPrimePrice: 1200, salesBaseline: 3 })
//  salesBaseline は数値を渡すと { metric:"rankDropsPer30d", value:数値 } になる。
export function withOverrides(base = BOOK_JUDGE_CONFIG, overrides = {}) {
  const out = { ...base };
  for (const [k, v] of Object.entries(overrides || {})) {
    if (!(k in base) || k === "profitThresholds" || v === undefined) continue;
    let value = v;
    if (k === "salesBaseline" && (typeof v === "number" || v === null)) value = { metric: "rankDropsPer30d", value: v };
    out[k] = Object.freeze({ ...base[k], value, overridden: true });
  }
  return Object.freeze(out);
}
