import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth.mjs";
import { get, all, getSetting } from "@/lib/db";
import { SCHEMA_VERSION } from "@/lib/migrations.mjs";
import buildInfo from "@/lib/build-info.json";

export const runtime = "nodejs";

// GET /api/status … 本番の版・DBマイグレーションの版・Macワーカーの版と稼働状況・キュー・直近KPI
export async function GET(req) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  let worker = null;
  try {
    worker = JSON.parse((await getSetting("worker_status")) || "null");
  } catch {}
  const beatAgeSec = worker && worker.heartbeatAt ? Math.round((Date.now() - Date.parse(worker.heartbeatAt)) / 1000) : null;
  const queue = await get(
    "SELECT SUM(status='pending') AS pending, MIN(CASE WHEN status='pending' THEN enqueued_at END) AS oldest, COUNT(*) AS total FROM crawl_queue"
  );
  const fetch24h = await all(
    "SELECT outcome, SUM(COALESCE(task_count, 1)) AS c FROM source_fetch_log WHERE fetched_at > datetime('now','-24 hours') GROUP BY outcome"
  );
  const kpi = await all("SELECT * FROM kpi_daily ORDER BY day DESC LIMIT 8");
  return NextResponse.json(
    {
      web: { build: buildInfo, schemaExpected: SCHEMA_VERSION, schemaInDb: Number((await getSetting("schema_version")) || 0) },
      worker: worker ? { ...worker, heartbeatAgeSec: beatAgeSec, online: beatAgeSec != null && beatAgeSec < 180 } : { online: false },
      queue: { pending: Number(queue?.pending || 0), total: Number(queue?.total || 0), oldestPendingAt: queue?.oldest || null },
      fetch24h,
      kpi,
      kpiStartedAt: (await getSetting("kpi_started_at")) || null,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
