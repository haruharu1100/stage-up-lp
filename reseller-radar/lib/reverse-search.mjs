// =====================================================================
// 逆引き探索（2026-09-27）: 「このアカウントで出品可能と確認したASIN」→ JAN/型番で仕入れ先の価格・在庫を検索
//   ・対象: asin_listing で ALLOWED（ASIN・この出品者・日本・新品で制限なし、7日以内に確認）
//   ・仕入れ値の上限: Amazon採用価格と手数料・既定の利益基準から「この金額以下なら検討できる仕入れ値」を計算
//     （未確認費用〈仕入送料・納品送料・梱包・返品引当〉は0円とした上限＝実費ではない）
//   ・上限以下のオファーだけキューに入れる（route=REVERSE）。照合では JAN/型番で確実に一致し狙ったASINと同じものだけ候補
//   ・JAN・型番・入数・状態が一致しない商品は入れない（状態の注意語つきは入口で除外、入数は照合で確認）
// =====================================================================
import { get, all, run } from "./db.js";
import { searchRakuten, searchYahoo } from "./sources/official-api.mjs";
import { conditionFlags } from "./condition.mjs";
import { extractModelCandidates } from "./match.mjs";

const HOST = "https://sellingpartnerapi-fe.amazon.com";
const MP = "A1VC38T7YXB528";
const normJan = (j) => String(j || "").replace(/\D/g, "").replace(/^0+/, "");
const normModel = (m) => String(m || "").toLowerCase().replace(/[^a-z0-9]/g, "");

export { maxBuyPrice } from "./breakeven.mjs";
import { maxBuyPrice } from "./breakeven.mjs";

async function spToken() {
  const r = await fetch("https://api.amazon.com/auth/o2/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: (process.env.SP_REFRESH_TOKEN || "").trim(), client_id: (process.env.SP_CLIENT_ID || "").trim(), client_secret: (process.env.SP_CLIENT_SECRET || "").trim() }) });
  if (!r.ok) return null;
  return (await r.json()).access_token;
}
async function catalogInfo(token, asin) {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`${HOST}/catalog/2022-04-01/items/${asin}?marketplaceIds=${MP}&includedData=summaries,identifiers`, { headers: { "x-amz-access-token": token } });
    if (r.status === 429) { await new Promise((s) => setTimeout(s, 2000)); continue; }
    if (r.status !== 200) return null;
    const j = await r.json();
    const ids = (j?.identifiers?.[0]?.identifiers || []);
    const jan = (ids.find((x) => x.identifierType === "JAN") || ids.find((x) => x.identifierType === "EAN") || {}).identifier || null;
    const s = j?.summaries?.[0] || {};
    return { jan, model: s.modelNumber || s.partNumber || null, brand: s.brand || null, title: s.itemName || null };
  }
  return null;
}

// 対象の商品表を作る／更新する（出品可能なASIN。採算が分かっているものだけ上限を計算）
export async function buildTargets() {
  // ★2026-09-28 本人方針: 出品申請が必要なASINも調べる（research_only=1）。出品不可（RESTRICTED）は対象外
  const allowed = await all(`SELECT asin, checked_at, status FROM asin_listing WHERE status IN ('ALLOWED','APPROVAL_REQUIRED') AND julianday('now') - julianday(checked_at) <= 7`);
  const token = await spToken();
  let added = 0, noEcon = 0;
  for (const a of allowed) {
    const ex = await get("SELECT * FROM target_products WHERE asin = ?", [a.asin]);
    const e = await get("SELECT sale_price, costs_ex_buy, jan FROM asin_economics WHERE asin = ?", [a.asin]);
    let info = ex && (ex.jan || ex.model) ? { jan: ex.jan, model: ex.model, brand: ex.brand, title: ex.title } : null;
    if (!info && token) {
      info = await catalogInfo(token, a.asin);
      await new Promise((s) => setTimeout(s, 600));
    }
    if (!e) noEcon++;
    const maxBuy = e ? maxBuyPrice(e.sale_price, e.costs_ex_buy) : null;
    await run(
      `INSERT INTO target_products (asin, jan, model, brand, title, sale_price, costs_ex_buy, max_buy, listing_status, listing_checked_at, updated_at, research_only)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?)
       ON CONFLICT(asin) DO UPDATE SET jan = COALESCE(excluded.jan, jan), model = COALESCE(excluded.model, model), brand = COALESCE(excluded.brand, brand),
         title = COALESCE(excluded.title, title), sale_price = excluded.sale_price, costs_ex_buy = excluded.costs_ex_buy, max_buy = excluded.max_buy,
         listing_status = excluded.listing_status, listing_checked_at = excluded.listing_checked_at, research_only = excluded.research_only, updated_at = excluded.updated_at`,
      [a.asin, info?.jan || e?.jan || null, info?.model || null, info?.brand || null, info?.title || null, e?.sale_price ?? null, e?.costs_ex_buy ?? null, maxBuy, a.status, a.checked_at, a.status === "APPROVAL_REQUIRED" ? 1 : 0]
    );
    if (!ex) added++;
  }
  // 出品可能でなくなった対象は外す（行は残し listing_status を更新）
  await run(`UPDATE target_products SET listing_status = 'NOT_TARGET_NOW' WHERE asin NOT IN (SELECT asin FROM asin_listing WHERE status IN ('ALLOWED','APPROVAL_REQUIRED') AND julianday('now') - julianday(checked_at) <= 7)`);
  return { targets: allowed.length, added, noEcon };
}

