// 上位3件の再確認と費用込み判定（2026-09-29）の結果を、根拠・確認時刻つきで記録する（行は消さず、履歴に残す）
import { get, run } from "../lib/db.js";
import { expireFinding, logStatus } from "../lib/reverify.mjs";
const at = new Date().toISOString();
const STORAGE = "保管料はAmazon公式（在庫保管手数料・10〜12月・小型/標準 10.087円/10cm角・大型 6.984円/10cm角・税込）";
const ev = (f, extra = {}) => ({ checkedAt: at, supplierUrl: f.source_url, amazonUrl: `https://www.amazon.co.jp/dp/${f.asin}`, ...extra });

// 失効: 費用以前に基準を割った
const ex = [
  [4203, "PRICE_DROP", "Amazonの採用価格が5,431円→3,598円に下落。手数料後の利益186円で、未確認費用0円でも利益1,500円の基準を満たさない"],
];
for (const [id, code, text] of ex) {
  const f = await get("SELECT * FROM findings WHERE id = ?", [id]);
  if (!f || f.expired_at) continue;
  await expireFinding(f, code, `再確認(9/29): ${text}`, ev(f), "field-check");
}

// 申請候補から外して要確認へ（一致が確認できない・販売価格の根拠が弱い）
{
  const f = await get("SELECT * FROM findings WHERE id = 4220");
  if (f && f.display_category === "APPLY_CANDIDATE") {
    const text = "商品一致を確認できない: 仕入れ先の題名は「BOX」だが本文に「本商品は…1パック(35枚入り)となります」と「1BOX＝4パック入り」が併記され矛盾。"
      + "販売価格の根拠も弱い: Amazon新品は2025年に14,980〜21,800円で出品→今は46,691円（出品者2・90日のランキング変動3回）。Yahoo!の同商品の他店最安は15,480円（9/28 18:00時点）";
    await run("UPDATE findings SET display_category = 'MANUAL_REVIEW', gate_reasons = COALESCE(gate_reasons,'') || ' / 要確認: 仕入れ先の内容表記が矛盾（BOXか1パックか）・Amazon価格の根拠が弱い' WHERE id = 4220");
    await logStatus({ id: 4220, asin: f.asin, oldStatus: "APPLY_CANDIDATE", newStatus: "MANUAL_REVIEW", code: "MATCH_UNCERTAIN", text: `再確認(9/29): ${text}`, evidence: ev(f, { keepa: { newNow: 46691, avg30: 46823, avg90: 43585, min90: 13980, drops30: 2, drops90: 3, sellers: 2 } }), by: "field-check" });
  }
}

// 申請候補のまま（費用確認待ちの内訳を記録）
const keep = [
  [4200, "6963SPK 24,000円・大阪へ送料無料（ストア: 6,600円以上無料）・在庫あり。Amazon採用43,044円（今49,253円・90日平均36,937円・90日最安20,000円）。手数料7,101円。利益の上限11,943円・未確認費用は7,254円まで。保管料 約143円/月（14.2L）。単発品"],
  [4205, "L835S4 ハニーベージュ4点 6,990円・在庫あり。送料: 商品は送料無料表示・API送料0円（ストア規定は550円/11,000円以上無料＝最大550円）。Amazon採用12,490円（Amazon本体が14,025円で販売中・ランキング166位）。手数料2,395円。未確認費用は1,605円まで（送料550円を見込むと1,055円）。保管料 約85円/月（8.4L）"],
  [4210, "13,380円・送料無料・お取り寄せ。Amazon採用18,181円。未確認費用は198円まで。保管料 約93円/月（大型13.4L）→1か月で残り約105円。納品送料・梱包は未確認"],
  [4221, "8,550円・送料無料。Amazon採用12,000円。未確認費用は282円まで。保管料 約13円/月（1.3L）→1か月で残り約269円。納品送料・梱包は未確認"],
];
for (const [id, text] of keep) {
  const f = await get("SELECT * FROM findings WHERE id = ?", [id]);
  if (!f) continue;
  await logStatus({ id, asin: f.asin, oldStatus: f.display_category, newStatus: f.display_category, code: "FIELD_CHECKED", text: `再確認(9/29): ${text}。${STORAGE}`, evidence: ev(f), by: "field-check" });
}
console.log("記録しました", at);
process.exit(0);
