import { getSetting, getKeepaCache, setKeepaCache, recordKeepaCall } from "./db.js";
import { classifyMatch, classifyJanMatch, priceRatioSanity, extractPackCount, AUTO_ELIGIBLE_STATUSES, extractModelCandidates } from "./match.mjs";
import { analyzePrice, computeConservativeSalePrice } from "./price-risk.mjs";
import { calculateProfit, keepaFeesFrom } from "./profit.mjs";
import { packageDims } from "./breakeven.mjs";
import { amazonProvider, spLookupByJan, spSearchByTerm, spLookupByAsin, spFetchImageByAsin } from "./amazon-spapi.mjs";

async function getKey() {
  // ★2026-09-25: Keepaキーは公開DBに置かない。Macの secrets.env（環境変数 KEEPA_KEY）だけから読む。
  const key = (process.env.KEEPA_KEY || "").trim();
  if (!key) {
    throw new Error("Keepa APIキーが未設定です。設定画面でキーを登録してください。");
  }
  return key;
}

async function keepaFetch(url) {
  // Keepaはトークン不足時に応答を保留（長時間待機）することがある。
  // 1件で固まって全体が60秒で強制終了されるのを防ぐため、10秒で打ち切る。
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  let res;
  try {
    res = await fetch(url, { signal: controller.signal });
  } catch (e) {
    clearTimeout(timer);
    if (e && e.name === "AbortError") {
      throw new Error("Keepa照合がタイムアウトしました（10秒）。");
    }
    throw e;
  }
  clearTimeout(timer);
  if (!res.ok) {
    throw new Error(`Keepa APIエラー（HTTP ${res.status}）が発生しました。`);
  }
  const data = await res.json();
  // 実消費（Keepaが返す tokensConsumed）を記録する。推定ではなく実測。
  recordKeepaCall(data && data.tokensConsumed);
  return data;
}

