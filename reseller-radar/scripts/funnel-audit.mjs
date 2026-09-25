// 利益商品ファネル監査（読み取り専用・API叩き直しなし・DB書き換えなし）。
// crawl_jobs.items_json（仕入れ元＝仕入れ値あり）× keepa_cache（照合結果）を
// 正本ロジック(classifyMatch/classifyJanMatch/priceRatioSanity→calculateProfit→classifyDeal)へ
// オフラインで通し直し、各段階の通過/脱落を数値化する。
import { all, get } from "../lib/db.js";
import { classifyMatch, classifyJanMatch, priceRatioSanity } from "../lib/match.mjs";
import { calculateProfit } from "../lib/profit.mjs";
import { classifyDeal, GATE_CATEGORY } from "../lib/gate.mjs";

const rr = await get("SELECT value FROM settings WHERE key='referral_rate'");
const refRateDefault = rr && rr.value != null ? Number(rr.value) / 100 : 0.1;

// crawler.js の cleanName を複製（検索キー再現用）。
function cleanName(name) {
  return String(name || "")
    .replace(/[【\[(（].*?[】\])）]/g, " ")
    .replace(/(中古|新品|美品|未使用|品切れ|送料無料|税込|限定|予約)/g, " ")
    .replace(/[!！?？★☆♪]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}
// crawler.js の isNewPurchasable を複製。
function isNewPurchasable(name, supplierName) {
  const s = String(name || ""), sup = String(supplierName || "");
  const saysNew = /新品|未使用/.test(s);
  const saysUsed = /中古|ジャンク|used|ユーザド|ユーズド|美品|良品|訳あり品|傷あり/i.test(s);
  const fleaOrAuction = /ヤフオク|ラクマ|メルカリ|オークション|フリマ/.test(sup);
  if (saysUsed && !saysNew) return false;
  if (saysNew) return true;
  if (fleaOrAuction) return false;
  return true;
}

// keepa_cache を全読み込みしてMap化（found_at付き）。
const cacheRows = await all("SELECT cache_key, result_json, found_at FROM keepa_cache");
const cache = new Map();
for (const r of cacheRows) {
  let v;
  try { v = JSON.parse(r.result_json); } catch { v = undefined; }
  cache.set(r.cache_key, { value: v, found_at: r.found_at });
}
function readCache(key) { return cache.has(key) ? cache.get(key).value : undefined; }

// lookupProduct のオフライン複製（キャッシュのみ・capacityConflictは省略=注記）。
function lookupOffline(item) {
  if (item && item.jan) {
    const byJan = readCache(`jan:${item.jan}`);
    if (byJan === undefined) return { stage: "UNCACHED" };
    if (byJan) {
      const codes = [...(byJan.eanList || []), ...(byJan.upcList || [])];
      const jm = classifyJanMatch({
        supplierName: item.name, supplierJan: item.jan, supplierModel: null,
        candidateTitle: byJan.title, candidateCodes: codes, candidateModel: null,
        janConfidence: item.janConfidence || "low",
      });
      if (jm.status === "JAN_CONFLICT") return { stage: "DROP_MATCH", status: "JAN_CONFLICT" };
      return { stage: "OK", info: { ...byJan, matchedBy: jm.autoEligible ? "jan" : "name", matchStatus: jm.status } };
    }
    // byJan===null → JAN見つからず。名前検索へフォールバック。
  }
  const key = `name:${cleanName(item && item.name).toLowerCase()}`;
  const byName = readCache(key);
  if (byName === undefined) return { stage: "UNCACHED" };
  if (!byName) return { stage: "KEEPA_MISS" }; // 照合したがAmazon商品ヒットせず
  const cls = classifyMatch({
    supplierName: item && item.name, supplierJan: (item && item.jan) || null,
    amazonTitle: byName.title, amazonJan: null,
  });
  if (cls.status === "CONFLICT" || cls.status === "NO_MATCH") return { stage: "DROP_MATCH", status: cls.status };
  let matchedBy = cls.status === "MODEL_VERIFIED" ? "model" : "name";
  const buy = Number(item && item.price) || 0;
  const amz = byName.conservativeSalePrice != null ? byName.conservativeSalePrice
    : byName.priceNew != null ? byName.priceNew : byName.price;
  const sanity = priceRatioSanity({ buyPrice: buy, salePrice: amz, verified: matchedBy });
  if (!sanity.ok && sanity.action === "reject") return { stage: "DROP_MATCH", status: "PRICE_ANOMALY_reject" };
  let matchStatus = cls.status;
  if (!sanity.ok && sanity.action === "downgrade") matchStatus = "PRICE_ANOMALY_REVIEW";
  return { stage: "OK", info: { ...byName, matchedBy, matchStatus } };
}

// ---- PART A: Amazon照合レイヤー（keepa_cache = 実照合ログ）----
console.log("========================================");
console.log(" PART A ： Amazon照合レイヤー（keepa_cache）");
console.log("========================================");
const lookups = cacheRows.filter((r) => !String(r.cache_key).startsWith("img:"));
// 日別件数
const byDay = {};
for (const r of lookups) {
  const d = String(r.found_at).slice(0, 10);
  byDay[d] = (byDay[d] || 0) + 1;
}
console.log("【照合キャッシュ 日別件数（img除く）】");
for (const d of Object.keys(byDay).sort()) console.log(`  ${d}: ${byDay[d]}`);
const days = Object.keys(byDay).sort();
const latestDay = days[days.length - 1];

function analyzeLookups(rows, label) {
  let jan = 0, name = 0, miss = 0, hit = 0, asin = 0, price = 0, consv = 0, amzOffer = 0, sales1 = 0;
  const prisk = [];
  let priskUsable = 0, low = 0, mid = 0, high = 0;
  for (const r of rows) {
    if (String(r.cache_key).startsWith("jan:")) jan++; else name++;
    let v; try { v = JSON.parse(r.result_json); } catch { v = null; }
    if (!v) { miss++; continue; }
    hit++;
    if (v.asin) asin++;
    if (v.price != null) price++;
    if (v.conservativeSalePrice != null) consv++;
    if (v.amazonOfferPresent) amzOffer++;
    if (v.monthlySales && v.monthlySales >= 1) sales1++;
    if (v.priceRiskUsable && v.priceRiskScore != null) {
      priskUsable++; prisk.push(v.priceRiskScore);
      if (v.priceRiskScore >= 70) high++; else if (v.priceRiskScore >= 40) mid++; else low++;
    }
  }
  console.log(`\n【${label}】照合=${rows.length}`);
  console.log(`  JANキー=${jan}  名前キー=${name}`);
  console.log(`  Amazon商品ヒット=${hit}（ヒット率${pct(hit, rows.length)}）／ヒットせず=${miss}`);
  console.log(`  ASIN取得=${asin}  価格取得=${price}  保守価格取得=${consv}  出品あり=${amzOffer}  月販1以上=${sales1}`);
  console.log(`  priceRisk使用可=${priskUsable}（low<40=${low} / mid40-69=${mid} / high>=70=${high}）`);
}
analyzeLookups(lookups, "全期間");
analyzeLookups(lookups.filter((r) => String(r.found_at).slice(0, 10) === latestDay), `最新日 ${latestDay}`);

// ---- PART B: 商品一致→利益ファネル（crawl_jobs items × 正本ロジック）----
console.log("\n\n========================================");
console.log(" PART B ： 商品一致→利益ファネル（items再採点）");
console.log("========================================");
const jobs = await all(
  "SELECT id, task_id, items_json, created_at FROM crawl_jobs WHERE items_json IS NOT NULL ORDER BY created_at DESC"
);
// task→supplier名/タスク名
const tasks = await all("SELECT id, name, supplier_id FROM tasks");
const sups = await all("SELECT id, name FROM suppliers");
const supById = Object.fromEntries(sups.map((s) => [s.id, s.name]));
const taskById = Object.fromEntries(tasks.map((t) => [t.id, t]));

// 監査対象：items_jsonを持つ全ジョブ（再現可能な母集団）。重複ジョブ(同taskの再走)も含め全量。
const F = { // funnel counters
  extracted: 0, newPass: 0, cached: 0, keepaHit: 0, asin: 0, matchRun: 0,
  janVerified: 0, modelVerified: 0, otherStatus: 0, consv: 0,
  net1500: 0, margin10: 0, roi15: 0, stress: 0, priskPass: 0,
  auto: 0, estimated: 0, review: 0, excluded: 0,
};
const dropReason = {}; // 原因ランキング
const statusDist = {};
const bySupplier = {}; // supplier→{extracted,keepaHit,verified,profitPass,estimated}
const byTask = {}; // task名→同上
const asinSeen = {}; // dedup
const nameSeen = {}; // dedup
let uncached = 0;

function bump(obj, k) { obj[k] = (obj[k] || 0) + 1; }
function supRec(name) {
  return (bySupplier[name] = bySupplier[name] || { extracted: 0, keepaHit: 0, verified: 0, profitPass: 0, estimated: 0, review: 0 });
}
function taskRec(name) {
  return (byTask[name] = byTask[name] || { extracted: 0, keepaHit: 0, verified: 0, estimated: 0, review: 0 });
}

for (const job of jobs) {
  const t = taskById[job.task_id] || {};
  const supplierName = supById[t.supplier_id] || t.name || `task${job.task_id}`;
  const taskName = t.name || `task${job.task_id}`;
  let items = [];
  try { items = JSON.parse(job.items_json || "[]"); } catch { items = []; }
  const sRec = supRec(supplierName), tRec = taskRec(taskName);
  for (const raw of items) {
    const it = { name: raw.name, price: raw.price, jan: raw.jan, image: raw.image, link: raw.link };
    F.extracted++; sRec.extracted++; tRec.extracted++;
    // stage1 新品判定
    if (!isNewPurchasable(it.name, supplierName)) { bump(dropReason, "NOT_NEW(中古/フリマ)"); continue; }
    F.newPass++;
    // stage2 照合（キャッシュ）
    const lk = lookupOffline(it);
    if (lk.stage === "UNCACHED") { uncached++; bump(dropReason, "UNCACHED(照合ログ無=再現不可)"); continue; }
    F.cached++;
    if (lk.stage === "KEEPA_MISS") { bump(dropReason, "NO_AMAZON_MATCH(ヒットせず)"); continue; }
    if (lk.stage === "DROP_MATCH") { bump(dropReason, `MATCH_REJECT(${lk.status})`); continue; }
    F.keepaHit++; sRec.keepaHit++; tRec.keepaHit++;
    const info = lk.info;
    if (info.asin) F.asin++;
    F.matchRun++;
    const ms = info.matchStatus;
    bump(statusDist, ms);
    if (ms === "JAN_VERIFIED") F.janVerified++;
    else if (ms === "MODEL_VERIFIED") F.modelVerified++;
    else F.otherStatus++;
    const verified = ms === "JAN_VERIFIED" || ms === "MODEL_VERIFIED";
    if (verified) { F; sRec.verified++; tRec.verified++; }
    // dedup計測
    if (info.asin) bump(asinSeen, info.asin);
    bump(nameSeen, cleanName(it.name).toLowerCase());
    // stage 保守価格
    const salePrice = info.conservativeSalePrice;
    if (!salePrice) { bump(dropReason, "CONSERVATIVE_PRICE_MISSING"); continue; }
    F.consv++;
    // 利益計算（正本・per-item Keepa率/手数料を使用）
    const refRate = info.keepaReferralRate != null ? info.keepaReferralRate : refRateDefault;
    const p = calculateProfit({
      salePrice: Number(salePrice), buyPrice: Number(it.price),
      referralRate: refRate, shipMethod: "FBA",
      fbaFee: { value: info.keepaFbaFee != null ? info.keepaFbaFee : 0, estimated: true },
      supplierShipping: undefined, inboundShipping: undefined, otherCost: 0,
    });
    const priceRisk = { score: info.priceRiskScore, usable: info.priceRiskUsable, level: info.priceRiskLevel };
    // 利益ファネル各段
    const netOk = p.grossProfit != null && p.grossProfit >= 1500;
    const marginOk = p.profitRate != null && p.profitRate >= 10;
    const roiOk = p.roi == null || p.roi >= 15;
    const d10 = p.stress.priceDrops.find((d) => Math.abs(d.drop - 0.1) < 1e-9);
    const f500 = p.stress.feeIncreases.find((f) => f.increase === 500);
    const stressOk = !!(d10 && d10.profitable && f500 && f500.profitable);
    const priskPass = priceRisk.usable && priceRisk.score != null && priceRisk.score <= 69;
    if (netOk) F.net1500++;
    if (netOk && marginOk) F.margin10++;
    if (netOk && marginOk && roiOk) F.roi15++;
    if (netOk && marginOk && roiOk && stressOk) F.stress++;
    if (netOk && marginOk && roiOk && stressOk && priskPass) F.priskPass++;
    // 最終ゲート
    const gate = classifyDeal({ profit: p, matchStatus: ms, priceRisk });
    if (gate.category === GATE_CATEGORY.AUTO_PROFIT) { F.auto++; sRec.estimated++; tRec.estimated++; }
    else if (gate.category === GATE_CATEGORY.ESTIMATED_PROFIT) { F.estimated++; sRec.estimated++; tRec.estimated++; }
    else if (gate.category === GATE_CATEGORY.MANUAL_REVIEW) { F.review++; sRec.review++; tRec.review++; }
    else { F.excluded++; }
    // 脱落原因（利益商品[A/B]に届かなかった理由）
    if (gate.category !== GATE_CATEGORY.AUTO_PROFIT && gate.category !== GATE_CATEGORY.ESTIMATED_PROFIT) {
      for (const rsn of gate.reasons) bump(dropReason, `GATE:${rsn}`);
    }
    if (verified) { /* placeholder */ }
    if (F.matchRun) { /* noop */ }
    void sRec; void tRec;
  }
}

function pct(a, b) { return b ? ((a / b) * 100).toFixed(1) + "%" : "-"; }
function line(label, n, prev) {
  const p = prev != null ? `  通過率${pct(n, prev)}  脱落${prev - n}` : "";
  console.log(`  ${label.padEnd(34, "　")} ${String(n).padStart(5)}${p}`);
}
console.log(`\n監査対象ジョブ数=${jobs.length}  抽出商品合計=${F.extracted}（items_jsonを持つ全ジョブ＝再現可能な母集団）`);
console.log("\n【ファネル（段階：件数 通過率 脱落数）】");
line("① 抽出商品", F.extracted);
line("② 新品判定 通過", F.newPass, F.extracted);
line("③ 照合ログあり(再現可)", F.cached, F.newPass);
line("④ Amazon商品ヒット", F.keepaHit, F.cached);
line("⑤ 一致判定 実行", F.matchRun, F.keepaHit);
line("⑥ JAN_VERIFIED", F.janVerified, F.matchRun);
line("⑦ MODEL_VERIFIED", F.modelVerified, F.matchRun);
console.log(`     （うち VERIFIED合計 = ${F.janVerified + F.modelVerified}）`);
line("⑧ 保守価格 取得", F.consv, F.keepaHit);
line("⑨ 利益1,500円以上", F.net1500, F.consv);
line("⑩ 利益率10%以上", F.margin10, F.net1500);
line("⑪ ROI15%以上", F.roi15, F.margin10);
line("⑫ ストレス合格", F.stress, F.roi15);
line("⑬ priceRisk合格", F.priskPass, F.stress);
console.log("  --- 最終ゲート区分 ---");
console.log(`  利益商品(A)=${F.auto}  推定利益候補(B)=${F.estimated}  要確認(C)=${F.review}  除外=${F.excluded}`);
console.log(`  UNCACHED(照合ログ無=再現不可)=${uncached}`);

console.log("\n【match_status 分布（照合実行 " + F.matchRun + "件）】");
for (const [k, v] of Object.entries(statusDist).sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${v}`);

console.log("\n【脱落原因ランキング（利益商品[A/B]に届かない理由）TOP15】");
const dr = Object.entries(dropReason).sort((a, b) => b[1] - a[1]);
const drTot = dr.reduce((s, x) => s + x[1], 0);
for (const [k, v] of dr.slice(0, 15)) console.log(`  ${String(v).padStart(5)}  ${pct(v, drTot).padStart(7)}  ${k}`);

console.log("\n【仕入先別】抽出 / ヒット / VERIFIED / 推定利益B / 要確認C");
for (const [k, r] of Object.entries(bySupplier).sort((a, b) => b[1].extracted - a[1].extracted)) {
  console.log(`  ${k.padEnd(16, "　")} 抽出${r.extracted} ヒット${r.keepaHit} VERIFIED${r.verified} B${r.estimated} C${r.review}`);
}
console.log("\n【タスク名(≒検索/カテゴリ)別】抽出 / ヒット / VERIFIED / B / C（上位12）");
for (const [k, r] of Object.entries(byTask).sort((a, b) => b[1].extracted - a[1].extracted).slice(0, 12)) {
  console.log(`  ${String(k).slice(0, 22).padEnd(22, "　")} 抽出${r.extracted} ヒット${r.keepaHit} VERIFIED${r.verified} B${r.estimated} C${r.review}`);
}

// 重複率
const asinDup = Object.values(asinSeen).filter((n) => n > 1).reduce((s, n) => s + (n - 1), 0);
const asinTotal = Object.values(asinSeen).reduce((s, n) => s + n, 0);
const nameDup = Object.values(nameSeen).filter((n) => n > 1).reduce((s, n) => s + (n - 1), 0);
const nameTotal = Object.values(nameSeen).reduce((s, n) => s + n, 0);
console.log("\n【重複浪費】（照合ヒットした商品内）");
console.log(`  ASIN重複: ユニーク${Object.keys(asinSeen).length} / 延べ${asinTotal} → 重複${asinDup}（${pct(asinDup, asinTotal)}）`);
console.log(`  正規化名重複: ユニーク${Object.keys(nameSeen).length} / 延べ${nameTotal} → 重複${nameDup}（${pct(nameDup, nameTotal)}）`);

// 効率KPI
const found = F.auto + F.estimated;
console.log("\n【効率KPI】");
console.log(`  ESTIMATED_PROFIT(B)件数 = ${F.estimated}  / AUTO(A) = ${F.auto}`);
console.log(`  VERIFIED商品数 = ${F.janVerified + F.modelVerified}`);
console.log(`  PROFIT_DISCOVERY_EFFICIENCY = 照合${F.matchRun} ÷ 利益候補${found} = ${found ? (F.matchRun / found).toFixed(0) : "∞（0件）"}`);
console.log("  ※小さいほど良い（1利益候補あたり必要照合数）");
process.exit(0);
