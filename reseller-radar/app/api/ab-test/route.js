import { requireAdmin } from "@/lib/auth.mjs";
import { NextResponse } from "next/server";
import { abTestStatus, aggregate7day, AB_WINDOW_DAYS } from "@/lib/ab-test.mjs";

export const runtime = "nodejs";
export const maxDuration = 30;

// GET /api/ab-test … 新旧エンジン(new/old)の7日A/B比較の状態と集計を返す。
//   ・status    … 開始時刻・経過日数・7日ぶん溜まったか
//   ・windowDays… 集計対象の日数（既定7日）
//   ・rows      … engine_mode 別の集計（データが無いモードは出さない）
//   データが無い期間は 0 ではなく空配列で返す（取れない値を捏造しない）。
export async function GET(req) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const status = await abTestStatus();
  const agg = await aggregate7day({ windowDays: AB_WINDOW_DAYS });
  return NextResponse.json({
    status,
    windowDays: agg.windowDays,
    since: agg.since,
    hasData: agg.hasData,
    rows: agg.rows,
  });
}
