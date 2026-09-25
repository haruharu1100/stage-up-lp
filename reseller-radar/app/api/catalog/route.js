import { requireAdmin } from "@/lib/auth.mjs";
import { NextResponse } from "next/server";
import {
  getProductByAsin,
  listOffersForProduct,
  cheapestOffer,
  offerHistory,
} from "@/lib/product-catalog.mjs";
import { get } from "@/lib/db.js";

export const runtime = "nodejs";
export const maxDuration = 30;

// GET /api/catalog?asin=B000... … その商品の「複数店の最安値比較」と値動き履歴を返す。
//   ・product   … 商品そのもの（相場/需要/最安店）
//   ・offers    … その商品を扱う全店舗オファー（最安値順）
//   ・cheapest  … 現時点の最安（在庫あり優先）
//   ・history   … 指定オファー(offerId)の値動き（省略時は最安店の履歴）
export async function GET(req) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const { searchParams } = new URL(req.url);
  const asin = (searchParams.get("asin") || "").trim();
  if (!asin) {
    return NextResponse.json({ error: "asin が必要です" }, { status: 400 });
  }
  const product = await getProductByAsin(asin);
  const offers = await listOffersForProduct(asin);
  const cheapest = await cheapestOffer(asin);

  // 履歴は「指定オファー」または「最安店のオファー」の値動きを返す。
  let offerId = Number(searchParams.get("offerId") || 0) || null;
  if (!offerId && cheapest && cheapest.url) {
    const row = await get("SELECT id FROM source_offers WHERE source_url = ?", [cheapest.url]);
    offerId = row ? row.id : null;
  }
  const history = offerId ? await offerHistory(offerId, 100) : [];

  return NextResponse.json({ asin, product, offers, cheapest, offerId, history });
}