// Keepaのproductオブジェクトから、価格・販売数・画像などを取り出す
function parseProduct(product) {
  if (!product) return null;

  const stats = product.stats || {};
  const current = stats.current || [];
  // Amazon.co.jp（domain=5）では、Keepaは価格を「円」でそのまま返す。
  const pos = (v) => (v != null && v > 0 ? Math.round(v) : null);

  // ★Keepa価格種別（第4フェーズ実測＋公式で確定）:
  //   current[0]=Amazon本体, current[1]=Marketplace New, current[2]=中古最安, current[18]=New Buy Box。
  // 利益計算の主価格は Marketplace New（current[1]）。Amazon本体は主価格に使わない。
  const marketNewPrice = pos(current[1]); // Marketplace New＝利益計算の主価格
  const amazonPrice = pos(current[0]); // Amazon本体（利益の主価格にはしない・競争リスク要素）
  const amazonOfferPresent = amazonPrice != null; // 本体在庫の有無（価格競争リスク）
  const priceUsed = pos(current[2]);

  // 従来互換の priceNew は Marketplace New に統一（Amazon本体へフォールバックさせない）。
  const priceNew = marketNewPrice;
  // 表示用 price（新品→中古→本体）。record自体は残すが利益判定は下の保守価格で行う。
  const price = marketNewPrice != null ? marketNewPrice : (priceUsed != null ? priceUsed : amazonPrice);
  if (price == null) return null;

  // ★注意：salesRankDrops30 は「30日間でランキングが下がった回数」であり、
  //   実売個数そのものではない（需要の“目安”指標）。UI/通知でも実販売数と断定しない。
  const salesRankDrops30 =
    stats.salesRankDrops30 != null ? stats.salesRankDrops30 : 0;
  // 既存判定ロジックとの後方互換のため monthlySales という名前も維持（中身は上記の目安値）。
  const monthlySales = salesRankDrops30;

  // Keepa候補側の識別子一覧（本当のJAN一致を検証するために使う）。
  // eanList=EAN/JAN、upcList=UPC。Keepaのレスポンスに含まれない場合は空配列。
  const eanList = Array.isArray(product.eanList) ? product.eanList.map(String) : [];
  const upcList = Array.isArray(product.upcList) ? product.upcList.map(String) : [];

  // Keepaのstats.current[3]はAmazonの売れ筋ランキング（SALESランク）。
  // -1（不明）や0は「順位なし」としてnullにする。判定ルールで「ランキング◯位以内」を扱うために公開する。
  const salesRank = current[3] != null && current[3] > 0 ? current[3] : null;

  const asin = product.asin || null;

  // ★Amazonのカテゴリー情報（食品/サプリ等の出品要承認カテゴリ除外に使う）。
  //   categoryTree=[{catId,name},...] の名前だけを配列で公開。欠損は空配列（でっち上げない）。
  const categoryTree = Array.isArray(product.categoryTree)
    ? product.categoryTree.map((c) => (c && c.name ? String(c.name) : "")).filter(Boolean)
    : [];
  const rootCategory = product.rootCategory != null ? product.rootCategory : null;
  const productGroup = product.productGroup || null;

  // 画像：Keepaの応答は imagesCSV から images 配列へ変わった（2026-09 実測）。両方に対応。
  let imageUrl = null;
  if (product.imagesCSV) {
    const file = String(product.imagesCSV).split(",")[0];
    if (file) imageUrl = `https://images-na.ssl-images-amazon.com/images/I/${file}`;
  } else if (Array.isArray(product.images) && product.images[0]) {
    const im = product.images[0];
    const file = im.l || im.m || im.s || null;
    if (file) imageUrl = `https://m.media-amazon.com/images/I/${file}`;
  }

  const productUrl = asin ? `https://www.amazon.co.jp/dp/${asin}` : null;

  // ★Keepaが返す手数料の推定値（カテゴリ別の販売手数料率／FBA配送代行手数料）。
  //   これで「一律10%・450円」から「商品ごとの推定」へ精度を上げる。
  //   ただしKeepaの推定＝確定ではないので、利益判定側では必ず estimated 扱いにする。
  const kfees = keepaFeesFrom(product);

  // 90日相場・値崩れ判定（取得できる範囲で。欠損は null のまま＝でっち上げない）
  let priceRisk = null;
  let priceMetrics = null;
  try {
    const analyzed = analyzePrice(product);
    priceMetrics = analyzed.metrics;
    priceRisk = analyzed.risk;
  } catch {
    priceRisk = null;
  }

  const avg30New = priceMetrics ? priceMetrics.avg30New : null;
  const avg90New = priceMetrics ? priceMetrics.avg90New : null;
  // 保守的販売想定価格＝利益計算の一次基準（Marketplace New と 30日平均の低い方）。
  // Marketplace New が欠損なら null＝自動仕入れ対象外（Amazon本体だけで利益判定しない）。
  const conservativeSalePrice = priceMetrics
    ? priceMetrics.conservativeSalePrice
    : computeConservativeSalePrice(marketNewPrice, avg30New);

  return {
    asin,
    price,
    priceNew, // = Marketplace New（current[1]）
    priceUsed,
    // ★利益計算はこの保守価格を使う（欠損なら自動仕入れ対象外）
    conservativeSalePrice,
    marketNewPrice, // Marketplace New価格（current[1]）
    amazonPrice, // Amazon本体価格（current[0]）＝競争リスク要素・主価格にしない
    amazonOfferPresent, // Amazon本体の出品有無
    monthlySales, // ★後方互換の名前。中身はランキング下落回数（販売個数ではない）
    rankDrops30: salesRankDrops30, // 30日間のランキング下落回数（需要の目安・販売個数ではない）
    // Amazonが表示する「過去1か月の購入数」（市場全体。自社の販売数ではない）。無ければ null。
    marketMonthlySold: product.monthlySold != null && Number(product.monthlySold) > 0 ? Number(product.monthlySold) : null,
    numberOfItems: product.numberOfItems != null && Number(product.numberOfItems) > 0 ? Number(product.numberOfItems) : null,
    packageQuantity: product.packageQuantity != null && Number(product.packageQuantity) > 0 ? Number(product.packageQuantity) : null,
    packageDims: packageDims(product), // 梱包寸法・重量（納品送料の目安用・無ければ null）
    brand: product.brand || null, // Keepaのブランド表記（出品許可のブランド集計用）
    model: product.model || null,
    partNumber: product.partNumber || null,
    salesRank,
    imageUrl,
    productUrl,
    title: product.title || "",
    // Amazonカテゴリー（食品/サプリ等の要承認カテゴリ除外用・欠損は空/null）
    categoryTree,
    rootCategory,
    productGroup,
    // 相場指標（円建て・欠損はnull）と値崩れリスク（0-100・高いほど危険）
    avg30: avg30New,
    avg90: avg90New,
    avg30New,
    avg90New,
    newOfferCount: priceMetrics ? priceMetrics.newOfferCount : null,
    amazonPresent: priceMetrics ? priceMetrics.amazonPresent : null,
    priceRiskScore: priceRisk ? priceRisk.score : null,
    priceRiskLevel: priceRisk ? priceRisk.level : null,
    priceRiskUsable: priceRisk ? priceRisk.usable : null,
    // JAN実照合用の識別子（本当にJANが一致したか検証するため）
    eanList,
    upcList,
    // ★Keepa由来の手数料推定（円/率）。欠損は null（＝設定の一律値にフォールバック）。
    keepaReferralRate: kfees.referralRate, // 例 0.104（＝10.4%）
    keepaReferralPercentage: kfees.referralPercentage, // 例 10.4
    keepaFbaFee: kfees.fbaFee, // FBA配送代行手数料の推定（円）
  };
}

// Keepa（domain=5 = Amazon.co.jp）でJAN（バーコード）から商品を照合する
export async function lookupByJan(jan) {
  if ((await amazonProvider()) === "spapi") return spLookupByJan(jan); // Keepa契約切れ対応: 切替点はこの4関数だけ
  const cacheKey = `jan:${jan}`;
  const cached = await getKeepaCache(cacheKey);
  if (cached !== undefined) return cached; // 前回の照合結果を再利用（null=見つからずも含む）

  const key = await getKey();
  const url = `https://api.keepa.com/product?key=${encodeURIComponent(
    key
  )}&domain=5&code=${encodeURIComponent(jan)}&stats=30&history=0`;
  const data = await keepaFetch(url);
  const product = data && data.products && data.products[0];
  const parsed = parseProduct(product);
  await setKeepaCache(cacheKey, parsed);
  return parsed;
}

