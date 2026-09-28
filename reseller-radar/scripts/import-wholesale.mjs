// 卸データ（CSV）の取り込み（2026-09-28）
//   node scripts/import-wholesale.mjs <CSVファイル> --source netsea|marumoto|generic --supplier 店名 [--dry] [--keepa 50]
//   --dry: キューに入れず、上限との比較まで（Keepaは上限まで使う）
//   --test: テスト用データ（実績に混ぜない・キューに入れない）
//   --fetched-at "2026-09-28 10:00": 卸価格を取得（ダウンロード）した時刻。無いと「取得時刻不明」で再確認済みにしない
import fs from "node:fs";
import { importWholesale } from "../lib/wholesale.mjs";
import { enqueue } from "../lib/pipeline.mjs";
const a = process.argv.slice(2);
const file = a.find((x) => !x.startsWith("--") && !/^\d+$/.test(x));
const opt = (k, d) => { const i = a.indexOf(`--${k}`); return i >= 0 ? a[i + 1] : d; };
if (!file) { console.log("使い方: node scripts/import-wholesale.mjs <CSV> --source netsea --supplier 店名 [--dry]"); process.exit(1); }
const text = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
const r = await importWholesale(text, { source: opt("source", "generic"), supplier: opt("supplier", ""), batch: new Date().toISOString(), dry: a.includes("--dry"), test: a.includes("--test"), fetchedAt: opt("fetched-at", null), enqueue, keepaMaxItems: Number(opt("keepa", 50)) });
console.log(`取り込み ${r.rows}行 / 列の対応 ${JSON.stringify(r.map)} / 使わなかった列 ${JSON.stringify(r.unmapped)}`);
console.log(`結果 ${JSON.stringify(r.status)} / Keepa照会 ${r.keepaLookups}件 / キュー投入 ${r.queued}件`);
process.exit(0);
