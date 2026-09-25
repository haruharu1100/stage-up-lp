import { test } from "node:test";
import assert from "node:assert/strict";
import { extractOfferPrice, crossCheckPrice } from "../lib/identifiers.mjs";

// 二重確認（AI社員×AI店長）の回帰テスト。
//   AI社員 = 一覧カードから読んだ仕入れ価格（it.price／販促除去済みだが本文由来）
//   AI店長 = 商品ページの構造化された正価だけを独立に読む（extractOfferPrice）
// 目的：本文に「200円オフ」等があっても店長は構造化正価で裏取りし誤読を止める。

// ── extractOfferPrice：構造化データからのみ正価を読む ─────────────

test("JSON-LD offers.price から正価を読む", () => {
  const html = `<html><head>
    <script type="application/ld+json">
    {"@type":"Product","name":"JBL PARTYBOX Encore",
     "offers":{"@type":"Offer","price":"39800","priceCurrency":"JPY"}}
    </script></head><body>【200円オフ】JBL PARTYBOX Encore 本体</body></html>`;
  assert.equal(extractOfferPrice(html), 39800);
});

test("本文の販促金額(200円オフ)は店長の正価に影響しない", () => {
  // 構造化価格が無いページ：本文に「200円オフ」があっても正価は読めない＝null
  const html = `<html><body>【9月1日ー9月15日まで200円オフ】JBL 本体 39800円</body></html>`;
  // 本文しか無い＝構造化正価は取れない → null（UNCONFIRMED扱いになる）
  assert.equal(extractOfferPrice(html), null);
});

test("meta[itemprop=price] から正価を読む", () => {
  const html = `<html><head><meta itemprop="price" content="12800"></head><body>x</body></html>`;
  assert.equal(extractOfferPrice(html), 12800);
});

test("og:price:amount / product:price:amount から正価を読む", () => {
  const html = `<html><head><meta property="product:price:amount" content="25800"></head><body>x</body></html>`;
  assert.equal(extractOfferPrice(html), 25800);
});

test("microdata [itemprop=price] の content を読む", () => {
  const html = `<html><body><span itemprop="price" content="6980">¥6,980</span></body></html>`;
  assert.equal(extractOfferPrice(html), 6980);
});

// 2026-09-25 仕様変更：価格が食い違う（バリエーション幅・関連商品混入）ときは最安を採らず未確定(null)。
//   安い色/容量の価格を対象商品の仕入れ値と誤認する事故を防ぐ（Ver3.0 §7・受入試験「安い色だけ5,000円」）。
test("JSON-LD offers の価格が食い違えば未確定(null)＝最安を採らない", () => {
  const html = `<html><head>
    <script type="application/ld+json">
    {"@type":"Product","offers":[
      {"@type":"Offer","price":"59800"},
      {"@type":"Offer","price":"57800"}
    ]}
    </script></head><body>x</body></html>`;
  assert.equal(extractOfferPrice(html), null);
});

test("同じ価格の offers が複数あるだけならその価格", () => {
  const html = `<script type="application/ld+json">{"@type":"Product","offers":[{"price":"57800"},{"price":"57800"}]}</script>`;
  assert.equal(extractOfferPrice(html), 57800);
});

test("構造化価格が無ければ null（店長は確認できない）", () => {
  const html = `<html><body>ただの商品名 12345円</body></html>`;
  assert.equal(extractOfferPrice(html), null);
});

test("200円未満や異常値は正価とみなさない", () => {
  const html = `<html><head><meta itemprop="price" content="100"></head></html>`;
  assert.equal(extractOfferPrice(html), null);
});

test("空文字・null耐性", () => {
  assert.equal(extractOfferPrice(""), null);
  assert.equal(extractOfferPrice(null), null);
  assert.equal(extractOfferPrice(undefined), null);
});

// ── crossCheckPrice：社員と店長の突き合わせ ─────────────────────

test("二人一致（許容差内）→ CONFIRMED", () => {
  const r = crossCheckPrice(39800, 39800);
  assert.equal(r.status, "CONFIRMED");
  assert.equal(r.price, 39800);
});

test("±2%以内の端数差は一致とみなす → CONFIRMED", () => {
  const r = crossCheckPrice(39800, 40000); // 差200 ≦ 2%(800)
  assert.equal(r.status, "CONFIRMED");
});

test("実事故：社員が¥200と誤読・店長が¥39800 → REVISEDで正価採用", () => {
  const r = crossCheckPrice(200, 39800);
  assert.equal(r.status, "REVISED");
  assert.equal(r.price, 39800); // 利益はこの正価で再計算される
});

test("社員が読めていない(0) → 店長の正価を採用 REVISED", () => {
  const r = crossCheckPrice(0, 12800);
  assert.equal(r.status, "REVISED");
  assert.equal(r.price, 12800);
});

test("店長が正価を読めない(null) → UNCONFIRMED（要確認どまり）", () => {
  const r = crossCheckPrice(39800, null);
  assert.equal(r.status, "UNCONFIRMED");
  assert.equal(r.price, 39800); // 社員の値は残すが利益商品にはしない
});

test("両者読めない → UNCONFIRMED / price=null", () => {
  const r = crossCheckPrice(0, 0);
  assert.equal(r.status, "UNCONFIRMED");
  assert.equal(r.price, null);
});
