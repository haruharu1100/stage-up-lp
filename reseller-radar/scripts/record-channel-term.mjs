// 卸の販路条件（Amazon販売可否）を根拠つきで記録する。CSVの「ネット販売可」は根拠にならない。
//   仕入れ先全体: node scripts/record-channel-term.mjs netsea "仕入れ先名" SUPPLIER_REPLY YES "2026-10-01 メッセージ回答: Amazon自社出品での販売可" [--url URL]
//   商品単位:     node scripts/record-channel-term.mjs netsea "仕入れ先名" PRODUCT_PAGE NO "商品ページ: Amazon・モール販売禁止" --jan 4900000000000 [--sku 商品ID]
import { recordChannelTerm } from "../lib/channel-terms.mjs";
const a = process.argv.slice(2);
const opt = (k) => { const i = a.indexOf(`--${k}`); return i >= 0 ? a[i + 1] : null; };
const [source, supplier, kind, amazon, evidence] = a;
try {
  await recordChannelTerm({ source, supplier, kind, amazon, evidence, sku: opt("sku"), jan: opt("jan"), url: opt("url"), observedAt: opt("observed-at") });
  console.log(`記録しました: ${source} / ${supplier} / ${kind} / Amazon=${amazon}${opt("jan") || opt("sku") ? "（商品単位）" : "（仕入れ先全体）"}`);
} catch (e) {
  console.log(`記録できません: ${e.message}`);
  console.log('使い方: node scripts/record-channel-term.mjs <source> "<仕入れ先名>" SUPPLIER_TERMS|PRODUCT_PAGE|SUPPLIER_REPLY YES|NO|UNKNOWN "<根拠>" [--jan JAN] [--sku 商品ID] [--url URL]');
  process.exit(1);
}
process.exit(0);
