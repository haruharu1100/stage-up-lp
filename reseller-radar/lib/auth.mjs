// =====================================================================
// サーバー側の認証・権限確認（Node実行のAPIルートで使う）。
// ---------------------------------------------------------------------
//   - パスワードは scrypt ハッシュ（環境変数 ADMIN_PASSWORD_HASH）とだけ照合する。
//     形式: "scrypt$<N>$<r>$<p>$<salt_b64>$<hash_b64>"
//   - ハッシュ・署名鍵はDBに置かない（旧デプロイの未認証APIから書き換えられるため）。
//   - 未設定なら全員拒否（fail closed）。
//   - middleware で弾いたうえで、各APIでも requireAdmin() を必ず通す（二重確認）。
// =====================================================================
import crypto from "node:crypto";
import { verifySession, readSessionCookie } from "./session.mjs";

function b64(buf) {
  return Buffer.from(buf).toString("base64");
}

export function hashPassword(password, { N = 16384, r = 8, p = 1 } = {}) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$${r}$${p}$${b64(salt)}$${b64(hash)}`;
}

export function verifyPassword(password, stored) {
  try {
    const parts = String(stored || "").split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt") return false;
    const [, N, r, p, saltB64, hashB64] = parts;
    const expected = Buffer.from(hashB64, "base64");
    const actual = crypto.scryptSync(String(password), Buffer.from(saltB64, "base64"), expected.length, {
      N: Number(N),
      r: Number(r),
      p: Number(p),
      maxmem: 64 * 1024 * 1024,
    });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function authConfigured(env = process.env) {
  return Boolean((env.ADMIN_PASSWORD_HASH || "").startsWith("scrypt$") && (env.SESSION_SECRET || "").length >= 32);
}

// 認証済みなら null、未認証なら 401 の Response を返す。
export async function requireAdmin(req, env = process.env) {
  const deny = () =>
    new Response(JSON.stringify({ error: "ログインが必要です。" }), {
      status: 401,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  if (!authConfigured(env)) return deny();
  const token = readSessionCookie(req && req.headers ? req.headers.get("cookie") : "");
  const ok = await verifySession(token, {}, env);
  return ok ? null : deny();
}

// ログイン試行の簡易レート制限（プロセス内）。総当たりを遅らせる目的。
const attempts = new Map();
export function loginRateLimited(ip, now = Date.now()) {
  const key = String(ip || "unknown");
  const list = (attempts.get(key) || []).filter((t) => now - t < 15 * 60 * 1000);
  list.push(now);
  attempts.set(key, list);
  return list.length > 10; // 15分に10回まで
}
