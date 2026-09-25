// ─────────────────────────────────────────────────────────────
// 7日検証シミュレーション（本番マージ前の検証モード）
//
// 目的（ユーザー指示）:
//   探索改善（セールURL発掘・探索履歴・NEAR_PROFIT・再確認間隔・スコア）が、
//   安全性（FALSE_PRODUCT=0 / LOSS_FALSE_POSITIVE=0）を維持したまま、
//   利益候補（ESTIMATED_PROFIT/NEAR_PROFIT）を継続的に発見できるかを、
//   本番に一切書き込まず（検証専用）に測る。
//
// 方式（正直な限界を明記）:
//   - コーパス = 保存済み crawl_jobs の実商品（重複排除）。これを link のハッシュで
//     7つの“日次バッチ”に決定論的に分割し、7日分の巡回として扱う。
//     （保存データが7暦日に均等分散していないため、実データを7バッチに割る方式）
//   - 各日: 詳細ページenrich（HIGH JANのみ採用・楽天型番はAUTO根拠から除外済）→
//     Keepa照合（上限つき・keepa_cache活用）→ 利益judge → gate分類 → NEAR_PROFIT判定。
//   - 探索履歴の重複スキップ／再確認間隔は in-memory で再現（DB非書込）。
//   - セールURL発掘は buildSaleCandidates で件数・重複スキップ率を測る。
//   - 本番DB（共有クラウド）には一切書き込まない。crawl_jobs は読み取りのみ。
// ─────────────────────────────────────────────────────────────
import { all } from "../lib/db.js";
import { enrichIdentifiers, isPrioritizedDetailHost, extractItems } from "../lib/crawler.js";
import { lookupProduct, judge } from "../lib/amazon.js";
import { classifyDeal } from "../lib/gate.mjs";
import { AUTO_ELIGIBLE_STATUSES } from "../lib/match.mjs";
import { classifyNearProfit, computeNextCheckAt, supplierProductIdFromUrl } from "../lib/history.mjs";
import { buildSaleCandidates } from "../lib/explore.mjs";

const DAYS = 7;
const ENRICH_CAP = parseInt(process.env.ENRICH_CAP || "140", 10);
const KEEPA_CAP = parseInt(process.env.KEEPA_CAP || "60", 10);
// 7日に公平配分（1日あたりの照合上限）。総枠 KEEPA_CAP を超えない。
const KEEPA_CAP_PER_DAY = Math.max(1, Math.ceil(KEEPA_CAP / 7));
const LIVE_SALE_FETCH = process.env.LIVE_SALE_FETCH === "1";
const TASK = { ship_method: "FBA", rate_min: 10, rate_max: 1000, amount_min: 1500, cond_pattern: "AND" };

function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } }
function siteLabel(u) {
  const h = hostOf(u);
  if (h.includes("auctions.yahoo.co.jp")) return "ヤフオク";
  if (h.includes("shopping.yahoo.co.jp") || h.includes("paypaymall.yahoo.co.jp")) return "Yahoo";
  if (h.includes("rakuten.co.jp")) return "楽天";
  if (h.includes("7net") || h.includes("omni7")) return "セブン";
  if (h.includes("yodobashi.com")) return "ヨドバシ";
  if (h.includes("edion.com")) return "エディオン";
  if (h.includes("ksdenki.com")) return "ケーズ";
  if (h.includes("mercari.com")) return "メルカリ";
  if (h.includes("fril.jp")) return "ラクマ";
  return h || "other";
}
function isNewPurchasable(name) {
  const s = String(name || "");
  if (/中古|ジャンク|used|ユーズド|美品|良品|訳あり品|傷あり/i.test(s) && !/新品|未使用/.test(s)) return false;
  return true;
}
// link から決定論的に 0..DAYS-1 の日を割り当てる（7日に均等分散）。
function dayOf(link) {
  let h = 0;
  const s = String(link || "");
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % DAYS;
}

// ── コーパス収集（保存済み crawl_jobs・重複排除） ──
const jobs = await all("SELECT items_json FROM crawl_jobs WHERE length(items_json) > 100 ORDER BY id DESC LIMIT 14");
const byLink = new Map();
for (const j of jobs) {
  let arr = [];
  try { arr = JSON.parse(j.items_json); } catch {}
  if (!Array.isArray(arr)) continue;
  for (const it of arr) {
    if (!it || !it.link || byLink.has(it.link)) continue;
    byLink.set(it.link, { name: it.name, price: it.price, link: it.link, site: siteLabel(it.link) });
  }
}
const corpus = [...byLink.values()];
console.log(`コーパス（保存済み・重複排除後）: ${corpus.length}件`);

