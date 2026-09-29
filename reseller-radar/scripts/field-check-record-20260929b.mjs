// 残る4件の判定（2026-09-29 午後）: 売値が下がった場合・納品送料の1個あたり配賦・保管月数別の保管料
import { get, run } from "../lib/db.js";
import { expireFinding, logStatus } from "../lib/reverify.mjs";
const at = new Date().toISOString();
const ev = (f, extra = {}) => ({ checkedAt: at, supplierUrl: f.source_url, amazonUrl: `https://www.amazon.co.jp/dp/${f.asin}`, ...extra });
const YUPACK = "日本郵便 ゆうパック基本運賃（大阪発・税込）: 近畿あて 60=880/80=1,200/100=1,500/140=2,170円、関東あて 60=990/100=1,620/140=2,300円";
{
  const f = await get("SELECT * FROM findings WHERE id = 4210");
  if (f && !f.expired_at)
    await expireFinding(f, "COST_OVER_CAP",
      "再確認(9/29): 未確認費用の許容額198円に対し、保管料1か月93円（大型）を引くと残り105円。納品送料は1個なら100サイズ1,500〜1,620円（ゆうパック一般運賃）、140サイズに4個同梱でも1個543〜575円。"
      + "提携配送（パートナーキャリア）の料金は未確認だが、第三者記事の値（140サイズ608円）で4個同梱しても1個152円で残り105円を超える。さらにAmazonでは13,380〜13,580円の出品が繰り返し出ており（6/3・8/18・9/15）、その価格では赤字（利益基準を満たす最低売値は17,930円）",
      ev(f, { yupack: YUPACK }), "field-check");
}
const keep = [
  [4200, "売値が下がった場合（手数料率15.4%・配送代行472円・未確認費用0円）: 49,253円→利益17,196円／43,044円→11,943円／90日平均36,937円→6,777円（基準内）／33,000円→3,446円（ROI15%未満で不合格）／9/1の27,000円→-1,630円／90日最安20,000円→-7,552円。利益基準を満たす最低売値は33,190円。在庫処分の1台だけなので月の供給力は0台として数える"],
  [4205, "販売価格の根拠: 今はAmazon本体が14,025円で販売（カート獲得はAmazon本体と競合）。採用価格12,490円は直近30日平均。9/10〜15に他の出品者（自己発送）が6,990円で出品しており、その価格なら-1,548円。利益基準を満たす最低売値は、送料0円なら10,600円・550円なら11,250円。大阪あて送料は商品ページ「送料無料」・API送料0円だがストア規定は550円（11,000円以上無料）で、確定していない"],
  [4221, "納品送料の1個あたり: 1個なら60サイズ880〜990円で許容額282円を超える。一般運賃の140サイズ（2,170〜2,300円）に9個以上同梱すれば1個256円以下で、保管料1か月13円と合わせて許容額内。ただし仕入れ先の在庫数は不明で、9個仕入れられるかは未確認。売値の余裕も小さい（最低売値11,690円、7月末は8,600〜8,800円で赤字）"],
];
for (const [id, text] of keep) {
  const f = await get("SELECT * FROM findings WHERE id = ?", [id]);
  if (f && !f.expired_at) await logStatus({ id, asin: f.asin, oldStatus: f.display_category, newStatus: f.display_category, code: "FIELD_CHECKED", text: `再確認(9/29午後): ${text}`, evidence: ev(f, { yupack: YUPACK }), by: "field-check" });
}
await run("UPDATE findings SET supply_type = 'ONE_OFF', expected_monthly_sales = NULL, supply_evidence = '実地確認: 在庫処分の1台。月の供給力に数えない' WHERE id = 4200");
console.log("記録しました", at);
process.exit(0);
