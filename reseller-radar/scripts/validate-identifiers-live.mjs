// ─────────────────────────────────────────────────────────────
// 実データ・ライブ検証：JAN/型番の安全取得（詳細ページenrich）＋照合再判定
//
// 目的（ユーザー指示）：
//   - 仕入れ元の実商品で、詳細ページから信頼できるJAN・正式型番を安全に取得できるか。
//   - サイト別のJAN取得率／正式型番取得率、HIGH/MEDIUM/LOW件数。
//   - 旧(全文regex/JAN無し)→新(詳細enrich)で match_status がどう変わるか。
//   - JAN_VERIFIED/MODEL_VERIFIED（AUTO対象）に誤商品(FALSE_PRODUCT)が混ざらないか。
//
// 本番DBには一切書き込まない（検証専用・読み取り＋一時照合のみ）。
// ─────────────────────────────────────────────────────────────
import { all } from "../lib/db.js";
import { enrichIdentifiers, isPrioritizedDetailHost } from "../lib/crawler.js";
import { lookupProduct } from "../lib/amazon.js";

const KEEPA_CAP = parseInt(process.env.KEEPA_CAP || "60", 10);
const ENRICH_CAP = parseInt(process.env.ENRICH_CAP || "140", 10);

function hostOf(u) {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}
function siteLabel(u) {
  const h = hostOf(u);
  if (h.includes("auctions.yahoo.co.jp")) return "ヤフオク";
  if (h.includes("shopping.yahoo.co.jp") || h.includes("paypaymall.yahoo.co.jp")) return "Yahoo";
  if (h.includes("rakuten.co.jp")) return "楽天";
  if (h.includes("7net.omni7") || h.includes("omni7")) return "セブン";
  if (h.includes("yodobashi.com")) return "ヨドバシ";
  if (h.includes("edion.com")) return "エディオン";
  if (h.includes("biccamera.com")) return "ビック";
  if (h.includes("mercari.com")) return "メルカリ";
  if (h.includes("fril.jp")) return "ラクマ";
  return h || "other";
}
function isNewPurchasable(name) {
  const s = String(name || "");
  if (/中古|ジャンク|used|ユーズド|美品|良品|訳あり品|傷あり/i.test(s) && !/新品|未使用/.test(s)) return false;
  return true;
}

// 実データ収集：直近の巡回結果からリンク付き商品を集める（リンクで重複排除）
const jobs = await all(
  "SELECT items_json FROM crawl_jobs WHERE length(items_json) > 100 ORDER BY id DESC LIMIT 12"
);
const byLink = new Map();
for (const j of jobs) {
  let arr = [];
  try {
    arr = JSON.parse(j.items_json);
  } catch {}
  if (!Array.isArray(arr)) continue;
  for (const it of arr) {
    if (!it || !it.link || byLink.has(it.link)) continue;
    byLink.set(it.link, { name: it.name, price: it.price, link: it.link });
  }
}
let items = [...byLink.values()];
console.log(`収集した実商品（重複排除後）: ${items.length}件`);

// サイト別集計の器
const perSite = {};
function bucket(site) {
  if (!perSite[site])
    perSite[site] = {
      total: 0,
      enriched: 0,
      janHigh: 0,
      janMed: 0,
      janLow: 0,
      janNone: 0,
      janAmbig: 0,
      modelHigh: 0,
      modelMedLow: 0,
      modelNone: 0,
    };
  return perSite[site];
}

// ── フェーズA：詳細ページenrich（Keepa不要）でJAN/型番取得率を測る ──
let enrichCount = 0;
const enriched = [];
for (const it of items) {
  const site = siteLabel(it.link);
  const b = bucket(site);
  b.total++;
  it.site = site;
  if (
    enrichCount < ENRICH_CAP &&
    isPrioritizedDetailHost(it.link) &&
    isNewPurchasable(it.name)
  ) {
    enrichCount++;
    try {
      await enrichIdentifiers(it);
      b.enriched++;
    } catch (e) {
      /* 失敗は無視（安全側） */
    }
  }
  // JAN分類
  if (it.janConfidence === "high") b.janHigh++;
  else if (it.jan) b.janMed++; // enrichはHIGHしか採用しないので通常発生しないが保険
  else b.janNone++;
  // 型番分類
  if (it.modelConfidence === "high") b.modelHigh++;
  else if (it.model) b.modelMedLow++;
  else b.modelNone++;
  enriched.push(it);
}