// ── セールURL発掘（件数・重複スキップ率） ──
const existingTaskRows = await all("SELECT url FROM tasks");
const existingUrls = new Set(existingTaskRows.map((r) => r.url));
const saleCandidates = buildSaleCandidates({ cap: 80 });
let newUrls = 0, dupUrls = 0;
for (const c of saleCandidates) {
  if (existingUrls.has(c.url)) dupUrls++; else newUrls++;
}
const dupSkipRate = saleCandidates.length ? ((dupUrls / saleCandidates.length) * 100).toFixed(1) : "0";
console.log(`セールURL発掘: 生成${saleCandidates.length} / 新規${newUrls} / 既存重複${dupUrls}（重複スキップ率${dupSkipRate}%）`);

// 任意: 上位セールURLを少数だけライブ取得して“実在＆新品見込み”を確認（既定OFF）。
let liveSaleProbe = null;
if (LIVE_SALE_FETCH) {
  liveSaleProbe = [];
  for (const c of saleCandidates.slice(0, 3)) {
    try {
      const items = await extractItems(c.url, { name: c.supplierName });
      const newish = (items || []).filter((x) => isNewPurchasable(x.name)).length;
      liveSaleProbe.push({ url: c.url, supplier: c.supplierName, extracted: (items || []).length, newish });
    } catch (e) {
      liveSaleProbe.push({ url: c.url, supplier: c.supplierName, error: (e.message || "").slice(0, 40) });
    }
    await new Promise((r) => setTimeout(r, 800));
  }
}

// ── 7日ループ ──
const seen = new Set(); // 探索履歴（重複スキップ）を in-memory 再現
const nextCheck = new Map(); // link -> next_check_at(ms)
const perDay = [];
const perSupplier = {};
const perSourceUrl = {}; // ここでは site を source 単位の代理に使う
let keepaCalls = 0;
let stopped = null;

function bumpSupplier(site, key) { (perSupplier[site] ||= { checked: 0, verified: 0, est: 0, near: 0, profitSum: 0, roiSum: 0, roiN: 0 })[key]++; }

const now = Date.now();
for (let d = 0; d < DAYS; d++) {
  const simNow = new Date(now + d * 24 * 3600 * 1000);
  const todays = corpus.filter((it) => dayOf(it.link) === d);
  const day = {
    day: d + 1, extracted: todays.length, fresh: 0, dupSkip: 0, recheck: 0,
    keepa: 0, verified: 0, est: 0, near: 0, falseProduct: 0, lossFP: 0,
    profitSum: 0, profitN: 0, roiSum: 0, roiN: 0,
  };
  let enrichToday = 0;
  let keepaToday = 0;

  for (const it0 of todays) {
    const it = { ...it0 };
    // 重複スキップ判定（過去に見た & 再確認期限内ならスキップ）
    if (seen.has(it.link)) {
      const nc = nextCheck.get(it.link);
      if (nc != null && nc > simNow.getTime()) { day.dupSkip++; continue; }
      day.recheck++;
    } else {
      day.fresh++;
      seen.add(it.link);
    }

    // Keepa予算切れ（当日枠 or 総枠）なら、enrich(詳細ページ取得)も行わず次回に回す。
    if (keepaCalls >= KEEPA_CAP || keepaToday >= KEEPA_CAP_PER_DAY) {
      nextCheck.set(it.link, new Date(simNow.getTime() + 24 * 3600 * 1000).getTime());
      continue;
    }

    // 詳細ページenrich（安全識別子取得。Keepa照合する候補だけに限定）
    if (enrichToday < ENRICH_CAP && isPrioritizedDetailHost(it.link) && isNewPurchasable(it.name)) {
      enrichToday++;
      try { await enrichIdentifiers(it); } catch {}
    }
    keepaCalls++; keepaToday++; day.keepa++;
    let info;
    try {
      info = await lookupProduct(it);
    } catch (e) {
      const msg = e.message || String(e);
      if (msg.includes("429") || msg.includes("APIキー") || msg.includes("トークン")) { stopped = msg.slice(0, 80); break; }
      continue;
    }
    const site = it.site || siteLabel(it.link);
    bumpSupplier(site, "checked");
    (perSourceUrl[site] ||= { checked: 0, verified: 0, est: 0, near: 0 }).checked++;

    if (!info || !info.conservativeSalePrice) {
      // 情報不足 → 長め(3日)で再確認
      nextCheck.set(it.link, computeNextCheckMs(simNow, { profitStatus: null }));
      continue;
    }
    const matched = AUTO_ELIGIBLE_STATUSES.has(info.matchStatus);
    let verdict;
    try {
      verdict = await judge(TASK, it.price, info.conservativeSalePrice, info.monthlySales, {
        referralRate: info.keepaReferralRate, fbaFee: info.keepaFbaFee,
      });
    } catch { continue; }
    const detail = verdict.detail || null;
    const gate = classifyDeal({
      profit: detail,
      matchStatus: info.matchStatus || null,
      priceRisk: { score: info.priceRiskScore, usable: info.priceRiskUsable, level: info.priceRiskLevel },
    });

    const isProfitBucket = gate.category === "AUTO_PROFIT" || gate.category === "ESTIMATED_PROFIT";
    // 安全KPI（本来常に0）
    if (isProfitBucket && !matched) { day.falseProduct++; }
    if (isProfitBucket && detail && Number(detail.grossProfit) <= 0) { day.lossFP++; }

    if (matched) { day.verified++; bumpSupplier(site, "verified"); perSourceUrl[site].verified++; }

    let profitStatus = "LOSS";
    if (isProfitBucket) {
      day.est++; bumpSupplier(site, "est"); perSourceUrl[site].est++;
      profitStatus = "PROFIT";
      if (detail) {
        day.profitSum += Number(detail.grossProfit); day.profitN++;
        if (detail.roi != null) { day.roiSum += Number(detail.roi); day.roiN++; }
        perSupplier[site].profitSum += Number(detail.grossProfit);
        if (detail.roi != null) { perSupplier[site].roiSum += Number(detail.roi); perSupplier[site].roiN++; }
      }
    } else {
      // NEAR_PROFIT 判定（保存専用・画面には出さない）
      const np = classifyNearProfit({
        gateCategory: gate.category, profit: detail, matchStatus: info.matchStatus, buyPrice: it.price,
      });
      if (np.near) { day.near++; bumpSupplier(site, "near"); perSourceUrl[site].near++; profitStatus = "NEAR_PROFIT"; }
    }

    // 再確認間隔を決めて記録
    nextCheck.set(it.link, computeNextCheckMs(simNow, { profitStatus, net: detail ? detail.grossProfit : null }));
  }
  if (stopped) { perDay.push(day); break; }
  perDay.push(day);
}

