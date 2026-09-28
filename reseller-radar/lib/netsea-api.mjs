// =====================================================================
// NETSEA バイヤーAPI の取り込み口（2026-09-28・未接続）
//   仕様: https://api.netsea.jp/docs/buyer/openapi.json（/suppliers /categories /items /items/stock /tariffs）
//   ★API利用規約 第8条2項「本ライセンスの使用により得た情報を加工する場合、事前に当社に書面による承諾を得る」
//     → 利益計算などの加工は、NETSEAの書面承諾が確認できるまで行わない。settings.netsea_api_processing_consent に
//       承諾の記録（日付・担当・文書名）が入っていなければ、このモジュールは何も取得しない。
//   ★トークン（有効180日）は secrets.env の NETSEA_API_TOKEN のみ。チャットやDBに置かない。
//   CSVの「商品データダウンロード」は、自社サイト・出店モール用に加工する前提の別機能（こちらを先に使う）。
// =====================================================================
import { getSetting } from "./db.js";

const HOST = "https://api.netsea.jp/buyer/v1";
export async function netseaReady() {
  const consent = (await getSetting("netsea_api_processing_consent")) || "";
  const token = (process.env.NETSEA_API_TOKEN || "").trim();
  if (!consent) return { ok: false, reason: "NETSEAの書面承諾（API利用規約 第8条2項・取得情報の加工）の記録が無い" };
  if (!token) return { ok: false, reason: "NETSEA_API_TOKEN が未設定" };
  return { ok: true, token };
}
async function call(token, path, init = {}) {
  const r = await fetch(`${HOST}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`NETSEA API ${path} HTTP ${r.status}`);
  return r.json();
}
// items の set（セットごと）を 取り込み用の行（CSVと同じ意味の列名）へ展開する
export function flattenItems(items) {
  const rows = [];
  for (const it of items || []) {
    for (const st of it.set || []) {
      rows.push({
        direct_item_id: st.direct_item_id, product_name: it.product_name + (st.label ? ` ${st.label}` : ""), product_url: it.product_url, shop_name: it.shop_name,
        jan_code: st.jan_code || it.jan_code, price: st.price, set_num: st.set_num, set_price: st.set_price, set_price_without_tax: st.set_price_without_tax,
        consumption_tax_class: st.consumption_tax_class, sold_out_flag: st.sold_out_flag, delivery_terms: it.delivery_terms, ship_fee_type: it.ship_fee_type,
        ship_fee: it.ship_fee, deal_net_shop_flag: it.deal_net_shop_flag, direct_send_flag: it.direct_send_flag, discount_rate: it.discount_rate,
        item_discount_rate: it.item_discount_rate, shop_discount_rate: it.shop_discount_rate, stamp_ids: it.stamp_ids, update_date: it.update_date,
      });
    }
  }
  return rows;
}
export async function fetchNetseaItems({ supplierIds = [], limitPages = 3 } = {}) {
  const ready = await netseaReady();
  if (!ready.ok) return { ok: false, reason: ready.reason, rows: [] };
  const rows = [];
  let next = null;
  for (let i = 0; i < limitPages; i++) {
    const body = { supplier_id: supplierIds.join(",") || undefined, next_direct_item_id: next || undefined };
    const j = await call(ready.token, "/items", { method: "POST", body: JSON.stringify(body) });
    rows.push(...flattenItems(j.data || []));
    next = j.next_direct_item_id || null;
    if (!next) break;
  }
  return { ok: true, rows };
}
