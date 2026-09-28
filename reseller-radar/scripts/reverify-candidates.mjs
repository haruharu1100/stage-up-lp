// 2026-09-26: 表示中の候補を1件ずつ再確認し、判定に使った根拠を並べて出す（本人確認用）。
//   仕入れ先は公式APIで最新価格・在庫を取り直し、Amazon側はKeepaのキャッシュを捨てて取り直す。
import { all, get } from "../lib/db.js";
import { reverifyFinding } from "../lib/reverify.mjs";

const ids = process.argv.slice(2).map(Number).filter(Boolean);
const rows = ids.length
  ? ids.map((id) => ({ id }))
  : await all("SELECT id FROM findings WHERE display_category IN ('VERIFIED_PROFIT','CONDITIONAL','MANUAL_REVIEW','APPLY_CANDIDATE') AND expired_at IS NULL ORDER BY id");
for (const { id } of rows) {
  const before = await get("SELECT * FROM findings WHERE id = ?", [id]);
  const r = await reverifyFinding(id, { by: "reverify" });
  const f = await get("SELECT * FROM findings WHERE id = ?", [id]);
  const be = f.breakeven_json ? JSON.parse(f.breakeven_json) : null;
  const dims = f.package_dims_json ? JSON.parse(f.package_dims_json) : null;
  const costs = f.cost_status_json ? JSON.parse(f.cost_status_json) : {};
  console.log(`\n■ #${id} ${r.code}${r.reason ? "(" + r.reason + ")" : ""} → ${f.display_category}`);
  console.log(`  仕入れ先: ${f.supplier_name} / ${f.product_name}`);
  console.log(`  Amazon  : ${f.asin} / ${f.amazon_title || "-"}`);
  console.log(`  一致: ${f.match_status}${f.attribute_conflicts ? "（注意 " + f.attribute_conflicts + "）" : ""} / JAN ${f.jan || "なし"} / 状態 ${f.condition_flags || "注意なし"} / バリエーション ${f.variant_status}`);
  console.log(`  仕入 ${before.buy_price}→${f.buy_price}円（${f.price_source}・在庫${f.in_stock == null ? "不明" : f.in_stock ? "あり" : "なし"}・${f.supplier_observed_at}） / Amazon ${before.amazon_price}→${f.amazon_price}円（新品最安${f.market_new_price ?? "-"}・30日平均${f.avg30_new ?? "-"}）/ 値崩れ ${f.price_risk_score}`);
  console.log(`  需要: 1か月購入数 ${f.market_monthly_sold ?? "不明"} / 30日ランキング変動 ${f.rank_drops_30 ?? "-"}`);
  console.log(`  利益(未確認費用0円の上限見込み) ${f.profit}円 / 率${f.profit_rate}% / ROI${f.roi}%`);
  console.log(`  費用: ${Object.entries(costs).filter(([, v]) => v).map(([k, v]) => `${k}=${v.status}${v.amount != null ? ":" + v.amount : ""}`).join(" ")}`);
  if (be) console.log(`  損益分岐: 未確認費用（${be.unknownItems.join("・")}）の合計が ${be.maxUnknownTotal}円まで（${be.bindingRule}）`);
  console.log(`  梱包: ${dims ? `${dims.sumCm ?? "?"}cm / ${dims.weightG ?? "?"}g` : "不明"}`);
  console.log(`  理由: ${f.gate_reasons}`);
}
process.exit(0);
