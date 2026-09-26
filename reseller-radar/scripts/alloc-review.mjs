// 配分（出品可能な特価60%・許可申請候補20%・新規探索20%）の見直し用集計（2026-09-27〜・7日ごと）
//   配分開始（settings.alloc_started_at）からの累計を、クラス別・探索経路別に出す。利益基準は変えない。
//   node scripts/alloc-review.mjs
import { getSetting, all } from "../lib/db.js";
import { computeAllocMetrics } from "../lib/kpi.mjs";

const since = await getSetting("alloc_started_at");
const shares = await getSetting("alloc_shares");
const days = since ? ((Date.now() - Date.parse(String(since).replace(" ", "T") + "Z")) / 86400000).toFixed(1) : "-";
const m = await computeAllocMetrics(`processed_at >= '${since}'`, `f.first_found_at >= '${String(since).replace(" ", "T")}'`);
console.log(`==== 配分の見直し（開始 ${since}・経過 ${days}日・現在の配分 ${shares}）====`);
const primaryTotal = m.reduce((a, x) => a + (x.primary || 0), 0);
console.log(`主指標（再確認済み・出品可能・費用反映済みの新規利益商品）累計: ${primaryTotal}件`);
console.log("クラス|処理|割合%|Keepa消費|主指標|条件付き|要確認|主指標/100トークン|保留|除外|不一致|状態で除外");
for (const x of m) console.log(`${x.cls}|${x.processed}|${x.share ?? "-"}|${x.tokens}|${x.primary}|${x.conditional}|${x.manual}|${x.primaryPer100Tokens ?? "-"}|${x.held ?? 0}|${x.excluded ?? 0}|${x.nomatch ?? 0}|${x.conditionSkip ?? 0}`);
const routes = await all(
  `SELECT COALESCE(route,'?') route, COALESCE(alloc_class,'?') cls, COUNT(*) n, SUM(COALESCE(keepa_tokens,0)) tok FROM crawl_queue
   WHERE status IN ('done','failed') AND processed_at >= ? GROUP BY 1,2 ORDER BY 1,2`, [since]);
console.log("経路|クラス|処理|Keepa消費");
for (const r of routes) console.log(`${r.route}|${r.cls}|${r.n}|${r.tok}`);
console.log(Number(days) >= 7
  ? "→ 7日経過。主指標/100トークンの高いクラスへ配分を寄せる（主指標が全クラス0件なら配分は据え置き、探索枠の検索語を入れ替える）。"
  : `→ 見直しは開始から7日後（あと約${(7 - Number(days)).toFixed(1)}日）。`);
process.exit(0);