function computeNextCheckMs(simNow, args) {
  const iso = computeNextCheckAt(args, simNow);
  return Date.parse(iso);
}

// ── 集計 ──
const tot = perDay.reduce((a, d) => ({
  extracted: a.extracted + d.extracted, fresh: a.fresh + d.fresh, dupSkip: a.dupSkip + d.dupSkip,
  recheck: a.recheck + d.recheck, keepa: a.keepa + d.keepa, verified: a.verified + d.verified,
  est: a.est + d.est, near: a.near + d.near, falseProduct: a.falseProduct + d.falseProduct,
  lossFP: a.lossFP + d.lossFP, profitSum: a.profitSum + d.profitSum, profitN: a.profitN + d.profitN,
  roiSum: a.roiSum + d.roiSum, roiN: a.roiN + d.roiN,
}), { extracted: 0, fresh: 0, dupSkip: 0, recheck: 0, keepa: 0, verified: 0, est: 0, near: 0, falseProduct: 0, lossFP: 0, profitSum: 0, profitN: 0, roiSum: 0, roiN: 0 });

const daysWithProfit = perDay.filter((d) => d.est > 0).length;
const avgProfit = tot.profitN ? Math.round(tot.profitSum / tot.profitN) : null;
const avgRoi = tot.roiN ? Math.round((tot.roiSum / tot.roiN) * 10) / 10 : null;
const matchesPerProfit = tot.est ? Math.round((tot.keepa / tot.est) * 10) / 10 : null;
const dupSkipRateSim = tot.extracted ? ((tot.dupSkip / tot.extracted) * 100).toFixed(1) : "0";

// 再確認間隔の分布（現在の nextCheck から、simの最終日基準で残り時間帯を集計）
const intervalDist = { "6h以下": 0, "24h以下": 0, "3日以下": 0, "7日以下": 0, "14日以下": 0, "それ以上": 0 };
const base = now;
for (const ms of nextCheck.values()) {
  const h = (ms - base) / 3600000;
  if (h <= 6) intervalDist["6h以下"]++;
  else if (h <= 24) intervalDist["24h以下"]++;
  else if (h <= 72) intervalDist["3日以下"]++;
  else if (h <= 168) intervalDist["7日以下"]++;
  else if (h <= 336) intervalDist["14日以下"]++;
  else intervalDist["それ以上"]++;
}

