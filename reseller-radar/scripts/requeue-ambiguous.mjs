// 2026-09-26: 「1つに絞れない」判定の基準変更（利益最大→最小・全候補が条件を満たすときだけ残す）に合わせ、
//   既存の NAME_AMBIGUOUS 候補のオファーをキューの先頭へ戻して再判定させる（行は消さない）。
//   実行: node scripts/requeue-ambiguous.mjs [--dry]
import { all, run } from "../lib/db.js";
const DRY = process.argv.includes("--dry");
const rows = await all(
  "SELECT offer_key FROM findings WHERE match_status = 'NAME_AMBIGUOUS' AND expired_at IS NULL AND offer_key IS NOT NULL"
);
let n = 0;
for (const r of rows) {
  if (!DRY) {
    const u = await run(
      "UPDATE crawl_queue SET status = 'pending', attempts = 0, enqueued_at = datetime('now', '-30 days'), last_seen_at = datetime('now') WHERE offer_key = ?",
      [r.offer_key]
    );
    n += u.changes || 0;
  }
}
// 名前検索の結果キャッシュはそのまま使う（同じ候補一覧で判定だけやり直す＝Keepaを余計に使わない）
console.log(JSON.stringify({ dry: DRY, ambiguousFindings: rows.length, requeued: n }));
process.exit(0);
