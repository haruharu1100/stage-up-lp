#!/usr/bin/env node
// =====================================================================
// 棚の写真 → 背表紙を読む → 買う価値のある本を赤く囲んだ画像（shelf_marked.png）と一覧（summary.csv）
// ---------------------------------------------------------------------
// 使い方: node scripts/shelf-scan.mjs --photo 棚.jpg [--buy 110] [--out 保存先] [--max-judge 60] [--index 索引.sqlite]
//          [--override match.acceptMinS1=0.4] [--override minPrimePrice=1200] [--sales-baseline 数] [--save-raw]
//   --from judge   写真から読む工程は済んでいるフォルダ（--out）で、判定と描画だけやり直す
// 工程は直列（Python: 切り分け→文字領域→OCR→照合 / Node: 判定 / Python: 描画）。SP-APIを叩くのは判定の段階だけ。
// 値札は読まない。--buy は1回の実行につき1つの仮定の仕入れ値。購入・出品・履歴の書き込みはしない。
// 秘密は process.env 経由で本物のクライアントだけが読む。Python側には PATH しか渡さない。ログに環境変数を出さない。
// 終了コード: 0 正常 / 3 写真が条件に合わない（撮り直し） / 4 照合・判定のエラーが半分を超えた（結果を信用しない） / 64 引数誤り / 2 その他の失敗
// =====================================================================
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { judgeShelf } from "../lib/shelf-judge-run.mjs";
import { createShelfOffersClient } from "../lib/shelf-offers-client.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PY = join(HERE, "shelf-scan-py");
const USAGE = `使い方: node scripts/shelf-scan.mjs --photo 写真 [--buy 仮定の仕入れ値(円・既定110)] [--out 保存先] [--max-judge 60]
  [--index 索引.sqlite] [--override 名前=値 ...] [--sales-baseline 数] [--save-raw] [--from judge]`;

const strictNumber = (s) => (/^-?\d+(\.\d+)?$/.test(String(s)) ? Number(s) : NaN);

export function parseArgs(argv) {
  const o = { overrides: [], saveRaw: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--save-raw") { o.saveRaw = true; continue; }
    const need = () => { if (argv[i + 1] === undefined) throw new Error("引数が不正: " + a); return argv[++i]; };
    if (a === "--photo") o.photo = need();
    else if (a === "--out") o.out = need();
    else if (a === "--index") o.index = need();
    else if (a === "--buy") o.buy = strictNumber(need());
    else if (a === "--max-judge") o.maxJudge = strictNumber(need());
    else if (a === "--sales-baseline") o.salesBaseline = strictNumber(need());
    else if (a === "--override") o.overrides.push(need());
    else if (a === "--from") o.from = need();
    else throw new Error("引数が不正: " + a);
  }
  if (o.from === "judge") { if (!o.out) throw new Error("--from judge には --out が必要です"); }
  else if (!o.photo) throw new Error("--photo が必要です");
  for (const k of ["buy", "maxJudge", "salesBaseline"]) if (k in o && !Number.isFinite(o[k])) throw new Error(`--${k} が数ではありません`);
  if (o.buy !== undefined && o.buy < 0) throw new Error("--buy が負です");
  return o;
}

// 設定ファイル（Pythonと共用）に上書きを当てて {セクション: {名前: 値}} と上書き後のJSONを返す
export function applyOverrides(raw, overrides) {
  const judgeOverrides = {};
  const cfg = JSON.parse(JSON.stringify(raw));
  for (const ov of overrides) {
    const eq = ov.indexOf("=");
    if (eq < 1) throw new Error("--override は 名前=値 の形です: " + ov);
    const key = ov.slice(0, eq), val = strictNumber(ov.slice(eq + 1));
    if (!Number.isFinite(val)) throw new Error("--override の値が数ではありません: " + key);
    if (key.includes(".")) {
      const [sec, name] = key.split(".");
      if (!cfg[sec] || !cfg[sec][name] || typeof cfg[sec][name] !== "object") throw new Error("未知の設定項目: " + key);
      cfg[sec][name].value = val;
    } else judgeOverrides[key] = val; // lib/book-judge-config.mjs の項目名（minPrimePrice など）
  }
  return { cfg, judgeOverrides };
}

