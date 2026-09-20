// =====================================================================
// Amazon SP-API（Product Fees API）連携 ― 販売手数料/FBA手数料の「実額」取得
// ---------------------------------------------------------------------
//  目的：これまで Keepa 推定 or 設定の一律値だった Amazon 手数料を、
//        Amazon 公式の見積API（getMyFeesEstimateForASIN）で「実額」に置き換える。
//        手数料が実額(KNOWN)になり利益額の精度が上がる。※満額の PROFIT_CONFIRMED
//        には仕入送料/納品送料も KNOWN である必要がある（送料未取得の間は REVIEW のまま）。
//
//  安全方針（最重要）：
//   ・未設定／機能フラグOFF／通信失敗／不正応答 は必ず null を返す。
//     → 呼び出し側は従来の推定手数料へフォールバックする（止めない・でっち上げない）。
//   ・確定できたときだけ confirmed:true を付ける（偽の精度を出さない）。
//   ・認証情報（client_secret / refresh_token）は絶対にログへ出さない。
//
//  必要な設定（設定画面でユーザー自身が入力）：
//   sp_client_id / sp_client_secret / sp_refresh_token / sp_marketplace(既定=JP)
//   feature_spapi_fees = "1" で有効化（既定 "0" = 無効＝従来どおり推定）。
//
//  ★2023年以降のSP-APIは AWS SigV4 署名が不要（LWAアクセストークンのみ）。
// =====================================================================
import { getSetting } from "./db.js";

// 日本(FE=極東リージョン)の既定。marketplaceId は Amazon.co.jp。
const REGION_ENDPOINT = {
  JP: { host: "https://sellingpartnerapi-fe.amazon.com", marketplaceId: "A1VC38T7YXB528", currency: "JPY" },
  US: { host: "https://sellingpartnerapi-na.amazon.com", marketplaceId: "ATVPDKIKX0DER", currency: "USD" },
  EU: { host: "https://sellingpartnerapi-eu.amazon.com", marketplaceId: "A1F83G8C2ARO7P", currency: "GBP" },
};
const LWA_TOKEN_URL = "https://api.amazon.com/auth/o2/token";

// LWAアクセストークンのメモリキャッシュ（有効期限まで再利用・秘密はここに保持しない）。
let _token = { value: null, expiresAt: 0 };

// 設定を読み、SP-API連携が「有効かつ必要情報が揃っているか」を返す。
// 揃っていなければ null（＝連携しない＝従来の推定にフォールバック）。
export async function spapiConfig() {
  const enabled = ((await getSetting("feature_spapi_fees")) || "0") === "1";
  if (!enabled) return null;
  const clientId = ((await getSetting("sp_client_id")) || process.env.SP_CLIENT_ID || "").trim();
  const clientSecret = ((await getSetting("sp_client_secret")) || process.env.SP_CLIENT_SECRET || "").trim();
  const refreshToken = ((await getSetting("sp_refresh_token")) || process.env.SP_REFRESH_TOKEN || "").trim();
  const region = ((await getSetting("sp_marketplace")) || "JP").trim().toUpperCase();
  const ep = REGION_ENDPOINT[region] || REGION_ENDPOINT.JP;
  if (!clientId || !clientSecret || !refreshToken) return null; // 情報不足＝連携しない
  return { clientId, clientSecret, refreshToken, ...ep };
}

// SP-APIが「設定・有効化済みか」だけを返す（値は返さない）。UI/診断用。
export async function isSpapiConfigured() {
  return (await spapiConfig()) != null;
}

async function fetchWithTimeout(url, opts = {}, ms = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// LWA refresh_token → access_token（1時間有効・期限まで再利用）。
async function getAccessToken(cfg) {
  const now = Date.now();
  if (_token.value && now < _token.expiresAt - 60000) return _token.value; // 期限1分前まで再利用
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: cfg.refreshToken,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
  });
  const res = await fetchWithTimeout(LWA_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) throw new Error(`LWA token error HTTP ${res.status}`);
  const j = await res.json();
  if (!j || !j.access_token) throw new Error("LWA token: access_token 欠落");
  _token = {
    value: j.access_token,
    expiresAt: now + (Number(j.expires_in) > 0 ? Number(j.expires_in) : 3600) * 1000,
  };
  return _token.value;
}

