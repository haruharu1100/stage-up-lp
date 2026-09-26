// =====================================================================
// 出品できるか（出品制限）の確認（2026-09-26・読み取り専用）
//   SP-API Listings Restrictions: GET /listings/2021-08-01/restrictions
//   出品者ID(SP_SELLER_ID)が必要。書き込み系は呼ばない。
//   戻り値: { status: "ALLOWED" | "RESTRICTED" | "APPROVAL_REQUIRED" | "UNKNOWN", reasons, http }
//   ※取れない・失敗は UNKNOWN（出品できる扱いにしない）
// =====================================================================
const HOST = "https://sellingpartnerapi-fe.amazon.com";
const MP = "A1VC38T7YXB528";
let _tok = { v: null, exp: 0 };

async function accessToken() {
  if (_tok.v && Date.now() < _tok.exp - 60000) return _tok.v;
  const r = await fetch("https://api.amazon.com/auth/o2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: (process.env.SP_REFRESH_TOKEN || "").trim(),
      client_id: (process.env.SP_CLIENT_ID || "").trim(),
      client_secret: (process.env.SP_CLIENT_SECRET || "").trim(),
    }),
  });
  if (!r.ok) throw new Error(`LWA HTTP ${r.status}`);
  const j = await r.json();
  _tok = { v: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return _tok.v;
}

// レスポンスから判定する純粋関数
export function parseRestrictions(j) {
  const list = (j && Array.isArray(j.restrictions)) ? j.restrictions : null;
  if (!list) return { status: "UNKNOWN", reasons: ["応答に restrictions が無い"] };
  if (!list.length) return { status: "ALLOWED", reasons: [] };
  const reasons = [];
  let approval = false;
  for (const r of list) {
    for (const x of r.reasons || []) {
      reasons.push(x.message || x.reasonCode || "制限あり");
      if (x.reasonCode === "APPROVAL_REQUIRED" || (x.links || []).length) approval = true;
    }
  }
  return { status: approval ? "APPROVAL_REQUIRED" : "RESTRICTED", reasons };
}

export async function getListingRestriction(asin, { conditionType = "new_new" } = {}) {
  const seller = (process.env.SP_SELLER_ID || "").trim();
  if (!seller) return { status: "UNKNOWN", reasons: ["出品者ID(SP_SELLER_ID)が未設定"], http: null };
  try {
    const t = await accessToken();
    const q = new URLSearchParams({ asin, sellerId: seller, marketplaceIds: MP, conditionType });
    const r = await fetch(`${HOST}/listings/2021-08-01/restrictions?${q}`, { headers: { "x-amz-access-token": t } });
    let j = null;
    try { j = await r.json(); } catch {}
    if (r.status !== 200) return { status: "UNKNOWN", reasons: [`HTTP ${r.status} ${j?.errors?.[0]?.code || ""}`.trim()], http: r.status };
    return { ...parseRestrictions(j), http: 200 };
  } catch (e) {
    return { status: "UNKNOWN", reasons: [String(e.message || e).slice(0, 120)], http: null };
  }
}
