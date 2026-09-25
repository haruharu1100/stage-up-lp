// 漏えいした旧キーが本当に使えなくなったかを確認する（値は一切表示しない）。
//   secrets.env の OLD_* を使って実際に問い合わせ、「拒否された」なら失効済み。
//   使い方: set -a; . ~/.config/reseller-radar/secrets.env; set +a; node scripts/check-revocation.mjs
const out = {};
const same = (a, b) => a && b && String(a) === String(b);

// Keepa: 旧キーで /token（無料）を呼ぶ。エラーや 4xx なら失効。
if (process.env.OLD_KEEPA_KEY) {
  const r = await fetch("https://api.keepa.com/token?key=" + encodeURIComponent(process.env.OLD_KEEPA_KEY)).catch(() => null);
  let j = null;
  try { j = r ? await r.json() : null; } catch {}
  const alive = r && r.ok && j && typeof j.tokensLeft === "number" && !j.error;
  out.keepa = alive ? "旧キーはまだ有効（未失効）" : `失効を確認（HTTP ${r ? r.status : "接続失敗"}）`;
  out.keepa_replaced = same(process.env.OLD_KEEPA_KEY, process.env.KEEPA_KEY) ? "KEEPA_KEY が旧キーのまま" : "KEEPA_KEY は新しい値";
} else out.keepa = "OLD_KEEPA_KEY なし（確認済みで削除した可能性）";

// SP-API: 旧 refresh_token + 旧 client_secret で LWA トークン発行を試す。invalid_grant / invalid_client なら失効。
if (process.env.OLD_SP_REFRESH_TOKEN && process.env.OLD_SP_CLIENT_SECRET && process.env.OLD_SP_CLIENT_ID) {
  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: process.env.OLD_SP_REFRESH_TOKEN, client_id: process.env.OLD_SP_CLIENT_ID, client_secret: process.env.OLD_SP_CLIENT_SECRET });
  const r = await fetch("https://api.amazon.com/auth/o2/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body }).catch(() => null);
  let j = null;
  try { j = r ? await r.json() : null; } catch {}
  out.spapi = r && r.ok && j && j.access_token ? "旧の秘密・トークンの組はまだ有効（未失効）" : `失効を確認（${j && j.error ? j.error : "HTTP " + (r ? r.status : "接続失敗")}）`;
} else out.spapi = "OLD_SP_* なし";

console.log(JSON.stringify(out, null, 1));
process.exit(0);
