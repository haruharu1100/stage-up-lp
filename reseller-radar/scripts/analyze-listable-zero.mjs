// 出品可能157件が0件になった原因の集計（2026-09-27）: 再確認結果(docs)を読み、仕入れ先・検索語・除外理由別に数える
import fs from "node:fs";
import { all } from "../lib/db.js";
import { keywordFromTaskUrl } from "../lib/sources/official-api.mjs";
const lines = fs.readFileSync("docs/仕入れセンサー_出品可能商品の再確認.md", "utf8").split("\n").filter((l) => /^\| B0|^\| [0-9A-Z]{10} \|/.test(l));
const recs = lines.map((l) => { const c = l.split("|").map((x) => x.trim()); return { asin: c[1], brand: c[2], step: c[4], result: c[5], detail: c[6] || "" }; });
const cat = (r) => r.step.startsWith("①") ? (r.result === "未確認" ? "商品一致未確認" : "記録なし") : r.result === "利益条件を満たさない" ? "利益条件不合格" : "その他";
const reasonOf = (d) => {
  const out = [];
  if (/赤字/.test(d)) out.push("赤字");
  if (/利益<1500/.test(d)) out.push("利益1500円未満");
  if (/利益率<10/.test(d)) out.push("利益率10%未満");
  if (/ROI</.test(d)) out.push("ROI15%未満");
  if (/価格-10%/.test(d)) out.push("価格-10%で赤字");
  if (/手数料\+500/.test(d)) out.push("手数料+500円で赤字");
  if (/入数/.test(d)) out.push("入数不一致");
  return out.length ? out : ["その他"];
};
const agg = {};
const add = (k1, k2, n = 1) => { ((agg[k1] ||= {})[k2] = ((agg[k1] ||= {})[k2] || 0) + n); };
for (const r of recs) {
  const c = cat(r);
  add("区分", c);
  const q = await all(`SELECT q.supplier_name, q.last_match_status, q.route, t.url, t.name FROM crawl_queue q LEFT JOIN tasks t ON t.id = q.task_id WHERE q.last_asin = ?`, [r.asin]);
  const sup = [...new Set(q.map((x) => x.supplier_name))].join("+") || "（記録なし）";
  add(`${c}×仕入れ先`, sup);
  for (const kw of new Set(q.map((x) => keywordFromTaskUrl(x.url || "", x.name || "")).filter(Boolean))) add(`${c}×検索語`, kw);
  for (const rt of new Set(q.map((x) => x.route).filter(Boolean))) add(`${c}×経路`, rt);
  if (c === "商品一致未確認") add("一致未確認の種類", r.detail.replace("一致の種類: ", ""));
  if (c === "利益条件不合格") for (const x of reasonOf(r.detail)) add("不合格の理由（重複あり）", x);
  if (c === "利益条件不合格") {
    const m = r.detail.match(/販売(\d+)円・利益(-?\d+)円/);
    if (m) add("不合格の利益帯", Number(m[2]) < 0 ? "赤字" : Number(m[2]) < 500 ? "0〜499円" : Number(m[2]) < 1000 ? "500〜999円" : Number(m[2]) < 1500 ? "1000〜1499円" : "1500円以上(率/ROI等で不合格)");
  }
}
for (const [k, v] of Object.entries(agg)) {
  const top = Object.entries(v).sort((a, b) => b[1] - a[1]).slice(0, k.includes("検索語") ? 8 : 12);
  console.log(`【${k}】 ${top.map(([a, b]) => `${a}:${b}`).join(" / ")}`);
}
process.exit(0);
