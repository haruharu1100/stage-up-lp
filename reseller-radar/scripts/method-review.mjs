// 探索方法の7日比較（従来 vs 逆引き）: 比較開始（settings.method_compare_started_at）からの累計
//   同じKeepa消費量で比べるため100トークンあたりを併記。古いキューの消化件数や保存数は成果にしない。
import { getSetting, all } from "../lib/db.js";
import { computeMethodMetrics, computeFunnel } from "../lib/kpi.mjs";
const pf = (f) => {
  console.log("【段階別の歩留まり（同じKeepa消費量あたり＝100トークンあたりを併記）】方法|取得商品数|Keepa|処理|①正確な一致|②仕入れ上限以下(上限不明)|③今も買える|④出品可能|⑤費用確認済み(費用確認待ち＝判定不能)|⑥主指標|100トークンあたり ①/②/③/④/⑤/⑥");
  for (const o of Object.values(f || {})) {
    const p = o.per100Tokens || {};
    console.log(`${o.method}|${o.acquired ?? "-"}|${o.keepaTokens}|${o.processed}|${o.s1_accurate}|${o.s2_underCap}(${o.s2_capUnknown})|${o.s3_purchasable}|${o.s4_listable}|${o.s5_costConfirmed}(${o.s5_undeterminable})|${o.s6_primary}|${p.s1 ?? "-"}/${p.s2 ?? "-"}/${p.s3 ?? "-"}/${p.s4 ?? "-"}/${p.s5 ?? "-"}/${p.s6 ?? "-"}`);
    if (o.serviceExcluded) console.log(`   ${o.method}: 商品ではない出品（修理・保証加入料等）として①から外した処理 ${o.serviceExcluded}件`);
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
// 9/28の逆引き入口の条件変更（保証加入料等のサービス出品・不自然な安値・並行輸入の除外）の前後で分ける
const v2 = await getSetting("reverse_rules_v2_at");
console.log(`\n▼ 期間A（条件変更前）: ${since} 〜 ${v2}（UTC）`);
pf(await computeFunnel({ since, until: v2 }));
console.log(`\n▼ 期間B（条件変更後・9/28 13:45 JST〜）: ${v2} 〜 現在（UTC）`);
pf(await computeFunnel({ since: v2 }));
console.log(`逆引きの入口（累計）: ${JSON.stringify(m.REVERSE.entrance)}`);
// 延べ件数（同じオファーを別の回で見つけた分も数える）と重複除去後の件数を分けて出す
const ent = await all(`SELECT reason, SUM(times) AS gross, COUNT(*) AS uniq FROM reverse_entrance_log GROUP BY reason ORDER BY gross DESC`);
console.log("逆引きの入口 理由別（延べ／重複除去後）: " + ent.map((r) => `${r.reason} ${r.gross}/${r.uniq}`).join("・") + "（記録は9/28 14時以降。それより前は延べのみ）");
console.log(Number(days) >= 7 ? "→ 7日経過。主指標/100トークンで比較する（両方0件なら0件と報告し、未測定の効果は書かない）。" : `→ 比較はあと約${(7 - Number(days)).toFixed(1)}日。`);
process.exit(0);
