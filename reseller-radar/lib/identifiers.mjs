// ─────────────────────────────────────────────────────────────
// JAN・型番 抽出エンジン（構造化データ優先・純粋関数）
//
// 目的：仕入れ元ページから「確実な JAN / 型番」をできる限り拾う。
// 方針：信頼度の高い順に候補を集め、複数候補が食い違えば conflict を立てる。
//   優先順位：
//     1. 構造化データ  JSON-LD (gtin / gtin13 / gtin14 / gtin12 / gtin8 / mpn / sku / model / brand)
//     2. microdata / meta (itemprop=gtin13 / mpn / sku / model, meta[property])
//     3. スペック表・定義リスト（「JANコード」「型番」等のラベル）
//     4. タイトル
//     5. 本文の正規表現フォールバック
//
// 返り値はすべて {value, source, confidence} の候補配列で保持する。
// 値をでっち上げない。取得できなければ空配列。
// cheerio に依存（DB/通信には依存しない）。
// ─────────────────────────────────────────────────────────────

import * as cheerio from "cheerio";

// JAN(EAN13) チェックディジット検証
export function isValidJan13(code) {
  const s = String(code || "").replace(/\D/g, "");
  if (s.length !== 13) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const n = s.charCodeAt(i) - 48;
    sum += i % 2 === 0 ? n : n * 3;
  }
  const check = (10 - (sum % 10)) % 10;
  return check === s.charCodeAt(12) - 48;
}

// 8桁(EAN8) チェックディジット検証
export function isValidJan8(code) {
  const s = String(code || "").replace(/\D/g, "");
  if (s.length !== 8) return false;
  let sum = 0;
  for (let i = 0; i < 7; i++) {
    const n = s.charCodeAt(i) - 48;
    sum += i % 2 === 0 ? n * 3 : n;
  }
  const check = (10 - (sum % 10)) % 10;
  return check === s.charCodeAt(7) - 48;
}

// GTIN14 / UPC12 → JAN13 への寄せ（先頭0を落とす等）
function toJan13(raw) {
  let s = String(raw || "").replace(/\D/g, "");
  if (s.length === 14 && s[0] === "0") s = s.slice(1); // GTIN14 の先頭パディング
  if (s.length === 12) s = "0" + s; // UPC-A → EAN13
  return s;
}

const CONF = { structured: 0.98, microdata: 0.95, spec: 0.85, title: 0.6, body: 0.4 };

function pushJan(cands, rawValue, source) {
  const j = toJan13(rawValue);
  if (j.length === 13 && isValidJan13(j)) {
    cands.push({ value: j, source, confidence: CONF[source] ?? 0.4 });
    return;
  }
  const s8 = String(rawValue || "").replace(/\D/g, "");
  if (s8.length === 8 && isValidJan8(s8)) {
    cands.push({ value: s8, source, confidence: (CONF[source] ?? 0.4) - 0.05 });
  }
}

function pushModel(cands, rawValue, source) {
  const v = String(rawValue || "").trim();
  if (!v) return;
  // 明らかに型番でない長文（空白多数・50文字超）は除外
  if (v.length > 50 || (v.match(/\s/g) || []).length > 4) return;
  cands.push({ value: v, source, confidence: CONF[source] ?? 0.4 });
}

// JSON-LD を全て走査して Product ノードを集める
function collectJsonLd($) {
  const nodes = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).contents().text();
    if (!raw) return;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const stack = Array.isArray(parsed) ? [...parsed] : [parsed];
    while (stack.length) {
      const n = stack.pop();
      if (!n || typeof n !== "object") continue;
      if (Array.isArray(n)) {
        stack.push(...n);
        continue;
      }
      if (n["@graph"]) stack.push(...[].concat(n["@graph"]));
      nodes.push(n);
    }
  });
  return nodes;
}

function brandName(b) {
  if (!b) return null;
  if (typeof b === "string") return b;
  if (typeof b === "object") return b.name || null;
  return null;
}