// 文字列から容量（GB/TB/MBやSDカードの512等）を拾い、GB換算の集合で返す。
// 例: "512GB microSDXC" → {512}, "1TB SSD" → {1000}
function extractCapacities(s) {
  const set = new Set();
  const str = String(s || "");
  const re = /(\d+(?:\.\d+)?)\s*(TB|GB|MB)\b/gi;
  let m;
  while ((m = re.exec(str)) !== null) {
    const n = parseFloat(m[1]);
    if (!isFinite(n) || n <= 0) continue;
    const unit = m[2].toUpperCase();
    let gb;
    if (unit === "TB") gb = n * 1000;
    else if (unit === "MB") gb = n / 1000;
    else gb = n;
    set.add(Math.round(gb));
  }
  return set;
}

// 仕入れ元の商品名とAmazon側タイトルで、容量が食い違っていないか検査する。
// 食い違い（別容量・セット違い）なら true を返す。
function capacityConflict(supplierName, amazonTitle) {
  const a = extractCapacities(supplierName); // 仕入れ元
  const b = extractCapacities(amazonTitle); // Amazon
  // Amazon側に容量表記が無ければ判定しない（Amazonのタイトルは容量を省くことが多いため）。
  if (b.size === 0) return false;
  // Amazonは容量を明記しているのに、仕入れ元に容量が全く無い場合は要注意。
  // 例: 楽天「SD変換アダプタ（単品）」↔ Amazon「microSD 2GB + アダプタのセット」。
  // 中身（付属カードの有無・容量）が違う別商品・セット違いの疑いが強いので弾く。
  if (a.size === 0) return true;
  // 両方に容量表記あり → 共通する容量が一つも無ければ不一致。
  // TB↔GBの丸め差(1TB=1000 or 1024)を吸収して比較する。
  for (const x of a) {
    for (const y of b) {
      const hi = Math.max(x, y);
      const lo = Math.min(x, y);
      if (hi - lo <= Math.max(24, hi * 0.03)) return false; // 近ければ一致とみなす
    }
  }
  return true;
}

// 照合の信頼性チェックで無視する“売り文句・一般語”。
// これらが一致してもマッチ根拠にはしない（別商品でも共通しやすいため）。
const MATCH_STOPWORDS = new Set([
  "送料無料", "送料", "無料", "特売", "爆買", "母の日", "父の日", "ポイント",
  "クーポン", "セール", "最安", "限定", "新品", "中古", "未使用", "正規品",
  "保証", "対応", "当日", "発送", "あす楽", "翌日", "店内", "ランキング",
  "人気", "おすすめ", "激安", "得価", "在庫", "即納", "国内", "海外", "純正",
  "公式", "割引", "値下げ", "税込", "税抜", "本体", "予約", "時間", "連続",
  "獲得", "日本", "販売", "高品質", "プレゼント", "ギフト", "最新", "大容量",
  "for", "the", "and", "with", "new", "set", "pro", "max", "plus", "mini",
  // ↓ カテゴリの一般語。これらが共通してもマッチ根拠にしない
  //   （同じカテゴリの“別商品”でも共通しやすく、誤マッチの原因になるため）。
  "switch", "スイッチ", "nintendo", "ニンテンドー", "コントローラー", "controller",
  "プロコン", "ゲーム", "game", "ジャイロ", "センサー", "連射", "ワイヤレス",
  "wireless", "有線", "無線", "usb", "ケーブル", "cable", "充電", "アダプター",
  "adapter", "バッテリー", "battery", "スマホ", "スマートフォン", "タブレット",
  "イヤホン", "ヘッドホン", "スピーカー", "マウス", "キーボード", "モニター",
  "ライト", "led", "カメラ", "ケース", "カバー", "スタンド", "ホルダー", "pc",
  // ↓ ジャンル名そのもの（同じジャンルの全商品で共通するため根拠にしない）。
  //   これらを根拠にすると「同ジャンルの別商品」を誤って掴む主因になる。
  "microsd", "microsdカード", "sdカード", "sdxc", "sdhc", "sdメモリーカード",
  "メモリーカード", "メモリカード", "メモリ", "カード", "usbメモリ",
  "ssd", "hdd", "ポータブル", "外付け", "内蔵", "ドライブ",
  "プリンター", "プリンタ", "インク", "インクカートリッジ", "トナー",
  "ドライヤー", "ヘアドライヤー", "モバイルバッテリー", "充電器", "急速充電",
  "フィギュア", "ぬいぐるみ", "アダプタ", "変換", "高速",
]);

// 商品名を「意味のある単語」の集合に分解する（英数字・カタカナ・漢字のまとまり）。
function significantTokens(s) {
  const str = String(s || "").toLowerCase();
  const tokens = new Set();
  // 英数字（純粋な数字だけは除く。型番のような英数字混在は残す）
  for (const m of str.matchAll(/[a-z0-9]+/g)) {
    const t = m[0];
    if (/^\d+$/.test(t)) continue;
    if (t.length >= 2) tokens.add(t);
  }
  // カタカナ2文字以上、漢字2文字以上
  for (const m of str.matchAll(/[ァ-ヶー]{2,}/g)) tokens.add(m[0]);
  for (const m of str.matchAll(/[一-龠]{2,}/g)) tokens.add(m[0]);
  for (const w of MATCH_STOPWORDS) tokens.delete(w);
  return tokens;
}

