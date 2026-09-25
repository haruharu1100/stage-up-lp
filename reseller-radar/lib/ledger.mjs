// =====================================================================
// 実際の仕入れ・販売の記録と「実現利益」の計算（2026-09-25〜・自動購入はしない）
// ---------------------------------------------------------------------
//   月100万円の暫定基準:
//     実現利益（税引前）= Amazonの入金明細の合計（売上−販売手数料−FBA手数料−返金 等）
//                        − 販売した個数ぶんの仕入原価（先入先出・仕入送料/梱包等を含む）
//                        − その月の運用費（Keepa等）
//   ・未販売在庫とポイント見込みは利益に入れない。
//   ・仕入れ（キャッシュアウト）と利益は別に集計する（月間仕入額・必要運転資金は別の数字）。
//   取り込み:
//     仕入れCSV  … purchased_on, asin, sku, jan, supplier, product_name, qty, unit_cost, shipping, other_cost, note
//     Amazon CSV … セラーセントラル「日付範囲レポート」（取引明細）。日本語/英語の見出しに対応。
// =====================================================================
import crypto from "node:crypto";
import { all, run, get, getSetting } from "./db.js";

// ── CSV（ダブルクォート対応の最小実装）──
export function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", q = false;
  const s = String(text || "").replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ""));
}

const yen = (v) => {
  const n = Number(String(v ?? "").replace(/[¥￥,\s]/g, ""));
  return Number.isFinite(n) ? Math.round(n) : 0;
};