// メイン：HTML と（任意で）プレーンテキストから JAN/型番/ブランド候補を抽出
export function extractIdentifiers(html, text = "") {
  const janCands = [];
  const modelCands = [];
  const brandCands = [];

  let $ = null;
  try {
    $ = cheerio.load(html || "");
  } catch {
    $ = null;
  }

  if ($) {
    // 1. JSON-LD 構造化データ
    for (const node of collectJsonLd($)) {
      const gtinKeys = ["gtin13", "gtin14", "gtin12", "gtin8", "gtin", "ean", "ean13"];
      for (const k of gtinKeys) {
        if (node[k] != null) pushJan(janCands, node[k], "structured");
      }
      if (node.mpn != null) pushModel(modelCands, node.mpn, "structured");
      if (node.model != null) pushModel(modelCands, node.model, "structured");
      if (node.sku != null) pushModel(modelCands, node.sku, "structured");
      const bn = brandName(node.brand);
      if (bn) brandCands.push({ value: String(bn), source: "structured", confidence: CONF.structured });
      // offers 内の gtin
      const offers = [].concat(node.offers || []);
      for (const of of offers) {
        if (of && typeof of === "object") {
          for (const k of gtinKeys) if (of[k] != null) pushJan(janCands, of[k], "structured");
          if (of.sku != null) pushModel(modelCands, of.sku, "structured");
        }
      }
    }

    // 2. microdata / meta
    $("[itemprop]").each((_, el) => {
      const prop = String($(el).attr("itemprop") || "").toLowerCase();
      const content = $(el).attr("content") || $(el).text();
      if (!content) return;
      if (/gtin(13|14|12|8)?$|^ean$/.test(prop)) pushJan(janCands, content, "microdata");
      else if (prop === "mpn") pushModel(modelCands, content, "microdata");
      else if (prop === "sku") pushModel(modelCands, content, "microdata");
      else if (prop === "model") pushModel(modelCands, content, "microdata");
      else if (prop === "brand") brandCands.push({ value: String(content).trim(), source: "microdata", confidence: CONF.microdata });
    });
    $('meta[property], meta[name]').each((_, el) => {
      const prop = String($(el).attr("property") || $(el).attr("name") || "").toLowerCase();
      const content = $(el).attr("content");
      if (!content) return;
      if (/gtin13|:ean|product:ean/.test(prop)) pushJan(janCands, content, "microdata");
      else if (/mpn|product:mfr_part_no/.test(prop)) pushModel(modelCands, content, "microdata");
      else if (/product:brand|og:brand/.test(prop)) brandCands.push({ value: String(content).trim(), source: "microdata", confidence: CONF.microdata });
    });

    // 3. スペック表・定義リスト（ラベル→値）
    $("tr, dl > div, li").each((_, el) => {
      const $el = $(el);
      let label = "";
      let value = "";
      const th = $el.find("th").first();
      const td = $el.find("td").first();
      const dt = $el.find("dt").first();
      const dd = $el.find("dd").first();
      if (th.length && td.length) {
        label = th.text();
        value = td.text();
      } else if (dt.length && dd.length) {
        label = dt.text();
        value = dd.text();
      } else {
        return;
      }
      label = label.replace(/\s+/g, "");
      value = value.trim();
      if (!value) return;
      if (/(jan|ean|バーコード|ＪＡＮ)/i.test(label)) pushJan(janCands, value, "spec");
      else if (/(型番|品番|モデル番号|メーカー品番|商品型番|model)/i.test(label)) pushModel(modelCands, value, "spec");
      else if (/(ブランド|メーカー|brand)/i.test(label)) brandCands.push({ value, source: "spec", confidence: CONF.spec });
    });
  }

  // 4–5. タイトル & 本文フォールバック（構造化で拾えなかった時の保険）
  const plain = text || ($ ? $("title").text() + " " + $("body").text() : "");
  // ラベル付き JAN（本文中「JANコード: 4901234567894」など）
  for (const m of plain.matchAll(/(?:jan|ean|ＪＡＮ)\s*(?:コード|code)?\s*[:：]?\s*([0-9\-]{8,17})/gi)) {
    pushJan(janCands, m[1], "spec");
  }
  // 素の13桁（4/45/49始まりを優先）
  for (const m of plain.matchAll(/\b(4[59]\d{11})\b/g)) pushJan(janCands, m[1], "body");
  for (const m of plain.matchAll(/\b(\d{13})\b/g)) pushJan(janCands, m[1], "body");
  // ラベル付き型番
  for (const m of plain.matchAll(/(?:型番|品番|モデル番号|model)\s*[:：]?\s*([A-Za-z0-9][A-Za-z0-9\-_.]{3,})/gi)) {
    pushModel(modelCands, m[1], "spec");
  }

  return {
    jan: dedupeByValue(janCands),
    model: dedupeByValue(modelCands),
    brand: dedupeByValue(brandCands),
  };
}

