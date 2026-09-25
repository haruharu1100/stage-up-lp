// =====================================================================
// 取得元ごとの「使ってよい取得方法」の正本（Ver3.0 §6 / §16）。
// ---------------------------------------------------------------------
//   - 取得できた実績だけを根拠に「利用可能」とはしない。利用条件の確認状況を持つ。
//   - 公式APIは認証情報（Macの secrets.env）がそろったときだけ使う。
//   - HTMLの自動取得は、規約で禁止を確認したものは常に不可。未確認のものは
//     所有者が確認して環境変数 SOURCE_HTML_ALLOWED に supplier_id を列挙したときだけ可。
//   確認記録: docs/source-capabilities.md
// =====================================================================

export const TERMS = Object.freeze({
  PROHIBITED: "PROHIBITED", // 規約で禁止を確認済み
  UNVERIFIED: "UNVERIFIED", // 未確認
  OFFICIAL_API: "OFFICIAL_API", // 公式API（利用規約に従う前提）
});

// supplier_id → 取得方法の定義
export const SOURCE_POLICY = Object.freeze({
  3: {
    name: "楽天市場",
    html: TERMS.PROHIBITED, // 楽天ショッピングサービスご利用規約 第7条(7)「自動化された手段…商品ページ上の情報取得等を含む」
    api: { kind: "rakuten", envKeys: ["RAKUTEN_APP_ID", "RAKUTEN_ACCESS_KEY"] },
  },
  4: {
    name: "Yahoo!ショッピング",
    html: TERMS.UNVERIFIED, // 公式ページで自動取得の可否を確認できず（2026-09-25）
    api: { kind: "yahoo", envKeys: ["YAHOO_CLIENT_ID"] },
  },
  8: { name: "セブンネットショッピング", html: TERMS.UNVERIFIED, api: null },
  13: { name: "ヤフオク！", html: TERMS.UNVERIFIED, api: null },
});

function htmlAllowList(env) {
  return new Set(
    String(env.SOURCE_HTML_ALLOWED || "")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0)
  );
}

export function apiConfigured(supplierId, env = process.env) {
  const p = SOURCE_POLICY[supplierId];
  if (!p || !p.api) return false;
  return p.api.envKeys.every((k) => String(env[k] || "").trim().length > 0);
}

// どの方法で取得するかを決める。{ method: "api"|"html"|null, status, reason }
export function resolveAccess(supplierId, env = process.env) {
  const p = SOURCE_POLICY[supplierId];
  if (!p) {
    return { method: null, status: "NOT_CONNECTED", reason: "取得方法が未定義の仕入れ先" };
  }
  if (p.api && apiConfigured(supplierId, env)) {
    return { method: "api", kind: p.api.kind, status: "OK", reason: "公式API" };
  }
  if (p.html === TERMS.PROHIBITED) {
    return {
      method: null,
      status: p.api ? "WAITING_CREDENTIALS" : "PROHIBITED",
      reason: p.api
        ? `公式APIの認証情報待ち（${p.api.envKeys.join(", ")}）。HTML自動取得は規約で禁止`
        : "HTML自動取得は規約で禁止",
    };
  }
  if (htmlAllowList(env).has(Number(supplierId))) {
    return { method: "html", status: "OK", reason: "所有者が利用条件を確認済み（SOURCE_HTML_ALLOWED）" };
  }
  return {
    method: null,
    status: p.api ? "WAITING_CREDENTIALS" : "TERMS_UNVERIFIED",
    reason: p.api
      ? `公式APIの認証情報待ち（${p.api.envKeys.join(", ")}）。HTML自動取得は利用条件が未確認のため停止中`
      : "HTML自動取得は利用条件が未確認のため停止中（所有者確認後に SOURCE_HTML_ALLOWED へ追加）",
  };
}

// 商品詳細ページ(HTML)を取りに行ってよいホストか（JAN補完・価格の裏取り用）。
export function detailPageAllowed(url, env = process.env) {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  const allow = htmlAllowList(env);
  if (/rakuten\.co\.jp$/.test(host)) return false; // 規約で禁止
  if (/shopping\.yahoo\.co\.jp$|paypaymall\.yahoo\.co\.jp$/.test(host)) return allow.has(4);
  if (/omni7\.jp$/.test(host)) return allow.has(8);
  if (/auctions\.yahoo\.co\.jp$/.test(host)) return allow.has(13);
  return false;
}
