// 残キューを取得時刻（最初にキューへ入った時刻）別に、まだ有効・期限切れ・価格再取得済み・処理済みで数える（2026-09-27）
import { all } from "../lib/db.js";
const rows = await all(`
  SELECT strftime('%m/%d %H', COALESCE(first_enqueued_at, enqueued_at), '+9 hours') AS h,
    SUM(status='pending' AND last_seen_at > datetime('now','-24 hours')) AS valid,
    SUM(status='pending' AND last_seen_at <= datetime('now','-24 hours')) AS pending_expired,
    SUM(status='stale') AS stale,
    SUM(refreshed_at IS NOT NULL) AS refreshed,
    SUM(status IN ('done','failed')) AS processed,
    COUNT(*) AS total
  FROM crawl_queue WHERE COALESCE(first_enqueued_at, enqueued_at) > datetime('now','-4 days')
  GROUP BY substr(h,1,5) || ' ' || printf('%02d', (CAST(substr(h,7,2) AS INT)/6)*6) ORDER BY 1`);
console.log("取得時刻(6時間ごと・日本時間)|まだ有効|期限切れ(未処理のまま)|期限切れにした|価格再取得済み|処理済み|合計");
const t = { valid: 0, pending_expired: 0, stale: 0, refreshed: 0, processed: 0, total: 0 };
for (const r of rows) {
  console.log(`${r.h.slice(0, 5)} ${String(Math.floor(Number(r.h.slice(6)) / 6) * 6).padStart(2, "0")}時台|${r.valid}|${r.pending_expired}|${r.stale}|${r.refreshed}|${r.processed}|${r.total}`);
  for (const k of Object.keys(t)) t[k] += Number(r[k] || 0);
}
console.log(`合計|${t.valid}|${t.pending_expired}|${t.stale}|${t.refreshed}|${t.processed}|${t.total}`);
process.exit(0);