function dedupeByValue(cands) {
  const best = new Map();
  for (const c of cands) {
    const key = String(c.value).toLowerCase();
    const prev = best.get(key);
    if (!prev || c.confidence > prev.confidence) best.set(key, c);
  }
  return [...best.values()].sort((a, b) => b.confidence - a.confidence);
}

// 候補配列から採用する1値を選ぶ（最上位）。無ければ null。
export function bestValue(cands) {
  return cands && cands.length ? cands[0].value : null;
}

// ───────────────────────────────────────────────────────────
// 安全採用レイヤー（AUTO判定に使う識別子を1セットにまとめて返す）
//
// 方針（ユーザー指示）：
//   - source を HIGH/MEDIUM/LOW の3段に写像する。
//   - 全文フォールバック(body)・タイトル(title)由来は AUTO(JAN_VERIFIED)に使わせない。
//     → high = JSON-LD / microdata / ラベル付きスペック領域のみ。
//   - 高信頼で「異なる値」が複数あれば JAN_AMBIGUOUS（採用しない）。
//   - 取れなければ null。無理に推測しない。
// ───────────────────────────────────────────────────────────

// 数値confidence を持つ source を列挙(high/medium/low)に写像
export function tierOfSource(source) {
  if (source === "structured" || source === "microdata" || source === "spec") return "high";
  if (source === "title") return "medium";
  return "low"; // body（全文regex）ほか
}

// JAN候補配列から安全に1件を選ぶ。
//   status: OK（一意採用）/ AMBIGUOUS（複数の異なる高信頼値）/ NONE（無し）
function pickJanSafe(cands) {
  if (!cands || !cands.length) return { value: null, source: null, confidence: null, status: "NONE" };
  for (const tier of ["high", "medium", "low"]) {
    const group = cands.filter((c) => tierOfSource(c.source) === tier);
    if (!group.length) continue;
    const distinct = new Set(group.map((c) => c.value));
    if (distinct.size > 1) {
      // 同一段の中で値が食い違う＝どれが正しいか裏取り不能。採用しない。
      return { value: null, source: group[0].source, confidence: tier, status: "AMBIGUOUS" };
    }
    return { value: group[0].value, source: group[0].source, confidence: tier, status: "OK" };
  }
  return { value: null, source: null, confidence: null, status: "NONE" };
}

// 型番候補から最上位を選ぶ（confidence を列挙へ写像）。
function pickModelSafe(cands) {
  if (!cands || !cands.length) return { value: null, source: null, confidence: null };
  const c = cands[0];
  return { value: c.value, source: c.source, confidence: tierOfSource(c.source) };
}

