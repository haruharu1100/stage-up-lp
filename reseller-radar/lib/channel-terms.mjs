// =====================================================================
// 卸の販路条件（Amazonで売ってよいか）を商品・仕入れ先ごとに判定する（2026-09-29 本人指定）
//   ・CSVの「ネット販売可」は証拠にしない（ネット販売可でもAmazon禁止の例がある）
//   ・根拠は 仕入れ先の規約 / 商品ページの販売条件 / 仕入れ先からの回答 だけ（wholesale_channel_terms）。旧 wholesale_supplier_terms も仕入れ先全体の回答として読む
//   ・どこかで「Amazon禁止」が確認できたら除外（商品単位の禁止は仕入れ先全体の許可より優先）
//   ・許可の根拠が無ければ「販路条件確認待ち」（購入推奨に上げない）
// =====================================================================
import { all, get, run } from "./db.js";

const normJan = (j) => String(j || "").replace(/\D/g, "").replace(/^0+/, "");
// 純粋関数: 記録の一覧から1商品の判定を出す
export function decideChannel(rows, { sku = null, jan = null } = {}) {
  const forItem = (r) => (r.sku && sku && r.sku === sku) || (r.jan && jan && normJan(r.jan) === normJan(jan));
  const supplierWide = (r) => !r.sku && !r.jan;
  const relevant = rows.filter((r) => forItem(r) || supplierWide(r));
  const ng = relevant.filter((r) => r.amazon === "NO");
  if (ng.length) return { status: "AMAZON_NG", evidence: ng.map((r) => `${KIND[r.kind] || r.kind}: ${r.evidence}`).join(" / ") };
  const itemYes = relevant.filter((r) => forItem(r) && r.amazon === "YES");
  const wideYes = relevant.filter((r) => supplierWide(r) && r.amazon === "YES");
  if (itemYes.length || wideYes.length) return { status: "AMAZON_OK", evidence: [...itemYes, ...wideYes].map((r) => `${KIND[r.kind] || r.kind}${forItem(r) ? "（商品単位）" : "（仕入れ先全体）"}: ${r.evidence}`).join(" / ") };
  return { status: "PENDING", evidence: relevant.length ? "根拠はあるがAmazon販売の可否を確定できない" : "販路条件の記録なし（CSVのネット販売可は根拠にしない）" };
}
export const KIND = { SUPPLIER_TERMS: "仕入れ先の規約", PRODUCT_PAGE: "商品ページの販売条件", SUPPLIER_REPLY: "仕入れ先の回答" };

export async function channelRows(source, supplier) {
  const rows = await all("SELECT sku, jan, kind, amazon, evidence FROM wholesale_channel_terms WHERE source = ? AND supplier = ?", [source, supplier]).catch(() => []);
  const old = await get("SELECT amazon_sale, evidence FROM wholesale_supplier_terms WHERE source = ? AND supplier = ?", [source, supplier]).catch(() => null);
  if (old && old.amazon_sale !== "UNKNOWN" && old.evidence) rows.push({ sku: null, jan: null, kind: "SUPPLIER_REPLY", amazon: old.amazon_sale === "CONFIRMED" ? "YES" : "NO", evidence: old.evidence });
  return rows;
}

export async function recordChannelTerm({ source, supplier, sku = null, jan = null, kind, amazon, evidence, url = null, observedAt = null, by = "manual" }) {
  if (!KIND[kind]) throw new Error("kind は SUPPLIER_TERMS / PRODUCT_PAGE / SUPPLIER_REPLY のどれか");
  if (!["YES", "NO", "UNKNOWN"].includes(amazon)) throw new Error("amazon は YES / NO / UNKNOWN");
  if (!evidence) throw new Error("根拠（文言の要旨）が必要");
  await run(
    "INSERT INTO wholesale_channel_terms (source, supplier, sku, jan, kind, amazon, evidence, url, observed_at, recorded_by) VALUES (?,?,?,?,?,?,?,?,?,?)",
    [source, supplier, sku, jan, kind, amazon, evidence, url, observedAt, by]
  );
}
