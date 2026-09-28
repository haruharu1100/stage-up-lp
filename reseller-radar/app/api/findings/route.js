import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth.mjs";
import { all, get } from "@/lib/db";
import { expireFinding } from "@/lib/reverify.mjs";
import { maxBuyPrice } from "@/lib/breakeven.mjs";

export const runtime = "nodejs";

const ORDER = `CASE display_category WHEN 'VERIFIED_PROFIT' THEN 0 WHEN 'CONDITIONAL' THEN 1 WHEN 'APPLY_CANDIDATE' THEN 2 WHEN 'MANUAL_REVIEW' THEN 3 ELSE 4 END`;

// GET /api/findings            … 有効な候補（再確認済み・条件付き・要確認）。失効・除外は出さない。
// GET /api/findings?view=expired … 失効した候補（理由つき・履歴確認用）
// GET /api/findings?id=123     … 1件の詳細（費用の内訳・同じ商品の他店舗・状態の履歴）
export async function GET(req) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const { searchParams } = new URL(req.url);
  const id = Number(searchParams.get("id") || 0);
  if (id) {
    const f = await get("SELECT f.*, t.name AS task_name FROM findings f LEFT JOIN tasks t ON t.id = f.task_id WHERE f.id = ?", [id]);
    if (!f) return NextResponse.json({ error: "見つかりません" }, { status: 404 });
    const offers = f.asin
      ? await all(
          `SELECT id, supplier_name, product_name, buy_price, profit, display_category, source_url, in_stock, supplier_observed_at, expired_at
           FROM findings WHERE asin = ? ORDER BY (expired_at IS NULL) DESC, buy_price ASC`,
          [f.asin]
        )
      : [];
    const history = await all(
      "SELECT old_status, new_status, reason_code, reason_text, decided_by, decided_at FROM candidate_status_log WHERE target = 'findings' AND target_id = ? ORDER BY id DESC",
      [id]
    );
    // 検討できる仕入れ値の上限（未確認費用0円の場合・全ゲート）と、今の仕入れ値での未確認費用の許容額
    const econ = f.asin ? await get("SELECT sale_price, costs_ex_buy, observed_at FROM asin_economics WHERE asin = ?", [f.asin]) : null;
    const maxBuy = econ ? { value: maxBuyPrice(econ.sale_price, econ.costs_ex_buy), salePrice: econ.sale_price, observedAt: econ.observed_at } : null;
    return NextResponse.json({ finding: f, offers, history, maxBuy }, { headers: { "Cache-Control": "no-store" } });
  }
  const view = searchParams.get("view");
  const where =
    view === "expired"
      ? "display_category = 'EXPIRED'"
      : "display_category IN ('VERIFIED_PROFIT','CONDITIONAL','MANUAL_REVIEW','APPLY_CANDIDATE') AND expired_at IS NULL";
  const rows = await all(
    `SELECT f.*, t.name AS task_name,
            (SELECT COUNT(*) FROM findings o WHERE o.asin = f.asin AND o.expired_at IS NULL AND o.display_category <> 'EXCLUDED') AS offer_count
     FROM findings f LEFT JOIN tasks t ON t.id = f.task_id
     WHERE ${where}
     ORDER BY ${ORDER}, f.profit DESC, f.id DESC
     LIMIT 500`
  );
  return NextResponse.json(rows, { headers: { "Cache-Control": "no-store" } });
}

// DELETE /api/findings?id=123 … 行は消さず「手動で失効」にする（履歴を残す）。全消しは廃止。
export async function DELETE(req) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const { searchParams } = new URL(req.url);
  const id = Number(searchParams.get("id") || 0);
  if (!id) return NextResponse.json({ error: "idが必要です（全件削除は廃止しました）。" }, { status: 400 });
  const f = await get("SELECT * FROM findings WHERE id = ?", [id]);
  if (!f) return NextResponse.json({ error: "見つかりません" }, { status: 404 });
  await expireFinding(f, "MANUAL", "所有者が手動で一覧から外した", null, "ui");
  return NextResponse.json({ ok: true });
}