async function reverseTask(supplierId) {
  const name = supplierId === 3 ? "逆引き（楽天・出品可能ASINから）" : "逆引き（Yahoo!・出品可能ASINから）";
  let t = await get("SELECT t.*, s.name AS supplier_name FROM tasks t LEFT JOIN suppliers s ON s.id = t.supplier_id WHERE t.name = ?", [name]);
  if (!t) {
    await run("INSERT INTO tasks (name, supplier_id, url, enabled) VALUES (?, ?, ?, 0)", [name, supplierId, `reverse://${supplierId}`]);
    t = await get("SELECT t.*, s.name AS supplier_name FROM tasks t LEFT JOIN suppliers s ON s.id = t.supplier_id WHERE t.name = ?", [name]);
  }
  t._route = "REVERSE";
  return t;
}

import { SERVICE_LISTING_RE, isServiceListing } from "./service-listing.mjs";
export { SERVICE_LISTING_RE };
import { extractPackCount } from "./match.mjs";
// 仕入れ値が Amazon 価格に比べて不自然に安い（付属品・サービス・別商品の疑い）
export const MIN_BUY_RATIO = 0.2;
// 対象（Amazon側）が並行輸入品・バルク品など、国内の新品と状態が違うもの
export const TARGET_NOT_DOMESTIC_RE = /並行輸入|バルク|bulk|oem|海外版|輸入版/i;

// 仕入れ先の商品が対象と同じか（入口のふるい）: JANが両方あれば一致必須。JANが無ければ型番が商品名に含まれること
export function offerMatchesTarget(item, target) {
  const tj = normJan(target.jan), ij = normJan(item.jan);
  if (tj && ij) return tj === ij;
  const tm = normModel(target.model);
  if (tm && tm.length >= 5) return extractModelCandidates(item.name || "", null).some((c) => c.value === tm) || normModel(item.name).includes(tm);
  return false;
}

// JANが一致していても中身が違うことがある（2026-12-15 実測で2件確認）:
//   ・仕入れ先がJANを付け間違える: whatnot の「ワイドロールペーパーホルダー 86100007」に
//     クーラーM(86100006)のJAN 4981325614645 が付いていた（同じ店がクーラー本体は4,901円で別に出品）
//   ・互換品に正規品のJANが付く: 「ブラーバ 互換品 バッテリー」に正規品 4449273 と同じJANが付いていた
//   どちらも仕入れ値がAmazon価格の2割を少し超えていて安値隔離（MIN_BUY_RATIO）をすり抜けた。
//   JAN一致だけを信用せず、商品名の型番と「互換品」の表記で中身の食い違いを見る。
export const COMPATIBLE_PART_RE = /互換品|非純正|汎用品|互換バッテリー|互換(?=[^。]{0,20}(交換用|代替|リプレイス))/;
// 「互換品ではありません」「汎用品ではなく専用設計」のような打ち消しは互換品と見なさない（純正品を落とさないため）
const NEGATED_RE = /^(?:では|じゃ)(?:あり)?(?:ませ|な)/;
export function saysCompatiblePart(text) {
  const s = String(text || "");
  const re = new RegExp(COMPATIBLE_PART_RE.source, "g");
  let m;
  while ((m = re.exec(s))) {
    if (!NEGATED_RE.test(s.slice(m.index + m[0].length))) return true;
  }
  return false;
}
const digitTokens = (s) => String(s || "").match(/\d{6,}/g) || [];
// 同じ桁数で1文字だけ違う（86100007 と 86100006）＝型番の取り違えの形
const nearMiss = (a, b) => {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && ++d > 1) return false;
  return d === 1;
};
export function contentMismatchReason(item, target) {
  const name = String(item?.name || "");
  if (!name) return null;
  if (saysCompatiblePart(name) && !saysCompatiblePart(String(target?.title || ""))) return "compatiblePart";
  const tm = String(target?.model || "").replace(/\D/g, "");
  if (tm.length >= 6) {
    const toks = digitTokens(name);
    if (toks.length && !toks.includes(tm) && toks.some((x) => nearMiss(x, tm))) return "modelMismatch";
  }
  return null;
}

