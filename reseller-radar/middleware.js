// 全ページ・全APIの入口でログインを確認する（1段目）。
// 各APIルートでも requireAdmin() で再確認する（2段目・middlewareを迂回された場合の保険）。
import { NextResponse } from "next/server";
import { verifySession, SESSION_COOKIE } from "./lib/session.mjs";

const PUBLIC_PATHS = new Set(["/login", "/api/auth/login", "/api/auth/logout"]);

export async function middleware(req) {
  const { pathname } = req.nextUrl;
  if (PUBLIC_PATHS.has(pathname)) return NextResponse.next();

  const token = req.cookies.get(SESSION_COOKIE)?.value;
  const ok = await verifySession(token);
  if (ok) {
    const res = NextResponse.next();
    res.headers.set("Cache-Control", "no-store");
    return res;
  }
  if (pathname.startsWith("/api/")) {
    return new NextResponse(JSON.stringify({ error: "ログインが必要です。" }), {
      status: 401,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
  const url = req.nextUrl.clone();
  url.pathname = "/login";
  url.search = "";
  return NextResponse.redirect(url);
}

export const config = {
  // 静的ファイル以外すべて
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