// Fees API の応答から referralFee / fbaFee（円）を取り出す純粋関数。
//  ・payload/直下 の両形に対応。Status!=Success や不足は null（でっち上げない）。
//  ・FeeType: ReferralFee＝販売手数料 / FBAFees(=配送代行) を FBA手数料として集計。
export function parseFeesResponse(resp) {
  const payload = resp && resp.payload ? resp.payload : resp;
  const result = payload && payload.FeesEstimateResult;
  if (!result || result.Status !== "Success") return null;
  const est = result.FeesEstimate;
  const list = est && Array.isArray(est.FeeDetailList) ? est.FeeDetailList : [];
  if (!list.length) return null;
  const amountOf = (d) => {
    const f = d && (d.FinalFee || d.FeeAmount);
    const v = f && Number(f.Amount);
    return isFinite(v) ? v : null;
  };
  let referralFee = null;
  let fbaFee = 0;
  let sawFba = false;
  for (const d of list) {
    const type = String(d && d.FeeType ? d.FeeType : "");
    const amt = amountOf(d);
    if (amt == null) continue;
    if (type === "ReferralFee") {
      referralFee = (referralFee || 0) + amt;
    } else if (/FBA|Fulfillment/i.test(type)) {
      fbaFee += amt;
      sawFba = true;
    }
  }
  if (referralFee == null) return null; // 販売手数料が取れないなら確定扱いにしない
  return {
    referralFee: Math.round(referralFee),
    fbaFee: sawFba ? Math.round(fbaFee) : null, // FBA手数料が無ければ null（0で握りつぶさない）
    total: est && est.TotalFeesEstimate ? Math.round(Number(est.TotalFeesEstimate.Amount)) : null,
    confirmed: true,
  };
}

// ASIN + 販売価格 から「実額手数料」を取得。
//  戻り値：{ referralFee, fbaFee, confirmed:true } または null（未設定/失敗）。
//  ★呼び出し側は null のとき従来の推定へフォールバックすること。
const _feeCache = new Map(); // `${asin}:${price}:${fba}` → 結果（プロセス内・短命）
export async function getConfirmedFees(asin, salePrice, shipMethod = "FBA") {
  if (!asin || !(Number(salePrice) > 0)) return null;
  const cfg = await spapiConfig();
  if (!cfg) return null; // 未設定/OFF＝連携しない

  const isFBA = shipMethod !== "self";
  const cacheKey = `${asin}:${Math.round(salePrice)}:${isFBA ? 1 : 0}`;
  if (_feeCache.has(cacheKey)) return _feeCache.get(cacheKey);

  try {
    const token = await getAccessToken(cfg);
    const url = `${cfg.host}/products/fees/v0/items/${encodeURIComponent(asin)}/feesEstimate`;
    const reqBody = {
      FeesEstimateRequest: {
        MarketplaceId: cfg.marketplaceId,
        IsAmazonFulfilled: isFBA,
        Identifier: `${asin}-${Date.now()}`,
        PriceToEstimateFees: {
          ListingPrice: { CurrencyCode: cfg.currency, Amount: Math.round(salePrice) },
        },
      },
    };
    const res = await fetchWithTimeout(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-amz-access-token": token,
      },
      body: JSON.stringify(reqBody),
    });
    if (!res.ok) {
      // 429(レート超過)や権限不足などは推定へフォールバック（止めない）。
      console.warn(`[spapi-fees] feesEstimate HTTP ${res.status}（推定へフォールバック）`);
      _feeCache.set(cacheKey, null);
      return null;
    }
    const json = await res.json();
    const parsed = parseFeesResponse(json);
    _feeCache.set(cacheKey, parsed);
    return parsed;
  } catch (e) {
    console.warn(`[spapi-fees] 取得失敗（推定へフォールバック）: ${e && e.message ? e.message : e}`);
    _feeCache.set(cacheKey, null);
    return null;
  }
}

// テスト用：内部キャッシュとトークンを初期化する。
export function _resetSpapiCaches() {
  _feeCache.clear();
  _token = { value: null, expiresAt: 0 };
}