// 仕入れ元の商品名から「型番らしい英数字混在コード」を取り出す（例: SPF-040, SDSQUNR128G）。
function modelCodes(s) {
  const out = new Set();
  const str = String(s || "").toLowerCase().replace(/[-_.\s]/g, "");
  for (const m of str.matchAll(/[a-z0-9]+/g)) {
    const t = m[0];
    if (t.length >= 5 && /[a-z]/.test(t) && /\d/.test(t)) out.add(t);
  }
  return out;
}

// 主要ブランドの表記ゆれをまとめる（英語表記／カタカナ／漢字を同じ1つの概念として扱う）。
// 「ブランド名だけ一致」を「2単語一致」と誤って数えないようにするため。
const BRAND_GROUPS = [
  ["sandisk", "サンディスク"],
  ["samsung", "サムスン", "サムソン"],
  ["kioxia", "キオクシア", "toshiba", "東芝"],
  ["transcend", "トランセンド"],
  ["buffalo", "バッファロー"],
  ["elecom", "エレコム"],
  ["logitec", "logicool", "ロジテック", "ロジクール"],
  ["sony", "ソニー"],
  ["panasonic", "パナソニック"],
  ["apple", "アップル"],
  ["anker", "アンカー"],
  ["hori", "ホリ"],
  ["nintendo", "ニンテンドー", "任天堂"],
  ["microsoft", "マイクロソフト"],
  ["western", "wd", "ウエスタンデジタル"],
  ["seagate", "シーゲート"],
  ["lexar", "レキサー"],
  ["verbatim", "バーベイタム"],
];
const BRAND_TOKEN = new Map();
for (const g of BRAND_GROUPS) for (const t of g) BRAND_TOKEN.set(t, g[0]);

// 容量・数値スペックだけの一致は「その商品ならでは」の根拠にしない（別商品でも一致しがち）。
function isSpecToken(t) {
  return /^\d+(gb|tb|mb|g|t|w|v|a|mah|mm|cm|inch|型|枚|本|個|色)$/.test(t);
}

// 仕入れ元名とAmazonタイトルが「同じ商品と言える程度に一致しているか」を判定する。
// 名前だけの照合は“似た別商品”を拾いやすい。特に「ブランド名だけ一致」で通すと、
// 同じメーカーの別モデルを掴んでしまう（例: SanDisk Ultra ↔ SanDisk SDCZ530）。
// そこで「モデル名・型番・製品ライン名」など“その商品ならでは”の語の一致を必須にする。
// 一致の“強さ”を返す。
//   "model"  … 型番が一致（ほぼ確実に同一商品）
//   "double" … 商品固有語が2つ以上一致（信頼度：高）
//   "brand1" … ブランド＋固有語1つが一致（信頼度：中）
//   null     … 不十分（別商品の疑い）
function nameMatchLevel(supplierName, amazonTitle) {
  const title = String(amazonTitle || "");
  if (!title) return null; // Amazon側の名前が取れないものは信用しない

  // 型番が両方に含まれていれば「確実に一致」とみなす（最優先）。
  const codes = modelCodes(supplierName);
  const titleFlat = title.toLowerCase().replace(/[-_.\s]/g, "");
  for (const c of codes) {
    if (titleFlat.includes(c)) return "model";
  }

  const a = significantTokens(supplierName);
  const b = significantTokens(amazonTitle);

  // 共通する単語を「ブランド」「容量などのスペック」「その他（＝商品固有）」に仕分ける。
  const sharedBrands = new Set();
  let sharedDistinct = 0; // ブランドでもスペックでもない“固有語”の共通数
  for (const t of a) {
    if (!b.has(t)) continue;
    if (BRAND_TOKEN.has(t)) {
      sharedBrands.add(BRAND_TOKEN.get(t));
    } else if (isSpecToken(t)) {
      // 容量等は根拠にしない
    } else {
      sharedDistinct++;
    }
  }

  // 固有語が2つ以上一致 → 同一商品とみなす（信頼度：高）。
  if (sharedDistinct >= 2) return "double";
  // ブランドが一致し、かつ固有語も1つ以上一致 → 同一商品の可能性（信頼度：中）。
  if (sharedBrands.size >= 1 && sharedDistinct >= 1) return "brand1";
  // それ以外（ブランドだけ／容量だけ／共通がほぼ無い）は信用しない。
  return null;
}

function nameMatchConfident(supplierName, amazonTitle) {
  return nameMatchLevel(supplierName, amazonTitle) !== null;
}

