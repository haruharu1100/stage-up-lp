// =====================================================================
// 旧パイプライン（2026-09-25 以前）で作られた候補と通知の再判定（1回限り・再実行しても同じ結果）。
//   根拠: docs/audit-20260925/ の再確認データ（仕入れページの構造化価格・在庫、Keepaの最新値）
//   ・誤読／値上がり／売切れ／状態違い／セット違い／情報期限切れ → 失効(EXPIRED)。通常一覧・通知から外す。
//   ・行は消さない。理由と根拠は candidate_status_log に残す。
//   ・有効見込みだった候補も「確定」にはしない。費用の確認状況を含めて再計算し、区分を付け直す。
// 実行: node scripts/rejudge-legacy.mjs [--dry]
// =====================================================================
import fs from "fs";
import { all, run, get } from "../lib/db.js";
import { judge, lookupByAsin } from "../lib/amazon.js";
import { classifyDeal, GATE_CATEGORY } from "../lib/gate.mjs";
import { conditionFlags } from "../lib/condition.mjs";
import { extractPackCount } from "../lib/match.mjs";
import { logStatus } from "../lib/reverify.mjs";

const DRY = process.argv.includes("--dry");
const base = new URL("../docs/audit-20260925/", import.meta.url);
const sup = Object.fromEntries(JSON.parse(fs.readFileSync(new URL("supplier_recheck_20260925.json", base))).map((r) => [r.id, r]));
const amzDoc = JSON.parse(fs.readFileSync(new URL("amazon_recheck_20260925.json", base)));
const amz = Object.fromEntries(amzDoc.products.map((p) => [p.asin, p]));

const PROMO_RE = /([\d,]{3,6})\s*円\s*(?:オフ|OFF|引|CP|クーポン|以上)|(?:クーポン|CP|最大)\s*([\d,]{3,6})\s*円/gi;
function promoNumbers(name) {
  return [...String(name || "").matchAll(PROMO_RE)].map((m) => Number(String(m[1] || m[2]).replace(/,/g, "")));
}
function amazonSet(title) {
  return /\d+\s*(個|本|枚|パック)セット|【\s*\d+個セット|×\s*\d+|まとめ(買い|売り)|\d+個入/.test(title || "");
}

// 旧データ1件の失効理由（複数）を根拠つきで判定
function legacyReasons(row, ev, az) {
  const reasons = [];
  if (ev && ev.http && ev.http !== 200) reasons.push({ code: "SOLD_OUT", text: `仕入れページがHTTP ${ev.http}（削除・移動）` });
  if (ev && ev.soldout_text) reasons.push({ code: "SOLD_OUT", text: `仕入れページに「${ev.soldout_text}」表示` });
  const buy = Number(row.buy_price);
  if (buy === 3980 && ev && ev.offer_price && ev.offer_price > buy * 2) {
    reasons.push({ code: "PRICE_MISREAD", text: `仕入れ値3,980円は送料無料ラインの誤読（実際の構造化価格 ${ev.offer_price}円）` });
  } else if (promoNumbers(row.product_name).includes(buy)) {
    reasons.push({ code: "PRICE_MISREAD", text: `仕入れ値${buy}円は商品名の販促額（○円オフ等）の誤読` });
  } else if (ev && ev.offer_price && Math.abs(ev.offer_price - buy) > Math.max(50, buy * 0.02)) {
    reasons.push({ code: ev.offer_price > buy ? "PRICE_UP" : "PRICE_CHANGED", text: `仕入れ値 記録${buy}円→再確認${ev.offer_price}円` });
  }
  if (az && az.conservativeNow && row.amazon_price && az.conservativeNow < row.amazon_price * 0.95) {
    reasons.push({ code: "AMAZON_PRICE_DOWN", text: `Amazon販売価格 記録${row.amazon_price}円→再確認${az.conservativeNow}円` });
  }
  const cond = conditionFlags(row.product_name, row.source_url);
  if (cond.length) reasons.push({ code: "CONDITION", text: `状態の確認が必要（${cond.map((c) => c.label).join("・")}）` });
  const supPack = extractPackCount(row.product_name || "");
  if (amazonSet(row.amazon_title) && !supPack) reasons.push({ code: "SET_MISMATCH", text: "Amazon側がセット/まとめ売りで入数が違う" });
  if (/サプリ|機能性表示食品|フィッシュオイル|マルチビタミン|EPA|DHA/i.test(`${row.product_name} ${row.amazon_title}`)) {
    reasons.push({ code: "RESTRICTED", text: "食品/サプリ（出品規制）" });
  }
  return reasons;
}

const summary = { findings: {}, notifications: {}, rejudged: [] };
const bump = (o, k) => (o[k] = (o[k] || 0) + 1);