// バリアント（色/容量/入数/サイズ）を本文・スペックから控えめに拾う。
// 取れないものは null（推測しない）。誤マッチ防止の補助情報。
function extractVariant(html, text, $doc) {
  const out = { color: null, capacity: null, packCount: null, size: null };
  let hay = String(text || "");
  if (!hay && $doc) {
    try {
      hay = $doc("body").text();
    } catch {
      hay = "";
    }
  }
  const cap = hay.match(/(\d+(?:\.\d+)?)\s?(TB|GB|MB|ml|mL|L|kg|g)\b/);
  if (cap) out.capacity = (cap[1] + cap[2]).replace(/\s+/g, "");
  const pk = hay.match(/(\d+)\s?(?:個入|個セット|本入|枚入|枚セット|パック入|パック|セット)/);
  if (pk) out.packCount = parseInt(pk[1], 10);
  const col = hay.match(/(?:カラー|色|color)\s*[:：]\s*([^\s、,。]{1,12})/i);
  if (col) out.color = col[1].trim();
  const sz = hay.match(/(?:サイズ|size)\s*[:：]\s*([^\s、,。]{1,12})/i);
  if (sz) out.size = sz[1].trim();
  return out;
}

// 仕入れ元ページから安全に採用できる識別子を1セットで返す。
//   { jan:{value,source,confidence,status}, model:{value,source,confidence},
//     brand:{value,source,confidence}, variant:{color,capacity,packCount,size},
//     autoEligibleJan }
// autoEligibleJan が true のときだけ JAN を AUTO(JAN_VERIFIED)照合に使ってよい。
export function extractProductIdentifiers(html, text = "") {
  const raw = extractIdentifiers(html, text);
  const jan = pickJanSafe(raw.jan);
  const model = pickModelSafe(raw.model);
  const brandCand = raw.brand && raw.brand[0] ? raw.brand[0] : null;
  const brand = brandCand
    ? { value: brandCand.value, source: brandCand.source, confidence: tierOfSource(brandCand.source) }
    : { value: null, source: null, confidence: null };

  let $doc = null;
  try {
    $doc = cheerio.load(html || "");
  } catch {
    $doc = null;
  }
  const variant = extractVariant(html, text, $doc);

  const autoEligibleJan = jan.confidence === "high" && jan.status === "OK" && !!jan.value;
  return { jan, model, brand, variant, autoEligibleJan };
}

// JAN 候補が複数の“異なる値”を含み矛盾しているか
export function hasJanConflict(janCands) {
  const distinct = new Set((janCands || []).map((c) => c.value));
  return distinct.size > 1;
}

// ───────────────────────────────────────────────────────────
// AI店長の「正価読み」：構造化データ(offers.price 等)からだけ価格を読む。
//
// 目的（ユーザー指示：必ず全部2重で確認する / AI店長とAI社員の2人で確認）：
//   AI社員 = 一覧カードの本文から拾った仕入れ価格（it.price。販促除去済みだが本文由来）。
//   AI店長 = 商品ページの「構造化された正価」だけを独立に読む。
//     → 本文・タイトル・販促バナーは一切見ない。だから「200円オフ」表示に
//        二度と騙されない（社員が万一騙されても店長が別ソースで気づける）。
//
// 拾う場所（信頼できる構造化データのみ）：
//   1. JSON-LD offers.price / lowPrice / highPrice
//   2. microdata [itemprop=price] の content / text
//   3. meta[itemprop=price] / meta[property=product:price:amount] / og:price:amount
//
// 返り値：正価の整数（円）または null。複数あれば「最も安い妥当値」を採る
//   （販売の主価格は通常いちばん安いofferなので、過大な値を仕入れ値と誤認しない）。
//   値をでっち上げない。読めなければ null（＝店長は確認できなかった）。
// ───────────────────────────────────────────────────────────
function toPriceInt(raw) {
  if (raw == null) return null;
  // "39,800円" "¥39800" "39800.00" いずれも数値部分だけ取る
  const s = String(raw).replace(/[,\s円¥￥]/g, "");
  const m = s.match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Math.round(parseFloat(m[0]));
  // 200円未満や非現実値は正価とみなさない（送料・端数・誤読の除去）
  if (!isFinite(n) || n < 200 || n > 99999999) return null;
  return n;
}

