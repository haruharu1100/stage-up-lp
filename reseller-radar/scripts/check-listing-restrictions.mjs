// 表示中の候補（または指定ASIN）の出品可否を確認して表示する（読み取り専用）。
//   node scripts/check-listing-restrictions.mjs [ASIN ...]
import { getListingRestriction } from "../lib/spapi-restrictions.mjs";
let asins = process.argv.slice(2);
if (!asins.length) {
  const { all } = await import("../lib/db.js");
  asins = (await all("SELECT DISTINCT asin FROM findings WHERE display_category IN ('VERIFIED_PROFIT','CONDITIONAL','MANUAL_REVIEW','APPLY_CANDIDATE') AND expired_at IS NULL")).map((r) => r.asin);
}
for (const a of asins) {
  const r = await getListingRestriction(a);
  console.log(`${a}: ${r.status}${r.reasons.length ? " / " + r.reasons.join(" / ") : ""}`);
  await new Promise((s) => setTimeout(s, 250));
}
process.exit(0);
