// 2026-09-26: 既存のキュー行と候補に経路（SALE/OUTLET/NORMAL）と優先度を付ける（1回だけ実行・冪等）。
import { all, run } from "../lib/db.js";
import { routeOf, priorityOf } from "../lib/route.mjs";
import { keywordFromTaskUrl } from "../lib/sources/official-api.mjs";

const tasks = await all("SELECT id, name, url FROM tasks");
const routeByTask = Object.fromEntries(tasks.map((t) => [t.id, routeOf(`${keywordFromTaskUrl(t.url, t.name) || ""} ${t.name || ""}`)]));
let n = 0;
for (const [tid, route] of Object.entries(routeByTask)) {
  const r = await run("UPDATE crawl_queue SET route = ? WHERE task_id = ? AND route IS NULL", [route, Number(tid)]);
  await run("UPDATE findings SET route = ? WHERE task_id = ? AND route IS NULL", [route, Number(tid)]);
  n += r.changes || 0;
}
const pend = await all("SELECT id, payload_json, route FROM crawl_queue WHERE status = 'pending'");
const byPrio = {};
for (const q of pend) {
  let it = {};
  try { it = JSON.parse(q.payload_json || "{}"); } catch {}
  (byPrio[priorityOf(it, q.route, null)] ||= []).push(q.id);
}
for (const [p, ids] of Object.entries(byPrio)) {
  for (let i = 0; i < ids.length; i += 500) {
    await run(`UPDATE crawl_queue SET priority = ? WHERE id IN (${ids.slice(i, i + 500).join(",")})`, [Number(p)]);
  }
}
console.log(`route付与 ${n}行 / 優先度付与(未処理) ${pend.length}行`);
process.exit(0);
