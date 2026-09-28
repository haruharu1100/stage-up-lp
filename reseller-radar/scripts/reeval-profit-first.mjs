// ★2026-09-28 本人方針「利益が出る商品を見つけることが最優先」への切り替えに伴う再評価
//   これまで「出品できない（許可が必要）」を理由に要確認へ落としていた候補を、今の仕入れ価格・在庫を取り直して判定し直す。
//   失効済みも、出品許可だけが理由だったものは対象（履歴は残し、新しい判定で上書きされる）。主指標は遡って書き換えない。
//   node scripts/reeval-profit-first.mjs [--limit 200]
import { all, get, run } from "../lib/db.js";
import { reverifyFinding } from "../lib/reverify.mjs";
const lim = Number((process.argv.find((a) => /^\d+$/.test(a))) || 300);
const rows = await all(
  `SELECT id, asin, display_category, expired_at FROM findings
   WHERE (gate_reasons LIKE '%出品できない%' OR gate_reasons LIKE '%出品許可が必要%' OR listing_status = 'APPROVAL_REQUIRED')
     AND offer_key IS NOT NULL AND (expired_at IS NULL OR julianday('now') - julianday(expired_at) <= 7)
   ORDER BY profit DESC LIMIT ?`, [lim]);
const tally = {};
for (const r of rows) {
  if (r.expired_at) await run("UPDATE findings SET expired_at = NULL WHERE id = ?", [r.id]); // 取り直して判定し直すため一旦戻す（結果が悪ければ再び失効）
  const res = await reverifyFinding(r.id, { by: "reeval-profit-first" }).catch((e) => ({ code: "ERROR", reason: e.message }));
  const f = await get("SELECT display_category, listing_status FROM findings WHERE id = ?", [r.id]);
  const k = res.code === "REVERIFIED" ? `${f.display_category}/${f.listing_status}` : `${res.code}(${res.reason || ""})`;
  tally[k] = (tally[k] || 0) + 1;
}
console.log(`再評価 ${rows.length}件: ${JSON.stringify(tally)}`);
process.exit(0);
