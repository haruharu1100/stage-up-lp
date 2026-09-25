import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth.mjs";
import { get } from "@/lib/db";
import { enqueueSearchRun, getRun, summarizeRun } from "@/lib/search-runs";

export const runtime = "nodejs";

// POST /api/reverify { findingId } … 価格・在庫の再確認を Mac ワーカーへ依頼する（202）。
export async function POST(req) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const b = await req.json().catch(() => ({}));
  const findingId = Number(b.findingId || 0);
  if (!findingId) return NextResponse.json({ error: "findingId が必要です。" }, { status: 400 });
  const f = await get("SELECT id FROM findings WHERE id = ?", [findingId]);
  if (!f) return NextResponse.json({ error: "候補が見つかりません。" }, { status: 404 });
  const r = await enqueueSearchRun({ source: "ui", kind: "reverify", target: { findingId } });
  return NextResponse.json({ runId: r.runId, reused: r.reused, run: await summarizeRun(await getRun(r.runId)) }, { status: 202 });
}
