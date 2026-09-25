// extractProductIdentifiers（安全採用レイヤー）の回帰テスト
// 目的：JAN/型番の「安全な取得」を検証する。
//   - HIGH のみ AUTO(JAN_VERIFIED)に使える
//   - 関連商品/本文全文/不正チェックデジット/複数JAN は AUTO に使わせない
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractProductIdentifiers, tierOfSource } from "../lib/identifiers.mjs";

// 有効なJAN（チェックデジット正）を使う
const JAN_A = "4902370536942"; // Nintendo系（有効）
const JAN_B = "4901234567894"; // 有効
const JAN_BAD = "4901234567890"; // チェックデジット不正

test("正しい JSON-LD Product.gtin13 → HIGH / status OK / autoEligible", () => {
  const html = `<html><head>
    <script type="application/ld+json">
    {"@type":"Product","name":"テスト商品","gtin13":"${JAN_A}","brand":{"name":"ACME"}}
    </script></head><body>本文</body></html>`;
  const r = extractProductIdentifiers(html);
  assert.equal(r.jan.value, JAN_A);
  assert.equal(r.jan.confidence, "high");
  assert.equal(r.jan.status, "OK");
  assert.equal(r.autoEligibleJan, true);
});

test("仕様スペック表のラベル付きJAN → HIGH", () => {
  const html = `<html><body><table>
    <tr><th>メーカー</th><td>ACME</td></tr>
    <tr><th>JANコード</th><td>${JAN_B}</td></tr>
    </table></body></html>`;
  const r = extractProductIdentifiers(html);
  assert.equal(r.jan.value, JAN_B);
  assert.equal(r.jan.confidence, "high");
  assert.equal(r.autoEligibleJan, true);
});

test("関連商品(JSON-LDのisRelatedTo配下)のJANは採用しない", () => {
  // 関連商品にだけJANがあり、本体には無いケース → 採用JAN無し（autoEligible=false）
  const html = `<html><head>
    <script type="application/ld+json">
    {"@type":"Product","name":"本体商品",
     "isRelatedTo":[{"@type":"Product","name":"関連商品","gtin13":"${JAN_A}"}]}
    </script></head><body>おすすめ商品 ${JAN_A}</body></html>`;
  const r = extractProductIdentifiers(html);
  // 本文フォールバックで拾えても LOW 止まり → AUTO禁止
  assert.equal(r.autoEligibleJan, false);
  if (r.jan.value) assert.notEqual(r.jan.confidence, "high");
});

test("本文中の裸13桁 → LOW（AUTO禁止）", () => {
  const html = `<html><body><p>この商品の型番付近に ${JAN_B} と書いてある</p></body></html>`;
  const r = extractProductIdentifiers(html);
  assert.equal(r.jan.confidence, "low");
  assert.equal(r.autoEligibleJan, false);
});

test("チェックデジット不正のJANは破棄（候補にしない）", () => {
  const html = `<html><head>
    <script type="application/ld+json">
    {"@type":"Product","name":"x","gtin13":"${JAN_BAD}"}
    </script></head><body>${JAN_BAD}</body></html>`;
  const r = extractProductIdentifiers(html);
  assert.equal(r.jan.value, null);
  assert.equal(r.autoEligibleJan, false);
});

test("高信頼JANが複数の異なる値 → AMBIGUOUS（採用しない）", () => {
  const html = `<html><head>
    <script type="application/ld+json">
    {"@type":"Product","name":"x","gtin13":"${JAN_A}"}
    </script>
    <script type="application/ld+json">
    {"@type":"Product","name":"y","gtin13":"${JAN_B}"}
    </script></head><body></body></html>`;
  const r = extractProductIdentifiers(html);
  assert.equal(r.jan.status, "AMBIGUOUS");
  assert.equal(r.jan.value, null);
  assert.equal(r.autoEligibleJan, false);
});

test("明示品番(mpn) → 型番 HIGH で取得（MODEL_VERIFIED候補になれる）", () => {
  const html = `<html><head>
    <script type="application/ld+json">
    {"@type":"Product","name":"ロジクール マウス","mpn":"M550GR","brand":{"name":"Logicool"}}
    </script></head><body></body></html>`;
  const r = extractProductIdentifiers(html);
  assert.equal(r.model.value, "M550GR");
  assert.equal(r.model.confidence, "high");
});

test("variant（容量/入数）を控えめに抽出する", () => {
  const html = `<html><body><table>
    <tr><th>容量</th><td>1TB</td></tr>
    </table><p>3個セット カラー：黒</p></body></html>`;
  const r = extractProductIdentifiers(html);
  assert.equal(r.variant.capacity, "1TB");
  assert.equal(r.variant.packCount, 3);
  assert.equal(r.variant.color, "黒");
});

test("tierOfSource: structured/microdata/spec=high, title=medium, body=low", () => {
  assert.equal(tierOfSource("structured"), "high");
  assert.equal(tierOfSource("microdata"), "high");
  assert.equal(tierOfSource("spec"), "high");
  assert.equal(tierOfSource("title"), "medium");
  assert.equal(tierOfSource("body"), "low");
});
