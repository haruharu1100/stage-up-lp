#!/usr/bin/env node
// 中古カメラ・レンズ仕入れ判定のCLI（台帳ファイルを読んで判定するだけ。通信・購入・販売はしない）。
// 戻し方: lib/used-camera-*.mjs・scripts/used-camera-judge.mjs・scripts/test-used-camera-judge.mjs・scripts/fixtures/used-camera-ledger.example.jsonl の6ファイルを消せば完全に元に戻る（既存ファイルは無変更）。
// 表示は日本語の文だけ。内部コードは --debug を付けたときだけ出す。
// 終了コード: 買う=0 / 見送り=1 / 相場なし=2 / 引数の誤り=64
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { USED_CAMERA_CONFIG } from "../lib/used-camera-config.mjs";
import { parseLedger } from "../lib/used-camera-market.mjs";
import { judgeUsedCamera, formatVerdictJa } from "../lib/used-camera-judge.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const USAGE = `使い方: node scripts/used-camera-judge.mjs --kind body|lens --model 型番 --buy 仕入れ値 --grade S|A|B|C|J --working ok|ng|unknown
  ボディ: --shutter ok|ng|unknown   レンズ: --fungus none|… --haze none|… --balsam none|…
  送料:   --ship takkyubin:80 | yuyu:80 | nekopos | yupacket
  費用:   --supplier-shipping 円 --packing 円 --allowance 円 --other 円 --payout-fee 円
  確認:   --debug（内部コードも表示）
  任意:   --name 名前 --accessories 文 --shutter-count 数 --note 文 --ledger パス（環境変数 ${USED_CAMERA_CONFIG.ledgerEnv} でも可）`;

const FLAGS = {
  "--kind": "kind", "--model": "model", "--name": "name", "--buy": "buyPrice", "--grade": "grade", "--working": "working",
  "--shutter": "shutterOk", "--fungus": "fungus", "--haze": "haze", "--balsam": "balsam",
  "--accessories": "accessories", "--shutter-count": "shutterCount", "--note": "note", "--ship": "ship",
  "--supplier-shipping": "supplierShipping", "--packing": "packingCost", "--allowance": "allowanceCost",
  "--other": "otherCost", "--payout-fee": "payoutFee", "--ledger": "ledger",
};
const NUMERIC = new Set(["buyPrice", "supplierShipping", "packingCost", "allowanceCost", "otherCost", "payoutFee"]);

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === "--debug") { o.debug = true; i -= 1; continue; }
    const key = FLAGS[argv[i]];
    if (!key || argv[i + 1] === undefined) throw new Error("引数が不正: " + argv[i]);
    let v = argv[i + 1];
    if (NUMERIC.has(key)) {
      v = Number(v); // 数にならない値は NaN のまま judge に渡し、「不正」と判定させる
    }
    o[key] = v;
  }
  if (o.ship != null) {
    const [method, size] = String(o.ship).split(":");
    // サイズは文字列のまま渡さず数値にする。数にならない値は NaN のまま渡して「不正」と判定させる。
    o.ship = { method, size: size === undefined ? undefined : Number(size) };
  }
  return o;
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (e) {
  console.error(e.message + "\n" + USAGE);
  process.exit(64);
}
const { ledger, debug, ...input } = args;
if (!input.model || !input.kind || input.buyPrice == null) {
  console.error("--kind --model --buy は必須\n" + USAGE);
  process.exit(64);
}

const ledgerPath = resolve(ROOT, ledger || process.env[USED_CAMERA_CONFIG.ledgerEnv] || USED_CAMERA_CONFIG.defaultLedgerPath);
let records = null;
let ledgerError;
let skipped = [];
let lineCount = 0;
try {
  const parsed = parseLedger(readFileSync(ledgerPath, "utf8"));
  records = parsed.records;
  skipped = parsed.skipped;
  lineCount = parsed.lineCount;
} catch (e) {
  ledgerError = e && e.code === "ENOENT" ? "ledger-missing" : "ledger-unreadable";
}

const result = judgeUsedCamera(input, { records, ledgerError });
console.log(`台帳: ${ledgerPath}`);
if (!ledgerError) console.log(`台帳の読み取り: ${lineCount}行中 ${records.length}件を採用・${skipped.length}行は読めなかった`);
for (const s of skipped) console.log(`  読めなかった行 ${s.line}: ${s.reason}`);
console.log(formatVerdictJa(result, { debug: !!debug }));
process.exit({ buy: 0, skip: 1, "no-market": 2 }[result.verdict] ?? 1);
