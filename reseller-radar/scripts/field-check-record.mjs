// 申請候補の実地確認（2026-09-28）の結果を、根拠URL・確認時刻・理由つきで記録する（行は消さず、失効は履歴に残す）
import { get, run } from "../lib/db.js";
import { expireFinding, logStatus } from "../lib/reverify.mjs";
const at = new Date().toISOString();
const ex = [
  [4219, "MISMATCH", "商品の構成が違う: 仕入れ先は「10パック ばら売り」、Amazon B0D86FVG5R は未開封BOX（シュリンク付き）"],
  [4202, "SOLD_OUT", "Amazon B0C5DNMJ7Z はブラック26.0cm 3E。仕入れ先ページで26.0cmは「在庫なし」（APIは商品全体で在庫ありと返すためサイズ単位で確認）"],
  [4199, "MARGIN_FAIL", "仕入れ850円＋送料1,200円（東京都・同一ストア10,000円以上で無料）で利益基準未達。KeepaでAmazon採用価格も取れない（出品1件・残り2点）"],
  [4201, "MISMATCH", "色が一致しない: 仕入れ先は「人気カーキ／ネイビー」、Amazon B0FL743S81 は「ハーディング オリーブ」。送料330円を含めると利益1,500円未満"],
  [4234, "CONDITION", "仕入れ先の商品名が「訳アリ」（状態の確認が必要）。送料900円（3,980円以上で無料）を含めると利益基準未達"],
];
for (const [id, code, text] of ex) {
  const f = await get("SELECT * FROM findings WHERE id = ?", [id]);
  if (!f || f.expired_at) continue;
  await expireFinding(f, code, `実地確認: ${text}`, { checkedAt: at, supplierUrl: f.source_url, amazonUrl: `https://www.amazon.co.jp/dp/${f.asin}` }, "field-check");
}
const ok = [
  [4220, "一致して買える: 仕入れ先「新品未開封・シュリンク包装」BOX ↔ Amazon「1BOX 4パック・新品未開封」。24,000円＋送料525円（東京都）。在庫数は非表示（不明）。同じJANで上限以下の他店1件（ノア商社 26,500円）"],
  [4200, "一致して買える: 6963SPK（ケース付き・標準付属品同じ）。24,000円・送料無料・「残りわずか」。在庫処分の単発品（同じJANの他店12件はすべて43,390円以上）"],
  [4205, "一致して買える: ハニーベージュ L835S4 4点セット。6,990円・送料無料。在庫数は不明"],
  [4210, "一致して買える（お取り寄せ・1〜3日で発送）: 58584 TT-02D ドリフトスペック シャーシキット 未組立。13,380円・送料無料。未確認費用の許容額は198円で費用しだい"],
  [4203, "一致して買える: スノーホワイト LBT-OWS01WH（エレコム直営店）。2,618円・送料無料・「残りわずか」・在庫処分。許容額328円で費用しだい"],
  [4221, "一致して買える: HX6907/01 ホワイト。8,550円・送料無料。許容額282円で費用しだい"],
];
for (const [id, text] of ok) {
  const f = await get("SELECT * FROM findings WHERE id = ?", [id]);
  if (!f) continue;
  await logStatus({ id, asin: f.asin, oldStatus: f.display_category, newStatus: f.display_category, code: "FIELD_CHECKED", text: `実地確認: ${text}`, evidence: { checkedAt: at, supplierUrl: f.source_url, amazonUrl: `https://www.amazon.co.jp/dp/${f.asin}` }, by: "field-check" });
}
await run("UPDATE findings SET supply_type = 'ONE_OFF', supply_evidence = '実地確認: 在庫処分・同じJANの他店は上限を大きく超える価格のみ' WHERE id IN (4200, 4203)");
await run("UPDATE findings SET supplier_shipping = 525, gate_reasons = COALESCE(gate_reasons,'') || ' / 送料525円（東京都あて。発送先の都道府県で変わる）' WHERE id = 4220");
console.log("記録しました", at);
process.exit(0);
