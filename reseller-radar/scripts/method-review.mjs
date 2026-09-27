// 探索方法の7日比較（従来 vs 逆引き）: 比較開始（settings.method_compare_started_at）からの累計
//   同じKeepa消費量で比べるため100トークンあたりを併記。古いキューの消化件数や保存数は成果にしない。
import { getSetting } from "../lib/db.js";
import { computeMethodMetrics } from "../lib/kpi.mjs";
const since = await getSetting("method_compare_started_at");
const days = ((Date.now() - Date.parse(String(since).replace(" ", "T") + "Z")) / 86400000).toFixed(1);
const m = await computeMethodMetrics(null, { since });
console.log(`==== 探索方法の比較（開始 ${since} UTC ＝ 日本時間+9時間・経過 ${days}日）====`);
console.log("方法|処理|Keepa|照合できた|正確な一致率%|出品可能率%|費用確認待ち|主指標|100トークンあたり(正確な一致/出品可能/費用確認待ち/主指標)|1回限り/継続の候補");
for (const x of Object.values(m)) {
  const p = x.per100Tokens || {};
  console.log(`${x.method}|${x.processed}|${x.keepaTokens}|${x.matched}|${x.accurateMatchRate ?? "-"}|${x.listableRate ?? "-"}|${x.costWaiting}|${x.primary}|${p.accurate ?? "-"}/${p.listable ?? "-"}/${p.costWaiting ?? "-"}/${p.primary ?? "-"}|${x.oneOffCandidates}/${x.recurringCandidates}`);
}
console.log(`逆引きの入口（累計）: ${JSON.stringify(m.REVERSE.entrance)}`);
console.log(Number(days) >= 7 ? "→ 7日経過。主指標/100トークンで比較する（両方0件なら0件と報告し、未測定の効果は書かない）。" : `→ 比較はあと約${(7 - Number(days)).toFixed(1)}日。`);
process.exit(0);
