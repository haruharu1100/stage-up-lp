// KPIの日次集計（launchd com.reseller-radar.kpi-daily から毎日 23:55 に起動）。
//   今日と昨日を計算して kpi_daily に保存し、直近7日を表示する。
import { computeKpiForDay, todayJst } from "../lib/kpi.mjs";
import { all, getSetting } from "../lib/db.js";

const today = todayJst();
const yesterday = todayJst(new Date(Date.now() - 24 * 3600 * 1000));
await computeKpiForDay(yesterday);
await computeKpiForDay(today);
const rows = await all("SELECT * FROM kpi_daily ORDER BY day DESC LIMIT 7");
console.log(`==== KPI（計測開始 ${await getSetting("kpi_started_at")}）====`);
console.log("日付 | 主指標 | 再確認済み | 条件付き | 取得 正常/失敗/0件/待ち | 新規/再発見 | 照合 | 未処理(最古分) | Keepa実消費 | 命中率 | 失効 価格/商品違い/費用/他 | 初回表示秒");
for (const r of rows) {
  console.log(
    `${r.day} | ${r.primary_kpi} | ${r.verified_candidates} | ${r.conditional_candidates} | ${r.fetch_ok}/${r.fetch_failed}/${r.fetch_empty}/${r.fetch_waiting} | ${r.new_products}/${r.rediscovered_products} | ${r.matched} | ${r.queue_pending}(${r.queue_oldest_wait_min ?? "-"}) | ${r.keepa_tokens ?? "-"} | ${r.keepa_cache_hit_rate ?? "-"}% | ${r.expired_price}/${r.expired_mismatch}/${r.expired_cost}/${r.expired_other} | ${r.first_result_sec ?? "-"}`
  );
}
process.exit(0);