// 対象を古い順に検索し、上限以下のオファーをキューへ。戻り値は件数の内訳
// 入口で外す理由（重複しない順に1つだけ付ける）。matched＝JAN/型番の入口一致を通り、かつ中身の食い違いが無かった件数で、
// 以降の理由別（service 以下）の合計と一致する。mismatch・compatiblePart・modelMismatch は matched に数えない。
export function entranceReason(it, t) {
  if (!offerMatchesTarget(it, t)) return "mismatch";
  // JANが一致していても商品名が別物を指しているものは入れない（下の mismatch と同じ扱い）
  const cm = contentMismatchReason(it, t);
  if (cm) return cm;
  if (isServiceListing(it)) return "service";
  if (conditionFlags(it.name).length || it.condition === "used") return "condition";
  if (TARGET_NOT_DOMESTIC_RE.test(t.title || "")) return "targetNotDomestic";
  // 仕入れ側が並行輸入・海外版・バルク（対象は国内品）＝状態の違い
  if (TARGET_NOT_DOMESTIC_RE.test(it.name || "")) return "itemNotDomestic";
  // 入数: 両方に数量表記があって違う
  const ip = extractPackCount(it.name || ""), tp = extractPackCount(t.title || "");
  if (ip && tp && ip !== tp) return "packMismatch";
  if (t.max_buy == null) return "noCap";
  const ship = it.shipping && it.shipping.status === "KNOWN" ? Number(it.shipping.amount) || 0 : 0;
  if (t.sale_price && Number(it.price) < Number(t.sale_price) * MIN_BUY_RATIO) return "tooCheap";
  if (Number(it.price) + ship > t.max_buy) return "overCap";
  return "underCap";
}

