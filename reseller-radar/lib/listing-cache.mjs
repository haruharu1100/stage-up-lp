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
    const c = await get("SELECT status, reasons FROM asin_listing WHERE asin = ? AND julianday('now') - julianday(checked_at) <= ?", [asin, LISTING_TTL_DAYS]);
    if (c && c.status !== "UNKNOWN") return { status: c.status, reasons: c.reasons ? c.reasons.split(" / ") : [], cached: true };
  }
  const r = await getListingRestriction(asin);
  await recordListing(asin, brand, r, taskBrand);
  return r;
}

export async function recordListing(asin, brand, r, taskBrand = null) {
  const key = brand ? normBrand(brand) : null;
  await run(
    `INSERT INTO asin_listing (asin, brand, brand_key, status, reasons, checked_at) VALUES (?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(asin) DO UPDATE SET brand = COALESCE(excluded.brand, brand), brand_key = COALESCE(excluded.brand_key, brand_key),
       status = excluded.status, reasons = excluded.reasons, checked_at = excluded.checked_at`,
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

// キューの1商品の配分クラス（Keepaを使う前に決める）
export async function classifyQueueItem(name, route) {
  const idx = await brandIndex();
  const key = guessBrandKey(name, idx.list);
  const status = key ? idx.byKey[key]?.status : "UNKNOWN";
  return { brandKey: key, status, allocClass: allocClassOf(route, status) };
}

// 未処理のキュー全体の配分クラスを付け直す（巡回の開始時。ブランドの学習結果を反映する）
export async function reclassifyPending() {
  resetBrandIndex();
  const idx = await brandIndex();
  const rows = await all("SELECT id, payload_json, route, alloc_class, brand_key FROM crawl_queue WHERE status = 'pending'");
  const groups = {};
  for (const r of rows) {
    let name = "";
    try { name = JSON.parse(r.payload_json || "{}").name || ""; } catch {}
    const key = guessBrandKey(name, idx.list);
    const cls = allocClassOf(r.route, key ? idx.byKey[key]?.status : "UNKNOWN");
    if (cls === r.alloc_class && key === r.brand_key) continue;
    (groups[`${cls}|${key || ""}`] ||= []).push(r.id);
  }
  let changed = 0;
  for (const [g, ids] of Object.entries(groups)) {
    const [cls, key] = g.split("|");
    for (let i = 0; i < ids.length; i += 500) {
      await run(`UPDATE crawl_queue SET alloc_class = ?, brand_key = ? WHERE id IN (${ids.slice(i, i + 500).join(",")})`, [cls, key || null]);
    }
    changed += ids.length;
  }
  return { pending: rows.length, changed, brands: idx.list.length };
}
