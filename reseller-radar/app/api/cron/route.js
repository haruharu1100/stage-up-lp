import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth.mjs";

export const runtime = "nodejs";

// 2026-09-25 停止：Vercel上から仕入れ先サイトを直接読みに行く旧経路は廃止した。
//   理由: ①60秒制限で取りこぼす ②仕入れ先の利用条件（楽天は許可なき自動取得を禁止）
//         ③未認証で誰でも巡回を起動できた。
//   検索は「利益商品を検索」（/api/search → Mac常駐ワーカー）だけを使う。
async function gone(req) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  return NextResponse.json(
    { error: "この旧経路は停止しました。「利益商品を検索」を使ってください。", gone: true },
    { status: 410 }
  );
}
export const GET = gone;
export const POST = gone;
