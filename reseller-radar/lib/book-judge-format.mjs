// =====================================================================
// 判定結果を日本語の文にする（純粋関数）。内部の理由コードは debug:true のときだけ出す。
//  「◯冊売れた」と断定する文言は出さない。売れ行きは「売れた可能性の目安」として書く。
// =====================================================================
const yen = (n) => (n == null ? "不明" : Number(n).toLocaleString("ja-JP") + "円");

const MESSAGES = {
  ISBN_INVALID: "ISBNとして正しくありません（桁数・チェックデジット・頭が978/979かを確認してください）。",
  ISBN_NOT_13: "ISBN-10は変換しません。13桁のISBN（978か979で始まる）を入れてください。",
  SPAPI_NOT_CONFIGURED: "Amazonの接続設定（SP_CLIENT_ID / SP_CLIENT_SECRET / SP_REFRESH_TOKEN）が無いため、調べられません。通信はしていません。",
  ASIN_NOT_FOUND: "Amazonでこのバーコードの商品が見つかりませんでした。",
  ASIN_AMBIGUOUS: "このバーコードに商品が複数見つかりました。推測では選ばないため、判定しません。",
  ASIN_LOOKUP_FAILED: "Amazonでの商品の検索に失敗しました。",
  OFFERS_FETCH_FAILED: "Amazonの出品情報の取得に失敗しました。",
  OFFERS_RESPONSE_INVALID: "Amazonの出品情報の形が想定と違うため、読めませんでした。",
  NO_PRIME_MINT_OFFER: "プライム対象の中古「ほぼ新品」の出品が見つかりません。売値を決められないため判定しません（0円とは扱っていません）。",
  CONFIG_INVALID: "設定値が不正です（基準が0や負、履歴日数が1日未満など、判定が甘くなる値は受け付けません）。",
  HISTORY_LOAD_FAILED: "ランキング履歴の読み取りに失敗しました。履歴が0件という意味ではありません。",
  OFFERS_PARTIALLY_UNREADABLE: "Amazonの出品情報に読めないものがあり、本当の最安を見落とす恐れがあるため判定しません（0件とは別の状態です）。",
  NO_NEW_BUYBOX: "新品のBuy Box価格が見つからないため、売値を決められません。",
  BUY_PRICE_MISSING: "仕入れ値が指定されていません。--buy で円を指定してください。",
  PRICE_BELOW_MIN: "売値が下限（最低価格）に届いていません。",
  PROFIT_BELOW_MIN: "利益額が基準に届いていません。",
  RATE_BELOW_MIN: "利益率が基準に届いていません。",
  ROI_BELOW_MIN: "ROI（仕入れに使った現金に対する利益）が基準に届いていません。",
  LOSS: "費用を引くと赤字です。",
  SALES_BELOW_BASELINE: "売れた可能性の目安（順位が良くなった回数）が、決めた基準に届いていません。",
  FEES_UNKNOWN: "Amazonの手数料の確定値が取れていないため、利益を出せません（0円とは扱っていません）。",
  COSTS_UNKNOWN: "仕入れ送料・納品送料・梱包費・引当のどれかが未指定、または不正な値のため、利益を出せません。",
  HISTORY_SHORT: "ランキングの履歴がまだ足りません。",
  HISTORY_STALE: "ランキングの最新の記録が古すぎるため、売れ行きを判定できません。",
  BASELINE_UNSET: "売れ行きの基準がまだ決まっていないため、判定できません。",
};

const VERDICT_LABEL = { buy: "買ってよい", skip: "見送り", hold: "保留（データが貯まるのを待つ）", unknown: "判定できません" };

const BASIS_LABEL = { prime_mint_lowest: "プライム対象の中古「ほぼ新品」の送料込み最安", new_buybox: "新品のBuy Box価格" };

export function formatBookResultJa(r, { debug = false } = {}) {
  const L = [];
  L.push(`【${VERDICT_LABEL[r.verdict] || r.verdict}】ISBN ${r.isbn || "不明"}${r.asin ? `（ASIN ${r.asin}）` : ""}`);
  for (const c of r.reasons || []) L.push(`- ${MESSAGES[c] || c}${debug ? ` [${c}]` : ""}`);
  for (const c of r.invalidCosts || []) L.push(`- 金額の入力が不正です（${c.replace("cost-invalid-", "")}）。数値で0以上を指定してください。${debug ? ` [${c}]` : ""}`);
  if (r.verdict === "hold" && r.signal) {
    const s = r.signal;
    if (s.status === "INSUFFICIENT_HISTORY") L.push(`- 履歴は${Math.floor(s.coverageDays)}日分たまっています。あと${s.daysShort}日分必要です（必要${s.requiredDays}日）。`);
    if (s.status === "STALE") L.push(`- 最新の記録は${Math.floor(s.latestObservedAgeDays)}日前です。`);
  }
  if (r.salePrice != null) {
    const d = r.salePriceDetail;
    L.push(`売値: ${yen(r.salePrice)}（${BASIS_LABEL[r.saleBasis] || r.saleBasis}で計算した。本人の条件の解釈）${d && d.shippingKnown === false ? " ※応答に送料の記載が無く、商品価格のみ" : ""}`);
  }
  if (r.profit && r.profit.grossProfit != null) L.push(`利益: ${yen(r.profit.grossProfit)}／利益率 ${r.profit.profitRate}%／ROI ${r.profit.roi == null ? "不明" : r.profit.roi + "%"}`);
  if (r.signal && r.signal.sampleCount > 0) {
    const s = r.signal;
    L.push(`売れた可能性の目安: 30日あたり順位が良くなった回数 ${s.rankDropsPer30d == null ? "不明" : s.rankDropsPer30d.toFixed(1)}回（記録${s.sampleCount}点・${Math.floor(s.coverageDays)}日分）。順位の中央値 ${s.medianRank}／最高 ${s.minRank}／最低 ${s.maxRank}。基準: ${s.baseline == null ? "未設定" : s.baseline + "回"}`);
  }
  const ref = r.reference || {};
  if (ref.usedOfferCount != null) {
    const dist = Object.entries(ref.usedSubConditionCounts || {}).map(([k, n]) => `${k} ${n}件`).join("、") || "なし";
    L.push(`参考: 中古の出品 ${ref.usedOfferCount}件（状態の内訳: ${dist}）／新品Buy Box ${ref.newBuyBox ? yen(ref.newBuyBox.total) : "なし（不明）"}`);
  }
  const un = (r.assumptions || []).filter((a) => a.confirmed === false);
  if (un.length) {
    L.push("前提（まだ確認できていない設定）:");
    for (const a of un) L.push(`- ${a.key} = ${JSON.stringify(a.usedValue)}${a.overridden ? "（今回上書き）" : ""}${a.note ? ` … ${a.note}` : ""}`);
  }
  for (const w of r.warnings || []) L.push(`注意: ${w}`);
  if (r.detail && r.detail.message && r.verdict === "unknown") L.push(`詳細: ${r.detail.message}`);
  if (debug) L.push(`[debug] verdict=${r.verdict} reasons=${(r.reasons || []).join(",")}`);
  return L.join("\n");
}