console.log(`\nenrich実行: ${enrichCount}件（優先仕入れ先の新品見込みのみ）`);
console.log("\n=== サイト別 JAN／正式型番 取得率 ===");
for (const [site, b] of Object.entries(perSite)) {
  const janRate = b.enriched ? ((b.janHigh / b.enriched) * 100).toFixed(1) : "-";
  const modelRate = b.enriched ? ((b.modelHigh / b.enriched) * 100).toFixed(1) : "-";
  console.log(
    `${site.padEnd(10)} 商品${String(b.total).padStart(3)} enrich${String(b.enriched).padStart(3)} ` +
      `JAN(HIGH)${String(b.janHigh).padStart(3)}=${janRate}% 型番(HIGH)${String(b.modelHigh).padStart(3)}=${modelRate}% ` +
      `型番(MID/LOW)${b.modelMedLow}`
  );
}

// HIGH/MEDIUM/LOW総件数（JAN）
const janHighAll = enriched.filter((x) => x.janConfidence === "high").length;
const modelHighAll = enriched.filter((x) => x.modelConfidence === "high").length;
const modelMidLowAll = enriched.filter((x) => x.model && x.modelConfidence !== "high").length;
console.log(`\nJAN HIGH合計=${janHighAll} / 型番 HIGH合計=${modelHighAll} / 型番 MID・LOW合計=${modelMidLowAll}`);

// ── フェーズB：照合（Keepa。上限つき。HIGH JAN取得品を優先） ──
console.log(`\n=== フェーズB：Amazon照合（Keepa 上限${KEEPA_CAP}件・HIGH JAN優先） ===`);
const highJan = enriched.filter((x) => x.janConfidence === "high");
const rest = enriched.filter((x) => x.janConfidence !== "high");
const toMatch = [...highJan, ...rest];

const statusDist = {};
let keepaCalls = 0;
let verifiedCount = 0;
let estProfitLike = 0; // salePriceが取れてAUTO対象になった件（利益ゲート前段の目安）
const autoRows = []; // AUTO対象（JAN_VERIFIED/MODEL_VERIFIED）→ 誤商品目視用
let stopped = null;

for (const it of toMatch) {
  if (keepaCalls >= KEEPA_CAP) break;
  keepaCalls++;
  let info;
  try {
    info = await lookupProduct(it);
  } catch (e) {
    const msg = e.message || String(e);
    if (msg.includes("429") || msg.includes("APIキー") || msg.includes("トークン")) {
      stopped = msg.slice(0, 80);
      break;
    }
    continue;
  }
  await new Promise((r) => setTimeout(r, 600));
  if (!info) {
    statusDist["(該当なし/除外)"] = (statusDist["(該当なし/除外)"] || 0) + 1;
    continue;
  }
  const st = info.matchStatus || "(unknown)";
  statusDist[st] = (statusDist[st] || 0) + 1;
  const isAuto = st === "JAN_VERIFIED" || st === "MODEL_VERIFIED";
  if (isAuto) {
    verifiedCount++;
    if (info.conservativeSalePrice) estProfitLike++;
    autoRows.push({
      site: it.site,
      name: (it.name || "").slice(0, 42),
      buy: it.price,
      jan: it.jan || "-",
      janConf: it.janConfidence || "-",
      model: it.model || "-",
      modelConf: it.modelConfidence || "-",
      asin: info.asin,
      title: (info.title || "").slice(0, 42),
      status: st,
      sale: info.conservativeSalePrice || null,
    });
  }
}

console.log(`Keepa照合実行: ${keepaCalls}件${stopped ? `（途中停止: ${stopped}）` : ""}`);
console.log("\n--- match_status 分布 ---");
for (const [k, v] of Object.entries(statusDist).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k.padEnd(26)} ${v}`);
}
console.log(`\nAUTO対象(VERIFIED)件数: ${verifiedCount} / うち保守販売価格あり: ${estProfitLike}`);

console.log("\n=== AUTO対象（JAN_VERIFIED/MODEL_VERIFIED）一覧＝誤商品(FALSE_PRODUCT)目視確認用 ===");
if (!autoRows.length) console.log("  （今回のライブ照合ではAUTO対象は0件）");
for (const r of autoRows) {
  console.log(
    `[${r.site}] ${r.status} JAN=${r.jan}(${r.janConf}) 型番=${r.model}(${r.modelConf})\n` +
      `   仕入「${r.name}」¥${r.buy}\n` +
      `   Amazon「${r.title}」ASIN=${r.asin} 保守売値=${r.sale ?? "-"}`
  );
}

process.exit(0);
