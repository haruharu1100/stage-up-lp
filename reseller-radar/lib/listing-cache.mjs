// =====================================================================
// ASINごとの出品可否をキャッシュし、ブランド単位に集計する（2026-09-27）
//   照合できた商品は（利益の成否に関係なく）出品制限を確認し、ブランドの状態を学習する。
//   → 次に同じブランドの商品が来たとき、Keepaを使う前に配分クラスを決められる。
// =====================================================================
import { get, all, run } from "./db.js";
import { getListingRestriction } from "./spapi-restrictions.mjs";
import { normBrand, brandAliases, brandStatus, allocStatus, guessBrandKey, allocClassOf } from "./brand.mjs";

const LISTING_TTL_DAYS = 7;

export async function listingFor(asin, brand = null, { taskBrand = null, fresh = false } = {}) {
  if (!asin) return { status: "UNKNOWN", reasons: ["ASINなし"] };
  if (!fresh) {
    const c = await get("SELECT status, reasons, checked_at FROM asin_listing WHERE asin = ? AND julianday('now') - julianday(checked_at) <= ?", [asin, LISTING_TTL_DAYS]);
    if (c && c.status !== "UNKNOWN") return { status: c.status, reasons: c.reasons ? c.reasons.split(" / ") : [], cached: true, checkedAt: String(c.checked_at).replace(" ", "T") + "Z" };
  }
  const r = await getListingRestriction(asin);
  await recordListing(asin, brand, r, taskBrand);
  return { ...r, checkedAt: new Date().toISOString() };
}

export async function recordListing(asin, brand, r, taskBrand = null) {
  const key = brand ? normBrand(brand) : null;
  await run(
    `INSERT INTO asin_listing (asin, brand, brand_key, status, reasons, condition_type, marketplace_id, checked_at) VALUES (?, ?, ?, ?, ?, 'new_new', 'A1VC38T7YXB528', datetime('now'))
     ON CONFLICT(asin) DO UPDATE SET brand = COALESCE(excluded.brand, brand), brand_key = COALESCE(excluded.brand_key, brand_key),
       status = excluded.status, reasons = excluded.reasons, condition_type = excluded.condition_type, marketplace_id = excluded.marketplace_id, checked_at = excluded.checked_at`,
    [asin, brand || null, key, r.status, (r.reasons || []).join(" / ") || null]
  );
  if (key) await refreshBrand(key, brand, taskBrand);
}

export async function refreshBrand(key, label, taskBrand = null) {
  const c = await get(
    `SELECT SUM(status='ALLOWED') a, SUM(status='APPROVAL_REQUIRED') p, SUM(status='RESTRICTED') r, SUM(status='UNKNOWN') u FROM asin_listing WHERE brand_key = ?`,
    [key]
  );
  const ex = await get("SELECT aliases_json FROM brand_listing WHERE brand_key = ?", [key]);
  const aliases = new Set(ex && ex.aliases_json ? JSON.parse(ex.aliases_json) : []);
  for (const a of brandAliases(label)) aliases.add(a);
  // 検索語のブランド名（例: 象印）が Keepa のブランド表記（象印マホービン）に含まれるなら別名に加える
  const tb = normBrand(taskBrand);
  if (tb && tb.length >= 2 && [...aliases].some((a) => a.includes(tb))) aliases.add(tb);
  const row = { allowed: Number(c?.a || 0), approval: Number(c?.p || 0), restricted: Number(c?.r || 0), unknown: Number(c?.u || 0) };
  await run(
    `INSERT INTO brand_listing (brand_key, brand_label, aliases_json, allowed, approval, restricted, unknown, status, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(brand_key) DO UPDATE SET brand_label = COALESCE(excluded.brand_label, brand_label), aliases_json = excluded.aliases_json,
       allowed = excluded.allowed, approval = excluded.approval, restricted = excluded.restricted, unknown = excluded.unknown,
       status = excluded.status, updated_at = excluded.updated_at`,
    [key, label || null, JSON.stringify([...aliases]), row.allowed, row.approval, row.restricted, row.unknown, brandStatus(row)]
  );
}

// ブランド一覧（別名つき）を読み込む。1プロセスで5分だけ覚えておく。
let _idx = { at: 0, list: [], byKey: {} };
export async function brandIndex() {
  if (Date.now() - _idx.at < 5 * 60 * 1000 && _idx.list.length) return _idx;
  const rows = await all("SELECT brand_key, aliases_json, allowed, approval, restricted, unknown FROM brand_listing");
  const list = rows.map((r) => ({ key: r.brand_key, aliases: JSON.parse(r.aliases_json || "[]"), status: allocStatus(r) }));
  _idx = { at: Date.now(), list, byKey: Object.fromEntries(list.map((b) => [b.key, b])) };
  return _idx;
}
export function resetBrandIndex() {
  _idx = { at: 0, list: [], byKey: {} };
}

