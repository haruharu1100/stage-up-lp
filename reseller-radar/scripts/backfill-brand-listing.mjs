// 2026-09-27: これまでに照合できた商品(ASIN)の ブランド と 出品可否 をまとめて確認し、ブランド表を作る（読み取り専用・冪等）。
//   ブランドは SP-API カタログ（summaries.brand）から取る（Keepaトークンを使わない）。
import { all, run } from "../lib/db.js";
import { recordListing } from "../lib/listing-cache.mjs";
import { getListingRestriction } from "../lib/spapi-restrictions.mjs";
import { keywordFromTaskUrl } from "../lib/sources/official-api.mjs";

const HOST = "https://sellingpartnerapi-fe.amazon.com";
const MP = "A1VC38T7YXB528";
const tr = await fetch("https://api.amazon.com/auth/o2/token", {
  method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: process.env.SP_REFRESH_TOKEN.trim(), client_id: process.env.SP_CLIENT_ID.trim(), client_secret: process.env.SP_CLIENT_SECRET.trim() }),
});
const token = (await tr.json()).access_token;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function brandOf(asin) {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(`${HOST}/catalog/2022-04-01/items/${asin}?marketplaceIds=${MP}&includedData=summaries`, { headers: { "x-amz-access-token": token } });
    if (r.status === 429) { await sleep(2000); continue; }
    if (r.status !== 200) return null;
    const j = await r.json();
    return j?.summaries?.[0]?.brand || null;
  }
  return null;
}
const rows = await all(
  `SELECT a.asin, MAX(t.url) AS url, MAX(t.name) AS tname FROM (
     SELECT asin FROM asin_economics UNION SELECT last_asin AS asin FROM crawl_queue WHERE last_asin IS NOT NULL UNION SELECT asin FROM findings WHERE asin IS NOT NULL AND found_at > datetime('now','-14 days')
   ) a LEFT JOIN crawl_queue q ON q.last_asin = a.asin LEFT JOIN tasks t ON t.id = q.task_id
   WHERE a.asin NOT IN (SELECT asin FROM asin_listing WHERE status <> 'UNKNOWN' AND brand IS NOT NULL) GROUP BY a.asin`
);
console.log(`確認する商品 ${rows.length}件`);
const count = {};
let i = 0;
for (const r of rows) {
  const brand = await brandOf(r.asin);
  await sleep(550); // カタログAPIは2回/秒
  const lr = await getListingRestriction(r.asin);
  await sleep(250);
  const taskBrand = String(keywordFromTaskUrl(r.url || "", r.tname || "") || "").split(/\s+/)[0] || null;
  await recordListing(r.asin, brand, lr, taskBrand);
  if (brand) await run("UPDATE asin_economics SET brand = COALESCE(brand, ?) WHERE asin = ?", [brand, r.asin]);
  count[lr.status] = (count[lr.status] || 0) + 1;
  if (++i % 100 === 0) console.log(`  ${i}/${rows.length} ${JSON.stringify(count)}`);
}
const b = await all("SELECT status, COUNT(*) c FROM brand_listing GROUP BY status");
console.log(`商品の出品可否: ${JSON.stringify(count)}`);
console.log(`ブランドの状態: ${JSON.stringify(Object.fromEntries(b.map((x) => [x.status, x.c])))}`);
process.exit(0);