const flat = (cfg, sec) => Object.fromEntries(Object.entries(cfg[sec]).map(([k, v]) => [k, v.value]));

function runPy(script, args, log) {
  const r = spawnSync("python3", ["-I", join(PY, script), ...args], { env: { PATH: process.env.PATH || "/usr/bin:/bin:/opt/homebrew/bin", LANG: "ja_JP.UTF-8" }, encoding: "utf8", maxBuffer: 1 << 26 });
  if (r.stderr) for (const l of r.stderr.split("\n").filter(Boolean)) log(l);
  return r.status ?? 2;
}

// 失敗を黙って灰で流さない: 照合エラー・判定エラーが多いときは警告し、終了コードを0以外にする
export function errorWarnings(verdicts) {
  const w = [];
  const target = verdicts.filter((v) => v.category !== "unreadable"); // 切り出せなかったものは数えない
  const matchErr = verdicts.filter((v) => v.category === "match_error").length;
  const judgeErr = verdicts.filter((v) => v.category === "error").length;
  if (target.length && (matchErr + judgeErr) * 2 > target.length) w.push(`照合・判定のエラーが ${matchErr + judgeErr} 件（全体 ${target.length} 件の半分超）`);
  const attempted = verdicts.filter((v) => v.category === "error" || v.verdict !== null).length; // 判定に進んだもの
  if (attempted && judgeErr * 2 > attempted && !w.length) w.push(`Amazon判定のエラーが ${judgeErr} 件（判定に進んだ ${attempted} 件の半分超。SP-APIの認証などを確認）`);
  else if (attempted && judgeErr * 2 > attempted) w.push(`Amazon判定のエラーが ${judgeErr} 件（判定に進んだ ${attempted} 件の半分超）`);
  return w;
}

// 初回の準備ができているか（tesseract・索引）。足りなければ、何をすればよいかを日本語で返す
export function preflight(a, deps = {}) {
  const miss = [];
  const hasTess = deps.hasTesseract ? deps.hasTesseract() : spawnSync("tesseract", ["--version"], { encoding: "utf8" }).status === 0;
  if (!hasTess) miss.push("文字を読む部品（tesseract）が入っていません。ターミナルで brew install tesseract tesseract-lang を実行してください");
  const idx = a.index ? resolve(a.index) : join(homedir(), "ShelfScanIndex", "current.json");
  if (!(deps.fileExists || existsSync)(idx)) miss.push(`本の索引（${idx}）がありません。説明書の「0. 初回の準備」の手順で作ってください`);
  return miss;
}

