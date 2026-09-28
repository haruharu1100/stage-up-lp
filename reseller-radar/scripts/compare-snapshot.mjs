// 10/4比較の保全用スナップショット（2026-09-28）
//   ①測定当時の判定 ②9/28のルール（サービス出品除外）で再判定 ③今の購入可否・出品可否（公式APIとSP-APIで取り直し）
//   を経路別（従来・逆引き・卸）に並べる。卸は実データ（is_test=0）だけ。テストデータは別表示。
//   重複除去 = 同じASIN（商品）を1件と数える。成果が0件なら0件。
//   node scripts/compare-snapshot.mjs  → docs/仕入れセンサー_比較スナップショット_YYYYMMDD.md
import fs from "node:fs";
import { all, get, getSetting } from "../lib/db.js";
import { computeFunnel } from "../lib/kpi.mjs";
import { isServiceListing } from "../lib/service-listing.mjs";
import { refetchOffer } from "../lib/reverify.mjs";
import { listingFor } from "../lib/listing-cache.mjs";
import { maxBuyPrice } from "../lib/breakeven.mjs";

const since = await getSetting("method_compare_started_at");
const v2 = await getSetting("reverse_rules_v2_at");
const now = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
const asMeasured = await computeFunnel({ since, retro: false });
const rejudged = await computeFunnel({ since, retro: true });

// ③ 今の状態: 正確に一致した（JAN/型番）オファーを商品(ASIN)ごとに1件（最安）にして、公式APIで取り直す
const rows = await all(
  `SELECT q.*, e.sale_price, e.costs_ex_buy FROM crawl_queue q LEFT JOIN asin_economics e ON e.asin = q.last_asin
   WHERE q.processed_at >= ? AND q.status IN ('done','failed') AND q.last_match_status IN ('JAN_VERIFIED','MODEL_VERIFIED') AND q.last_asin IS NOT NULL
     AND (q.result LIKE 'SAVED_%' OR q.result IN ('EXCLUDED','NO_MARKET_ACTIVITY') OR q.result LIKE 'HOLD%')
   ORDER BY q.price ASC`, [since]);
