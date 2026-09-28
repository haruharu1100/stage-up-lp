// 探索方法の7日比較（従来 vs 逆引き）: 比較開始（settings.method_compare_started_at）からの累計
//   同じKeepa消費量で比べるため100トークンあたりを併記。古いキューの消化件数や保存数は成果にしない。
import { getSetting } from "../lib/db.js";
import { computeMethodMetrics, computeFunnel } from "../lib/kpi.mjs";
const pf = (f) => {
  console.log("【段階別の歩留まり（同じKeepa消費量あたり＝100トークンあたりを併記）】方法|Keepa|処理|①正確な一致|②仕入れ上限以下(上限不明)|③購入可能|④出品可能|⑤費用確認済み(判定不能)|⑥主指標|100トークンあたり ①/②/③/④/⑤/⑥");
  for (const o of Object.values(f || {})) {
    const p = o.per100Tokens || {};
    console.log(`${o.method}|${o.keepaTokens}|${o.processed}|${o.s1_accurate}|${o.s2_underCap}(${o.s2_capUnknown})|${o.s3_purchasable}|${o.s4_listable}|${o.s5_costConfirmed}(${o.s5_undeterminable})|${o.s6_primary}|${p.s1 ?? "-"}/${p.s2 ?? "-"}/${p.s3 ?? "-"}/${p.s4 ?? "-"}/${p.s5 ?? "-"}/${p.s6 ?? "-"}`);
    if (Object.keys(o.s5_reasons || {}).length) console.log(`   ⑤で止まった理由（判定不能を含む）: ${JSON.stringify(o.s5_reasons)}`);
  }
};

const since = await getSetting("method_compare_started_at");
const days = ((Date.now() - Date.parse(String(since).replace(" ", "T") + "Z")) / 86400000).toFixed(1);
const m = await computeMethodMetrics(null, { since });
console.log(`==== 探索方法の比較（開始 ${since} UTC ＝ 日本時間+9時間・経過 ${days}日）====`);
console.log("方法|処理|Keepa|照合できた|正確な一致率%|出品可能率%|費用確認待ち|主指標|100トークンあたり(正確な一致/出品可能/費用確認待ち/主指標)|1回限り/再出現ありの候補（再出現は継続供給の証明ではない）");
for (const x of Object.values(m)) {
  const p = x.per100Tokens || {};
  console.log(`${x.method}|${x.processed}|${x.keepaTokens}|${x.matched}|${x.accurateMatchRate ?? "-"}|${x.listableRate ?? "-"}|${x.costWaiting}|${x.primary}|${p.accurate ?? "-"}/${p.listable ?? "-"}/${p.costWaiting ?? "-"}/${p.primary ?? "-"}|${x.oneOffCandidates}/${x.reappearedCandidates}`);
}
pf(await computeFunnel({ since }));
console.log(`逆引きの入口（累計）: ${JSON.stringify(m.REVERSE.entrance)}`);
console.log(Number(days) >= 7 ? "→ 7日経過。主指標/100トークンで比較する（両方0件なら0件と報告し、未測定の効果は書かない）。" : `→ 比較はあと約${(7 - Number(days)).toFixed(1)}日。`);
process.exit(0);
