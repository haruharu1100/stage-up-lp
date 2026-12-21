// =====================================================================
// getItemOffers の応答を読む純粋関数（通信・DBに触れない）
// ---------------------------------------------------------------------
//  公式の項目名（productPricingV0.json で確認済み）:
//   IsFulfilledByAmazon / PrimeInformation.IsPrime / PrimeInformation.IsNationalPrime / IsBuyBoxWinner /
//   ListingPrice / Shipping / Points / SubCondition / SellerId / ShipsFrom / IsFeaturedMerchant
//   Summary.LowestPrices[] と Summary.NumberOfOffers[] は condition と fulfillmentChannel 別（Used に SubCondition の区分は無い）。
//   SubCondition の公式の値: New, Mint, Very Good, Good, Acceptable, Poor, Club, OEM, Warranty,
//   Refurbished Warranty, Refurbished, Open Box, Other
//  ・取れない値は null（0にしない）。壊れた応答は ok:false。
// =====================================================================

const isMoney = (m) => m && typeof m === "object" && typeof m.Amount === "number" && Number.isFinite(m.Amount) && m.Amount >= 0;

// 応答（{payload:{...}} でも直下でもよい）→ { ok, asin, itemCondition, offers[], usedSubConditionCounts, offerCount, skipped }
//  itemCondition は応答の Identifier.ItemCondition。無ければ opts.itemCondition（呼び出し側が指定した条件）。
export function parseItemOffers(json, opts = {}) {
  const payload = json && typeof json === "object" ? (json.payload && typeof json.payload === "object" ? json.payload : json) : null;
  if (!payload || !Array.isArray(payload.Offers)) return { ok: false, reason: "Offers が配列で無い", offers: [], usedSubConditionCounts: {}, offerCount: 0, skipped: 0 };
  const ident = payload.Identifier || {};
  const itemCondition = typeof ident.ItemCondition === "string" ? ident.ItemCondition : opts.itemCondition || null;
  const offers = [];
  const counts = {};
  let skipped = 0;
  for (const o of payload.Offers) {
    if (!o || typeof o !== "object" || !isMoney(o.ListingPrice)) { skipped++; continue; } // 価格が読めない出品は使わない
    const sub = typeof o.SubCondition === "string" ? o.SubCondition : null;
    if (o.Shipping !== undefined && o.Shipping !== null && !isMoney(o.Shipping)) { skipped++; continue; } // 送料が壊れている出品も使わない（数える）
    const shippingKnown = isMoney(o.Shipping);
    const listing = o.ListingPrice.Amount;
    const shipping = shippingKnown ? o.Shipping.Amount : null;
    const prime = o.PrimeInformation && typeof o.PrimeInformation === "object" ? o.PrimeInformation : null;
    offers.push({
      itemCondition,
      subCondition: sub,
      listingPrice: listing,
      shipping, // null = 応答に送料が無い（0にしない）
      shippingKnown,
      total: listing + (shipping == null ? 0 : shipping), // 送料が無いときは商品価格のみ。shippingKnown:false で区別する
      points: o.Points && typeof o.Points.PointsNumber === "number" ? o.Points.PointsNumber : null,
      isFulfilledByAmazon: o.IsFulfilledByAmazon === true,
      isPrime: !!prime && prime.IsPrime === true,
      isNationalPrime: !!prime && prime.IsNationalPrime === true,
      isBuyBoxWinner: o.IsBuyBoxWinner === true,
      isFeaturedMerchant: o.IsFeaturedMerchant === true,
      sellerId: typeof o.SellerId === "string" ? o.SellerId : null,
      shipsFrom: o.ShipsFrom && typeof o.ShipsFrom === "object" ? { country: o.ShipsFrom.Country || null, state: o.ShipsFrom.State || null } : null,
    });
    if (itemCondition === "Used") {
      const key = sub == null ? "(SubCondition無し)" : sub;
      counts[key] = (counts[key] || 0) + 1;
    }
  }
  return { ok: true, asin: typeof ident.ASIN === "string" ? ident.ASIN : typeof payload.ASIN === "string" ? payload.ASIN : null, itemCondition, offers, usedSubConditionCounts: counts, offerCount: offers.length, skipped };
}

// プライムの中古「ほぼ新品」の送料込み最安。cfg は BOOK_JUDGE_CONFIG（または上書き済み）。
//  条件: ItemCondition=Used・SubCondition が候補に含まれる・IsFulfilledByAmazon===true・PrimeInformation.IsPrime===true
//  同額は先に出てきたものを採る。無ければ null。
export function pickLowestPrimeMint(parsed, cfg) {
  if (!parsed || !parsed.ok) return null;
  const subs = cfg && cfg.primeSubConditions && Array.isArray(cfg.primeSubConditions.value) ? cfg.primeSubConditions.value : [];
  let best = null;
  for (const o of parsed.offers) {
    if (o.itemCondition !== "Used") continue;
    if (o.subCondition == null || !subs.includes(o.subCondition)) continue;
    if (o.isFulfilledByAmazon !== true || o.isPrime !== true) continue;
    if (best == null || o.total < best.total) best = o;
  }
  return best;
}

// 新品のBuy Box（参考値）。IsBuyBoxWinner===true の出品。無ければ null。
export function pickNewBuyBox(parsed) {
  if (!parsed || !parsed.ok) return null;
  for (const o of parsed.offers) if (o.isBuyBoxWinner === true && (o.itemCondition === "New" || o.itemCondition == null)) return o;
  return null;
}
