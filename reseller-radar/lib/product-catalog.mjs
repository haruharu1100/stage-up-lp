// =====================================================================
// 「商品」と「店舗オファー」を分離して扱う追記型カタログ（Ver3.0 §12）。
// ---------------------------------------------------------------------
// 目的:
//   - products：Amazon側の同一物（ASIN基準）。相場・需要・値崩れリスクは“商品”に紐づく。
//   - source_offers：その商品を「どの店がいくらで」売っているか。1商品＝複数店。
//   - offer_observations：価格/在庫/利益の時系列を“追記のみ”で残す（消さない＝値動きが見える）。
// これで「複数店の最安値比較」「商品の相場履歴」「店ごとの値動き」を別々に扱える。
//
// 設計方針（ユーザー指示・Ver3.0準拠）:
//   - 追記専用。既存 findings/notifications には一切触れない（本番非破壊）。
//   - 時刻は必ずSQLiteのdatetime形式で保存（ISO文字列比較の落とし穴を避ける）。
//   - 取れない値はNULLのまま（0や推測で埋めない）。
//   - 機能フラグ feature_catalog_history で丸ごと停止できる（旧挙動へ戻せる）。
// =====================================================================

import { run, get, all, getSetting } from "./db.js";

// ── 機能フラグ ──
export async function isCatalogHistoryEnabled() {
  const v = await getSetting("feature_catalog_history");
  return v == null ? true : String(v) === "1"; // 既定ON
}

// ── 純粋関数（DB非依存・テスト対象）──

// ROI（投資利益率, %）。仕入れ値が0/欠損なら null（でっち上げない）。
export function roiFrom(profit, buyPrice) {
  if (buyPrice == null || profit == null) return null; // 欠損は0扱いにしない
  const b = Number(buyPrice);
  if (!isFinite(b) || b <= 0) return null;
  const p = Number(profit);
  if (!isFinite(p)) return null;
  return Math.round((p / b) * 1000) / 10; // 小数第1位
}

// 在庫ありオファーの中から最安を選ぶ。全て在庫なしなら在庫問わず最安。
// offers: [{ last_price, supplier_name, source_url, last_in_stock }]
export function computeBestOffer(offers = []) {
  const list = Array.isArray(offers) ? offers.filter((o) => o && o.last_price != null) : [];
  if (!list.length) return null;
  const inStock = list.filter((o) => Number(o.last_in_stock) !== 0);
  const pool = inStock.length ? inStock : list;
  let best = pool[0];
  for (const o of pool) {
    if (Number(o.last_price) < Number(best.last_price)) best = o;
  }
  return {
    price: Number(best.last_price),
    supplier: best.supplier_name || null,
    url: best.source_url || null,
    inStock: Number(best.last_in_stock) !== 0,
  };
}

// ── DB操作 ──

export async function getProductByAsin(asin) {
  if (!asin) return null;
  return get("SELECT * FROM products WHERE asin = ?", [asin]);
}

// その商品を扱う全店舗オファーを、最安値順で返す（複数店の最安値比較の土台）。
export async function listOffersForProduct(asin) {
  if (!asin) return [];
  return all(
    "SELECT * FROM source_offers WHERE asin = ? ORDER BY (last_price IS NULL), last_price ASC, last_seen_at DESC",
    [asin]
  );
}

// 現時点の最安オファー（在庫あり優先）。
export async function cheapestOffer(asin) {
  const offers = await listOffersForProduct(asin);
  return computeBestOffer(offers);
}

// あるオファーの値動き履歴（新しい順）。
export async function offerHistory(offerId, limit = 50) {
  if (!offerId) return [];
  return all(
    "SELECT * FROM offer_observations WHERE offer_id = ? ORDER BY observed_at DESC, id DESC LIMIT ?",
    [offerId, Math.max(1, Math.min(500, Number(limit) || 50))]
  );
}

