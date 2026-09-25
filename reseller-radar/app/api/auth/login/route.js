import { NextResponse } from "next/server";
import { verifyPassword, authConfigured, loginRateLimited } from "@/lib/auth.mjs";
import { signSession, SESSION_COOKIE, SESSION_TTL_SEC } from "@/lib/session.mjs";

export const runtime = "nodejs";

// POST /api/auth/login { password } … 正しければ HttpOnly Cookie を発行する。
export async function POST(req) {
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
  if (loginRateLimited(ip)) {
    return NextResponse.json({ error: "試行回数が多すぎます。15分後にお試しください。" }, { status: 429 });
  }
  if (!authConfigured()) {
    return NextResponse.json({ error: "ログイン設定が未完了です（管理者が環境変数を設定してください）。" }, { status: 503 });
  }
  const body = await req.json().catch(() => ({}));
  const ok = verifyPassword(String(body.password || ""), process.env.ADMIN_PASSWORD_HASH);
  if (!ok) {
    await new Promise((r) => setTimeout(r, 800)); // 総当たりを遅らせる
    return NextResponse.json({ error: "パスワードが違います。" }, { status: 401 });
  }
  const token = await signSession();
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "strict",
    path: "/",
    maxAge: SESSION_TTL_SEC,
  });
  res.headers.set("Cache-Control", "no-store");
  return res;
}
