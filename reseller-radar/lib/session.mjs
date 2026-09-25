// =====================================================================
// 管理者セッションの署名・検証（Web Crypto のみ使用＝middleware(Edge)とNode両方で動く）
// ---------------------------------------------------------------------
//   - セッション値 = base64url(JSON{sub,exp,iat}) + "." + base64url(HMAC-SHA256)
//   - 署名鍵は環境変数 SESSION_SECRET（Vercelの環境変数に置く。DBには置かない＝
//     旧デプロイから書き換えられないようにするため）。
//   - SESSION_SECRET が無い/短い場合は「全員拒否」（fail closed）。
// =====================================================================

export const SESSION_COOKIE = "rr_session";
export const SESSION_TTL_SEC = 12 * 60 * 60; // 12時間

const enc = new TextEncoder();

function b64urlFromBytes(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function bytesFromB64url(str) {
  const s = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function sessionSecret(env = process.env) {
  const s = (env.SESSION_SECRET || "").trim();
  return s.length >= 32 ? s : null;
}

async function hmacKey(secret) {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

// セッション値を作る（ログイン成功時のみ呼ぶ）。
export async function signSession({ sub = "admin", now = Date.now(), ttlSec = SESSION_TTL_SEC } = {}, env = process.env) {
  const secret = sessionSecret(env);
  if (!secret) throw new Error("SESSION_SECRET が未設定です");
  const iat = Math.floor(now / 1000);
  const payload = b64urlFromBytes(enc.encode(JSON.stringify({ sub, iat, exp: iat + ttlSec })));
  const key = await hmacKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(payload)));
  return `${payload}.${b64urlFromBytes(sig)}`;
}

// セッション値を検証する。正しければ payload、だめなら null（理由は返さない）。
export async function verifySession(token, { now = Date.now() } = {}, env = process.env) {
  try {
    const secret = sessionSecret(env);
    if (!secret || !token || typeof token !== "string") return null;
    const [payload, sig] = token.split(".");
    if (!payload || !sig) return null;
    const key = await hmacKey(secret);
    const ok = await crypto.subtle.verify("HMAC", key, bytesFromB64url(sig), enc.encode(payload));
    if (!ok) return null;
    const data = JSON.parse(new TextDecoder().decode(bytesFromB64url(payload)));
    if (!data || data.sub !== "admin" || typeof data.exp !== "number") return null;
    if (data.exp * 1000 <= now) return null;
    return data;
  } catch {
    return null;
  }
}

// Cookie ヘッダ文字列から rr_session を取り出す。
export function readSessionCookie(cookieHeader) {
  const s = String(cookieHeader || "");
  for (const part of s.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === SESSION_COOKIE) return v.join("=");
  }
  return null;
}