// 1回の観測を記録する（商品upsert → オファーupsert → 観測append → 最安再計算）。
//   ★追記型：offer_observations は消さずに毎回1行足す＝値動きが残る。
//   引数はcrawlerのrow相当。source_url は必須（オファーの一意キー）。
export async function recordOfferObservation(obs = {}) {
  const {
    asin = null,
    jan = null,
    title = null, // Amazon商品名
    image_url = null,
    supplier_name = null,
    source_url = null,
    product_name = null, // 店側の商品名
    condition = null,
    buy_price = null,
    amazon_price = null,
    profit = null,
    monthly_sales = null,
    avg_price_90 = null,
    price_risk_score = null,
    in_stock = 1,
  } = obs;

  // オファーの一意キーが無いと店を識別できないので記録しない（でっち上げない）。
  if (!source_url) return { skipped: true, reason: "no_source_url" };

  const roi = roiFrom(profit, buy_price);
  const inStock = Number(in_stock) === 0 ? 0 : 1;

  // 1) 商品(products)をupsert。ASINがあればASIN基準、無ければURL基準の“擬似商品”にはしない
  //    （ASIN無しは商品として同定できないため、オファーのみ記録し商品は作らない）。
  let productId = null;
  if (asin) {
    const existing = await get("SELECT id FROM products WHERE asin = ?", [asin]);
    if (existing) {
      productId = existing.id;
      await run(
        `UPDATE products SET
           jan = COALESCE(?, jan),
           title = COALESCE(?, title),
           image_url = COALESCE(?, image_url),
           last_amazon_price = COALESCE(?, last_amazon_price),
           last_avg_price_90 = COALESCE(?, last_avg_price_90),
           last_monthly_sales = COALESCE(?, last_monthly_sales),
           last_price_risk_score = COALESCE(?, last_price_risk_score),
           last_seen_at = datetime('now')
         WHERE id = ?`,
        [jan, title, image_url, amazon_price, avg_price_90, monthly_sales, price_risk_score, productId]
      );
    } else {
      const res = await run(
        `INSERT INTO products
           (asin, jan, title, image_url, last_amazon_price, last_avg_price_90,
            last_monthly_sales, last_price_risk_score, offer_count, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, datetime('now'), datetime('now'))`,
        [asin, jan, title, image_url, amazon_price, avg_price_90, monthly_sales, price_risk_score]
      );
      productId = res.lastId;
    }
  }

  // 2) 店舗オファー(source_offers)をupsert（source_url一意）。
  let offerId = null;
  const existingOffer = await get("SELECT id FROM source_offers WHERE source_url = ?", [source_url]);
  if (existingOffer) {
    offerId = existingOffer.id;
    await run(
      `UPDATE source_offers SET
         product_id = COALESCE(?, product_id),
         asin = COALESCE(?, asin),
         supplier_name = COALESCE(?, supplier_name),
         product_name = COALESCE(?, product_name),
         condition = COALESCE(?, condition),
         last_price = ?,
         last_profit = ?,
         last_roi = ?,
         last_in_stock = ?,
         observation_count = observation_count + 1,
         last_seen_at = datetime('now')
       WHERE id = ?`,
      [productId, asin, supplier_name, product_name, condition, buy_price, profit, roi, inStock, offerId]
    );
  } else {
    const res = await run(
      `INSERT INTO source_offers
         (product_id, asin, supplier_name, source_url, product_name, condition,
          last_price, last_profit, last_roi, last_in_stock, observation_count,
          first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'))`,
      [productId, asin, supplier_name, source_url, product_name, condition, buy_price, profit, roi, inStock]
    );
    offerId = res.lastId;
  }

  // 3) 観測(offer_observations)を追記（消さない）。
  await run(
    `INSERT INTO offer_observations
       (offer_id, product_id, asin, supplier_name, source_url,
        buy_price, amazon_price, profit, roi, in_stock, observed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
    [offerId, productId, asin, supplier_name, source_url, buy_price, amazon_price, profit, roi, inStock]
  );

  // 4) 商品の「最安オファー」を全店横断で再計算して products に反映。
  if (productId && asin) {
    const offers = await listOffersForProduct(asin);
    const best = computeBestOffer(offers);
    await run(
      `UPDATE products SET
         offer_count = ?,
         best_offer_price = ?,
         best_offer_supplier = ?,
         best_offer_url = ?
       WHERE id = ?`,
      [offers.length, best ? best.price : null, best ? best.supplier : null, best ? best.url : null, productId]
    );
  }

  return { skipped: false, productId, offerId, roi };
}

// 在庫なし/売切れとしてオファーを更新し、観測も1行追記する（候補の自動脱落に使う）。
export async function markOfferOutOfStock(sourceUrl) {
  if (!sourceUrl) return false;
  const offer = await get("SELECT * FROM source_offers WHERE source_url = ?", [sourceUrl]);
  if (!offer) return false;
  await run(
    `UPDATE source_offers SET last_in_stock = 0, observation_count = observation_count + 1,
       last_seen_at = datetime('now') WHERE id = ?`,
    [offer.id]
  );
  await run(
    `INSERT INTO offer_observations
       (offer_id, product_id, asin, supplier_name, source_url,
        buy_price, amazon_price, profit, roi, in_stock, observed_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, datetime('now'))`,
    [offer.id, offer.product_id, offer.asin, offer.supplier_name, sourceUrl, offer.last_price]
  );
  // 最安の再計算（在庫なしを外す）。
  if (offer.asin) {
    const offers = await listOffersForProduct(offer.asin);
    const best = computeBestOffer(offers);
    await run(
      `UPDATE products SET best_offer_price = ?, best_offer_supplier = ?, best_offer_url = ?
       WHERE asin = ?`,
      [best ? best.price : null, best ? best.supplier : null, best ? best.url : null, offer.asin]
    );
  }
  return true;
}