export function extractOfferPrice(html) {
  const prices = [];
  let $ = null;
  try {
    $ = cheerio.load(html || "");
  } catch {
    $ = null;
  }
  if (!$) return null;

  // 1. JSON-LD offers.price / lowPrice / highPrice
  for (const node of collectJsonLd($)) {
    const offers = [].concat(node.offers || []);
    for (const of of offers) {
      if (!of || typeof of !== "object") continue;
      for (const k of ["price", "lowPrice", "highPrice"]) {
        const v = toPriceInt(of[k]);
        if (v != null) prices.push(v);
      }
      // PriceSpecification 入れ子
      const spec = of.priceSpecification;
      if (spec && typeof spec === "object") {
        for (const sp of [].concat(spec)) {
          const v = toPriceInt(sp && sp.price);
          if (v != null) prices.push(v);
        }
      }
    }
    // 商品ノード直下に price を置く実装もある
    const direct = toPriceInt(node.price);
    if (direct != null && node.offers == null) prices.push(direct);
  }

  // 2. microdata [itemprop=price]
  $('[itemprop="price"]').each((_, el) => {
    const c = $(el).attr("content") || $(el).text();
    const v = toPriceInt(c);
    if (v != null) prices.push(v);
  });

  // 3. meta[itemprop=price] / product:price:amount / og:price:amount
  $('meta[itemprop="price"], meta[property], meta[name]').each((_, el) => {
    const key = String(
      $(el).attr("itemprop") || $(el).attr("property") || $(el).attr("name") || "",
    ).toLowerCase();
    if (!/(^price$|product:price:amount|og:price:amount)/.test(key)) return;
    const v = toPriceInt($(el).attr("content"));
    if (v != null) prices.push(v);
  });

  if (!prices.length) return null;
  // ★2026-09-25: 価格が複数あり食い違う（lowPrice〜highPrice のバリエーション幅や、
  //   関連商品の価格が混ざっている）ときは「対象バリエーションの価格は未確定」として null。
  //   以前は最安値を採用しており、安い色/容量の価格を対象商品の仕入れ値と誤認する恐れがあった。
  const lo = Math.min(...prices);
  const hi = Math.max(...prices);
  if (hi - lo > Math.max(50, Math.round(lo * 0.02))) return null;
  return lo;
}

// ───────────────────────────────────────────────────────────
// 二重確認ゲート：AI社員(一覧価格) と AI店長(構造化正価) を突き合わせる。
//   employeePrice … it.price（一覧カード由来。販促除去済み）
//   managerPrice  … extractOfferPrice() の構造化正価（無ければ null）
//
// 判定：
//   CONFIRMED  … 二人の読みが許容差内で一致（両者OK）。安心して利益商品に出せる。
//   REVISED    … 食い違うが店長は構造化正価を読めた → 店長の正価を採用し、
//                利益は正価で再計算する（社員の誤読を店長が直す）。
//   UNCONFIRMED… 店長が正価を読めなかった（構造化データ無し/取得失敗）。
//                裏取り不能 → 利益商品にはしない（要確認どまり）。
//
// 許容差：±2% かつ ±50円 のどちらか広い方までは「一致」とみなす（端数・送料込み差）。
// ───────────────────────────────────────────────────────────
export function crossCheckPrice(employeePrice, managerPrice) {
  const emp = Number(employeePrice) || 0;
  const mgr = Number(managerPrice) || 0;
  if (mgr <= 0) {
    return { status: "UNCONFIRMED", price: emp > 0 ? emp : null, employee: emp || null, manager: null };
  }
  if (emp <= 0) {
    // 社員が読めていない → 店長の正価を採用
    return { status: "REVISED", price: mgr, employee: null, manager: mgr };
  }
  const tol = Math.max(50, Math.round(mgr * 0.02));
  if (Math.abs(emp - mgr) <= tol) {
    return { status: "CONFIRMED", price: emp, employee: emp, manager: mgr };
  }
  // 食い違い → 構造化正価(店長)を正とし、利益はこの値で再計算させる
  return { status: "REVISED", price: mgr, employee: emp, manager: mgr };
}
