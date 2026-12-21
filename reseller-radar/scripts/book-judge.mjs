#!/usr/bin/env node
// 本の仕入れ判定のCLI（ISBN-13 → Amazonで中古ほぼ新品として売る価値があるか）。購入・出品はしない。
// 使い方: node scripts/book-judge.mjs --isbn 9784003310717 --buy 300 --supplier-shipping 0 --inbound-shipping 100 --packing 30 --allowance 50
// 終了コード: buy=0 / skip=1 / unknown=2 / hold=3 / 引数誤り=64
// 履歴の書き込みは --record を付けたときだけ（既定オフ。手元のシェルに本番DBの環境変数があると本番へ書いてしまうため）。
import { analyzeBook } from "../lib/book-judge-run.mjs";
import { formatBookResultJa } from "../lib/book-judge-format.mjs";

const USAGE = `使い方: node scripts/book-judge.mjs --isbn 13桁 --buy 仕入れ値(円)
  費用:   --supplier-shipping 円 --inbound-shipping 円 --packing 円 --allowance 円（未指定だと利益を出せず「判定できません」）
  基準:   --sales-baseline 数（30日あたり順位が良くなった回数の基準。その場で上書き）
  保存:   --save-raw フォルダ（Amazonの生の応答をJSONで保存。状態「ほぼ新品」の対応確認用） / --record（順位履歴をDBへ書く。既定は書かない）
  確認:   --debug（内部コードも表示）`;

const FLAGS = { "--isbn": "isbn", "--buy": "buyPrice", "--supplier-shipping": "supplierShipping", "--inbound-shipping": "inboundShipping", "--packing": "packingCost", "--allowance": "allowanceCost", "--sales-baseline": "salesBaseline", "--save-raw": "saveRawDir" };
const NUMERIC = new Set(["buyPrice", "supplierShipping", "inboundShipping", "packingCost", "allowanceCost", "salesBaseline"]);

// 厳密な数値変換。空文字・空白・0x16進・指数表記などは NaN（Number("") が 0 になる事故を防ぐ）
function strictNumber(s) { return /^-?\d+(\.\d+)?$/.test(String(s)) ? Number(s) : NaN; }

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--debug") { o.debug = true; continue; }
    if (a === "--record") { o.record = true; continue; }
    const key = FLAGS[a];
    if (!key || argv[i + 1] === undefined) throw new Error("引数が不正: " + a);
    const raw = argv[++i];
    o[key] = NUMERIC.has(key) ? strictNumber(raw) : raw; // 数にならない値は NaN のまま渡し、判定側で「不正」にする
  }
  if (!o.isbn) throw new Error("--isbn が必要です");
  return o;
}

let args;
try { args = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message + "\n" + USAGE); process.exit(64); }

const { debug, isbn, ...opts } = args;
const result = await analyzeBook(isbn, opts);
console.log(formatBookResultJa(result, { debug }));
for (const w of result.warnings || []) console.log("注意: " + w);
process.exit({ buy: 0, skip: 1, unknown: 2, hold: 3 }[result.verdict] ?? 2);