export async function runReverseSearch({ limit = 60, enqueue } = {}) {
  const out = { targets: 0, searched: 0, offers: 0, matched: 0, underCap: 0, overCap: 0, condition: 0, mismatch: 0, compatiblePart: 0, modelMismatch: 0, enqueued: 0, noCap: 0, service: 0, tooCheap: 0, targetNotDomestic: 0, itemNotDomestic: 0, packMismatch: 0, quarantined: 0 };
  const targets = await all(
    `SELECT * FROM target_products WHERE listing_status IN ('ALLOWED','APPROVAL_REQUIRED') AND (jan IS NOT NULL OR model IS NOT NULL)
     ORDER BY (last_searched_at IS NULL) DESC, last_searched_at ASC LIMIT ?`, [limit]);
  out.targets = targets.length;
  const tY = await reverseTask(4), tR = await reverseTask(3);
  for (const t of targets) {
    const found = [];
    const y = t.jan ? await searchYahoo("", 1, process.env, { janCode: t.jan }) : t.model ? await searchYahoo(`${t.brand || ""} ${t.model}`.trim(), 1) : { items: [] };
    for (const it of y.items || []) found.push({ it, task: tY });
    const q = t.jan || (t.model ? `${t.brand || ""} ${t.model}`.trim() : null);
    const r = q ? await searchRakuten(q, 1) : { items: [] };
    for (const it of r.items || []) found.push({ it, task: tR });
    out.searched++;
    let under = 0;
    for (const { it, task } of found) {
      out.offers++;
      const why = entranceReason(it, t);
      out[why]++;
      // 延べ件数と重複除去後の件数を分けて数えるため、オファー×理由ごとに記録（同じオファーの再発見は times を増やすだけ）
      await run(
        `INSERT INTO reverse_entrance_log (offer_key, target_asin, reason, times, first_at, last_at) VALUES (?, ?, ?, 1, datetime('now'), datetime('now'))
         ON CONFLICT(offer_key, target_asin, reason) DO UPDATE SET times = times + 1, last_at = datetime('now')`,
        [it.offerKey, t.asin, why]
      );
      if (why === "mismatch" || why === "compatiblePart" || why === "modelMismatch") continue;
      out.matched++;
      // 不自然な安値は捨てずに隔離（商品内容を確認してから照合へ戻す）
      if (why === "tooCheap") {
        await run(
          `INSERT INTO reverse_quarantine (offer_key, target_asin, payload_json, price, sale_price, status, reason) VALUES (?, ?, ?, ?, ?, 'HELD', ?)
           ON CONFLICT(offer_key) DO UPDATE SET payload_json = excluded.payload_json, price = excluded.price, sale_price = excluded.sale_price`,
          [it.offerKey, t.asin, JSON.stringify({ ...it, reverseAsin: t.asin, _taskSupplier: task.supplier_id }), it.price, t.sale_price, `Amazon価格の${Math.round((it.price / t.sale_price) * 100)}%`]
        );
        out.quarantined++;
        continue;
      }
      if (why !== "underCap") continue;
      under++;
      it.reverseAsin = t.asin;
      await enqueue(task, it);
      await run(`UPDATE crawl_queue SET route = 'REVERSE', alloc_class = 'REVERSE', alloc_basis = 'ASIN', reverse_asin = ?, priority = COALESCE(priority,0) + 50 WHERE offer_key = ? AND status = 'pending'`, [t.asin, it.offerKey]);
      out.enqueued++;
    }
    await run(`UPDATE target_products SET searches = searches + 1, offers_found = offers_found + ?, offers_under_cap = offers_under_cap + ?, last_searched_at = datetime('now') WHERE asin = ?`, [found.length, under, t.asin]);
  }
  return out;
}

// 隔離した安値オファーの確認: JANが対象と一致し、サービス出品でなく、状態の注意語も無いものだけ照合へ戻す（価格が不自然として最終判定は要確認止まり）
//   JANが無いものは人の確認待ち（NEEDS_HUMAN）。戻した件数・人待ち・却下を返す。
export async function reviewQuarantine({ enqueue, limit = 50 } = {}) {
  const rows = await all("SELECT * FROM reverse_quarantine WHERE status = 'HELD' ORDER BY created_at LIMIT ?", [limit]);
  const out = { reviewed: rows.length, released: 0, needsHuman: 0, rejected: 0 };
  for (const r of rows) {
    const it = JSON.parse(r.payload_json || "{}");
    const t = await get("SELECT * FROM target_products WHERE asin = ?", [r.target_asin]);
    let status, reason;
    if (!t) { status = "REJECTED"; reason = "対象が見つからない"; }
    else if (isServiceListing(it) || conditionFlags(it.name).length) { status = "REJECTED"; reason = "サービス出品または状態の注意語"; }
    else if (normJan(it.jan) && normJan(t.jan) && normJan(it.jan) === normJan(t.jan)) {
      status = "RELEASED"; reason = "JANが対象と一致（価格が不自然に安いので最終判定は要確認止まり）";
      const task = await reverseTask(it._taskSupplier === 3 ? 3 : 4);
      it.suspectCheap = true;
      await enqueue(task, it);
      await run(`UPDATE crawl_queue SET route = 'REVERSE', alloc_class = 'REVERSE', alloc_basis = 'ASIN', reverse_asin = ? WHERE offer_key = ? AND status = 'pending'`, [t.asin, it.offerKey]);
    } else { status = "NEEDS_HUMAN"; reason = "JANが無く、型番だけでは安値の理由（特価か別商品か）を判断できない"; }
    await run("UPDATE reverse_quarantine SET status = ?, reason = COALESCE(reason,'') || ' → ' || ?, reviewed_at = datetime('now') WHERE offer_key = ?", [status, reason, r.offer_key]);
    out[status === "RELEASED" ? "released" : status === "NEEDS_HUMAN" ? "needsHuman" : "rejected"]++;
  }
  return out;
}
