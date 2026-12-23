// =====================================================================
// 巡回パイプライン（2026-09-25 改修・Mac常駐ワーカー専用）
// ---------------------------------------------------------------------
//   ① 取得（fetchPhase）: 取得元ごとに「使ってよい方法」（公式API／利用条件確認済みHTML）だけで
//      一覧を取り、失敗と「正当な0件」を区別して source_fetch_log に残す。取れた商品は
//      永続キュー crawl_queue に保存する（店舗別オファー単位で一意）。
//   ② 処理（processPhase）: キューを古い順に1件ずつ照合・判定する。時間/トークン/件数の予算と
//      キャンセルで止まっても、未処理はキューに残り、次回その続きから再開する
//      （＝毎回「一覧の先頭数件」だけを繰り返す状態を解消）。
//   ・Webリクエストの60秒制限（旧38秒）とは無関係。代わりに通信タイムアウト・ジョブ予算・
//     キャンセル・チェックポイント（キューの状態）で制御する。
//   ・同じASINのKeepa情報はキャッシュで共有し、店舗別オファーは捨てずに全部保存して比較する。
// =====================================================================
import { get, all, run, getSetting, flushKeepaUsage, keepaItemScope, recordKeepaTokensLeft } from "./db.js";
import { routeOf, priorityOf, priceCap } from "./route.mjs";
import { breakevenUnknownCosts } from "./breakeven.mjs";
import { resolveAccess, SOURCE_POLICY } from "./source-policy.mjs";
import { searchRakuten, searchYahoo, keywordFromTaskUrl } from "./sources/official-api.mjs";
import { fetchAndExtractDirect, enrichIdentifiers, isNewPurchasable } from "./crawler.js";
import { lookupProduct, judge, fetchImageByAsin, amazonPackCount } from "./amazon.js";
import { extractPackCount, extractSetCount, AUTO_ELIGIBLE_STATUSES as AUTO_ELIGIBLE } from "./match.mjs";
import { getConfirmedFees } from "./spapi-fees.mjs";
import { amazonProvider } from "./amazon-spapi.mjs";
import { listingFor, classifyQueueItem, reclassifyPending } from "./listing-cache.mjs";
import { slotPattern, FALLBACK, DEFAULT_SHARES } from "./brand.mjs";
import { classifySupply, expectedMonthlySales } from "./supply.mjs";
import { isServiceListing } from "./service-listing.mjs";
import { contentMismatchReason } from "./reverse-search.mjs";
import { licenseCheck } from "./license-filter.mjs";

// 商品(ASIN)と店舗オファーの結び付きを追記する（上書きしない）
export async function linkOffer(offerKey, asin, relation, matchStatus = null) {
  if (!offerKey || !asin) return;
  await run(
    `INSERT INTO offer_asin_links (offer_key, asin, relation, match_status) VALUES (?, ?, ?, ?)
     ON CONFLICT(offer_key, asin, relation) DO UPDATE SET match_status = COALESCE(excluded.match_status, match_status), last_at = datetime('now')`,
    [offerKey, asin, relation, matchStatus]
  );
}
// 店舗オファーの観測（1日1行）
async function observe(it) {
  if (!it || !it.offerKey) return;
  await run(
    `INSERT INTO offer_daily_seen (offer_key, day, price, in_stock, jan) VALUES (?, date('now','+9 hours'), ?, ?, ?)
     ON CONFLICT(offer_key, day) DO UPDATE SET price = excluded.price, in_stock = excluded.in_stock, jan = COALESCE(excluded.jan, jan)`,
    [it.offerKey, it.price ?? null, it.inStock == null ? null : it.inStock ? 1 : 0, it.jan || null]
  );
}
async function supplyFor(it, info) {
  const o = await get(
    `SELECT COUNT(*) AS days, CAST(julianday(MAX(day)) - julianday(MIN(day)) AS INT) AS span, SUM(in_stock = 1) AS instock FROM offer_daily_seen WHERE offer_key = ?`,
    [it.offerKey]
  );
  const st = it.jan
    ? await get(`SELECT COUNT(DISTINCT offer_key) AS n FROM offer_daily_seen WHERE jan = ? AND in_stock = 1 AND day >= date('now','+9 hours','-7 days')`, [String(it.jan)])
    : null;
  const sup = classifySupply(it.name, { days: o?.days, spanDays: o?.span, inStockDays: o?.instock, stores: st?.n });
  const ex = expectedMonthlySales(info.marketMonthlySold, info.newOfferCount);
  return { ...sup, expected: ex };
}
import { classifyDeal, GATE_CATEGORY } from "./gate.mjs";
import { classifyRestrictedFood } from "./category-filter.mjs";
import { conditionFlags } from "./condition.mjs";
import { isFailure } from "./fetch-guard.mjs";

export const PIPELINE_VERSION = "2026-09-25.1";
const MAX_PAGES = Math.max(1, parseInt(process.env.CRAWL_MAX_PAGES || "3", 10) || 3);
const RECHECK_HOURS = Math.max(1, parseInt(process.env.OFFER_RECHECK_HOURS || "24", 10) || 24);
const FRESH_HOURS = 24; // 利益候補として表示してよい仕入れ先情報の鮮度

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Keepa残量（/token は無料）──
export async function keepaTokensLeft() {
  // 照合先が SP-API のときは Keepa のトークン下限ガードを使わない（null=下限を見ない）
  if ((await amazonProvider()) === "spapi") return null;
  try {
    const key = (process.env.KEEPA_KEY || "").trim();
    if (!key) return null;
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 10000);
    const r = await fetch("https://api.keepa.com/token?key=" + encodeURIComponent(key), { signal: ac.signal });
    clearTimeout(t);
    const d = await r.json();
    return typeof d.tokensLeft === "number" ? d.tokensLeft : null;
  } catch {
    return null;
  }
}

// 市場に動きが無いか（保存しない商品か）。Keepa: 30日のランキング下落回数が0/欠損。
// SP-API: rankDrops30 が無いので「salesRank が現在ある」で代用（順位のしきい値は設けない）。
export async function noMarketActivity(info) {
  if ((await amazonProvider()) === "spapi") return info.salesRank == null;
  return !info.rankDrops30 || info.rankDrops30 < 1;
}

