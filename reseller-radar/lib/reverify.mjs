// =====================================================================
// 利益候補の再確認（画面の「価格を再確認」・Ver3.0 §9）。
//   仕入れ先の最新の価格・在庫・送料を「使ってよい方法」で取り直し、Amazon側も最新にして
//   同じ判定をもう一度通す。取り直せない・売切れ・値上がり・条件不成立なら「失効」にする。
//   状態の変化は candidate_status_log に根拠つきで残す。
// =====================================================================
import { get, run } from "./db.js";
import { resolveAccess } from "./source-policy.mjs";
import { searchRakuten, searchYahoo } from "./sources/official-api.mjs";
import { fetchAndExtractDirect } from "./crawler.js";
import { processQueueItem } from "./pipeline.mjs";
import { GATE_CATEGORY } from "./gate.mjs";

export async function logStatus({ target = "findings", id, asin = null, oldStatus, newStatus, code, text, evidence = null, by = "system" }) {
  await run(
    `INSERT INTO candidate_status_log (target, target_id, asin, old_status, new_status, reason_code, reason_text, evidence_json, decided_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [target, id, asin, oldStatus || null, newStatus, code, text || null, evidence ? JSON.stringify(evidence) : null, by]
  );
}

export async function expireFinding(f, code, text, evidence = null, by = "system") {
  await run(
    "UPDATE findings SET display_category = ?, is_deal = 0, status_reason_code = ?, gate_reasons = ?, expired_at = datetime('now') WHERE id = ?",
    [GATE_CATEGORY.EXPIRED, code, text, f.id]
  );
  await run(
    "UPDATE notifications SET status = 'invalid', hidden = 2, invalid_reason = ?, invalidated_at = datetime('now') WHERE asin = ? AND COALESCE(status,'active') = 'active' AND (buy_price = ? OR source_url = ?)",
    [`${code}: ${text}`, f.asin, f.buy_price, f.source_url]
  );
  await logStatus({ id: f.id, asin: f.asin, oldStatus: f.display_category, newStatus: GATE_CATEGORY.EXPIRED, code, text, evidence, by });
}

// 取得元から同じオファーを取り直す。戻り値: 最新の item（共通形式）| null（取り直せない）
export async function refetchOffer(q, it) {
  const access = resolveAccess(q.supplier_id);
  if (!access.method) return { item: null, reason: access.reason };
  if (access.method === "api" && access.kind === "rakuten") {
    const code = String(it.offerKey || "").replace(/^rakuten:/, "");
    const r = await searchRakuten("", 1, process.env, { itemCode: code });
    if (r.outcome === "EMPTY_RESULT") return { item: null, soldOut: true, reason: "楽天APIで商品が見つからない（削除・売切れ）" };
    if (r.outcome !== "OK") return { item: null, reason: `楽天API失敗(${r.error || r.outcome})` };
    return { item: r.items.find((x) => x.offerKey === it.offerKey) || r.items[0] };
  }
  if (access.method === "api" && access.kind === "yahoo") {
    const r = await searchYahoo(it.name, 1, process.env, { janCode: it.jan || null });
    if (r.outcome !== "OK") return { item: null, reason: `Yahoo API失敗(${r.error || r.outcome})` };
    const hit = r.items.find((x) => x.offerKey === it.offerKey);
    return hit ? { item: hit } : { item: null, soldOut: true, reason: "Yahoo APIの在庫あり検索に出てこない（売切れの可能性）" };
  }
  if (access.method === "html" && it.link) {
    const r = await fetchAndExtractDirect(it.link, { name: q.supplier_name });
    return { item: null, reason: `HTMLの再取得は一覧単位のみ対応（${r.outcome}）` };
  }
  return { item: null, reason: "再取得の方法がない" };
}

export async function reverifyFinding(findingId, { by = "ui" } = {}) {
  const f = await get("SELECT * FROM findings WHERE id = ?", [findingId]);
  if (!f) return { code: "NOT_FOUND" };
  const q = f.offer_key ? await get("SELECT * FROM crawl_queue WHERE offer_key = ?", [f.offer_key]) : null;
  if (!q) {
    await expireFinding(f, "STALE", "旧形式の候補で、仕入れ先を再確認できる取得記録がない", null, by);
    return { code: "EXPIRED", reason: "STALE" };
  }
  const old = JSON.parse(q.payload_json || "{}");
  const re = await refetchOffer(q, old);
  if (!re.item) {
    await expireFinding(f, re.soldOut ? "SOLD_OUT" : "STALE", re.reason || "仕入れ先を再確認できない", { old: { price: old.price } }, by);
    return { code: "EXPIRED", reason: re.soldOut ? "SOLD_OUT" : "STALE" };
  }
  const fresh = { ...re.item, observedAt: new Date().toISOString() };
  if (fresh.inStock === false) {
    await expireFinding(f, "SOLD_OUT", "仕入れ先で在庫なし", { price: fresh.price }, by);
    return { code: "EXPIRED", reason: "SOLD_OUT" };
  }
  // Amazon側も最新にする（キャッシュを捨てて取り直す）
  if (f.jan) await run("DELETE FROM keepa_cache WHERE cache_key = ?", [`jan:${f.jan}`]);
  await run("DELETE FROM keepa_cache WHERE cache_key LIKE 'namelist:%' AND result_json LIKE ?", [`%${f.asin}%`]);
  await run("UPDATE crawl_queue SET payload_json = ?, price = ? WHERE id = ?", [JSON.stringify(fresh), fresh.price, q.id]);
  const res = await processQueueItem({ ...q, payload_json: JSON.stringify(fresh) }, { runId: null, skipEconomics: true, route: q.route || null });
  const after = await get("SELECT id, display_category, buy_price, amazon_price, profit FROM findings WHERE offer_key = ?", [f.offer_key]);
  if (!res.code.startsWith("SAVED_")) {
    const code = res.code === "NO_MATCH" ? "MISMATCH" : res.code === "EXCLUDED" ? "MARGIN_FAIL" : res.code;
    await expireFinding(f, code, `再確認で条件を満たさない（${res.code}${res.reasons ? ": " + res.reasons.join(" / ") : ""}）${res.error ? " " + String(res.error).slice(0, 200) : ""}`, { price: fresh.price, error: res.error || null }, by);
    return { code: "EXPIRED", reason: code };
  }
  await logStatus({
    id: f.id, asin: f.asin, oldStatus: f.display_category, newStatus: after ? after.display_category : null, code: "REVERIFIED",
    text: `再確認: 仕入${f.buy_price}→${fresh.price}円 / Amazon ${f.amazon_price}→${after ? after.amazon_price : "?"}円`,
    evidence: { before: { buy: f.buy_price, amazon: f.amazon_price, profit: f.profit }, after }, by,
  });
  return { code: "REVERIFIED", category: after ? after.display_category : null };
}