// ── 仕入れ ──
export async function importPurchases(csvText, batch = `p-${Date.now()}`) {
  const rows = parseCsv(csvText);
  if (!rows.length) return { imported: 0, errors: ["空のCSV"] };
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const idx = (k) => head.indexOf(k);
  const need = ["purchased_on", "qty", "unit_cost"];
  const missing = need.filter((k) => idx(k) < 0);
  if (missing.length) return { imported: 0, errors: [`見出しが足りません: ${missing.join(",")}`] };
  let imported = 0;
  const errors = [];
  for (const [n, r] of rows.slice(1).entries()) {
    const v = (k) => (idx(k) >= 0 ? String(r[idx(k)] ?? "").trim() : "");
    const qty = Number(v("qty"));
    if (!v("asin") && !v("sku")) { errors.push(`${n + 2}行目: asin か sku が必要`); continue; }
    if (!Number.isInteger(qty) || qty <= 0) { errors.push(`${n + 2}行目: qty が不正`); continue; }
    await run(
      `INSERT INTO purchases (purchased_on, asin, sku, jan, supplier, product_name, qty, unit_cost, shipping, other_cost, note, import_batch)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [v("purchased_on"), v("asin") || null, v("sku") || null, v("jan") || null, v("supplier") || null, v("product_name") || null, qty, yen(v("unit_cost")), yen(v("shipping")), yen(v("other_cost")), v("note") || null, batch]
    );
    imported++;
  }
  return { imported, errors, batch };
}

// ── Amazon 日付範囲レポート ──
const AMZ_COLS = {
  posted_on: ["日付/時間", "date/time"],
  order_id: ["注文番号", "order id"],
  sku: ["sku"],
  txn_type: ["トランザクションの種類", "type"],
  qty: ["数量", "quantity"],
  product_sales: ["商品売上", "product sales"],
  shipping_credits: ["配送料", "shipping credits"],
  promo: ["プロモーション割引額", "promotional rebates"],
  selling_fees: ["手数料", "selling fees"],
  fba_fees: ["fba 手数料", "fba fees"],
  other_fees: ["トランザクションに関するその他の手数料", "other transaction fees"],
  other: ["その他", "other"],
  total: ["合計", "total"],
};

export async function importAmazonReport(csvText, batch = `a-${Date.now()}`) {
  const rows = parseCsv(csvText);
  const hi = rows.findIndex((r) => r.some((c) => /トランザクションの種類|^type$/i.test(String(c).trim())));
  if (hi < 0) return { imported: 0, skipped: 0, errors: ["見出し行（トランザクションの種類 / type）が見つかりません"] };
  const head = rows[hi].map((h) => String(h).trim().toLowerCase());
  const col = {};
  for (const [k, names] of Object.entries(AMZ_COLS)) col[k] = head.findIndex((h) => names.includes(h));
  if (col.total < 0 || col.txn_type < 0) return { imported: 0, skipped: 0, errors: ["合計・トランザクションの種類の列が必要です"] };
  let imported = 0, skipped = 0;
  for (const r of rows.slice(hi + 1)) {
    const g = (k) => (col[k] >= 0 ? r[col[k]] : "");
    const raw = Object.fromEntries(head.map((h, i) => [h, r[i]]));
    const hash = crypto.createHash("sha256").update(JSON.stringify(r)).digest("hex");
    const ex = await get("SELECT id FROM sales_ledger WHERE row_hash = ?", [hash]);
    if (ex) { skipped++; continue; } // 同じ行の二重取り込みを防ぐ
    await run(
      `INSERT INTO sales_ledger (posted_on, order_id, sku, txn_type, qty, product_sales, shipping_credits, promo, selling_fees, fba_fees, other_fees, other, total, raw_json, import_batch, row_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [String(g("posted_on")), String(g("order_id")), String(g("sku")), String(g("txn_type")), Number(g("qty")) || 0, yen(g("product_sales")), yen(g("shipping_credits")), yen(g("promo")), yen(g("selling_fees")), yen(g("fba_fees")), yen(g("other_fees")), yen(g("other")), yen(g("total")), JSON.stringify(raw), batch, hash]
    );
    imported++;
  }
  return { imported, skipped, errors: [], batch };
}

// 取引日の文字列から YYYY-MM を取り出す（例 "2026/09/03 12:34:56 JST" / "Sep 3, 2026"）
export function monthOf(s) {
  const m = String(s || "").match(/(\d{4})[/-](\d{1,2})/);
  if (m) return `${m[1]}-${String(m[2]).padStart(2, "0")}`;
  const d = new Date(s);
  return isNaN(d) ? null : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

// ── 月別の実現利益（先入先出で仕入原価を割り当てる）──
export async function realizedProfitByMonth() {
  const purchases = await all("SELECT * FROM purchases ORDER BY purchased_on ASC, id ASC");
  const sales = await all("SELECT * FROM sales_ledger ORDER BY posted_on ASC, id ASC");
  const opex = Object.fromEntries((await all("SELECT month, amount FROM opex_monthly")).map((r) => [r.month, Number(r.amount) || 0]));
  // SKU ごとの在庫ロット（仕入れCSVに sku が無い行は asin で照合できないため別集計）
  const lots = new Map();
  for (const p of purchases) {
    const key = p.sku || p.asin;
    const unit = Number(p.unit_cost) + (Number(p.shipping) + Number(p.other_cost)) / Math.max(1, Number(p.qty));
    if (!lots.has(key)) lots.set(key, []);
    lots.get(key).push({ left: Number(p.qty), unit });
  }
  const months = {};
  const M = (m) => (months[m] ||= { month: m, amazon_total: 0, product_sales: 0, fees: 0, refunds: 0, units_sold: 0, cogs: 0, cogs_missing_units: 0, purchases_cash: 0, opex: 0 });
  for (const p of purchases) {
    const m = monthOf(p.purchased_on);
    if (m) M(m).purchases_cash += Number(p.unit_cost) * Number(p.qty) + Number(p.shipping) + Number(p.other_cost);
  }
  for (const s of sales) {
    const m = monthOf(s.posted_on);
    if (!m) continue;
    const row = M(m);
    row.amazon_total += Number(s.total) || 0;
    row.product_sales += Number(s.product_sales) || 0;
    row.fees += (Number(s.selling_fees) || 0) + (Number(s.fba_fees) || 0) + (Number(s.other_fees) || 0);
    const isOrder = /注文|order/i.test(s.txn_type || "");
    const isRefund = /返金|refund/i.test(s.txn_type || "");
    if (isRefund) row.refunds += Number(s.total) || 0;
    if (isOrder && Number(s.qty) > 0) {
      let need = Number(s.qty);
      row.units_sold += need;
      const q = lots.get(s.sku) || [];
      while (need > 0 && q.length) {
        const lot = q[0];
        const take = Math.min(lot.left, need);
        row.cogs += take * lot.unit;
        lot.left -= take;
        need -= take;
        if (lot.left <= 0) q.shift();
      }
      row.cogs_missing_units += need; // 仕入れ記録が無い販売個数（原価不明）
    }
  }
  const out = Object.values(months).sort((a, b) => (a.month < b.month ? -1 : 1));
  const defaultOpex = Number((await getSetting("monthly_opex")) || 0) || 0;
  for (const r of out) {
    r.opex = opex[r.month] != null ? opex[r.month] : defaultOpex;
    r.cogs = Math.round(r.cogs);
    // 原価不明の販売があれば実現利益は確定しない（null）
    r.realized_profit = r.cogs_missing_units > 0 ? null : Math.round(r.amazon_total - r.cogs - r.opex);
    r.note = r.cogs_missing_units > 0 ? `仕入れ記録の無い販売が${r.cogs_missing_units}個あり、実現利益は確定できません` : "";
  }
  return out;
}