export async function main(argv, deps = {}) {
  const log = deps.log || ((s) => console.error(s));
  const out = deps.out || ((s) => console.log(s));
  let a;
  try { a = parseArgs(argv); } catch (e) { log(e.message + "\n" + USAGE); return 64; }
  let cfg, judgeOverrides;
  try {
    ({ cfg, judgeOverrides } = applyOverrides(JSON.parse(readFileSync(join(PY, "shelf_scan_config.json"), "utf8")), a.overrides));
  } catch (e) { log(e.message); return 64; }
  const J = flat(cfg, "judge");
  const buy = a.buy ?? J.assumedBuyPrice;
  const maxJudge = a.maxJudge ?? J.maxJudge;

  if (a.from !== "judge") {
    const miss = preflight(a, deps);
    if (miss.length) { for (const m of miss) log("準備が足りません: " + m); return 2; }
  }
  let outDir = a.out ? resolve(a.out) : null;
  if (a.from !== "judge") {
    const sha = createHash("sha1").update(readFileSync(a.photo)).digest("hex").slice(0, 8);
    if (!outDir) {
      const t = new Date(); const p = (n) => String(n).padStart(2, "0");
      outDir = join(homedir(), "Documents", "shelf-scan-results", `${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}-${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}_${sha}`);
    }
  }
  mkdirSync(outDir, { recursive: true });
  const cfgPath = join(outDir, "config_used.json");
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 1));

  if (a.from !== "judge") {
    const steps = [
      ["shelf_segment.py", ["--photo", resolve(a.photo), "--out", outDir, "--config", cfgPath], "切り分け"],
      ["shelf_blocks.py", ["--out", outDir, "--config", cfgPath], "文字領域の分離"],
      ["shelf_ocr.py", ["--out", outDir, "--config", cfgPath], "OCR"],
    ];
    for (const [script, args, name] of steps) {
      log(`[${name}]`);
      const code = runPy(script, args, log);
      if (code === 3) return 3; // 写真が条件に合わない（理由は Python が出している）
      if (code !== 0) { log(`${name}に失敗しました（終了コード ${code}）`); return 2; }
    }
    log("[照合]");
    const idxArgs = a.index ? ["--index", resolve(a.index)] : [];
    const code = runPy("shelf_match.py", ["--ocr", join(outDir, "ocr.json"), "--spines", join(outDir, "spines.json"), "--out", join(outDir, "matches.json"), "--config", cfgPath, ...idxArgs], log);
    if (code !== 0) { log("照合に失敗しました（索引がありますか）"); return 2; }
  }

  // ---- 判定（SP-APIを叩くのはここだけ）
  const spines = JSON.parse(readFileSync(join(outDir, "spines.json"), "utf8"));
  const matches = JSON.parse(readFileSync(join(outDir, "matches.json"), "utf8"));
  log("[判定]");
  let client = deps.client;
  if (!client) {
    const { createBookSpapiClient } = await import("../lib/book-spapi-client.mjs");
    const saveRawDir = a.saveRaw ? join(outDir, "raw") : null;
    client = createShelfOffersClient({ base: createBookSpapiClient({ saveRawDir }), cacheFile: join(homedir(), "Documents", "shelf-scan-results", ".offers_cache.json"), cacheHours: J.offersCacheHours });
  }
  const verdicts = await judgeShelf(matches, spines, {
    buy, supplierShipping: 0, inboundShipping: J.inboundShipping, packingCost: J.packingCost, allowanceCost: J.allowanceCost,
    maxJudge, overrides: judgeOverrides, salesBaseline: a.salesBaseline, saveRawDir: a.saveRaw ? join(outDir, "raw") : null,
  }, { client, getConfirmedFees: deps.getConfirmedFees, loadRankRows: deps.loadRankRows, analyze: deps.analyze, offersNote: client.offersNote ? (asin) => client.offersNote(asin) : undefined });
  writeFileSync(join(outDir, "verdicts.json"), JSON.stringify(verdicts, null, 1));

  // 読めなかった・決められなかった切り抜きも unreadable/ に残す
  mkdirSync(join(outDir, "unreadable"), { recursive: true });
  for (const v of verdicts) if (v.category === "ocr_failed") {
    const sp = spines.find((s) => s.id === v.spineId);
    if (sp && sp.file && existsSync(join(outDir, sp.file))) copyFileSync(join(outDir, sp.file), join(outDir, "unreadable", v.spineId + ".png"));
  }

  const warnings = errorWarnings(verdicts);
  for (const w of warnings) log("警告: " + w);
  log("[描画]");
  const dcode = runPy("shelf_draw.py", ["--dir", outDir, "--verdicts", join(outDir, "verdicts.json"), "--buy", String(buy), "--out", outDir, ...warnings.flatMap((w) => ["--warning", w])], log);
  if (dcode !== 0) { log("描画に失敗しました"); return 2; }
  const cnt = { red: 0, orange: 0, yellow: 0, gray: 0 };
  for (const v of verdicts) cnt[v.color]++;
  out(`${warnings.length ? "完了（ただしエラーが多く、結果は信用できません）" : "完了"}: 赤${cnt.red} 橙${cnt.orange} 黄${cnt.yellow} 灰${cnt.gray}（仮定仕入れ値 ${buy}円）\n保存先: ${outDir}`);
  return warnings.length ? 4 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error("失敗しました: " + (e && e.code ? e.code : "ERROR")); process.exit(2); });
}
