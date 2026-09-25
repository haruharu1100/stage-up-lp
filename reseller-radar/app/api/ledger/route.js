import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth.mjs";
import { importPurchases, importAmazonReport, realizedProfitByMonth } from "@/lib/ledger.mjs";
import { run } from "@/lib/db";

export const runtime = "nodejs";

// GET … 月別の実現利益（販売済みだけ・未販売在庫とポイントは含めない）
export async function GET(req) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  return NextResponse.json({ months: await realizedProfitByMonth() }, { headers: { "Cache-Control": "no-store" } });
}

// POST { kind: "purchases" | "amazon" | "opex", csv?, month?, amount?, note? }
export async function POST(req) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const b = await req.json().catch(() => ({}));
  if (b.kind === "purchases") return NextResponse.json(await importPurchases(String(b.csv || "")));
  if (b.kind === "amazon") return NextResponse.json(await importAmazonReport(String(b.csv || "")));
  if (b.kind === "opex") {
    if (!/^\d{4}-\d{2}$/.test(String(b.month || "")) || !Number.isFinite(Number(b.amount))) {
      return NextResponse.json({ error: "month(YYYY-MM) と amount が必要です" }, { status: 400 });
    }
    await run(
      "INSERT INTO opex_monthly (month, amount, note, updated_at) VALUES (?, ?, ?, datetime('now')) ON CONFLICT(month) DO UPDATE SET amount=excluded.amount, note=excluded.note, updated_at=excluded.updated_at",
      [b.month, Math.round(Number(b.amount)), String(b.note || "").slice(0, 200)]
    );
    return NextResponse.json({ ok: true });
  }
  return NextResponse.json({ error: "kind が不正です" }, { status: 400 });
}
