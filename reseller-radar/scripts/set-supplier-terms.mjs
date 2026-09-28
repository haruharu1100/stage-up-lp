// 仕入れ先ごとの Amazon 販売可否を記録する（仕入れ先の回答など根拠があるときだけ CONFIRMED / NO）
//   node scripts/set-supplier-terms.mjs netsea "株式会社 ヤサカ電気" CONFIRMED "2026-10-01 NETSEAメッセージで回答: Amazon自社出品での販売可"
import { run } from "../lib/db.js";
const [source, supplier, status, evidence] = process.argv.slice(2);
if (!source || !supplier || !["CONFIRMED", "NO", "UNKNOWN"].includes(status) || (status !== "UNKNOWN" && !evidence)) {
  console.log('使い方: node scripts/set-supplier-terms.mjs <source> "<仕入れ先名>" CONFIRMED|NO|UNKNOWN "<根拠（日付・回答の要旨）>"');
  process.exit(1);
}
await run(
  `INSERT INTO wholesale_supplier_terms (source, supplier, amazon_sale, evidence, confirmed_at) VALUES (?, ?, ?, ?, datetime('now'))
   ON CONFLICT(source, supplier) DO UPDATE SET amazon_sale = excluded.amazon_sale, evidence = excluded.evidence, confirmed_at = excluded.confirmed_at`,
  [source, supplier, status, evidence || null]
);
console.log(`記録しました: ${source} / ${supplier} → ${status}`);
process.exit(0);
