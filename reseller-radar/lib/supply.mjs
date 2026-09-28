// =====================================================================
// 供給量の記録（2026-09-27）: 買える数量・再入荷/再仕入れの可否・想定販売数を分けて持つ
//   ・supply_type: ONE_OFF（1回限りの在庫処分品など）/ REAPPEARED（再出現・複数店舗で観測＝継続供給の証明ではない）/ UNKNOWN
//   ・2026-09-28 本人指示: 再出現は継続供給の証明にしない。市場の購入数÷出品者数は「参考値」で、
//     自分の販売予測や月100万円の試算には使わない（expected_monthly_sales は参考値として保存するだけ）
//   ・推測で埋めない。根拠（evidence/basis）を必ず残す
// =====================================================================
const ONE_OFF_RE = /在庫処分|在庫限り|現品限り|数量限定|在庫一掃|処分品|アウトレット|訳あり|わけあり|展示品|最終処分|廃盤|生産終了|売り切り/;

// obs: { days（観測した日数）, spanDays（最初と最後の観測の間隔）, inStockDays, stores（同じJANを在庫ありで売る店舗数） }
export function classifySupply(name, obs = {}) {
  const ev = [];
  if (ONE_OFF_RE.test(String(name || ""))) {
    ev.push(`商品名に「${String(name).match(ONE_OFF_RE)[0]}」`);
    return { type: "ONE_OFF", evidence: ev.join("・") };
  }
  const days = Number(obs.days || 0), span = Number(obs.spanDays || 0), stores = Number(obs.stores || 0);
  if (days >= 3 && span >= 7) ev.push(`${span}日間に${days}日観測`);
  if (stores >= 2) ev.push(`同じJANを在庫ありで売る店舗 ${stores}店`);
  if (ev.length) return { type: "REAPPEARED", evidence: ev.join("・") + "（再出現の観測であり、継続して仕入れられる証明ではない）" };
  return { type: "UNKNOWN", evidence: `観測${days}日・期間${span}日・店舗${stores}店（判断材料不足）` };
}

export function expectedMonthlySales(marketMonthlySold, newOfferCount) {
  const m = Number(marketMonthlySold);
  if (!Number.isFinite(m) || m <= 0) return { value: null, basis: "Amazonの過去1か月の購入数が取れない（不明）" };
  const sellers = Math.max(0, Number(newOfferCount) || 0) + 1;
  return { value: Math.round((m / sellers) * 10) / 10, basis: `参考値: 市場全体の過去1か月の購入数${m}+ ÷ 出品者${sellers}。自分の販売予測・月100万円の試算には使わない` };
}
