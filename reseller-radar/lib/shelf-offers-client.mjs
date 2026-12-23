// =====================================================================
// 棚写真スキャン用: 本物のSP-APIクライアントを包む「包み役」
// ---------------------------------------------------------------------
//  ・lookupAsinByIsbn は本物をそのまま使う。
//  ・getItemOffers は本物を呼び、生のJSONを保持して自前のキャッシュ（JSONファイル・既定6時間）に入れる。
//  ・生JSONの Summary.NumberOfOffers（condition=used / fulfillmentChannel=Amazon）から offersNote を作る:
//      0件 → 「FBA中古は0件」
//      取得した件数 < その件数 → 「FBA中古あり、20件の取得上限で切れた可能性（高値側が見えない）」
//      項目なし → 「不明」
//  ・analyzeBook(isbn, opts, { client: この包み役 }) の deps.client として差し込む（既存ファイルは変更しない）。
//  ・鍵は扱わない（本物のクライアント側が process.env を読む）。キャッシュにも鍵は入らない。
// =====================================================================
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from "node:fs";
import { dirname } from "node:path";

const payloadOf = (json) => (json && typeof json === "object" ? (json.payload && typeof json.payload === "object" ? json.payload : json) : null);

// 生JSON（Used）→ offersNote の文
export function offersNoteFromRaw(json) {
  const p = payloadOf(json);
  if (!p) return "不明";
  const arr = p.Summary && Array.isArray(p.Summary.NumberOfOffers) ? p.Summary.NumberOfOffers : null;
  if (!arr) return "不明";
  const ent = arr.find((x) => x && String(x.condition || "").toLowerCase() === "used" && String(x.fulfillmentChannel || "").toLowerCase() === "amazon");
  if (!ent || typeof ent.OfferCount !== "number") return "不明";
  if (ent.OfferCount === 0) return "FBA中古は0件";
  const fetched = Array.isArray(p.Offers) ? p.Offers.filter((o) => o && o.IsFulfilledByAmazon === true).length : 0;
  if (fetched < ent.OfferCount) return "FBA中古あり、20件の取得上限で切れた可能性（高値側が見えない）";
  return `FBA中古 ${ent.OfferCount}件（全件取得）`;
}

export function createShelfOffersClient({ base, cacheFile = null, cacheHours = 6, now = () => Date.now() } = {}) {
  if (!base) throw new Error("base client が必要です");
  let cache = {};
  if (cacheFile && existsSync(cacheFile)) {
    try { cache = JSON.parse(readFileSync(cacheFile, "utf8")) || {}; } catch { cache = {}; }
  }
  const raw = new Map(); // `${asin}:${cond}` → 生JSON（この実行で触れたもの）
  const ttl = cacheHours * 3600 * 1000;
  const save = () => {
    if (!cacheFile) return;
    mkdirSync(dirname(cacheFile), { recursive: true });
    const tmp = cacheFile + ".tmp";
    writeFileSync(tmp, JSON.stringify(cache));
    renameSync(tmp, cacheFile);
  };
  const stats = { cacheHits: 0, fetches: 0 };

  return {
    stats,
    isConfigured: () => base.isConfigured(),
    lookupAsinByIsbn: (isbn) => base.lookupAsinByIsbn(isbn),
    async getItemOffers(asin, condition) {
      const key = `${asin}:${condition}`;
      const hit = cache[key];
      if (hit && typeof hit.at === "number" && now() - hit.at < ttl) {
        stats.cacheHits++;
        raw.set(key, hit.json);
        return hit.json;
      }
      const json = await base.getItemOffers(asin, condition);
      stats.fetches++;
      raw.set(key, json);
      if (json != null) { cache[key] = { at: now(), json }; save(); }
      return json;
    },
    offersNote(asin) {
      return offersNoteFromRaw(raw.get(`${asin}:Used`));
    },
  };
}