const byMethod = {};
for (const r of rows) {
  const it = JSON.parse(r.payload_json || "{}");
  if (isServiceListing(it)) continue;
  const m = r.route === "REVERSE" ? "REVERSE" : r.route === "WHOLESALE" ? "WHOLESALE" : "FORWARD";
  const g = (byMethod[m] ||= new Map());
  if (!g.has(r.last_asin)) g.set(r.last_asin, { r, it });
}
const cur = {};
for (const [m, g] of Object.entries(byMethod)) {
  const c = (cur[m] = { distinctMatched: g.size, purchasableNow: 0, notPurchasable: 0, recheckFailed: 0, listableNow: 0, underCapNow: 0, totalBuyUnderCap: 0, costWaiting: 0, primary: 0 });
  for (const [asin, { r, it }] of g) {
    let re = { item: null };
    if (r.route !== "WHOLESALE") {
      // 巡回も同じ公式APIを使うため、上限（1回/秒）に当たったら少し待って最大2回やり直す
      for (let k = 0; k < 3; k++) {
        re = await refetchOffer(r, it).catch((e) => ({ item: null, reason: e.message }));
        await new Promise((s) => setTimeout(s, 1500));
        if (re.item || re.soldOut || !/429|失敗|FAILED|HTTP/.test(String(re.reason || ""))) break;
        await new Promise((s) => setTimeout(s, 4000));
      }
    }
    if (!re.item) {
      if (re.soldOut) c.notPurchasable++; else { c.recheckFailed++; const k = String(re.reason || "理由なし").slice(0, 40); (c.failReasons ||= {})[k] = (c.failReasons[k] || 0) + 1; }
      continue;
    }
    if (re.item.inStock === false) { c.notPurchasable++; continue; }
    c.purchasableNow++;
    const l = await listingFor(asin, null);
    if (l.status !== "ALLOWED") continue;
    c.listableNow++;
    if (!(r.sale_price > 0) || r.costs_ex_buy == null) continue;
    const cap = maxBuyPrice(r.sale_price, r.costs_ex_buy);
    const ship = re.item.shipping && re.item.shipping.status === "KNOWN" ? Number(re.item.shipping.amount) || 0 : 0;
    if (Number(re.item.price) + ship > cap) continue;
    c.underCapNow++;
    c.totalBuyUnderCap += Number(re.item.price) + ship;
    const f = await get("SELECT display_category, unknown_costs, listing_status FROM findings WHERE asin = ? AND expired_at IS NULL ORDER BY id DESC LIMIT 1", [asin]);
    if (f && f.unknown_costs) c.costWaiting++;
    if (f && f.display_category === "VERIFIED_PROFIT" && f.listing_status === "ALLOWED" && !f.unknown_costs) c.primary++;
  }
}
const wsReal = await get("SELECT COUNT(*) n FROM wholesale_items WHERE COALESCE(is_test,0) = 0");
const wsTest = await get("SELECT COUNT(*) n FROM wholesale_items WHERE COALESCE(is_test,0) = 1");
const name = { FORWARD: "従来", REVERSE: "逆引き", WHOLESALE: "卸データ" };
const L = [];
L.push(`# 仕入れセンサー 比較スナップショット（${now} 作成）`, "");
L.push(`- 比較開始: ${since} UTC（日本時間 9/27 11:30）／ 逆引き入口の条件変更: ${v2} UTC（日本時間 9/28 13:45）`);
L.push("- 主指標 = 再確認済み・出品可能・必要費用を反映済みの新規利益商品。必要費用（納品送料・梱包・返品引当）は未入力のため、どの経路も主指標は0件のまま。");
L.push(`- 卸データ: 実データ ${wsReal.n}件（${wsReal.n ? "" : "未取得＝未測定"}）／テストデータ ${wsTest.n}件（実績に含めない）`, "");
L.push("## ①測定当時の判定 と ②9/28のルールで再判定（処理した行の数・Keepa消費）", "");
L.push("| 経路 | 判定 | 取得商品数 | Keepa | 処理 | 正確な一致 | 上限以下 | 購入可能(当時) | 出品可能 | 費用確認済み | 費用確認待ち | 主指標 |", "|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const m of ["FORWARD", "REVERSE", "WHOLESALE"]) {
  for (const [lab, f] of [["①当時", asMeasured[m]], ["②再判定", rejudged[m]]]) {
    if (m === "WHOLESALE" && !wsReal.n) { L.push(`| ${name[m]} | ${lab} | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 |`); continue; }
    L.push(`| ${name[m]} | ${lab} | ${f.acquired} | ${f.keepaTokens} | ${f.processed} | ${f.s1_accurate} | ${f.s2_underCap} | ${f.s3_purchasable} | ${f.s4_listable} | ${f.s5_costConfirmed} | ${f.s5_undeterminable} | ${f.s6_primary} |`);
  }
}
L.push("", "②で外したサービス出品（修理・保証加入料等）: " + ["FORWARD", "REVERSE"].map((m) => `${name[m]} ${rejudged[m].serviceExcluded || 0}件`).join("／"), "");
L.push("## ③今の状態（重複除去: 同じ商品は1件・今の価格と在庫を公式APIで取り直し、出品制限もSP-APIで確認）", "");
L.push("| 経路 | 重複除去後の実商品一致 | 今も買える | 買えない | 取り直し失敗 | 出品可能 | 仕入れ上限以下 | 仕入れ総額（上限以下・1個ずつ） | 費用確認待ち | 主指標 |", "|---|---|---|---|---|---|---|---|---|---|");
for (const m of ["FORWARD", "REVERSE", "WHOLESALE"]) {
  const c = cur[m];
  if (m === "WHOLESALE" && !wsReal.n) { L.push(`| ${name[m]} | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 |`); continue; }
  if (!c) { L.push(`| ${name[m]} | 0 | 0 | 0 | 0 | 0 | 0 | 0円 | 0 | 0 |`); continue; }
  L.push(`| ${name[m]} | ${c.distinctMatched} | ${c.purchasableNow} | ${c.notPurchasable} | ${c.recheckFailed} | ${c.listableNow} | ${c.underCapNow} | ${c.totalBuyUnderCap.toLocaleString()}円 | ${c.costWaiting} | ${c.primary} |`);
}
L.push("", "取り直し失敗の理由: " + Object.entries(cur).map(([m, c]) => `${name[m]} ${JSON.stringify(c.failReasons || {})}`).join("／"));
L.push("※「買えない」は仕入れ先のAPIで売切れ・削除を確認したもの。Yahoo!は在庫ありの検索結果に同じ出品が出てこない場合も売切れの可能性として数える。");
fs.writeFileSync(`docs/仕入れセンサー_比較スナップショット_${now.slice(0, 10).replace(/-/g, "")}.md`, L.join("\n") + "\n");
console.log(L.join("\n"));
process.exit(0);