// ── findings（旧形式＝offer_key なし・未失効）──
const rows = await all(`SELECT * FROM findings WHERE offer_key IS NULL AND COALESCE(display_category,'') <> 'EXPIRED'`);
for (const row of rows) {
  const ev = sup[row.id] || null;
  const az = amz[row.asin] || null;
  const reasons = legacyReasons(row, ev, az);
  if (!reasons.length && ev && ev.offer_price && az && az.conservativeNow && row.is_deal) {
    // 監査で「有効見込み」だった候補：確定扱いせず、費用の確認状況を含めて再計算する
    let info = null;
    try {
      info = await lookupByAsin(row.asin); // 手数料の推定値（キャッシュ共有・無ければ1トークン）
    } catch {}
    const verdict = await judge({ ship_method: "FBA", rate_min: 0, rate_max: 100, amount_min: 0, cond_pattern: "RATE" }, ev.offer_price, az.conservativeNow, az.salesRankDrops30,
      { referralRate: info ? info.keepaReferralRate : null, fbaFee: info ? info.keepaFbaFee : null }, null,
      { fullCosts: true, supplierShipping: { status: "UNKNOWN", source: "旧データ（仕入送料の情報なし）" } });
    const gate = classifyDeal({ profit: verdict.detail, matchStatus: row.match_status, priceRisk: { score: row.price_risk_score, usable: row.price_risk_score != null } });
    let cat = gate.category === GATE_CATEGORY.VERIFIED_PROFIT ? GATE_CATEGORY.CONDITIONAL : gate.category; // 在庫・送料を今は確認できない
    const note = [
      ...gate.reasons,
      "仕入れ先の在庫・送料・対象バリエーションを規約上確認できる手段がまだ無い（公式APIの認証待ち）",
      `根拠: 仕入れ構造化価格${ev.offer_price}円（${ev.checked_at}）/ Amazon保守価格${az.conservativeNow}円（${amzDoc.checked_at}）`,
    ].join(" / ");
    summary.rejudged.push({ id: row.id, name: row.product_name.slice(0, 40), category: cat, profit: verdict.profit, unknown: verdict.detail.unknownItems });
    if (!DRY) {
      await run(
        `UPDATE findings SET display_category = ?, is_deal = 0, buy_price = ?, amazon_price = ?, fees = ?, profit = ?, profit_rate = ?, roi = ?,
           unknown_costs = ?, cost_status_json = ?, gate_reasons = ?, supplier_observed_at = ?, amazon_observed_at = ?, status_reason_code = 'LEGACY_REJUDGED',
           monthly_sales = NULL, rank_drops_30 = ?, market_monthly_sold = ? WHERE id = ?`,
        [cat, ev.offer_price, az.conservativeNow, verdict.fees, verdict.profit, verdict.rate, verdict.detail.roi,
          (verdict.detail.unknownItems || []).join(","), JSON.stringify(verdict.unitCosts), note, ev.checked_at, amzDoc.checked_at,
          az.salesRankDrops30 ?? null, az.monthlySold ?? null, row.id]
      );
      await logStatus({ id: row.id, asin: row.asin, oldStatus: row.display_category, newStatus: cat, code: "LEGACY_REJUDGED", text: note, evidence: { supplier: ev, amazon: az, unknown: verdict.detail.unknownItems }, by: "rejudge-legacy" });
    }
    bump(summary.findings, `REJUDGED_${cat}`);
    continue;
  }
  const primary = reasons[0] || { code: "STALE", text: "旧パイプラインの結果で情報期限切れ（2026-09-25 以前・再確認手段なし）" };
  const all_ = reasons.length ? reasons : [primary];
  bump(summary.findings, primary.code);
  if (!DRY) {
    await run(
      "UPDATE findings SET display_category = 'EXPIRED', is_deal = 0, status_reason_code = ?, gate_reasons = ?, expired_at = datetime('now') WHERE id = ?",
      [primary.code, all_.map((r) => `${r.code}: ${r.text}`).join(" / "), row.id]
    );
    await logStatus({ id: row.id, asin: row.asin, oldStatus: row.display_category, newStatus: "EXPIRED", code: primary.code, text: all_.map((r) => r.text).join(" / "), evidence: { supplier: ev, amazon: az, all: all_ }, by: "rejudge-legacy" });
  }
}

// ── 通知（トップ画面）──
const notes = await all(`SELECT * FROM notifications WHERE COALESCE(status,'active') = 'active'`);
for (const nrow of notes) {
  const reasons = legacyReasons(nrow, null, amz[nrow.asin] || null);
  if (nrow.buy_price === 3980) reasons.unshift({ code: "PRICE_MISREAD", text: "仕入れ値3,980円（送料無料ラインの誤読の疑い）" });
  if ((nrow.match_type || "") === "name") reasons.push({ code: "MISMATCH", text: "名前のみ一致（商品違いの恐れ）" });
  const primary = reasons[0] || { code: "STALE", text: "旧パイプラインの通知で情報期限切れ（再確認手段なし）" };
  bump(summary.notifications, primary.code);
  if (!DRY) {
    await run("UPDATE notifications SET status = 'invalid', hidden = 2, invalid_reason = ?, invalidated_at = datetime('now') WHERE id = ?", [
      (reasons.length ? reasons : [primary]).map((r) => `${r.code}: ${r.text}`).join(" / "),
      nrow.id,
    ]);
    await logStatus({ target: "notifications", id: nrow.id, asin: nrow.asin, oldStatus: "active", newStatus: "invalid", code: primary.code, text: (reasons.length ? reasons : [primary]).map((r) => r.text).join(" / "), by: "rejudge-legacy" });
  }
}
console.log(JSON.stringify({ dry: DRY, ...summary }, null, 1));
process.exit(0);