// ── 予算 ──
// waitForTokens=true（定期巡回）: Keepa残量が下限を割ったら止めずに補充を待って続ける（時間予算内）。
//   補充は20トークン/分・上限1,200。止めて次の巡回まで待つと上限を超えた補充が捨てられるため（2026-09-26 実測）。
export function createBudget({ maxMs = 10 * 60 * 1000, tokenFloor = 40, maxItems = 0, isCanceled = null, waitForTokens = false, resumeTokens = 150 } = {}) {
  return { startedAt: Date.now(), maxMs, tokenFloor, maxItems, items: 0, isCanceled, stopReason: null, lastTokens: null, waitForTokens, resumeTokens, waitedMs: 0 };
}
async function budgetStop(b, { checkTokens = false } = {}) {
  if (b.maxMs > 0 && Date.now() - b.startedAt >= b.maxMs) return (b.stopReason = "TIME_BUDGET");
  if (b.maxItems > 0 && b.items >= b.maxItems) return (b.stopReason = "ITEM_BUDGET");
  if (b.isCanceled && (await b.isCanceled())) return (b.stopReason = "CANCELED");
  if (checkTokens) {
    b.lastTokens = await keepaTokensLeft();
    recordKeepaTokensLeft(b.lastTokens);
    if (b.lastTokens != null && b.lastTokens < b.tokenFloor) {
      if (!b.waitForTokens) return (b.stopReason = "KEEPA_QUOTA_LOW");
      // 補充を待つ（1分ごとに残量を確認）。時間予算が尽きたら止める。
      while (b.lastTokens != null && b.lastTokens < b.resumeTokens) {
        if (b.maxMs > 0 && Date.now() - b.startedAt + 60000 >= b.maxMs) return (b.stopReason = "TIME_BUDGET");
        if (b.isCanceled && (await b.isCanceled())) return (b.stopReason = "CANCELED");
        await sleep(60000);
        b.waitedMs += 60000;
        b.lastTokens = await keepaTokensLeft();
        recordKeepaTokensLeft(b.lastTokens, 1);
      }
    }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
// ① 取得
// ─────────────────────────────────────────────────────────────
async function logFetch(task, rec) {
  await run(
    `INSERT INTO source_fetch_log (task_id, supplier_id, method, page, outcome, reason, http_status, items, new_items)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [task.id, task.supplier_id, rec.method || "none", rec.page || null, rec.outcome, rec.reason || null, rec.httpStatus || null, rec.items || 0, rec.newItems || 0]
  );
  await run("UPDATE tasks SET last_fetch_outcome = ? WHERE id = ?", [rec.outcome, task.id]);
}

// 1件をキューへ（新規 or 再発見）。戻り値 "new" | "requeued" | "seen"
// ASINごとの直近の採算（ECON_HOURS以内のものだけ使う）。JANは同じJANの全ASINを返す。
const ECON_HOURS = 12;
async function economicsFor(it, row = null) {
  if (it.jan) {
    const rows = await all(
      "SELECT * FROM asin_economics WHERE jan = ? AND match_status = 'JAN_VERIFIED' AND julianday('now') - julianday(observed_at) <= ?",
      [String(it.jan), ECON_HOURS / 24]
    );
    if (rows.length) return rows;
  }
  if (row && row.last_asin && row.last_match_status && row.last_match_status !== "NAME_AMBIGUOUS") {
    const r = await get("SELECT * FROM asin_economics WHERE asin = ? AND julianday('now') - julianday(observed_at) <= ?", [row.last_asin, ECON_HOURS / 24]);
    if (r) return [r];
  }
  return [];
}
// 同じJANに複数ASINがあるときは、最も条件の緩い（上限が高い）ものを使う＝取りこぼさない側
function bestEconomics(rows) {
  let best = null;
  for (const r of rows) {
    const c = priceCap(r);
    if (c != null && (best == null || c > best.cap)) best = { ...r, cap: c };
  }
  return best;
}

export async function enqueue(task, it) {
  const payload = JSON.stringify(it);
  if (!task._route) task._route = routeOf(`${keywordFromTaskUrl(task.url, task.name) || ""} ${task.name || ""}`);
  const ex = await get("SELECT id, status, price, next_check_at, last_asin, last_match_status FROM crawl_queue WHERE offer_key = ?", [it.offerKey]);
  const econ = bestEconomics(await economicsFor(it, ex));
  const prio = priorityOf(it, task._route, econ);
  // Keepaを使う前の配分クラス（ブランドの出品可否 × 経路）
  const cls = await classifyQueueItem(it, task._route, ex);
  if (!ex) {
    await run(
      `INSERT INTO crawl_queue (offer_key, task_id, supplier_id, supplier_name, source, payload_json, price, status, enqueued_at, last_seen_at, first_enqueued_at, route, priority, alloc_class, brand_key, alloc_basis)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', datetime('now'), datetime('now'), datetime('now'), ?, ?, ?, ?, ?)`,
      [it.offerKey, task.id, task.supplier_id, task.supplier_name, it.source, payload, it.price, task._route, prio, cls.allocClass, cls.brandKey, cls.basis]
    );
    await observe(it);
    return "new";
  }
  const priceChanged = ex.price != null && it.price != null && Number(ex.price) !== Number(it.price);
  const due = !ex.next_check_at || Date.parse(String(ex.next_check_at).replace(" ", "T") + "Z") <= Date.now();
  if (ex.status !== "pending" && (priceChanged || due || ex.status === "stale")) {
    await run(
      `UPDATE crawl_queue SET payload_json=?, price=?, status='pending', attempts=0, enqueued_at=datetime('now'), last_seen_at=datetime('now'), route=COALESCE(route, ?), priority=?, keepa_tokens=0, alloc_class=?, brand_key=?, alloc_basis=? WHERE id=?`,
      [payload, it.price, task._route, prio, cls.allocClass, cls.brandKey, cls.basis, ex.id]
    );
    await observe(it);
    return "requeued";
  }
  await run("UPDATE crawl_queue SET payload_json=?, price=?, last_seen_at=datetime('now') WHERE id=?", [payload, it.price, ex.id]);
  await observe(it);
  return "seen";
}

// HTML取得（利用条件確認済みの取得元だけ）の結果を共通形式へ
function normalizeHtmlItem(task, it) {
  return {
    source: "html",
    offerKey: `html:${task.supplier_id}:${it.link || it.name}`,
    name: it.name,
    price: it.price,
    priceSource: "HTML_LIST",
    priceStructured: false,
    link: it.link,
    image: it.image || "",
    shopName: task.supplier_name,
    jan: null,
    inStock: null,
    shipping: { status: "UNKNOWN", source: "一覧ページに送料情報なし" },
    variantUnresolved: false,
    condition: null,
    forceNew: it.forceNew || false,
  };
}

// 1タスクの一覧を1ページ取得してキューへ入れる。戻り値: { outcome, items, newItems }
export async function fetchTask(task) {
  const access = resolveAccess(task.supplier_id);
  if (!access.method) {
    await logFetch(task, { method: "none", outcome: access.status, reason: access.reason });
    return { outcome: access.status, items: 0, newItems: 0 };
  }
  const page = Math.min(Math.max(1, Number(task.next_page) || 1), MAX_PAGES);
  let res;
  if (access.method === "api") {
    const kw = keywordFromTaskUrl(task.url, task.name);
    if (!kw) {
      await logFetch(task, { method: "api", page, outcome: "NO_KEYWORD", reason: "検索語を取り出せない" });
      return { outcome: "NO_KEYWORD", items: 0, newItems: 0 };
    }
    res = access.kind === "rakuten" ? await searchRakuten(kw, page) : await searchYahoo(kw, (page - 1) * 50 + 1);
    res = { ...res, outcome: res.outcome === "FAILED" ? "FETCH_ERROR" : res.outcome, reason: res.error || null };
  } else {
    const supplier = { name: task.supplier_name, base_url: task.base_url, selector_item: task.selector_item, selector_name: task.selector_name, selector_price: task.selector_price, selector_link: task.selector_link, selector_image: task.selector_image };
    const r = await fetchAndExtractDirect(task.url, supplier); // HTMLはページ送り未対応（1ページ目のみ）
    res = { ...r, items: r.items.map((it) => normalizeHtmlItem(task, it)) };
  }
  let newItems = 0;
  for (const it of res.items || []) {
    if (!it.offerKey || !it.name || !it.price) continue;
    const st = await enqueue(task, it);
    if (st !== "seen") newItems++;
  }
  // ページ送り：新規が無ければ1ページ目へ戻る（連続で新規ゼロの枝は打ち切り）。API時のみ。
  const next = access.method === "api" && !task._lowYield && (res.items || []).length && newItems > 0 && page < MAX_PAGES ? page + 1 : 1;
  await run("UPDATE tasks SET next_page = ?, last_run = datetime('now') WHERE id = ?", [next, task.id]);
  await logFetch(task, { method: access.method, page, outcome: res.outcome, reason: res.reason, httpStatus: res.httpStatus, items: (res.items || []).length, newItems });
  return { outcome: res.outcome, items: (res.items || []).length, newItems, failed: isFailure(res.outcome) };
}

export async function listCrawlTasks() {
  return all(
    `SELECT t.*, s.name AS supplier_name, s.base_url, s.selector_item, s.selector_name, s.selector_price, s.selector_link, s.selector_image
     FROM tasks t LEFT JOIN suppliers s ON s.id = t.supplier_id
     WHERE t.enabled = 1 AND t.supplier_id IN (${Object.keys(SOURCE_POLICY).join(",")})
     ORDER BY (t.last_run IS NULL) DESC, t.last_run ASC, t.id`
  );
}

// ─────────────────────────────────────────────────────────────
// ② 処理：キュー1件を照合・判定・保存する
// ─────────────────────────────────────────────────────────────
function applyGates(it, info, verdict) {
  const detail = verdict.detail || null;
  const gate = classifyDeal({
    profit: detail,
    matchStatus: info.matchStatus || null,
    priceRisk: { score: info.priceRiskScore, usable: info.priceRiskUsable, level: info.priceRiskLevel },
  });
  const add = (r) => (gate.reasons = [...(gate.reasons || []), r]);
  const demote = (cat, r) => {
    const order = [GATE_CATEGORY.VERIFIED_PROFIT, GATE_CATEGORY.CONDITIONAL, GATE_CATEGORY.MANUAL_REVIEW];
    if (order.indexOf(gate.category) >= 0 && order.indexOf(gate.category) < order.indexOf(cat)) {
      gate.category = cat;
      gate.isDeal = 0;
    }
    add(r);
  };
  const food = classifyRestrictedFood({ title: it.name, amazonTitle: info.title, categoryTree: info.categoryTree });
  if (food.excluded) {
    gate.category = GATE_CATEGORY.EXCLUDED;
    gate.isDeal = 0;
    add(food.reason);
    return gate;
  }
  if (gate.category === GATE_CATEGORY.EXCLUDED) return gate;
  // 状態（箱破損・アウトレット・展示品・並行輸入・予約…）は確認が済むまで主一覧に出さない
  const cond = conditionFlags(it.name);
  if (cond.length) demote(GATE_CATEGORY.MANUAL_REVIEW, `状態の確認が必要（${cond.map((c) => c.label).join("・")}）`);
  // 対象バリエーションの価格が確定していない
  if (it.variantUnresolved) demote(GATE_CATEGORY.MANUAL_REVIEW, "バリエーションで価格が違い、対象の価格が未確定");
  // 仕入れ価格の出所：公式APIの価格欄 or 商品ページの構造化価格で確認できたものだけ
  const priceOk = it.priceStructured || it.priceCheckStatus === "CONFIRMED" || it.priceCheckStatus === "REVISED";
  if (!priceOk) demote(GATE_CATEGORY.MANUAL_REVIEW, "仕入れ価格を構造化データで確認できない");
  // 在庫：取得元が在庫ありと明示したときだけ再確認済み
  if (it.inStock !== true) demote(GATE_CATEGORY.CONDITIONAL, "在庫を確認できない");
  return gate;
}

const FIELD_STICKY = ["MISMATCH", "CONDITION", "MATCH_UNCERTAIN", "COST_OVER_CAP"];
const normTitle = (x) => String(x || "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
export function changedForRejudge(prev, it, info, reason = null) {
  const out = [];
  // 費用で外したもの（COST_OVER_CAP）は、仕入れ値が下がるか売値が5%以上上がったときも再判定する
  if (reason === "COST_OVER_CAP") {
    if (prev.buy_price && it.price && it.price < prev.buy_price) out.push(`仕入れ値 ${prev.buy_price}→${it.price}円`);
    if (prev.amazon_price && info.conservativeSalePrice && info.conservativeSalePrice > prev.amazon_price * 1.05) out.push(`Amazon ${prev.amazon_price}→${info.conservativeSalePrice}円`);
  }
  if (prev.asin && info.asin && prev.asin !== info.asin) out.push(`ASIN ${prev.asin}→${info.asin}`);
  if ((prev.jan || "") !== (it.jan || "")) out.push(`JAN ${prev.jan || "なし"}→${it.jan || "なし"}`);
  if (normTitle(prev.product_name) !== normTitle(it.name)) out.push("商品名（型番・入数・状態・出品内容の表記）が変わった");
  return out;
}
export async function saveFinding(task, it, info, verdict, gate, ctx) {
  const d = verdict.detail || {};
  const uc = verdict.unitCosts || null;
  const costStatus = uc
    ? Object.fromEntries(Object.entries(uc).map(([k, v]) => [k, { status: v.status, amount: v.amount, source: v.source }]))
    : null;
  if (costStatus) {
    costStatus.referralFee = d.costItems ? { status: d.costItems.referralFee.status, amount: d.costItems.referralFee.amount, source: verdict.feeSource || "Keepa推定/設定値" } : null;
    costStatus.fbaFee = d.costItems ? { status: d.costItems.fbaFee.status, amount: d.costItems.fbaFee.amount, source: verdict.feeSource || "Keepa推定/設定値" } : null;
  }
  const drop10 = d.stress && d.stress.priceDrops ? d.stress.priceDrops.find((x) => Math.abs(x.drop - 0.1) < 1e-9) : null;
  const fee500 = d.stress && d.stress.feeIncreases ? d.stress.feeIncreases.find((x) => x.increase === 500) : null;
  let imageUrl = info.imageUrl || it.image || "";
  if (!imageUrl && info.asin) {
    try {
      imageUrl = (await fetchImageByAsin(info.asin)) || "";
    } catch {}
  }
  const existing = await get("SELECT id, first_found_at, found_at, product_name, jan, asin, buy_price, amazon_price FROM findings WHERE offer_key = ?", [it.offerKey]);
  const cols = {
    task_id: task.id,
    supplier_name: task.supplier_name || it.shopName || "",
    product_name: it.name,
    amazon_title: info.title || null,
    condition: "新品",
    jan: it.jan || null,
    asin: info.asin,
    buy_price: it.price,
    amazon_price: info.conservativeSalePrice,
    fees: verdict.fees,
    profit: verdict.profit,
    profit_rate: verdict.rate,
    monthly_sales: null, // ★旧列（ランキング変動回数を販売数として入れていた）は使わない
    rank_drops_30: info.rankDrops30 != null ? info.rankDrops30 : null,
    market_monthly_sold: info.marketMonthlySold != null ? info.marketMonthlySold : null,
    source_url: it.link,
    product_url: info.productUrl,
    image_url: imageUrl,
    match_type: info.matchedBy || null,
    match_status: info.matchStatus || null,
    attribute_conflicts: info.matchConflicts && info.matchConflicts.length ? info.matchConflicts.join(",") : null,
    avg_price_90: info.avg90 != null ? info.avg90 : null,
    price_risk_score: info.priceRiskScore != null ? info.priceRiskScore : null,
    display_category: gate.category,
    roi: d.roi != null ? d.roi : null,
    profit_class: d.class || null,
    fee_status: d.feeStatus || null,
    risk_level: d.riskLevel || null,
    breakeven_sale_price: d.breakevenSalePrice != null ? d.breakevenSalePrice : null,
    stress_drop10_ok: drop10 ? (drop10.profitable ? 1 : 0) : null,
    stress_fee500_ok: fee500 ? (fee500.profitable ? 1 : 0) : null,
    market_new_price: info.marketNewPrice != null ? info.marketNewPrice : null,
    avg30_new: info.avg30New != null ? info.avg30New : null,
    gate_reasons: (gate.reasons || []).join(" / ") || null,
    is_deal: gate.isDeal ? 1 : 0,
    offer_key: it.offerKey,
    supplier_shipping: uc && uc.supplierShipping.status === "KNOWN" ? uc.supplierShipping.amount : null,
    cost_status_json: costStatus ? JSON.stringify(costStatus) : null,
    unknown_costs: d.unknownItems && d.unknownItems.length ? d.unknownItems.join(",") : null,
    price_source: it.priceSource || null,
    in_stock: it.inStock == null ? null : it.inStock ? 1 : 0,
    variant_status: it.variantUnresolved ? "UNRESOLVED" : "OK",
    condition_flags: conditionFlags(it.name).map((c) => c.code).join(",") || null,
    supplier_observed_at: it.observedAt || new Date().toISOString(),
    amazon_observed_at: new Date().toISOString(),
    status_reason_code: gate.category,
    purchasable_qty: it.purchasableQty != null ? it.purchasableQty : null, // 取得元（卸データの在庫数など）で分かる場合だけ。楽天・Yahoo!は不明
    run_id: ctx.runId || null,
    route: ctx.route || null,
    pre_listing_category: ctx.preListing || null,
    supply_type: ctx.supply ? ctx.supply.type : null,
    supply_evidence: ctx.supply ? ctx.supply.evidence : null,
    expected_monthly_sales: ctx.supply ? ctx.supply.expected.value : null,
    expected_sales_basis: ctx.supply ? ctx.supply.expected.basis : null,
    alloc_class: ctx.allocClass || null,
    brand: info.brand || null,
    listing_status: ctx.listing ? ctx.listing.status : null,
    listing_reasons: ctx.listing && ctx.listing.reasons.length ? ctx.listing.reasons.join(" / ") : null,
    listing_checked_at: ctx.listing ? ctx.listing.checkedAt || null : null,
    breakeven_json: d.unknownItems && d.unknownItems.length ? JSON.stringify(breakevenUnknownCosts(d)) : null,
    package_dims_json: info.packageDims ? JSON.stringify(info.packageDims) : null,
  };
  if (existing) {
    // 実地確認で「商品違い・状態・一致不明」と判断して外したものは、巡回で同じ出品が再び見つかっても自動で候補に戻さない（人の判断を上書きしない）
    const human = await get(
      "SELECT reason_code, asin FROM candidate_status_log WHERE target = 'findings' AND target_id = ? AND decided_by = 'field-check' AND reason_code IN (" + FIELD_STICKY.map(() => "?").join(",") + ") ORDER BY id DESC LIMIT 1",
      [existing.id, ...FIELD_STICKY]
    );
    if (human) {
      // 再判定してよいのは、失効理由に関係する情報（ASIN・JAN・商品名＝型番/入数/状態/出品内容の表記）が変わったときだけ。
      //   価格や在庫だけが変わっても同じ商品・同じ出品条件なので戻さない。※商品ページ本文だけの変更は取得していないため検知できない
      const changed = changedForRejudge(existing, it, info, human.reason_code);
      if (!changed.length) {
        await run("UPDATE findings SET supplier_observed_at = ?, amazon_observed_at = ? WHERE id = ?", [cols.supplier_observed_at, cols.amazon_observed_at, existing.id]);
        return { id: existing.id, isNew: false, heldByFieldCheck: human.reason_code };
      }
      await run(
        "INSERT INTO candidate_status_log (target, target_id, asin, old_status, new_status, reason_code, reason_text, decided_by) VALUES ('findings', ?, ?, 'HELD', ?, 'REJUDGE_ALLOWED', ?, 'pipeline')",
        [existing.id, info.asin, cols.display_category, `実地確認で外した後に出品内容が変わったため再判定: ${changed.join(" / ")}`]
      );
    }
    const keys = Object.keys(cols);
    await run(
      `UPDATE findings SET ${keys.map((k) => `${k} = ?`).join(", ")}, found_at = datetime('now'), rediscovered = 1, expired_at = NULL WHERE id = ?`,
      [...keys.map((k) => cols[k]), existing.id]
    );
    return { id: existing.id, isNew: false };
  }
  cols.first_found_at = new Date().toISOString();
  cols.rediscovered = 0;
  const keys = Object.keys(cols);
  const r = await run(`INSERT INTO findings (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, keys.map((k) => cols[k]));
  return { id: r.lastId, isNew: true };
}

// 旧・通知一覧（トップ画面）へは再確認済み利益候補だけを出す。
async function saveNotification(task, it, info, verdict, cols) {
  await run(
    `INSERT OR IGNORE INTO notifications (task_id, supplier_name, product_name, amazon_title, condition, jan, asin, buy_price, amazon_price,
       fees, profit, profit_rate, monthly_sales, source_url, product_url, image_url, match_type, match_status, attribute_conflicts, avg_price_90, price_risk_score, status)
     VALUES (?, ?, ?, ?, '新品', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
    [task.id, task.supplier_name, it.name, info.title || null, it.jan || null, info.asin, it.price, info.conservativeSalePrice, verdict.fees, verdict.profit, verdict.rate,
      it.link, info.productUrl, info.imageUrl || it.image || "", info.matchedBy || null, info.matchStatus || null,
      info.matchConflicts && info.matchConflicts.length ? info.matchConflicts.join(",") : null, info.avg90 ?? null, info.priceRiskScore ?? null]
  );
}

async function saveEconomics(info, it, verdict) {
  const d = verdict.detail || {};
  await linkOffer(it.offerKey, info.asin, "economics", info.matchStatus || null);
  const ship = d.costItems && d.costItems.supplierShipping ? d.costItems.supplierShipping.amount || 0 : 0;
  if (!info.asin || verdict.fees == null || !info.conservativeSalePrice) return;
  await run(
    `INSERT INTO asin_economics (asin, jan, match_status, sale_price, costs_ex_buy, brand, observed_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(asin) DO UPDATE SET jan = COALESCE(excluded.jan, jan), match_status = excluded.match_status, sale_price = excluded.sale_price,
       costs_ex_buy = excluded.costs_ex_buy, brand = COALESCE(excluded.brand, brand), observed_at = excluded.observed_at`,
    [info.asin, it.jan || null, info.matchStatus || null, info.conservativeSalePrice, Math.round(Number(verdict.fees) - ship), info.brand || null]
  );
}

// キュー1件を処理。戻り値: 理由コード（KPI・画面用）
export async function processQueueItem(row, ctx = {}) {
  const it = JSON.parse(row.payload_json || "{}");
  const task = (await get(
    `SELECT t.*, s.name AS supplier_name FROM tasks t LEFT JOIN suppliers s ON s.id = t.supplier_id WHERE t.id = ?`,
    [row.task_id]
  )) || { id: row.task_id, supplier_id: row.supplier_id, supplier_name: row.supplier_name, ship_method: "FBA" };
  // ★2026-09-26: 仕入れ価格を確認した時刻は「取得した時刻（last_seen_at）」。処理した時刻にすると実際より新しく見える。
  if (!it.observedAt && row.last_seen_at) it.observedAt = new Date(Date.parse(String(row.last_seen_at).replace(" ", "T") + "Z")).toISOString();
  if (it.inStock === false) return { code: "SOLD_OUT" };
  // 商品そのものではない出品（修理・延長保証の加入料・工事など）は全経路でKeepaを使う前に外す（2026-09-28）
  // 取扱いに免許・資格が必要な商品は探索対象から外す（名前で確実に分かるものはKeepa前に）
  const lic0 = licenseCheck({ name: it.name });
  if (lic0.level === "EXCLUDE") return { code: "LICENSE_REQUIRED", error: `取扱いに免許・資格が必要: ${lic0.reason}` };
  if (isServiceListing(it)) return { code: "SERVICE_LISTING", error: `商品ではない出品（修理・保証加入料・工事等${it.genreId ? `・カテゴリ${it.genreId}${it.genreName ? " " + it.genreName : ""}` : ""}）` };
  if (it.condition === "used" || (!it.forceNew && !isNewPurchasable(it.name, task.supplier_name))) return { code: "NOT_NEW" };
  // 状態が理由で「再確認済み利益候補」になり得ない商品は、Keepa（名前検索10トークン）を使う前に外す。
  const cond0 = conditionFlags(it.name);
  if (cond0.length) return { code: "CONDITION_SKIP", error: `照合前に除外: ${cond0.map((c) => c.label).join("・")}` };
  // Keepaを使う前に、直近12時間の同じ商品（JAN一致 or 同じ店舗オファーの前回ASIN）の採算で
  //   「未確認費用を0円としても利益基準に届かない価格」なら保留する（行は残し、価格が変われば再照合）。
  //   他店のより安いオファーは各行ごとに判定するので捨てない。
  const econ = ctx.skipEconomics ? null : bestEconomics(await economicsFor(it, row));
  if (econ) {
    const ship = it.shipping && it.shipping.status === "KNOWN" ? Number(it.shipping.amount) || 0 : 0;
    if (Number(it.price) + ship > econ.cap) {
      return {
        code: "HOLD_PRICE_ABOVE_CAP",
        asin: econ.asin,
        matchStatus: econ.match_status,
        error: `照合前に保留: 仕入${it.price}円${ship ? `+送料${ship}円` : ""} > 上限${econ.cap}円（ASIN ${econ.asin}・販売${econ.sale_price}円・費用${econ.costs_ex_buy}円・${econ.observed_at}時点）`,
      };
    }
  }
  if (it.source === "html") {
    try {
      await enrichIdentifiers(it); // 利用条件確認済みの取得元だけ詳細ページを読む
    } catch {}
  }
  let info;
  try {
    info = await lookupProduct(it);
  } catch (e) {
    const msg = String((e && e.message) || e);
    // SP-API 由来は e.code で分ける（メッセージの "429" で Keepa 扱いにしない）
    if (e && e.code === "SPAPI_NOT_CONFIGURED") return { code: "SPAPI_NOT_CONFIGURED", error: msg.slice(0, 200) };
    if (e && e.code === "SPAPI_RATE_LIMITED") return { code: "SPAPI_RATE_LIMITED", error: msg.slice(0, 200) };
    return { code: msg.includes("429") ? "KEEPA_RATE_LIMIT" : msg.includes("APIキー") ? "KEEPA_KEY_MISSING" : "LOOKUP_ERROR", error: msg.slice(0, 200) };
  }
  if (!info) return { code: "NO_MATCH" };
  // ★2026-09-26: 入数が違う（仕入れ1個 ↔ Amazon 10個入り 等）ときは、Amazonの1出品分を揃える個数ぶんの
  //   仕入れ値で計算する（従来は1個の値段で10個入りの売価と比べ、利益を大きく見せていた）。割り切れなければ除外。
  const packMultiplier = (cand) => {
    // まとめ売りの個数がAmazonの題名にあれば、それを優先（中身の枚数と取り違えない）
    const amzSet = extractSetCount(cand.title || "");
    if (amzSet) {
      const supSet = extractSetCount(it.name || "") || 1;
      if (amzSet === supSet) return 1;
      return amzSet % supSet === 0 ? amzSet / supSet : null;
    }
    const amz = amazonPackCount(cand);
    if (!amz) return 1;
    const sup = extractPackCount(it.name || "") || 1;
    if (amz === sup) return 1;
    return amz % sup === 0 ? amz / sup : null;
  };
  // 手数料: まずKeepa推定で判定し、利益条件を満たしそうなものだけSP-API（約1秒/回）で公式見積を取る。
  const evaluate = async (cand, useSpapi = false) => {
    const sp = cand.conservativeSalePrice;
    if (!sp) return null;
    const mult = packMultiplier(cand);
    if (mult == null) return null;
    const cf = useSpapi ? await getConfirmedFees(cand.asin, sp, task.ship_method || "FBA") : null;
    const v = await judge(task, it.price * mult, sp, cand.rankDrops30, { referralRate: cand.keepaReferralRate, fbaFee: cand.keepaFbaFee }, cf, {
      fullCosts: true,
      supplierShipping: it.shipping,
    });
    v.feeSource = cf && cf.confirmed ? "Amazon SP-API 手数料見積" : cand.keepaReferralRate != null ? "Keepa推定" : "設定の予備値";
    v.packMultiplier = mult;
    return v;
  };
  if (!info.conservativeSalePrice) return { code: "NO_SALEPRICE" };
  if (packMultiplier(info) == null) return { code: "EXCLUDED", asin: info.asin, matchStatus: info.matchStatus, error: `入数が一致せず、何個仕入れればAmazonの1出品分になるか決められない（Amazon ${extractSetCount(info.title || "") || amazonPackCount(info)}・仕入れ名の数量 ${extractPackCount(it.name || "") || 1}）` };
  let verdict = await evaluate(info);
  if (verdict && verdict.packMultiplier === 1) await saveEconomics(info, it, verdict);
  let gate = applyGates(it, info, verdict);
  if (gate.category !== GATE_CATEGORY.EXCLUDED) {
    verdict = await evaluate(info, true);
    gate = applyGates(it, info, verdict);
  }
  // 名前検索で1つに絞れない（NAME_AMBIGUOUS）ときは、同程度に一致した全候補で採算を確認する。
  //   ★2026-09-26 修正: 旧実装は「利益が最大の候補」を表示しており、別の高額商品を掴んで利益を過大に見せていた
  //   （例: テントで利益6万円）。→ 全候補で利益条件を満たすときだけ「要確認」で残し、表示する利益は最小の候補にする。
  //   1つでも条件を満たさない候補があれば、どの商品か分からない以上は除外する（誤仕入れ防止）。
  if (info.matchStatus === "NAME_AMBIGUOUS" && Array.isArray(info.alternatives) && info.alternatives.length) {
    const tried = [{ info, verdict, gate }];
    for (const alt of info.alternatives.slice(0, 4)) {
      const altInfo = { ...alt, matchedBy: "name", matchStatus: "NAME_AMBIGUOUS", matchConflicts: [], productUrl: alt.productUrl };
      let v = await evaluate(altInfo);
      if (!v) continue;
      let g = applyGates(it, altInfo, v);
      if (g.category !== GATE_CATEGORY.EXCLUDED) {
        v = await evaluate(altInfo, true);
        g = applyGates(it, altInfo, v);
      }
      tried.push({ info: altInfo, verdict: v, gate: g });
    }
    for (const t of tried) await linkOffer(it.offerKey, t.info.asin, "alternative", "NAME_AMBIGUOUS");
    const allPass = tried.every((t) => t.gate.category !== GATE_CATEGORY.EXCLUDED);
    const worst = [...tried].sort((a, b) => (a.verdict.profit || 0) - (b.verdict.profit || 0))[0];
    info = worst.info;
    verdict = worst.verdict;
    gate = worst.gate;
    if (allPass) {
      gate.category = GATE_CATEGORY.MANUAL_REVIEW;
      gate.isDeal = 0;
      gate.reasons = [...(gate.reasons || []), `商品が1つに絞れない（候補: ${tried.map((t) => t.info.asin).join(", ")}）。利益は最も低い候補で表示。正しいASINを確認してください`];
    } else {
      gate.category = GATE_CATEGORY.EXCLUDED;
      gate.isDeal = 0;
      gate.reasons = [...(gate.reasons || []).filter(Boolean), `商品が1つに絞れず、候補の一部が利益条件を満たさない（候補: ${tried.map((t) => t.info.asin).join(", ")}）`];
    }
  }
  if (verdict && verdict.packMultiplier > 1) {
    gate.reasons = [...(gate.reasons || []), `Amazonは${verdict.packMultiplier}個分の出品のため、仕入れ値を${verdict.packMultiplier}個分（${it.price * verdict.packMultiplier}円）で計算`];
    if (gate.category === GATE_CATEGORY.VERIFIED_PROFIT || gate.category === GATE_CATEGORY.CONDITIONAL) {
      gate.category = GATE_CATEGORY.MANUAL_REVIEW; // まとめ仕入れ・セット組みの可否は人が確認する
      gate.isDeal = 0;
    }
  }
  // 出品可否（2026-09-27〜 照合できた商品はすべて確認し、ブランド単位で学習する。ASINごとに7日キャッシュ）
  const taskBrand = String(keywordFromTaskUrl(task.url, task.name) || "").split(/\s+/)[0] || null;
  const listing0 = await listingFor(info.asin, info.brand || null, { taskBrand, fresh: !!ctx.skipEconomics });
  // 逆引き（出品可能なASINから仕入れ先を探した商品）は、JANか型番で確実に一致し、狙ったASINと同じものだけ候補にする
  if (row.route === "REVERSE" || row.route === "WHOLESALE") {
    const target = row.reverse_asin || it.reverseAsin || null;
    const sure = AUTO_ELIGIBLE.has(info.matchStatus) && (!target || info.asin === target);
    // JANが一致していても中身が違うもの（仕入れ先のJAN付け間違え・互換品）はここでも外す。
    // 入口で止めるだけだと、既に保存済みの候補が再照合されず残り続けるため、照合側にも同じ検査を置く（2026-12-15）
    if (sure && target) {
      const tp = await get("SELECT title, model FROM target_products WHERE asin = ?", [target]);
      const cm = tp ? contentMismatchReason({ name: it.name }, tp) : null;
      if (cm) {
        gate.category = GATE_CATEGORY.EXCLUDED;
        gate.isDeal = 0;
        gate.reasons = [...(gate.reasons || []), cm === "compatiblePart"
          ? `JANは一致するが仕入れ側が互換品・非純正（狙い「${String(tp.title || "").slice(0, 40)}」）`
          : `JANは一致するが商品名の型番が狙いと違う（狙い${tp.model}・仕入れ「${String(it.name || "").slice(0, 40)}」）`];
      }
    }
    if (!sure) {
      gate.category = GATE_CATEGORY.EXCLUDED;
      gate.isDeal = 0;
      gate.reasons = [...(gate.reasons || []), `${row.route === "WHOLESALE" ? "卸データ" : "逆引き"}: 一致が確実でない（${info.matchStatus}・狙い${target || "-"}・照合${info.asin}）`];
    }
  }
  // 卸データ: 仕入れ先のAmazon販売可否・価格の取得時刻・送料と注文条件が確認できるまで「再確認済み」にしない
  // （2026-09-29）販路条件確認待ちなどの不足は、申請候補・条件付きでも理由に必ず表示する。再確認済みからは降格
  if (row.route === "WHOLESALE" && it.wholesale && gate.category !== GATE_CATEGORY.EXCLUDED) {
    const miss = [];
    if (it.wholesale.channelStatus !== "AMAZON_OK" && it.wholesale.amazonSale !== "CONFIRMED") miss.push("販路条件確認待ち（Amazon販売可否の根拠なし・ネット販売可だけでは決めない）");
    for (const b of it.wholesale.blockers || []) if (!miss.includes(b)) miss.push(b);
    if (!it.wholesale.priceObservedAt) miss.push("卸価格の取得時刻が不明");
    if (!it.wholesale.shippingKnown || it.wholesale.deliveryTerms) miss.push("送料・注文条件が未確定");
    if (miss.length) {
      if (gate.category === GATE_CATEGORY.VERIFIED_PROFIT) { gate.category = GATE_CATEGORY.CONDITIONAL; gate.isDeal = 0; }
      gate.reasons = [...(gate.reasons || []), ...miss.filter((x) => !(gate.reasons || []).includes(x))];
    }
  }
  // 隔離から戻した安値オファー: 特価の可能性はあるが価格が不自然なので、再確認済みにはしない（要確認止まり）
  if (it.suspectCheap && (gate.category === GATE_CATEGORY.VERIFIED_PROFIT || gate.category === GATE_CATEGORY.CONDITIONAL)) {
    gate.category = GATE_CATEGORY.MANUAL_REVIEW;
    gate.isDeal = 0;
    gate.reasons = [...(gate.reasons || []), "仕入れ値がAmazon価格に比べて不自然に安い（特価か別商品か、商品内容の確認が必要）"];
  }
  if (gate.category === GATE_CATEGORY.EXCLUDED) return { code: "EXCLUDED", asin: info.asin, matchStatus: info.matchStatus, reasons: gate.reasons, error: `除外理由: ${(gate.reasons || []).join(" / ")}（ASIN ${info.asin}・販売${info.conservativeSalePrice}円・利益${verdict.profit}円）`.slice(0, 300) };
  // 市場で30日間ランキングが一度も動いていない商品は保存しない（販売数ではなく「動きがない」の目安）
  //   SP-API照合のときは rankDrops30 が無いので「ランキングが現在ある」で代用（しきい値は設けない。Keepa指標と同一視しない）
  if (await noMarketActivity(info)) return { code: "NO_MARKET_ACTIVITY", asin: info.asin, matchStatus: info.matchStatus };
  // 出品できるか（2026-09-26）: 再確認済み利益候補は「出品可能」が確認できたものだけ。
  //   許可が必要・制限あり → 要確認へ / 確認できない → 条件付き止まり（出品できる扱いにしない）
  // 再確認済み利益候補にする直前は、出品制限をキャッシュを使わず確認し直す（2026-09-27）
  // 免許・資格（Amazonのカテゴリーとタイトルでも確認）: 確実に該当→除外、曖昧→確認待ち（利益商品にしない）
  const lic = licenseCheck({ name: it.name, amazonTitle: info.title, categoryTree: info.categoryTree });
  if (lic.level === "EXCLUDE") return { code: "LICENSE_REQUIRED", asin: info.asin, matchStatus: info.matchStatus, error: `取扱いに免許・資格が必要: ${lic.reason}` };
  if (lic.level === "AMBIGUOUS" && (gate.category === GATE_CATEGORY.VERIFIED_PROFIT || gate.category === GATE_CATEGORY.CONDITIONAL)) {
    gate.category = GATE_CATEGORY.MANUAL_REVIEW;
    gate.isDeal = 0;
    gate.reasons = [...(gate.reasons || []), `確認待ち: ${lic.reason}`];
  }
  // ★2026-09-28 本人方針: 出品制限は利益が残った後に確認し、候補から落とさない。
  //   出品制限で変える前の判定（利益・一致・価格・費用）を pre_listing_category に残す。
  const preListing = gate.category;
  let listing = listing0;
  if ((gate.category === GATE_CATEGORY.VERIFIED_PROFIT || gate.category === GATE_CATEGORY.CONDITIONAL) && listing0.cached) listing = await listingFor(info.asin, info.brand || null, { taskBrand, fresh: true });
  if (listing.status === "APPROVAL_REQUIRED") {
    // 出品申請が必要 → 申請候補として残す（利益確定・購入推奨ではない）
    if (gate.category === GATE_CATEGORY.VERIFIED_PROFIT || gate.category === GATE_CATEGORY.CONDITIONAL) {
      gate.category = GATE_CATEGORY.APPLY_CANDIDATE;
      gate.isDeal = 0;
    }
    gate.reasons = [...(gate.reasons || []), `出品申請が必要（${listing.reasons.join(" / ") || "許可が必要"}）`];
  } else if (listing.status === "RESTRICTED") {
    // 出品不可（申請も受け付けない）→ 記録は残すが候補にしない
    if (gate.category === GATE_CATEGORY.VERIFIED_PROFIT || gate.category === GATE_CATEGORY.CONDITIONAL) {
      gate.category = GATE_CATEGORY.MANUAL_REVIEW;
      gate.isDeal = 0;
    }
    gate.reasons = [...(gate.reasons || []), `出品不可（${listing.reasons.join(" / ") || "制限あり"}）`];
  } else if (listing.status !== "ALLOWED" && gate.category === GATE_CATEGORY.VERIFIED_PROFIT) {
    gate.category = GATE_CATEGORY.CONDITIONAL;
    gate.isDeal = 0;
    gate.reasons = [...(gate.reasons || []), `出品可否を確認できない（${listing.reasons.join(" / ")}）`];
  }
  const supply = await supplyFor(it, info);
  const saved = await saveFinding(task, it, info, verdict, gate, { ...ctx, listing, supply, preListing });
  if (saved.heldByFieldCheck) return { code: "HELD_BY_FIELD_CHECK", findingId: saved.id, isNew: false, asin: info.asin, matchStatus: info.matchStatus };
  if (gate.category === GATE_CATEGORY.VERIFIED_PROFIT) await saveNotification(task, it, info, verdict);
  if (ctx.onSaved) await ctx.onSaved({ category: gate.category, isNew: saved.isNew, findingId: saved.id });
  return { code: `SAVED_${gate.category}`, findingId: saved.id, isNew: saved.isNew, asin: info.asin, matchStatus: info.matchStatus };
}

// キューを古い順に処理する（予算まで）。2026-09-25: 既定3件ずつ並行（CRAWL_CONCURRENCY で調整）。
//   取り出すときに status を 'processing' に変えて二重処理を防ぐ。途中で止まった 'processing' は
//   30分後に 'pending' へ戻して再開する。
const CONCURRENCY = Math.max(1, Math.min(6, parseInt(process.env.CRAWL_CONCURRENCY || "3", 10) || 3));

// 取り出す順番（2026-09-27〜 本人指定の初期配分）: 10枠のうち
//   6枠 = 出品可能ブランドの特価（SALE_OK） / 2枠 = 出品許可が必要なブランド（APPLY・申請候補表用） / 2枠 = ブランド未確認の新規探索（EXPLORE）
//   各枠の中は 優先度（JAN/型番・採算まで近い）→ 価格の期限が近い順。枠が空なら FALLBACK の順に代わりを取る。
//   配分は settings.alloc_shares（例 "60,20,20"）で変えられる。7日ごとに経路別の成果とKeepa消費で見直す。
let _claimCount = 0;
let _pattern = null;
async function allocPattern() {
  if (_pattern && _pattern.at > Date.now() - 10 * 60 * 1000) return _pattern.list;
  // ★2026-09-28 本人方針「利益が出る商品を見つけることが最優先」: alloc_mode=profit では出品可否で枠を分けず、
  //   逆引き（reverse_share%）以外はすべて利益の見込み（優先度）順。出品不可だけ最後。
  if (((await getSetting("alloc_mode")) || "profit") === "profit") {
    const rv = Math.min(80, Math.max(0, Number(await getSetting("reverse_share")) || 0));
    const n = Math.round(rv / 5);
    const list = [];
    for (let i = 0; i < 20; i++) list.push(Math.floor(((i + 1) * n) / 20) > Math.floor((i * n) / 20) ? "REVERSE" : "ANY"); // 20枠に均等に散らす
    _pattern = { at: Date.now(), list };
    return list;
  }
  const v = String((await getSetting("alloc_shares")) || "60,20,20").split(",").map((x) => Math.max(0, Number(x) || 0));
  const base = v.length === 3 && v.some((x) => x > 0) ? { SALE_OK: v[0], APPLY: v[1], EXPLORE: v[2] } : DEFAULT_SHARES;
  // 逆引き（2026-09-27〜 探索方法の比較）: settings.reverse_share % を逆引きに、残りを従来の配分で分ける
  const rv = Math.min(80, Math.max(0, Number(await getSetting("reverse_share")) || 0));
  const rest = Object.values(base).reduce((a, b) => a + b, 0) || 100;
  const shares = rv ? { REVERSE: rv, ...Object.fromEntries(Object.entries(base).map(([k, x]) => [k, ((100 - rv) * x) / rest])) } : base;
  _pattern = { at: Date.now(), list: slotPattern(shares) };
  return _pattern.list;
}
export async function pickOne(cls, excludeIds) {
  const not = excludeIds.length ? `AND id NOT IN (${excludeIds.join(",")})` : "";
  if (cls === "ANY") {
    // ★await が無いと Promise（常に真）が返り、下の逆引きへの代替が一生動かない（2026-12-14 実測で修正）
    return (await get(
      `SELECT * FROM crawl_queue WHERE status = 'pending' AND COALESCE(route,'') NOT IN ('REVERSE','WHOLESALE') ${not}
         AND last_seen_at > datetime('now', '-${QUEUE_STALE_HOURS - 1} hours')
       ORDER BY (COALESCE(alloc_class,'') = 'BLOCKED') ASC, COALESCE(priority, 0) DESC, last_seen_at ASC, id ASC LIMIT 1`
    )) || (await pickOne("REVERSE", excludeIds));
  }
  for (const c of FALLBACK[cls] || [cls]) {
    const r = await get(
      `SELECT * FROM crawl_queue WHERE status = 'pending' AND COALESCE(alloc_class, 'EXPLORE') = ? ${not}
         AND last_seen_at > datetime('now', '-${QUEUE_STALE_HOURS - 1} hours')
       ORDER BY COALESCE(priority, 0) DESC, last_seen_at ASC, id ASC LIMIT 1`,
      [c]
    );
    if (r) return r;
  }
  return null;
}
async function claimBatch(n) {
  const pattern = await allocPattern();
  const rows = [];
  // 卸データ経路（件数が少なく、仕入れ値の上限以下に絞り済み）は先に処理する
  const ws = await all(`SELECT * FROM crawl_queue WHERE status = 'pending' AND route = 'WHOLESALE' ORDER BY enqueued_at LIMIT ?`, [n]);
  for (const r of ws) { r._slot = "WHOLESALE"; rows.push(r); }
  for (let i = rows.length; i < n; i++) {
    const slot = pattern[_claimCount++ % pattern.length];
    const r = await pickOne(slot, rows.map((x) => x.id));
    if (!r) break;
    r._slot = slot;
    rows.push(r);
  }
  const claimed = [];
  for (const r of rows) {
    // alloc_slot = どの枠として取り出したか。実際のクラス(alloc_class)と違えば「穴埋め」として別に数える
    const u = await run("UPDATE crawl_queue SET status = 'processing', attempts = attempts + 1, processed_at = datetime('now'), alloc_slot = ? WHERE id = ? AND status = 'pending'", [r._slot || null, r.id]);
    if (u.changes > 0) claimed.push(r);
  }
  return claimed;
}

// 照合し直した結果、条件を満たさなくなったオファーの「以前の候補」を失効させる（履歴つき・行は消さない）。
async function expirePreviousFinding(row, res) {
  if (!row.offer_key || String(res.code || "").startsWith("SAVED_")) return;
  if (["KEEPA_RATE_LIMIT", "LOOKUP_ERROR", "PROCESS_ERROR", "KEEPA_KEY_MISSING", "SPAPI_NOT_CONFIGURED", "SPAPI_RATE_LIMITED"].includes(res.code)) return; // 一時的な失敗では失効させない
  const f = await get("SELECT id, asin, display_category FROM findings WHERE offer_key = ? AND expired_at IS NULL", [row.offer_key]);
  if (!f) return;
  const code = res.code === "SOLD_OUT" ? "SOLD_OUT" : res.code === "NO_MATCH" ? "MISMATCH" : res.code === "EXCLUDED" ? "MARGIN_FAIL" : res.code;
  const text = `照合し直しで条件を満たさない（${res.code}${res.error ? ": " + String(res.error).slice(0, 160) : ""}）`;
  await run("UPDATE findings SET display_category = 'EXPIRED', is_deal = 0, status_reason_code = ?, gate_reasons = ?, expired_at = datetime('now') WHERE id = ?", [code, text, f.id]);
  await run(
    `INSERT INTO candidate_status_log (target, target_id, asin, old_status, new_status, reason_code, reason_text, decided_by) VALUES ('findings', ?, ?, ?, 'EXPIRED', ?, ?, 'pipeline')`,
    [f.id, f.asin, f.display_category, code, text]
  );
  await run("UPDATE notifications SET status='invalid', hidden=2, invalid_reason=?, invalidated_at=datetime('now') WHERE asin = ? AND COALESCE(status,'active')='active'", [`${code}: ${text}`, f.asin]);
}

async function finishItem(row, res) {
  if (res.asin) await linkOffer(row.offer_key, res.asin, "matched", res.matchStatus || null);
  await expirePreviousFinding(row, res);
  if (res.code === "SPAPI_NOT_CONFIGURED") {
    // 鍵が無いのは商品のせいではない。失敗にも試行回数にも数えず、元の順番のまま待機に戻す（滞留を failed に落とさない）
    await run("UPDATE crawl_queue SET status = 'pending', attempts = ?, last_error = ? WHERE id = ?", [row.attempts || 0, res.error || res.code, row.id]);
    return;
  }
  const transient = res.code === "KEEPA_RATE_LIMIT" || res.code === "SPAPI_RATE_LIMITED" || res.code === "LOOKUP_ERROR" || res.code === "PROCESS_ERROR";
  if (transient && row.attempts + 1 < 3) {
    // 一時的な失敗は後ろへ回して再試行（最大3回）
    await run("UPDATE crawl_queue SET status = 'pending', enqueued_at = datetime('now'), last_error = ?, keepa_tokens = COALESCE(keepa_tokens, 0) + ?, process_ms = COALESCE(process_ms, 0) + ? WHERE id = ?", [res.error || res.code, res.keepaTokens || 0, res.processMs || 0, row.id]);
    return;
  }
  await run(
    `UPDATE crawl_queue SET status = ?, result = ?, last_error = ?, processed_at = datetime('now'), next_check_at = datetime('now', ?),
       keepa_tokens = COALESCE(keepa_tokens, 0) + ?, process_ms = COALESCE(process_ms, 0) + ?, last_asin = COALESCE(?, last_asin), last_match_status = COALESCE(?, last_match_status) WHERE id = ?`,
    [transient ? "failed" : "done", res.code, res.error || null, `+${RECHECK_HOURS} hours`, res.keepaTokens || 0, res.processMs || 0, res.asin || null, res.matchStatus || null, row.id]
  );
}

export async function processQueue(budget, ctx = {}) {
  const counts = {};
  let processed = 0;
  // 前回の中断で 'processing' のまま残った行を戻す（チェックポイントからの再開）
  await run("UPDATE crawl_queue SET status = 'pending' WHERE status = 'processing' AND julianday('now') - julianday(processed_at) > ?", [30 / 1440]);
  for (;;) {
    const stop = await budgetStop(budget, { checkTokens: true });
    if (stop) break;
    const room = budget.maxItems > 0 ? Math.max(1, budget.maxItems - budget.items) : CONCURRENCY;
    const batch = await claimBatch(Math.min(CONCURRENCY, room));
    if (!batch.length) {
      budget.stopReason = "QUEUE_EMPTY";
      break;
    }
    const results = await Promise.all(
      batch.map(async (row) => {
        let res;
        const scope = { tokens: 0 };
        const t0 = Date.now();
        try {
          res = await keepaItemScope.run(scope, () => processQueueItem(row, { ...ctx, route: row.route || null, allocClass: row.alloc_class || null }));
        } catch (e) {
          res = { code: "PROCESS_ERROR", error: String((e && e.message) || e).slice(0, 200) };
        }
        res.keepaTokens = scope.tokens;
        res.processMs = Date.now() - t0;
        await finishItem(row, res);
        return res;
      })
    );
    for (const res of results) {
      counts[res.code] = (counts[res.code] || 0) + 1;
      processed++;
      budget.items++;
    }
    if (results.some((r) => r.code === "KEEPA_KEY_MISSING")) {
      budget.stopReason = "KEEPA_KEY_MISSING";
      break;
    }
    if (results.some((r) => r.code === "SPAPI_NOT_CONFIGURED")) {
      budget.stopReason = "SPAPI_NOT_CONFIGURED";
      break;
    }
    if (results.some((r) => r.code === "KEEPA_RATE_LIMIT" || r.code === "SPAPI_RATE_LIMITED")) await sleep(15000);
    // 使用量・残量は5分ごとに書き出す（巡回の途中でも日次の数字に反映される）
    if (Date.now() - (budget.lastFlushAt || budget.startedAt) > 5 * 60 * 1000) {
      budget.lastFlushAt = Date.now();
      try {
        await flushKeepaUsage();
      } catch {}
    }
    if (ctx.onProgress) await ctx.onProgress({ processed, counts });
  }
  try {
    await flushKeepaUsage();
  } catch {}
  return { processed, counts, stopReason: budget.stopReason };
}

export async function queueStats() {
  const r = await get(
    `SELECT SUM(status='pending') AS pending, MIN(CASE WHEN status='pending' THEN enqueued_at END) AS oldest,
            SUM(status='done') AS done, SUM(status='failed') AS failed FROM crawl_queue`
  );
  const oldestMin = r && r.oldest ? Math.round((Date.now() - Date.parse(String(r.oldest).replace(" ", "T") + "Z")) / 60000) : null;
  return { pending: Number(r?.pending || 0), done: Number(r?.done || 0), failed: Number(r?.failed || 0), oldestWaitMin: oldestMin };
}

// ─────────────────────────────────────────────────────────────
// 全体の実行（定期巡回・検索ボタン共通）
//   fetchShare: 予算のうち取得に使ってよい割合（残りをキュー処理へ）
// ─────────────────────────────────────────────────────────────
// 情報期限切れ：仕入れ先の確認から FRESH_HOURS を過ぎた候補は、再確認されるまで一覧から外す。
export async function expireStale() {
  const rows = await all(
    `SELECT id, asin, display_category, supplier_observed_at FROM findings
     WHERE display_category IN ('VERIFIED_PROFIT','CONDITIONAL','MANUAL_REVIEW','APPLY_CANDIDATE') AND expired_at IS NULL
       AND (supplier_observed_at IS NULL OR julianday('now') - julianday(supplier_observed_at) > ?)`,
    [FRESH_HOURS / 24]
  );
  for (const r of rows) {
    await run(
      "UPDATE findings SET display_category='EXPIRED', is_deal=0, status_reason_code='STALE', expired_at=datetime('now') WHERE id=?",
      [r.id]
    );
    await run(
      `INSERT INTO candidate_status_log (target, target_id, asin, old_status, new_status, reason_code, reason_text, decided_by)
       VALUES ('findings', ?, ?, ?, 'EXPIRED', 'STALE', ?, 'pipeline')`,
      [r.id, r.asin, r.display_category, `仕入れ先の確認から${FRESH_HOURS}時間以上経過（${r.supplier_observed_at || "確認時刻なし"}）`]
    );
    await run(
      "UPDATE notifications SET status='invalid', hidden=2, invalid_reason='STALE: 情報期限切れ', invalidated_at=datetime('now') WHERE asin = ? AND COALESCE(status,'active')='active'",
      [r.asin]
    );
  }
  return rows.length;
}

// 取得しすぎの防止（2026-09-26）: 未処理が処理能力を大きく超えているときは新しい取得を控える。
//   Keepaの上限（名前検索なら約2,900件/日、JANなら最大約28,800件/日）に対し、1巡回で5,000件以上取得して
//   2万件以上たまり、古い価格のまま待つ商品が増えていた。
const QUEUE_HIGH_WATER = Math.max(500, parseInt(process.env.QUEUE_HIGH_WATER || "3000", 10) || 3000);
// 取得の上限を処理能力に合わせる（2026-09-26）: 直近24時間の処理件数の半日分（最低500・最大 QUEUE_HIGH_WATER）。
//   鮮度24時間の間に処理しきれない量を取らない。
export async function queueCap() {
  const r = await get("SELECT COUNT(*) AS c FROM crawl_queue WHERE status IN ('done','failed') AND processed_at > datetime('now','-24 hours')");
  const perDay = Number(r?.c || 0);
  return { perDay, cap: Math.min(QUEUE_HIGH_WATER, Math.max(500, Math.round(perDay / 2))) };
}
// ★2026-09-26: 48→24時間。候補の表示鮮度（FRESH_HOURS=24）を過ぎた価格で照合しても、保存した瞬間に失効するだけでKeepaが無駄になる。
const QUEUE_STALE_HOURS = Math.max(6, parseInt(process.env.QUEUE_STALE_HOURS || String(FRESH_HOURS), 10) || FRESH_HOURS);

// 取得から QUEUE_STALE_HOURS 以上たっても未処理の商品は「古い」として処理対象から外す（行は残す）。
//   次にその商品が取得されたときに新しい価格で pending に戻る。
export async function markStaleQueue() {
  const r = await run(
    "UPDATE crawl_queue SET status = 'stale', result = 'STALE_PRICE', processed_at = datetime('now') WHERE status = 'pending' AND julianday('now') - julianday(last_seen_at) > ?",
    [QUEUE_STALE_HOURS / 24]
  );
  return r.changes || 0;
}

const LOW_YIELD_MIN = Math.max(50, parseInt(process.env.LOW_YIELD_MIN || "200", 10) || 200);
const LOW_YIELD_ROUTE_MIN = Math.max(200, parseInt(process.env.LOW_YIELD_ROUTE_MIN || "500", 10) || 500);
export async function routeYields() {
  const rows = await all(
    `SELECT COALESCE(route,'UNKNOWN') AS route, COUNT(*) AS processed, SUM(result LIKE 'SAVED_%') AS useful
     FROM crawl_queue WHERE processed_at IS NOT NULL AND julianday('now') - julianday(processed_at) <= 7 AND result IS NOT NULL GROUP BY 1`
  );
  return Object.fromEntries(rows.map((r) => [r.route, { processed: Number(r.processed || 0), useful: Number(r.useful || 0) }]));
}
// 検索語（タスク）ごとの直近7日の歩留まり。useful = 保存した候補（要確認・条件付き・再確認済み）
export async function taskYields() {
  const rows = await all(
    `SELECT task_id, COUNT(*) AS processed, SUM(result LIKE 'SAVED_%') AS useful, SUM(result = 'SAVED_VERIFIED_PROFIT') AS verified,
            SUM(COALESCE(keepa_tokens, 0)) AS tokens
     FROM crawl_queue WHERE processed_at IS NOT NULL AND julianday('now') - julianday(processed_at) <= 7 AND result IS NOT NULL
     GROUP BY task_id`
  );
  const out = {};
  for (const r of rows) {
    const processed = Number(r.processed || 0);
    const useful = Number(r.useful || 0);
    out[r.task_id] = { processed, useful, verified: Number(r.verified || 0), tokens: Number(r.tokens || 0), rate: processed ? useful / processed : null };
  }
  return out;
}

// 有望 = 出品可能をASINで確認済み / 直近の採算で仕入れ値が上限以下（優先度に+30） / 特価経路でJANあり
const REVERSE_PER_RUN = Math.max(0, parseInt(process.env.REVERSE_PER_RUN || "60", 10) || 60);
const REFRESH_PER_RUN = Math.max(0, parseInt(process.env.REFRESH_PER_RUN || "60", 10) || 60);
export async function refreshPromising(limit = REFRESH_PER_RUN) {
  if (!limit) return { tried: 0 };
  const { refetchOffer } = await import("./reverify.mjs");
  const rows = await all(
    `SELECT * FROM crawl_queue
     WHERE (status = 'stale' OR (status = 'pending' AND last_seen_at <= datetime('now', '-${QUEUE_STALE_HOURS - 2} hours')))
       AND last_seen_at > datetime('now', '-7 days')
       AND (refreshed_at IS NULL OR refreshed_at < datetime('now', '-24 hours'))
       AND (alloc_class IN ('SALE_OK','OK_NORMAL') OR COALESCE(priority,0) >= 70 OR (route = 'SALE' AND COALESCE(json_extract(payload_json,'$.jan'),'') <> ''))
     ORDER BY (alloc_class IN ('SALE_OK','OK_NORMAL')) DESC, COALESCE(priority,0) DESC, last_seen_at DESC LIMIT ?`,
    [limit]
  );
  const out = { tried: rows.length, requeued: 0, soldOut: 0, failed: 0 };
  for (const q of rows) {
    let it = {};
    try { it = JSON.parse(q.payload_json || "{}"); } catch {}
    let re;
    try {
      re = await refetchOffer(q, it);
    } catch (e) {
      re = { item: null, reason: String(e.message || e) };
    }
    if (re.item && re.item.inStock !== false) {
      const fresh = { ...it, ...re.item };
      delete fresh.observedAt;
      await run(
        `UPDATE crawl_queue SET payload_json = ?, price = ?, status = 'pending', attempts = 0, enqueued_at = datetime('now'), last_seen_at = datetime('now'), refreshed_at = datetime('now'), result = NULL WHERE id = ?`,
        [JSON.stringify(fresh), fresh.price, q.id]
      );
      out.requeued++;
    } else {
      await run(`UPDATE crawl_queue SET status = 'stale', refreshed_at = datetime('now'), result = ?, last_error = ? WHERE id = ?`,
        [re.soldOut || (re.item && re.item.inStock === false) ? "REFRESH_SOLD_OUT" : "REFRESH_FAILED", (re.reason || "").slice(0, 200), q.id]);
      if (re.soldOut || (re.item && re.item.inStock === false)) out.soldOut++; else out.failed++;
    }
    await sleep(1100); // 公式APIは1回/秒
  }
  return out;
}

export async function runPipeline({ budget, fetchShare = 0.4, fetchOnlyOlderThanMin = 0, onProgress = null, runId = null } = {}) {
  const expired = await expireStale();
  let reclass = null;
  try {
    reclass = await reclassifyPending(); // ブランドの学習結果を未処理の配分クラスへ反映
  } catch {}
  const staled = await markStaleQueue();
  let pendingNow = (await queueStats()).pending;
  const { cap: queueCapNow, perDay: processedPerDay } = await queueCap();
  let backpressure = pendingNow >= queueCapNow;
  // 1日の新規投入の上限（2026-09-27 本人指定: まず1日2,000〜2,500件）。1日8回の巡回に均等に割り振り、鮮度を保つ。
  const dailyCap = Math.max(200, Number(await getSetting("daily_inflow_cap")) || 2500);
  const inflowTodayRow = await get("SELECT COUNT(*) AS c FROM crawl_queue WHERE date(enqueued_at, '+9 hours') = date('now', '+9 hours')");
  let inflowToday = Number(inflowTodayRow?.c || 0);
  // さらに実測の処理速度で下げる: 直近3時間の処理件数/時 × 20時間 − まだ有効な未処理 ＝ 鮮度24時間の間に処理できる余地
  const rateRow = await get("SELECT COUNT(*) AS c FROM crawl_queue WHERE status IN ('done','failed') AND processed_at > datetime('now','-3 hours')");
  const ratePerHour = Number(rateRow?.c || 0) / 3;
  const validRow = await get(`SELECT COUNT(*) AS c FROM crawl_queue WHERE status = 'pending' AND last_seen_at > datetime('now', '-${QUEUE_STALE_HOURS} hours')`);
  const validPending = Number(validRow?.c || 0);
  const headroom = Math.max(0, Math.round(ratePerHour * 20) - validPending);
  const runInflowCap = Math.max(0, Math.min(dailyCap - inflowToday, Math.ceil(dailyCap / 8), headroom));
  let runInflow = 0;
  if (runInflowCap <= 0) backpressure = true;
  const allTasks = await listCrawlTasks();
  // 取得方法が無い取得元（公式APIの認証待ち・規約未確認）は、タスクごとに問い合わせず1行にまとめて記録する。
  const blocked = {};
  const tasks = [];
  for (const t of allTasks) {
    const a = resolveAccess(t.supplier_id);
    if (a.method) tasks.push(t);
    else (blocked[t.supplier_id] ||= { access: a, n: 0 }).n++;
  }
  for (const [sid, b] of Object.entries(blocked)) {
    await run(
      "INSERT INTO source_fetch_log (task_id, supplier_id, method, outcome, reason, items, new_items, task_count) VALUES (NULL, ?, 'none', ?, ?, 0, 0, ?)",
      [Number(sid), b.access.status, b.access.reason, b.n]
    );
    await run("UPDATE tasks SET last_fetch_outcome = ? WHERE supplier_id = ? AND enabled = 1", [b.access.status, Number(sid)]);
  }
  const fetchDeadline = budget.startedAt + Math.max(60000, Math.floor(budget.maxMs * fetchShare));
  const fetchSummary = { tasks: allTasks.length, fetched: 0, ok: 0, empty: 0, failed: 0, waiting: 0, newItems: 0, byOutcome: {} };
  for (const b of Object.values(blocked)) {
    fetchSummary.waiting += b.n;
    fetchSummary.byOutcome[b.access.status] = (fetchSummary.byOutcome[b.access.status] || 0) + b.n;
  }
  // 歩留まりで取得を調整（2026-09-26）: 直近7日で照合が LOW_YIELD_MIN 件以上あっても保存候補が0件の検索語は、
  //   24時間に1回・1ページ目だけ取得する（削除はしない。見送った件数と理由は source_fetch_log に1行で残す）。
  //   歩留まりの高い検索語から先に取得する。
  //   経路（SALE/OUTLET/NORMAL）全体で LOW_YIELD_ROUTE_MIN 件以上照合して保存候補0件なら、その経路の検索語も同じ扱い
  //   （2026-09-26 実測: アウトレット経路は997件照合で0件・63%が状態理由で照合前除外）。
  const yields = await taskYields();
  const routeY = await routeYields();
  tasks.sort((a, b) => (yields[b.id]?.rate ?? 0.5) - (yields[a.id]?.rate ?? 0.5));
  const lowYieldSkipped = [];
  for (const t of tasks) {
    const y = yields[t.id];
    t._route = t._route || routeOf(`${keywordFromTaskUrl(t.url, t.name) || ""} ${t.name || ""}`);
    const ry = routeY[t._route];
    t._lowYield = !!((y && y.processed >= LOW_YIELD_MIN && y.useful === 0) || (ry && ry.processed >= LOW_YIELD_ROUTE_MIN && ry.useful === 0));
  }
  for (const t of tasks) {
    if (t._lowYield && t.last_run && Date.now() - Date.parse(String(t.last_run).replace(" ", "T") + "Z") < 24 * 3600 * 1000) {
      lowYieldSkipped.push(t.id);
      continue;
    }
    if (backpressure) {
      fetchSummary.skippedForBackpressure = tasks.length - fetchSummary.fetched;
      fetchSummary.queueCap = queueCapNow;
      fetchSummary.dailyInflowCap = dailyCap;
      fetchSummary.ratePerHour = Math.round(ratePerHour);
      fetchSummary.validPending = validPending;
      fetchSummary.runInflowCap = runInflowCap;
      fetchSummary.inflowToday = inflowToday + runInflow;
      fetchSummary.processedPerDay = processedPerDay;
      break;
    }
    if (Date.now() >= fetchDeadline) break;
    if (budget.isCanceled && (await budget.isCanceled())) break;
    if (fetchOnlyOlderThanMin > 0 && t.last_run && Date.now() - Date.parse(String(t.last_run).replace(" ", "T") + "Z") < fetchOnlyOlderThanMin * 60000) continue;
    const r = await fetchTask(t);
    fetchSummary.fetched++;
    fetchSummary.byOutcome[r.outcome] = (fetchSummary.byOutcome[r.outcome] || 0) + 1;
    if (r.outcome === "OK") fetchSummary.ok++;
    else if (r.outcome === "EMPTY_RESULT") fetchSummary.empty++;
    else if (["WAITING_CREDENTIALS", "TERMS_UNVERIFIED", "PROHIBITED"].includes(r.outcome)) fetchSummary.waiting++;
    else fetchSummary.failed++;
    fetchSummary.newItems += r.newItems || 0;
    pendingNow += r.newItems || 0;
    runInflow += r.newItems || 0;
    if (pendingNow >= queueCapNow || runInflow >= runInflowCap) backpressure = true; // 取得の途中でも上限に達したら止める
    if (onProgress) await onProgress({ phase: "fetch", done: fetchSummary.fetched, total: tasks.length, fetchSummary });
  }
  if (lowYieldSkipped.length) {
    fetchSummary.lowYieldSkipped = lowYieldSkipped.length;
    await run(
      "INSERT INTO source_fetch_log (task_id, supplier_id, method, outcome, reason, items, new_items, task_count) VALUES (NULL, NULL, 'none', 'LOW_YIELD_SKIP', ?, 0, 0, ?)",
      [`直近7日で照合${LOW_YIELD_MIN}件以上（経路全体なら${LOW_YIELD_ROUTE_MIN}件以上）・保存候補0件の検索語は24時間に1回だけ取得（タスク ${lowYieldSkipped.slice(0, 60).join(",")}${lowYieldSkipped.length > 60 ? "…" : ""}）`, lowYieldSkipped.length]
    );
  }
  // 逆引き探索（出品可能なASIN → 仕入れ先をJAN/型番で検索 → 上限以下だけキューへ）。取得上限とは別に1回60件まで
  try {
    const rs = await import("./reverse-search.mjs");
    fetchSummary.reverseTargets = await rs.buildTargets();
    fetchSummary.reverse = await rs.runReverseSearch({ limit: REVERSE_PER_RUN, enqueue });
    fetchSummary.reverse.quarantineReview = await rs.reviewQuarantine({ enqueue });
    await run("INSERT INTO source_fetch_log (task_id, supplier_id, method, outcome, reason, items, new_items) VALUES (NULL, NULL, 'reverse', 'REVERSE_SEARCH', ?, ?, ?)",
      [JSON.stringify(fetchSummary.reverse), fetchSummary.reverse.offers || 0, fetchSummary.reverse.enqueued || 0]);
  } catch (e) {
    fetchSummary.reverse = { error: String(e.message || e).slice(0, 160) };
  }
  // 有望な商品だけ、期限切れ（または期限間近）でも仕入れ価格と在庫を取り直してキューに戻す（Keepaは使わない）
  try {
    fetchSummary.refresh = await refreshPromising(REFRESH_PER_RUN);
  } catch (e) {
    fetchSummary.refresh = { error: String(e.message || e).slice(0, 120) };
  }
  const proc = await processQueue(budget, {
    runId,
    onProgress: onProgress ? (p) => onProgress({ phase: "process", ...p, fetchSummary }) : null,
    onSaved: async (s) => {
      if (runId && (s.category === GATE_CATEGORY.VERIFIED_PROFIT || s.category === GATE_CATEGORY.CONDITIONAL)) {
        await run("UPDATE search_runs SET first_result_at = COALESCE(first_result_at, datetime('now')) WHERE id = ?", [runId]);
      }
    },
  });
  const q = await queueStats();
  return { fetchSummary, process: proc, queue: q, stopReason: proc.stopReason, expiredStale: expired, reclass };
}