// 仕入れ先ページの商品名から不要語を取り除き、検索精度を上げる
function cleanName(name) {
  return String(name || "")
    .replace(/[【\[(（].*?[】\])）]/g, " ") // 括弧内（状態・付属など）を除去
    .replace(/(中古|新品|美品|未使用|品切れ|送料無料|税込|限定|予約)/g, " ")
    .replace(/[!！?？★☆♪]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

// ─────────────────────────────────────────────────────────────
// 商品名でAmazon候補を探す（2026-09-25 改修）。
//   旧実装は Keepa /search（10トークン）が返す約20件のうち先頭1件だけを使っていた。
//   → 返った候補を全件、識別子(JAN/型番)と属性(容量・入数・色・世代…)で評価し、
//     一致と言える候補が1つに絞れたときだけ採用する。複数残れば「要確認(NAME_AMBIGUOUS)」。
//   ★返った20件をそのまま一致商品として扱うことはしない。
// ─────────────────────────────────────────────────────────────
// 商品名から「型番で検索する語」を選ぶ（2026-09-25 高速化）。
//   同じ型番を複数の店舗が売っていても Keepa の検索（10トークン）は1回だけにし、結果を共有する。
//   形が型番らしい（medium以上）もののうち最も長いものを、区切り記号を残した元の表記で使う。
export function modelSearchTerm(name) {
  const cands = extractModelCandidates(name || "", null).filter((c) => c.confidence !== "low" && c.value.length >= 6);
  if (!cands.length) return null;
  const best = cands.sort((a, b) => b.value.length - a.value.length)[0];
  const raw = String(name).split(/[\s　、，,｜|（）()【】\[\]]+/).find((w) => w.toLowerCase().replace(/[^a-z0-9]/g, "") === best.value);
  return { term: raw || best.value, key: best.value };
}

export async function searchCandidatesByModel(name) {
  const m = modelSearchTerm(name);
  if (!m) return null;
  return searchCandidatesByTerm(m.term, `namelist:model:${m.key}`);
}

export async function searchCandidatesByName(name) {
  const term = cleanName(name);
  if (!term || term.length < 3) return [];
  return searchCandidatesByTerm(term, `namelist:${term.toLowerCase()}`);
}

async function searchCandidatesByTerm(term, cacheKey) {
  if ((await amazonProvider()) === "spapi") return spSearchByTerm(term, cacheKey);
  const cached = await getKeepaCache(cacheKey);
  if (cached !== undefined) return Array.isArray(cached) ? cached : [];

  const key = await getKey();
  const url = `https://api.keepa.com/search?key=${encodeURIComponent(key)}&domain=5&type=product&term=${encodeURIComponent(term)}&stats=30`;
  const data = await keepaFetch(url);
  let list = (data && Array.isArray(data.products) ? data.products : []).map(parseProduct).filter(Boolean);
  // products が無く asinList だけ返った場合は、上位10件をまとめて1回で取得（1商品1トークン）。
  if (!list.length && data && Array.isArray(data.asinList) && data.asinList.length) {
    const asins = data.asinList.slice(0, 10).map(encodeURIComponent).join(",");
    const pdata = await keepaFetch(`https://api.keepa.com/product?key=${encodeURIComponent(key)}&domain=5&asin=${asins}&stats=30&history=0`);
    list = (pdata && Array.isArray(pdata.products) ? pdata.products : []).map(parseProduct).filter(Boolean);
  }
  await setKeepaCache(cacheKey, list);
  return list;
}

// 旧API互換（呼び出し元が残っている場合用）：名前検索の結果から「採用できる1件」だけ返す。
export async function searchByName(name) {
  const list = await searchCandidatesByName(name);
  const sel = selectBestCandidate({ name }, list);
  return sel.chosen || null;
}

// Amazon側の入数（セット数）。numberOfItems → packageQuantity → タイトルの「N個セット」の順。
export function amazonPackCount(c) {
  if (c.numberOfItems && c.numberOfItems > 1) return c.numberOfItems;
  if (c.packageQuantity && c.packageQuantity > 1) return c.packageQuantity;
  const t = extractPackCount(c.title || "");
  return t && t > 1 ? t : null;
}

// 仕入れ側とAmazon側で入数が食い違うか（単品JAN ↔ 2個セットASIN 等）。
export function packMismatch(itemName, candidate) {
  const amz = amazonPackCount(candidate);
  if (!amz) return false;
  const sup = extractPackCount(itemName || "");
  return sup !== amz;
}

// 候補一覧を1件ずつ評価して、採用できる候補を選ぶ。
//   戻り値: { chosen, status, evaluated, viable, reason }
export function selectBestCandidate(item, list) {
  const evaluated = [];
  for (const c of list || []) {
    if (!c || !c.title) continue;
    const codes = [...(c.eanList || []), ...(c.upcList || [])];
    const janHit = item.jan && codes.some((x) => String(x).replace(/^0+/, "") === String(item.jan).replace(/^0+/, ""));
    // ★2026-09-26: 仕入れ側にJANがあり、候補側にもJAN/UPCが登録されているのに含まれない＝別商品。
    //   （実例: モバイルバッテリーのJANで充電スタンド、ファンジャケットのJANでファンベスト、テーブルのJANで丸のこを掴んでいた）
    if (item.jan && codes.length && !janHit) continue;
    const cls = classifyMatch({
      supplierName: item.name,
      supplierJan: item.jan || null,
      supplierModel: item.modelConfidence === "high" ? item.model : null,
      amazonTitle: c.title,
      amazonJan: janHit ? item.jan : null,
      amazonModel: c.model || c.partNumber || null,
    });
    if (cls.status === "CONFLICT" || cls.status === "NO_MATCH") continue;
    if (capacityConflict(item.name, c.title)) continue;
    const setDiff = packMismatch(item.name, c);
    evaluated.push({ c, cls, setDiff, score: cls.score - (setDiff ? 30 : 0) });
  }
  if (!evaluated.length) return { chosen: null, status: "NO_MATCH", evaluated: (list || []).length, viable: 0, reason: "候補全件で一致なし・属性衝突" };
  evaluated.sort((a, b) => b.score - a.score);
  const top = evaluated[0];
  const rivals = evaluated.filter((e) => e !== top && e.c.asin !== top.c.asin && e.score >= top.score - 5);
  let status = top.cls.status;
  let reason = top.cls.reason;
  if (top.setDiff) {
    status = "SET_MISMATCH";
    reason = "入数（セット数）が仕入れ側と食い違う";
  } else if (rivals.length) {
    status = "NAME_AMBIGUOUS";
    reason = `同程度に一致する別ASINが${rivals.length}件ある（1つに絞れない）`;
  }
  return {
    chosen: { ...top.c, _cls: top.cls },
    // 1つに絞れないとき、同程度に一致した別候補も返す（呼び出し側で全候補の採算を確認する）
    alternatives: rivals.map((e) => ({ ...e.c })),
    status,
    evaluated: (list || []).length,
    viable: evaluated.length,
    reason,
    score: top.score,
    conflicts: top.cls.conflicts || [],
  };
}

// ASINからAmazonの商品画像URLだけを取り直す（画像が無い候補だけ・1トークン）。
export async function fetchImageByAsin(asin) {
  if (!asin) return null;
  if ((await amazonProvider()) === "spapi") return spFetchImageByAsin(asin);
  const cacheKey = `img2:${asin}`;
  const cached = await getKeepaCache(cacheKey);
  if (cached !== undefined) return cached;
  const key = await getKey();
  const url = `https://api.keepa.com/product?key=${encodeURIComponent(key)}&domain=5&asin=${encodeURIComponent(asin)}&stats=0&history=0`;
  const data = await keepaFetch(url);
  const p = data && data.products && data.products[0];
  const parsed = p ? parseProduct({ ...p, stats: p.stats || { current: [0, 1] } }) : null;
  const img = parsed ? parsed.imageUrl : null;
  await setKeepaCache(cacheKey, img);
  return img;
}

// ASINで最新の商品情報を取る（再確認用。6時間キャッシュを共有）。
export async function lookupByAsin(asin, { fresh = false } = {}) {
  if (!asin) return null;
  if ((await amazonProvider()) === "spapi") return spLookupByAsin(asin, { fresh });
  const cacheKey = `asin:${asin}`;
  if (!fresh) {
    const cached = await getKeepaCache(cacheKey);
    if (cached !== undefined) return cached;
  }
  const key = await getKey();
  const data = await keepaFetch(`https://api.keepa.com/product?key=${encodeURIComponent(key)}&domain=5&asin=${encodeURIComponent(asin)}&stats=30&history=0`);
  const parsed = parseProduct(data && data.products && data.products[0]);
  await setKeepaCache(cacheKey, parsed);
  return parsed;
}

// 商品情報を取得する共通入口（JANがあればJAN優先、無ければ商品名で検索して全候補を評価）
export async function lookupProduct(item) {
  if (item && item.jan) {
    const byJan = await lookupByJan(item.jan);
    if (byJan) {
      const codes = [...(byJan.eanList || []), ...(byJan.upcList || [])];
      const jm = classifyJanMatch({
        supplierName: item.name,
        supplierJan: item.jan,
        supplierModel: item.modelConfidence === "high" ? item.model : null,
        candidateTitle: byJan.title,
        candidateCodes: codes,
        candidateModel: byJan.model || byJan.partNumber || null,
        janConfidence: item.janConfidence || "low",
      });
      if (jm.status === "JAN_CONFLICT") return null;
      let janMatchedBy = jm.autoEligible ? "jan" : "name";
      let janMatchStatus = jm.status;
      const janConflicts = [];
      // ★入数違い（単品JAN ↔ セットASIN）は自動一致にしない（受入試験 §14）。
      if (packMismatch(item.name, byJan)) {
        janMatchedBy = "name";
        janMatchStatus = "SET_MISMATCH";
        janConflicts.push("packCount");
      }
      const janBuy = Number(item && item.price) || 0;
      const janAmz = byJan.conservativeSalePrice != null ? byJan.conservativeSalePrice : byJan.priceNew != null ? byJan.priceNew : byJan.price;
      const janSanity = priceRatioSanity({ buyPrice: janBuy, salePrice: janAmz, verified: "jan" });
      if (!janSanity.ok && janSanity.action === "downgrade") {
        janMatchedBy = "name";
        janMatchStatus = "PRICE_ANOMALY_REVIEW";
        janConflicts.push("priceRatio");
      }
      return {
        ...byJan,
        matchedBy: janMatchedBy,
        matchStatus: janMatchStatus,
        productIdentityVerified: jm.productIdentityVerified,
        asinSelectionVerified: jm.asinSelectionVerified,
        matchScore: jm.status === "JAN_VERIFIED" ? 100 : jm.status === "JAN_VERIFIED_ASIN_REVIEW" ? 70 : 50,
        matchConflicts: janConflicts,
        candidatesEvaluated: 1,
      };
    }
  }
  // 型番で探せる商品は型番検索（店舗間で共有）。0件なら商品名で探す。
  let list = await searchCandidatesByModel(item && item.name);
  if (!list || !list.length) list = await searchCandidatesByName(item && item.name);
  const sel = selectBestCandidate(item || {}, list);
  if (!sel.chosen) return null;
  const byName = sel.chosen;
  let matchedBy = sel.status === "MODEL_VERIFIED" || sel.status === "JAN_VERIFIED" ? (sel.status === "JAN_VERIFIED" ? "jan" : "model") : "name";
  const buy = Number(item && item.price) || 0;
  const amz = byName.conservativeSalePrice != null ? byName.conservativeSalePrice : byName.priceNew != null ? byName.priceNew : byName.price;
  const sanity = priceRatioSanity({ buyPrice: buy, salePrice: amz, verified: matchedBy });
  if (!sanity.ok && sanity.action === "reject") return null;
  let matchStatus = sel.status;
  const conflicts = [...(sel.conflicts || [])];
  if (!sanity.ok && sanity.action === "downgrade") {
    matchedBy = "name";
    matchStatus = "PRICE_ANOMALY_REVIEW";
    conflicts.push("priceRatio");
  }
  if (!AUTO_ELIGIBLE_STATUSES.has(matchStatus)) matchedBy = "name";
  const { _cls, ...clean } = byName;
  return {
    ...clean,
    matchedBy,
    matchStatus,
    matchScore: sel.score,
    matchConflicts: conflicts,
    matchReason: sel.reason,
    candidatesEvaluated: sel.evaluated,
    candidatesViable: sel.viable,
    alternatives: sel.alternatives || [],
  };
}


// 設定値（推定の元）を1か所で読む。利益計算そのものは lib/profit.mjs に委譲する。
// 設定は1分間だけ覚えておく（1件ごとに7回DBへ問い合わせていたのを減らす・2026-09-25）
let _feeSettingsMemo = { at: 0, value: null };
async function feeSettings() {
  if (_feeSettingsMemo.value && Date.now() - _feeSettingsMemo.at < 60000) return _feeSettingsMemo.value;
  _feeSettingsMemo = { at: Date.now(), value: await loadFeeSettings() };
  return _feeSettingsMemo.value;
}
async function loadFeeSettings() {
  // 空文字＝未入力＝不明（UNKNOWN）。0円とは区別する。
  const numOrNull = async (k) => {
    const v = await getSetting(k);
    if (v == null || String(v).trim() === "") return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  return {
    referralRate: parseFloat((await getSetting("referral_rate")) || "10") / 100,
    fbaFee: parseInt((await getSetting("fba_fee")) || "450", 10),
    selfShipFee: parseInt((await getSetting("self_ship_fee")) || "300", 10),
    includeFees: ((await getSetting("include_fees")) || "1") === "1",
    // ↓所有者が根拠を持って入力する見積（2026-09-25〜）。未入力なら不明。
    inboundPerUnit: await numOrNull("inbound_ship_per_unit"),
    packingPerUnit: await numOrNull("packing_per_unit"),
    allowanceRatePct: await numOrNull("allowance_rate"),
  };
}

// 1商品の費用を「確認済み(KNOWN)／根拠付き見積(ESTIMATED)／未確認(UNKNOWN)」で組み立てる。
//   supplierShipping: 取得元が送料込み/送料無料と明示したときだけ 0円(KNOWN)。それ以外は不明。
export function resolveUnitCosts({ settings, salePrice, supplierShipping }) {
  const est = (v, source) => (v == null ? { status: "UNKNOWN", amount: null, source: source + "（未入力）" } : { status: "ESTIMATED", amount: Math.round(v), source });
  const ship = supplierShipping && supplierShipping.status === "KNOWN"
    ? { status: "KNOWN", amount: Number(supplierShipping.amount) || 0, source: supplierShipping.source || "取得元" }
    : { status: "UNKNOWN", amount: null, source: (supplierShipping && supplierShipping.source) || "仕入送料の情報なし" };
  return {
    supplierShipping: ship,
    inboundShipping: est(settings.inboundPerUnit, "所有者入力の納品送料見積"),
    packing: est(settings.packingPerUnit, "所有者入力の梱包費見積"),
    allowance: settings.allowanceRatePct == null
      ? { status: "UNKNOWN", amount: null, source: "返品・保管・値下がり引当（未入力）" }
      : { status: "ESTIMATED", amount: Math.round((Number(salePrice) || 0) * settings.allowanceRatePct / 100), source: `所有者入力の引当率${settings.allowanceRatePct}%` },
  };
}
const toProfitCost = (c) => (!c || c.status === "UNKNOWN" ? undefined : c.status === "KNOWN" ? c.amount : { value: c.amount, estimated: true });

// 販売価格・配送方法から「手数料(=仕入値を除く経費)」の推定額だけを返す。
// 内部で calculateProfit を使い、計算式を正本に一本化する。
export async function estimateFees(amazonPrice, shipMethod) {
  const s = await feeSettings();
  const input = buildProfitInput({
    salePrice: amazonPrice,
    buyPrice: 0,
    shipMethod,
    settings: s,
  });
  return calculateProfit(input).fees;
}

// 設定値と1件分の値から calculateProfit への入力を組み立てる（共通化）。
//  keepaFees: { referralRate, fbaFee } … Keepa由来の手数料推定。あればこれを
//  「推定値」として優先し、無ければ設定の一律値へフォールバックする。
function buildProfitInput({ salePrice, buyPrice, shipMethod, settings, keepaFees, confirmedFees, unitCosts }) {
  const isFBA = shipMethod === "FBA";
  if (!settings.includeFees) {
    // 手数料を含めない設定のときは、経費0で純粋に「売価−仕入値」を見る。
    return {
      salePrice,
      buyPrice,
      referralFee: 0,
      referralConfirmed: true,
      shipMethod,
      fbaFee: 0,
      fbaConfirmed: true,
      supplierShipping: 0,
      inboundShipping: 0,
      outboundShipping: 0,
      otherCost: 0,
    };
  }
  const kf = keepaFees || {};
  const cf = confirmedFees || {};
  // ★SP-APIで手数料の「実額」が取れていれば最優先で確定値として使う。
  //   販売手数料＝金額で渡し referralConfirmed:true、FBA手数料＝estimated:false。
  //   これにより計算クラスが PROFIT_ESTIMATED → PROFIT_CONFIRMED へ格上げされ得る。
  const hasConfirmedReferral = cf.confirmed === true && cf.referralFee != null;
  const hasConfirmedFba = cf.confirmed === true && cf.fbaFee != null;
  // 販売手数料率：Keepaのカテゴリ別率があればそれを優先（無ければ設定の一律値）。
  //   いずれも referralConfirmed は付けない＝推定(ESTIMATED)のまま（偽の精度を出さない）。
  const referralRate = kf.referralRate != null ? kf.referralRate : settings.referralRate;
  // FBA配送代行手数料：KeepaのpickAndPackFee推定があれば優先（無ければ設定の一律値）。
  const fbaFeeVal = kf.fbaFee != null ? kf.fbaFee : settings.fbaFee;
  return {
    salePrice,
    buyPrice,
    // 販売手数料：SP-API実額（確定）を最優先。無ければ率で推定。
    referralFee: hasConfirmedReferral ? cf.referralFee : undefined,
    referralConfirmed: hasConfirmedReferral ? true : undefined,
    referralRate: hasConfirmedReferral ? undefined : referralRate,
    shipMethod,
    // FBA配送代行手数料：SP-API実額(estimated:false)＞Keepa/設定の推定。
    fbaFee: isFBA
      ? hasConfirmedFba
        ? { value: cf.fbaFee, estimated: false }
        : { value: fbaFeeVal, estimated: true }
      : undefined,
    fbaConfirmed: isFBA && hasConfirmedFba ? true : undefined,
    // 自己発送のお客様配送料は設定値を使用（確定扱い＝ユーザーが入れた実費）。
    outboundShipping: isFBA ? undefined : settings.selfShipFee,
    // 仕入送料・納品送料・梱包・引当：確認済み/見積/未確認を区別（未確認は0円で利益を成立させない）。
    supplierShipping: unitCosts ? toProfitCost(unitCosts.supplierShipping) : undefined,
    inboundShipping: isFBA ? (unitCosts ? toProfitCost(unitCosts.inboundShipping) : undefined) : 0,
    packingCost: unitCosts ? toProfitCost(unitCosts.packing) : undefined,
    allowanceCost: unitCosts ? toProfitCost(unitCosts.allowance) : undefined,
    requireFullCosts: Boolean(unitCosts),
    otherCost: 0,
  };
}

// 巡回・判定で使う総合ジャッジ。既存の戻り値 {ok, profit, rate, fees} は互換維持し、
// 利益の確からしさ(profitClass 等)を追加で返す。計算は calculateProfit に一本化。
export async function judge(task, buyPrice, amazonPrice, monthlySales, keepaFees, confirmedFees, opts = {}) {
  const s = await feeSettings();
  // opts.supplierShipping が渡されたら（新パイプライン）費用をすべて必須として判定する。
  const unitCosts = opts && opts.fullCosts
    ? resolveUnitCosts({ settings: s, salePrice: amazonPrice, supplierShipping: opts.supplierShipping })
    : null;
  const input = buildProfitInput({
    salePrice: amazonPrice,
    buyPrice,
    shipMethod: task.ship_method,
    settings: s,
    keepaFees, // Keepa由来の手数料推定（あれば優先・無ければ設定値）
    confirmedFees, // SP-API由来の実額（あれば最優先で確定扱い）
    unitCosts,
  });
  const p = calculateProfit(input);

  const profit = p.grossProfit;
  const rate = p.profitRate; // %（小数第1位）
  const fees = p.fees;

  const rateOk = rate >= task.rate_min && rate <= task.rate_max;
  const amountOk = profit >= task.amount_min;

  let condOk;
  switch (task.cond_pattern) {
    case "RATE":
      condOk = rateOk;
      break;
    case "AMOUNT":
      condOk = amountOk;
      break;
    case "AND":
      condOk = rateOk && amountOk;
      break;
    case "OR":
      condOk = rateOk || amountOk;
      break;
    default:
      condOk = rateOk;
  }

  const salesOk = monthlySales >= (task.monthly_sales_min || 0);
  const ok = condOk && salesOk && profit > 0;

  return {
    ok,
    profit,
    rate,
    fees,
    // ↓ Phase7で追加（表示・監査用。既存の消費側は無視して差し支えない）
    profitClass: p.class,
    profitEstimated: p.estimated,
    roi: p.roi,
    breakevenSalePrice: p.breakevenSalePrice,
    feeStatus: p.feeStatus,
    riskLevel: p.riskLevel,
    autoBuyEligible: p.autoBuyEligible,
    // Phase3：合否ゲート(classifyDeal)へ渡すため計算結果の全体も返す。
    detail: p,
    unitCosts, // 費用ごとの 確認済み/見積/未確認 と根拠（画面の詳細に表示）
  };
}
