import { requireAdmin } from "@/lib/auth.mjs";
import { NextResponse } from "next/server";
import { all, run } from "@/lib/db";

export const runtime = "nodejs";

// 通知（トップ画面）。status='invalid'（再判定で失効）は通常表示しない。
//   ?hidden=1 … 手動で非表示にした通知 / ?invalid=1 … 失効した通知（理由つき）
export async function GET(req) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const { searchParams } = new URL(req.url);
  let rows;
  if (searchParams.get("invalid") === "1") {
    rows = await all("SELECT * FROM notifications WHERE status = 'invalid' ORDER BY invalidated_at DESC, id DESC LIMIT 300");
  } else {
    const hidden = searchParams.get("hidden") === "1" ? 1 : 0;
    rows = await all(
      "SELECT * FROM notifications WHERE hidden = ? AND COALESCE(status,'active') = 'active' ORDER BY found_at DESC, id DESC",
      [hidden]
    );
  }
  return NextResponse.json(rows, { headers: { "Cache-Control": "no-store" } });
}

export async function PUT(req) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const b = await req.json().catch(() => ({}));
  if (!b.id) return NextResponse.json({ error: "idが必要です。" }, { status: 400 });
  const hidden = b.hidden != null ? (b.hidden ? 1 : 0) : 1;
  await run("UPDATE notifications SET hidden = ? WHERE id = ? AND COALESCE(status,'active') = 'active'", [hidden, b.id]);
  return NextResponse.json({ ok: true });
}
