// 経路別の漏斗（再集計・2026-09-29 版）。旧集計（初版）は docs/route-funnel_旧集計_20260929.json に残し、書き換えない。
//   node scripts/route-funnel.mjs → docs/strict-funnel_<日時>.json と表
//   期間A = 7日比較の開始〜9/29の修正（fix_20260929_at）、期間B = 修正後〜今
import fs from "node:fs";
import { get, getSetting } from "../lib/db.js";
import { strictFunnel } from "../lib/strict-funnel.mjs";
import { computeSupplyMetrics } from "../lib/supply-metrics.mjs";

await computeSupplyMetrics(); // 継続供給の段階に最新の指標を使う
const start = (await getSetting("method_compare_started_at")) || "2026-09-27 02:30:46";
const fix = (await getSetting("fix_20260929_at")) || "2026-09-29 03:45:00";
const now = (await get("SELECT datetime('now') AS t")).t;
const res = { generatedAt: now, note: "同一期間・同一オファー集合（キューの最新処理結果）・重複なし。段階は前の段階の部分集合。期間後に再処理された商品は後の期間に移るため、過去の当時値は再計算不能", A: await strictFunnel(start, fix), B: await strictFunnel(fix, now) };
fs.writeFileSync(`docs/strict-funnel_${now.replace(/[: ]/g, "").slice(0, 12)}.json`, JSON.stringify(res, null, 1));
const S = res.A.stages;
for (const [p, label] of [["A", "期間A 修正前"], ["B", "期間B 修正後"]]) {
  const f = res[p];
  console.log(`\n## ${label}（${f.from}〜${f.to} UTC）`);
  console.log(`| 経路 | ${S.join(" | ")} | 費用×出品区分（購入可能の内訳） | 継続供給の軸 | Keepa | 時間 | 検算 |`);
  for (const [k, o] of Object.entries(f.routes).sort()) {
    if (o.note) { console.log(`| ${k} | ${o.note} |`); continue; }
    console.log(`| ${k} | ${S.map((s) => o.counts[s]).join(" | ")} | ${JSON.stringify(o.matrix)} | ${JSON.stringify(o.supply)} | ${o.keepa} | ${o.hours != null ? o.hours + "時間" : o.timeNote} | ${o.monotonic ? "OK" : "NG"} |`);
  }
  console.log("購入可能まで進んだ商品:");
  for (const [k, o] of Object.entries(f.routes).sort()) for (const it of o.items || []) console.log(`  ${k}｜#${it.id} ${it.name}｜${it.cost}｜${it.listing}｜${it.supply}｜費用込み利益 ${it.費用込み利益}｜今買える数量 ${it.今買える数量}｜${it.継続の根拠}`);
  console.log("止まった段階と理由（上位）:");
  for (const [k, o] of Object.entries(f.routes).sort()) {
    if (o.note) continue;
    for (const [st, reasons] of Object.entries(o.drops)) {
      const top = Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([r, n]) => `${r} ${n}`).join(" / ");
      console.log(`  ${k}｜「${st}」で止まった: ${top}`);
    }
  }
}
process.exit(0);
