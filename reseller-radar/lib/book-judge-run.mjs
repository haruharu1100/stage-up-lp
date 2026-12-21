// =====================================================================
// 本の仕入れ判定の入口: analyzeBook(isbn, opts, deps)
// ---------------------------------------------------------------------
//  ISBN → ASIN → 出品情報（中古・新品）→ 手数料 → 履歴 → 判定。購入・出品はしない。
//  ・DB と 手数料API は必要になったときに動的 import する（import しただけでは触れない）。
//  ・履歴の書き込み（recordRankHistory）は opts.record === true のときだけ。
//  opts: { buyPrice, supplierShipping, inboundShipping, packingCost, allowanceCost, salesBaseline, overrides, record, saveRawDir, now }
//  deps（テスト用に差し替え可）: { client, getConfirmedFees, loadRankRows, recordRankHistory }
// =====================================================================
import { judgeBook, validateIsbn, selectSalePrice, isMoneyInput } from "./book-judge.mjs";
import { parseItemOffers } from "./book-offers.mjs";
import { BOOK_JUDGE_CONFIG, withOverrides, validateConfig } from "./book-judge-config.mjs";
import { createBookSpapiClient } from "./book-spapi-client.mjs";

async function defaultGetFees(asin, price) {
  const { getConfirmedFees } = await import("./spapi-fees.mjs");
  return getConfirmedFees(asin, price, "FBA");
}
async function defaultLoadRankRows(asin, days) {
  const { all } = await import("./db.js");
  return all(`SELECT observed_at, sales_rank, rank_category FROM amazon_rank_history WHERE asin = ? AND observed_at >= datetime('now', ?) ORDER BY observed_at`, [asin, `-${Math.ceil(days) + 30} days`]);
}
async function defaultRecord(asin, v) {
  const { recordRankHistory } = await import("./amazon-spapi.mjs");
  return recordRankHistory(asin, v);
}

export async function analyzeBook(isbn, opts = {}, deps = {}) {
  const overrides = { ...(opts.overrides || {}) };
  if (opts.salesBaseline !== undefined) overrides.salesBaseline = opts.salesBaseline;
  const cfg = withOverrides(BOOK_JUDGE_CONFIG, overrides);
  const costs = { buyPrice: opts.buyPrice, supplierShipping: opts.supplierShipping, inboundShipping: opts.inboundShipping, packingCost: opts.packingCost, allowanceCost: opts.allowanceCost };
  const now = opts.now ?? Date.now();
  const base = { isbn, costs, overrides, now };
  const stop = (failure, extra = {}) => judgeBook({ ...base, failure, ...extra });

  const v = validateIsbn(isbn);
  if (!v.ok) return judgeBook(base); // 通信しない
  base.isbn = v.isbn;
  if (validateConfig(cfg).length) return judgeBook(base); // 設定が不正なら通信しない（CONFIG_INVALID）
  // 仕入値・費用の事前検査（通信の前）。未指定・不正なら通信せずに止める
  const COST_KEYS = ["buyPrice", "supplierShipping", "inboundShipping", "packingCost", "allowanceCost"];
  const costBad = costs.buyPrice == null || COST_KEYS.some((k) => costs[k] != null && !isMoneyInput(costs[k]));
  if (costBad) return judgeBook({ ...base, precheck: true });

  const client = deps.client || createBookSpapiClient({ saveRawDir: opts.saveRawDir || null });
  if (!client.isConfigured()) return stop({ code: "SPAPI_NOT_CONFIGURED" });

  let look;
  try { look = await client.lookupAsinByIsbn(v.isbn); } catch (e) { return stop({ code: e && e.code === "SPAPI_NOT_CONFIGURED" ? "SPAPI_NOT_CONFIGURED" : "ASIN_LOOKUP_FAILED", detail: e && e.message }); }
  if (look.status === "not_found") return stop({ code: "ASIN_NOT_FOUND" });
  if (look.status === "ambiguous") return stop({ code: "ASIN_AMBIGUOUS", detail: `候補: ${look.candidates.join(", ")}` });
  base.asin = look.asin;

  let usedJson, newJson = null;
  const warnings = [];
  try { usedJson = await client.getItemOffers(look.asin, "Used"); } catch (e) { return stop({ code: "OFFERS_FETCH_FAILED", detail: e && e.message }); }
  try { newJson = await client.getItemOffers(look.asin, "New"); } catch (e) {
    if (cfg.sellPriceBasis.value === "new_buybox") return stop({ code: "OFFERS_FETCH_FAILED", detail: e && e.message });
    warnings.push("新品の出品情報を取得できませんでした（参考値なし）");
  }
  const usedOffers = usedJson == null ? { ok: false, reason: "出品情報が返りませんでした（404）" } : parseItemOffers(usedJson, { itemCondition: "Used" });
  const newOffers = newJson == null ? null : parseItemOffers(newJson, { itemCondition: "New" });
  base.usedOffers = usedOffers;
  base.newOffers = newOffers;

  // 履歴の書き込みは --record のときだけ
  if (opts.record === true && look.salesRank != null) {
    try {
      const nb = newOffers && newOffers.ok ? newOffers.offers.find((o) => o.isBuyBoxWinner) : null;
      await (deps.recordRankHistory || defaultRecord)(look.asin, { salesRank: look.salesRank, rankCategory: look.rankCategory, priceBuybox: nb ? nb.total : null, offersNew: null });
    } catch (e) { warnings.push("履歴の書き込みに失敗しました: " + (e && e.message)); }
  }

  const sale = selectSalePrice(usedOffers, newOffers, cfg);
  let fees = null;
  if (sale.price != null) {
    try { fees = (await (deps.getConfirmedFees || defaultGetFees)(look.asin, sale.price)) || null; } catch { fees = null; }
  }
  let rankRows = [];
  if (sale.price != null) {
    try { rankRows = (await (deps.loadRankRows || defaultLoadRankRows)(look.asin, cfg.historyWindowDays.value)) || []; } catch (e) { return stop({ code: "HISTORY_LOAD_FAILED", detail: e && e.message }, { usedOffers, newOffers, fees }); }
  }
  const r = judgeBook({ ...base, fees, rankRows });
  r.warnings = [...(r.warnings || []), ...warnings];
  return r;
}