// ── レポート出力（16項目） ──
const L = [];
L.push("================ 7日検証シミュレーション（本番非接触） ================");
L.push(`前提: コーパス${corpus.length}件を link ハッシュで7日に分割。Keepa上限${KEEPA_CAP}・enrich上限${ENRICH_CAP}/日。本番DB書込なし。`);
if (stopped) L.push(`※Keepa途中停止: ${stopped}`);
L.push("");
L.push("【1】新規追加探索方式: セール修飾語(アウトレット/型落ち/在庫処分/セール)×優先仕入れ先(Yahoo/楽天/セブン/家電量販)でセールURLを生成。中古/ジャンク除外・priority付き・cap制限で無制限追加を防止。");
L.push(`【2】新規発見URL数: ${newUrls}件（生成${saleCandidates.length}）`);
L.push(`【3】重複スキップ率(URL発掘): ${dupSkipRate}% / (探索履歴の重複スキップ): ${dupSkipRateSim}%`);
L.push(`【4】再確認間隔の分布: ${Object.entries(intervalDist).map(([k, v]) => `${k}=${v}`).join(" / ")}`);
L.push("【5】supplier別成果:");
for (const [s, v] of Object.entries(perSupplier).sort((a, b) => b[1].est - a[1].est)) {
  const ap = v.profitSum && v.est ? Math.round(v.profitSum / v.est) : "-";
  const ar = v.roiN ? Math.round((v.roiSum / v.roiN) * 10) / 10 : "-";
  L.push(`   ${s.padEnd(8)} 照合${v.checked} 一致${v.verified} 推定利益${v.est} 惜${v.near} 平均利益${ap} 平均ROI${ar}`);
}
L.push("【6】source_url別成果(サイト代理):");
for (const [s, v] of Object.entries(perSourceUrl).sort((a, b) => b[1].est - a[1].est)) {
  L.push(`   ${s.padEnd(8)} 照合${v.checked} 一致${v.verified} 推定利益${v.est} 惜${v.near}`);
}
L.push(`【7】VERIFIED/日(平均): ${(tot.verified / perDay.length).toFixed(1)}（合計${tot.verified}）`);
L.push(`【8】ESTIMATED_PROFIT/日(平均): ${(tot.est / perDay.length).toFixed(2)}（合計${tot.est}）`);
L.push(`【9】NEAR_PROFIT/日(平均): ${(tot.near / perDay.length).toFixed(2)}（合計${tot.near}）`);
L.push(`【10】平均利益(推定利益候補): ${avgProfit != null ? "¥" + avgProfit : "-"}`);
L.push(`【11】平均ROI(推定利益候補): ${avgRoi != null ? avgRoi + "%" : "-"}`);
L.push(`【12】FALSE_PRODUCT: ${tot.falseProduct}（目標0）`);
L.push(`【13】LOSS_FALSE_POSITIVE: ${tot.lossFP}（目標0）`);
L.push(`【14】1利益候補あたり照合数: ${matchesPerProfit != null ? matchesPerProfit + "回" : "（利益候補0のため算出不可）"}`);
L.push("【15】7日検証結果(日別):");
for (const d of perDay) {
  L.push(`   Day${d.day}: 抽出${d.extracted} 新規${d.fresh} 重複ｽｷｯﾌﾟ${d.dupSkip} 再確認${d.recheck} Keepa${d.keepa} 一致${d.verified} 推定利益${d.est} 惜${d.near} FP${d.falseProduct} 赤字FP${d.lossFP}`);
}
L.push(`   → 利益候補が出た日数: ${daysWithProfit}/${perDay.length}日 / 平均ESTIMATED_PROFIT ${(tot.est / perDay.length).toFixed(2)}件/日`);
L.push("【16】残るP0/P1:");
L.push("   P0(必須): " + (tot.falseProduct === 0 && tot.lossFP === 0 ? "なし（FALSE_PRODUCT=0・LOSS_FALSE_POSITIVE=0 を維持）" : "！安全KPI違反あり=要即修正"));
const p1 = [];
if (tot.est === 0) p1.push("ESTIMATED_PROFIT=0（安全は維持だが利益発見力が不足→セールURLのライブ巡回で安い仕入れ元を実地追加、サイト別JANアダプター(セブン/ヨドバシ/エディオン)で照合母数を増やす）");
if (tot.near === 0) p1.push("NEAR_PROFIT=0（“あと少し”在庫の捕捉が薄い→価格下落トリガの再確認短周期化）");
if (avgRoi == null) p1.push("平均ROI算出不可（推定利益候補が出ていない）");
if (!p1.length) p1.push("なし");
for (const x of p1) L.push("   P1: " + x);
if (liveSaleProbe) {
  L.push("");
  L.push("【付録】セールURLライブ探査(上位3):");
  for (const p of liveSaleProbe) L.push(`   [${p.supplier}] 抽出${p.extracted ?? "-"} 新品見込${p.newish ?? "-"} ${p.error ? "err:" + p.error : ""}`);
}
L.push("======================================================================");

const report = L.join("\n");
console.log("\n" + report);

// レポートをファイルにも保存（Obsidian記録・ChatGPT提出用）。本番DBには書かない。
import("node:fs").then((fs) => {
  try { fs.writeFileSync("/tmp/reseller-7day-report.txt", report); console.log("\n(保存: /tmp/reseller-7day-report.txt)"); } catch {}
  process.exit(0);
});
