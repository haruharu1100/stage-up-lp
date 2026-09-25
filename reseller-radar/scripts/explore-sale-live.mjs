// ─────────────────────────────────────────────────────────────
// セールURLライブ探索：新しく発掘した「安く買える一覧ページ」を実際に巡回し、
// 保存済みコーパス（ブランド検索）では出なかった利益候補が出るかを実地に測る。
// 安全ゲートは一切ゆるめない。本番DBには書き込まない（検証専用）。
// ─────────────────────────────────────────────────────────────
import { extractItems, enrichIdentifiers, isPrioritizedDetailHost } from "../lib/crawler.js";
import { lookupProduct, judge } from "../lib/amazon.js";
import { classifyDeal } from "../lib/gate.mjs";
import { AUTO_ELIGIBLE_STATUSES } from "../lib/match.mjs";
import { classifyNearProfit } from "../lib/history.mjs";
import { buildSaleCandidates } from "../lib/explore.mjs";

const KEEPA_CAP = parseInt(process.env.KEEPA_CAP || "30", 10);
const URL_CAP = parseInt(process.env.URL_CAP || "8", 10);
const PER_URL_ITEMS = parseInt(process.env.PER_URL_ITEMS || "6", 10);
const TASK = { ship_method: "FBA", rate_min: 10, rate_max: 1000, amount_min: 1500, cond_pattern: "AND" };

function isNewPurchasable(name) {
  const s = String(name || "");
  if (/中古|ジャンク|used|ユーズド|美品|良品|訳あり品|傷あり/i.test(s) && !/新品|未使用/.test(s)) return false;
  return true;
}

// 優先度の高いセールURLから URL_CAP 件（Yahoo/楽天中心）。
const candidates = buildSaleCandidates({ cap: 60 })
  .filter((c) => /Yahoo|楽天/.test(c.supplierName))
  .slice(0, URL_CAP);

console.log(`セールURLライブ探索: 対象URL${candidates.length}件 / Keepa上限${KEEPA_CAP} / URLあたり最大${PER_URL_ITEMS}商品`);

const stat = { extracted: 0, newish: 0, keepa: 0, verified: 0, est: 0, near: 0, fp: 0, lossFp: 0 };
const hits = [];
const perUrl = [];

for (const c of candidates) {
  if (stat.keepa >= KEEPA_CAP) break;
  let items = [];
  try {
    items = await extractItems(c.url, { name: c.supplierName });
  } catch (e) {
    perUrl.push({ url: c.url, sup: c.supplierName, extracted: 0, err: (e.message || "").slice(0, 40) });
    continue;
  }
  const news = (items || []).filter((x) => x && x.name && x.link && isNewPurchasable(x.name)).slice(0, PER_URL_ITEMS);
  stat.extracted += (items || []).length;
  stat.newish += news.length;
  let uEst = 0, uVer = 0, uNear = 0, uKeepa = 0;

  for (const it0 of news) {
    if (stat.keepa >= KEEPA_CAP) break;
    const it = { name: it0.name, price: it0.price, link: it0.link };
    if (isPrioritizedDetailHost(it.link) && isNewPurchasable(it.name)) {
      try { await enrichIdentifiers(it); } catch {}
    }
    stat.keepa++; uKeepa++;
    let info;
    try { info = await lookupProduct(it); } catch (e) {
      const msg = e.message || String(e);
      if (msg.includes("429") || msg.includes("APIキー") || msg.includes("トークン")) { console.log("Keepa停止:", msg.slice(0, 60)); stat.keepa = KEEPA_CAP; break; }
      continue;
    }
    await new Promise((r) => setTimeout(r, 500));
    if (!info || !info.conservativeSalePrice) continue;
    const matched = AUTO_ELIGIBLE_STATUSES.has(info.matchStatus);
    if (matched) { stat.verified++; uVer++; }
    let verdict;
    try {
      verdict = await judge(TASK, it.price, info.conservativeSalePrice, info.monthlySales, { referralRate: info.keepaReferralRate, fbaFee: info.keepaFbaFee });
    } catch { continue; }
    const detail = verdict.detail || null;
    const gate = classifyDeal({ profit: detail, matchStatus: info.matchStatus || null, priceRisk: { score: info.priceRiskScore, usable: info.priceRiskUsable, level: info.priceRiskLevel } });
    const isProfit = gate.category === "AUTO_PROFIT" || gate.category === "ESTIMATED_PROFIT";
    if (isProfit && !matched) stat.fp++;
    if (isProfit && detail && Number(detail.grossProfit) <= 0) stat.lossFp++;
    if (isProfit) {
      stat.est++; uEst++;
      hits.push({ kind: gate.category, sup: c.supplierName, name: (it.name || "").slice(0, 40), buy: it.price, sale: info.conservativeSalePrice, profit: detail && detail.grossProfit, roi: detail && detail.roi, status: info.matchStatus });
    } else {
      const np = classifyNearProfit({ gateCategory: gate.category, profit: detail, matchStatus: info.matchStatus, buyPrice: it.price });
      if (np.near) { stat.near++; uNear++; hits.push({ kind: "NEAR_PROFIT", sup: c.supplierName, name: (it.name || "").slice(0, 40), buy: it.price, sale: info.conservativeSalePrice, profit: detail && detail.grossProfit, roi: detail && detail.roi, reason: np.reason }); }
    }
  }
  perUrl.push({ url: c.url, sup: c.supplierName, extracted: (items || []).length, newish: news.length, keepa: uKeepa, ver: uVer, est: uEst, near: uNear });
}

console.log("\n=== セールURLライブ探索 結果 ===");
console.log(`抽出合計${stat.extracted} / 新品見込${stat.newish} / Keepa照合${stat.keepa}`);
console.log(`VERIFIED=${stat.verified} / ESTIMATED_PROFIT=${stat.est} / NEAR_PROFIT=${stat.near}`);
console.log(`FALSE_PRODUCT=${stat.fp}（目標0） / LOSS_FALSE_POSITIVE=${stat.lossFp}（目標0）`);
console.log("\n--- URL別 ---");
for (const u of perUrl) console.log(`[${u.sup}] 抽出${u.extracted} 新品${u.newish ?? "-"} Keepa${u.keepa ?? 0} 一致${u.ver ?? 0} 推定利益${u.est ?? 0} 惜${u.near ?? 0} ${u.err ? "err:" + u.err : ""}`);
console.log("\n--- 利益候補/惜しい商品 ---");
if (!hits.length) console.log("  （今回のライブ探索では該当なし）");
for (const h of hits) console.log(`★[${h.kind}] [${h.sup}] ${h.name} 仕入¥${h.buy}→売¥${h.sale} 利益¥${h.profit} ROI${h.roi}% ${h.status || h.reason || ""}`);
process.exit(0);
