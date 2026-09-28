// =====================================================================
// ブランド別の出品可否と、Keepa照合前の配分（2026-09-27）
//   ・照合済みASINの出品制限（SP-API・読み取り）をブランド単位に集計する（brand_listing）
//   ・キューの商品名からブランドを推定し、配分クラスを付ける
//       SALE_OK   出品可能ブランド × 特価経路        … 初期配分60%
//       APPLY     出品許可が必要なブランド          … 20%（申請候補表を作るため）
//       EXPLORE   ブランド未確認（新規探索）        … 20%
//       OK_NORMAL 出品可能ブランド × 通常経路        … SALE_OK が空のときの代わり
//       BLOCKED   出品できないブランド              … 他が空のときだけ
// =====================================================================

export function normBrand(s) {
  return String(s || "").normalize("NFKC").toLowerCase().replace(/[\s　・･\-_.,'’"&＆!！?？()（）\[\]【】「」\/]+/g, "");
}

// Keepaのブランド表記から別名を作る（例: "象印マホービン(ZOJIRUSHI)" → 象印マホービン / zojirushi）
export function brandAliases(label) {
  const raw = String(label || "").normalize("NFKC");
  const parts = raw.split(/[()（）\/／,、]+/).map((x) => normBrand(x)).filter(Boolean);
  const all = new Set([normBrand(raw), ...parts]);
  return [...all].filter((a) => (/^[a-z0-9]+$/.test(a) ? a.length >= 3 : a.length >= 2));
}

// 商品名に含まれる既知ブランドを探す（最も長い別名で一致したもの）。index: [{key, aliases}]
export function guessBrandKey(name, index) {
  const n = normBrand(name);
  if (!n) return null;
  let best = null;
  for (const b of index || []) {
    for (const a of b.aliases || []) {
      if (a && n.includes(a) && (!best || a.length > best.len)) best = { key: b.key, len: a.length };
    }
  }
  return best ? best.key : null;
}

// ブランドの状態（ASINごとの結果の集計から）
export function brandStatus(b) {
  if (!b) return "UNKNOWN";
  const ok = Number(b.allowed || 0), ap = Number(b.approval || 0), rs = Number(b.restricted || 0);
  if (ok > 0 && ap + rs === 0) return "ALLOWED";
  if (ap > 0 && ok === 0) return "APPROVAL_REQUIRED";
  if (rs > 0 && ok === 0 && ap === 0) return "RESTRICTED";
  if (ok > 0) return "MIXED";
  return "UNKNOWN";
}

// 配分に使う状態（2026-09-27）: 商品により異なるブランドは多数派で決める
//   （例: エレコム 出品可能2・許可が必要68 → 許可が必要として扱う）
export function allocStatus(b) {
  if (!b) return "UNKNOWN";
  const ok = Number(b.allowed || 0), ap = Number(b.approval || 0), rs = Number(b.restricted || 0);
  if (ok > 0 && ok >= ap + rs) return "ALLOWED";
  if (ap > 0 && ap >= rs) return "APPROVAL_REQUIRED";
  if (rs > 0) return "RESTRICTED";
  return "UNKNOWN";
}

// 配分クラス（2026-09-27 改）: 「出品可能」の枠に入れるのは、対象ASINについて
//   この出品者・日本市場・新品で出品制限の確認に成功し、制限が無かったもの（asinStatus=ALLOWED）だけ。
//   ブランドの多数派（brandHint）は探索の順番の参考にだけ使い、出品可能とは扱わない。未確認・エラーは「不明」。
export function allocClassOf(route, asinStatus, brandHint = null) {
  if (asinStatus === "ALLOWED") return { cls: route === "SALE" ? "SALE_OK" : "OK_NORMAL", basis: "ASIN" };
  if (asinStatus === "APPROVAL_REQUIRED") return { cls: "APPLY", basis: "ASIN" };
  if (asinStatus === "RESTRICTED") return { cls: "BLOCKED", basis: "ASIN" };
  if (brandHint === "APPROVAL_REQUIRED") return { cls: "APPLY", basis: "BRAND_HINT" };
  return { cls: "EXPLORE", basis: brandHint ? "BRAND_HINT" : "NONE" };
}

// 初期配分 60/20/20 を10枠の並びにしたもの。各枠が空なら後ろの代わりを順に使う。
export const DEFAULT_SHARES = { SALE_OK: 60, APPLY: 20, EXPLORE: 20 };
export function slotPattern(shares = DEFAULT_SHARES) {
  const out = [];
  const total = Object.values(shares).reduce((a, b) => a + b, 0) || 100;
  const SLOTS = Object.keys(shares).length > 3 ? 20 : 10;
  for (const [k, v] of Object.entries(shares)) for (let i = 0; i < Math.round((v / total) * SLOTS); i++) out.push(k);
  // 交互に並べる（A,A,B,A,C,A,A,B,A,C 型）
  const order = [];
  const pools = Object.fromEntries(Object.keys(shares).map((k) => [k, out.filter((x) => x === k).length]));
  while (order.length < out.length) {
    for (const k of Object.keys(pools).sort((a, b) => pools[b] - pools[a])) {
      if (pools[k] > 0) { order.push(k); pools[k]--; break; }
    }
    // 最多クラスが連続しすぎないよう、他クラスに残りがあれば1つ挟む
    const other = Object.keys(pools).find((k) => k !== order[order.length - 1] && pools[k] > 0 && order.slice(-2).every((x) => x === order[order.length - 1]));
    if (other) { order.push(other); pools[other]--; }
  }
  return order;
}
export const FALLBACK = {
  REVERSE: ["REVERSE", "SALE_OK", "OK_NORMAL", "EXPLORE", "APPLY", "BLOCKED"],
  ANY: ["SALE_OK", "OK_NORMAL", "APPLY", "EXPLORE", "REVERSE", "BLOCKED"],
  SALE_OK: ["SALE_OK", "OK_NORMAL", "EXPLORE", "APPLY", "REVERSE", "BLOCKED"],
  APPLY: ["APPLY", "EXPLORE", "SALE_OK", "OK_NORMAL", "REVERSE", "BLOCKED"],
  EXPLORE: ["EXPLORE", "SALE_OK", "OK_NORMAL", "APPLY", "REVERSE", "BLOCKED"],
};