// ASIN単位の出品可否（7日以内に確認に成功したものだけ。UNKNOWN=不明）
const VERIFIED_MATCH = new Set(["JAN_VERIFIED", "MODEL_VERIFIED"]);
async function asinMaps() {
  const econ = await all("SELECT asin, jan FROM asin_economics WHERE jan IS NOT NULL AND match_status = 'JAN_VERIFIED'");
  const janToAsins = {};
  for (const e of econ) (janToAsins[String(e.jan)] ||= []).push(e.asin);
  const ls = await all(`SELECT asin, status FROM asin_listing WHERE status <> 'UNKNOWN' AND julianday('now') - julianday(checked_at) <= ${LISTING_TTL_DAYS}`);
  return { janToAsins, listing: Object.fromEntries(ls.map((r) => [r.asin, r.status])) };
}
// 商品に対応するASINの出品可否。JAN一致の既知ASIN、または同じ店舗オファーの前回ASIN（一致が確実なもの）だけを使う。
function asinStatusFor(it, row, maps) {
  const asins = [...(it.jan ? maps.janToAsins[String(it.jan)] || [] : [])];
  if (row && row.last_asin && VERIFIED_MATCH.has(row.last_match_status)) asins.push(row.last_asin);
  const st = asins.map((a) => maps.listing[a]).filter(Boolean);
  if (st.includes("ALLOWED")) return "ALLOWED";
  if (st.length && st.every((x) => x === "APPROVAL_REQUIRED")) return "APPROVAL_REQUIRED";
  if (st.length && st.every((x) => x === "RESTRICTED")) return "RESTRICTED";
  return "UNKNOWN";
}
let _maps = { at: 0, v: null };
async function cachedMaps() {
  if (!_maps.v || Date.now() - _maps.at > 5 * 60 * 1000) _maps = { at: Date.now(), v: await asinMaps() };
  return _maps.v;
}

// キューの1商品の配分クラス（Keepaを使う前に決める）
export async function classifyQueueItem(it, route, row = null) {
  const idx = await brandIndex();
  const maps = await cachedMaps();
  const key = guessBrandKey(it.name, idx.list);
  const hint = key ? idx.byKey[key]?.status : null;
  const a = allocClassOf(route, asinStatusFor(it, row, maps), hint && hint !== "UNKNOWN" ? hint : null);
  return { brandKey: key, allocClass: a.cls, basis: a.basis };
}

// 未処理のキュー全体の配分クラスを付け直す（巡回の開始時。出品可否とブランドの学習結果を反映する）
export async function reclassifyPending() {
  resetBrandIndex();
  _maps = { at: 0, v: null };
  const idx = await brandIndex();
  const maps = await cachedMaps();
  // 逆引きの行（route=REVERSE）は配分クラスを変えない
  const rows = await all("SELECT id, payload_json, route, alloc_class, alloc_basis, brand_key, last_asin, last_match_status FROM crawl_queue WHERE status = 'pending' AND COALESCE(route,'') <> 'REVERSE'");
  const groups = {};
  for (const r of rows) {
    let it = {};
    try { it = JSON.parse(r.payload_json || "{}"); } catch {}
    const key = guessBrandKey(it.name || "", idx.list);
    const hint = key ? idx.byKey[key]?.status : null;
    const a = allocClassOf(r.route, asinStatusFor(it, r, maps), hint && hint !== "UNKNOWN" ? hint : null);
    if (a.cls === r.alloc_class && a.basis === r.alloc_basis && key === r.brand_key) continue;
    (groups[`${a.cls}|${a.basis}|${key || ""}`] ||= []).push(r.id);
  }
  let changed = 0;
  for (const [g, ids] of Object.entries(groups)) {
    const [cls, basis, key] = g.split("|");
    for (let i = 0; i < ids.length; i += 500) {
      await run(`UPDATE crawl_queue SET alloc_class = ?, alloc_basis = ?, brand_key = ? WHERE id IN (${ids.slice(i, i + 500).join(",")})`, [cls, basis, key || null]);
    }
    changed += ids.length;
  }
  return { pending: rows.length, changed, brands: idx.list.length };
}
