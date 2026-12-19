// =====================================================================
// 中古カメラ・レンズ：相場（売れた値段の台帳）を読んで集計する純粋関数群
// ---------------------------------------------------------------------
//  ・台帳は人が手で記録した JSON Lines。このファイルはファイルを読まない（文字列を受け取るだけ）。
//  ・メルカリの自動取得は作らない。禁止行為ヘルプ
//    https://help.jp.mercari.com/guide/articles/900/ が、
//    サービスの運営を妨げる行為や機械的・自動的な手段によるデータ収集等を禁じているため。
//    相場は画面を見て人が台帳へ記録する（source=mercari-screen-manual）。
//  ・不正な行は黙って捨てない。parseLedger は skipped に行番号と理由を返す。
//  ・戻し方: lib/used-camera-*.mjs・scripts/used-camera-judge.mjs・scripts/test-used-camera-judge.mjs・scripts/fixtures/used-camera-ledger.example.jsonl の6ファイルを消せば完全に元に戻る（既存ファイルは無変更）。
//  ・相場が出せないとき（ok 以外）は中央値を null にする。0や空文字にしない。
// =====================================================================
import { USED_CAMERA_CONFIG } from "./used-camera-config.mjs";

// 型番の照合キー：全角半角・大文字小文字・空白をそろえる。
export function normalizeModel(s) {
  if (typeof s !== "string") return "";
  return s.normalize("NFKC").toUpperCase().replace(/[\s　]+/g, "");
}

// 今日の日付（日本時間, YYYY-MM-DD）
export function todayJst(now = new Date()) {
  return new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

function isRealDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function addDays(dateStr, n) {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * 台帳1件の検査。
 * @returns {{ok:true, record:object} | {ok:false, reason:string}}
 */
export function validateLedgerRecord(obj, { now = new Date(), config = USED_CAMERA_CONFIG } = {}) {
  const bad = [];
  if (obj == null || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, reason: "オブジェクトではない" };
  }
  if (obj.schema !== 1) bad.push("schema が 1 ではない");
  if (obj.kind !== "sold" && obj.kind !== "listed") bad.push("kind が sold/listed ではない");
  if (obj.category !== "body" && obj.category !== "lens") bad.push("category が body/lens ではない");
  const modelKey = normalizeModel(obj.model);
  if (!modelKey) bad.push("model が空");
  if (obj.name != null && typeof obj.name !== "string") bad.push("name が文字列ではない");
  if (typeof obj.grade !== "string" || !Object.prototype.hasOwnProperty.call(config.grades, obj.grade)) {
    bad.push("grade が S/A/B/C/J のどれでもない");
  }
  if (!Number.isInteger(obj.price) || obj.price <= 0) bad.push("price が正の整数円ではない");
  const dateField = obj.kind === "listed" ? "listedOn" : "soldOn";
  const date = obj[dateField];
  if (!isRealDate(date)) bad.push(dateField + " が YYYY-MM-DD の実在日ではない");
  else if (date > todayJst(now)) bad.push(dateField + " が未来日付");
  if (obj.source !== config.ledgerSource) bad.push("source が " + config.ledgerSource + " ではない");
  if (typeof obj.recordedBy !== "string" || !obj.recordedBy.trim()) bad.push("recordedBy が空");
  if (!isRealDate(obj.checkedAt)) bad.push("checkedAt が YYYY-MM-DD の実在日ではない");
  if (bad.length) return { ok: false, reason: bad.join(" / ") };
  return { ok: true, record: { ...obj, modelKey, date } };
}

/**
 * 台帳テキスト（JSON Lines）を読む。空行と # 始まりは無視。
 * @returns {{records:object[], skipped:{line:number, reason:string}[], lineCount:number}}
 */
export function parseLedger(text, opts = {}) {
  const records = [];
  const skipped = [];
  const lines = String(text ?? "").split(/\r?\n/);
  let lineCount = 0;
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    lineCount++;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      skipped.push({ line: i + 1, reason: "JSONとして読めない" });
      return;
    }
    const v = validateLedgerRecord(obj, opts);
    if (v.ok) records.push(v.record);
    else skipped.push({ line: i + 1, reason: v.reason });
  });
  return { records, skipped, lineCount };
}

// 線形補間の四分位（type 7）
function quantile(sorted, p) {
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// 中央値。偶数件は中央2値の平均を Math.floor
export function medianFloor(sorted) {
  const n = sorted.length;
  if (n === 0) return null;
  if (n % 2 === 1) return sorted[(n - 1) / 2];
  return Math.floor((sorted[n / 2 - 1] + sorted[n / 2]) / 2);
}

/**
 * 相場の集計。status は ok / few / no-sold / listed-only / unavailable。
 * ok 以外では median / min / max は null。
 * @param {object[]|null} records parseLedger の records。台帳が読めないなら null
 * @param {{model:string, grade:string, now?:Date, config?:object, ledgerError?:string, kind?:string}} opts
 */
export function summarizeMarket(records, { model, grade, now = new Date(), config = USED_CAMERA_CONFIG, ledgerError, kind } = {}) {
  const windowDays = config.windowDays.value;
  const needed = config.minSamples.value;
  const k = config.outlierIqrK.value;
  const today = todayJst(now);
  const windowFrom = addDays(today, -windowDays);
  const base = {
    status: null, reason: null, model: model ?? null, grade: grade ?? null,
    windowDays, windowFrom, windowTo: today, needed,
    count: 0, soldInWindow: 0, listedCount: 0, excluded: 0, excludedPrices: [],
    periodFrom: null, periodTo: null, median: null, min: null, max: null,
  };
  const modelKey = normalizeModel(model);
  if (!modelKey) return { ...base, status: "unavailable", reason: "model-missing" };
  if (ledgerError) return { ...base, status: "unavailable", reason: ledgerError };
  if (!Array.isArray(records)) return { ...base, status: "unavailable", reason: "ledger-missing" };

  // 型番とランクが両方一致したものだけ。別ランクは混ぜない・参考表示もしない。
  const same = records.filter((r) =>
    r.modelKey === modelKey && r.grade === grade && (!kind || r.category === kind) &&
    r.date >= windowFrom && r.date <= today);
  const sold = same.filter((r) => r.kind === "sold");
  const listed = same.filter((r) => r.kind === "listed");
  base.soldInWindow = sold.length;
  base.listedCount = listed.length;

  if (sold.length === 0) {
    return { ...base, status: listed.length > 0 ? "listed-only" : "no-sold" };
  }
  if (sold.length < needed) return { ...base, status: "few", count: sold.length };

  // 外れ値（IQR法）を除く
  const prices = sold.map((r) => r.price).sort((a, b) => a - b);
  const q1 = quantile(prices, 0.25);
  const q3 = quantile(prices, 0.75);
  const iqr = q3 - q1;
  const lo = q1 - k * iqr;
  const hi = q3 + k * iqr;
  const keptRecs = sold.filter((r) => r.price >= lo && r.price <= hi);
  const excludedPrices = sold.filter((r) => r.price < lo || r.price > hi).map((r) => r.price).sort((a, b) => a - b);
  const kept = keptRecs.map((r) => r.price).sort((a, b) => a - b);
  const common = { ...base, excluded: excludedPrices.length, excludedPrices, count: kept.length, fences: { low: lo, high: hi } };
  if (kept.length < needed) return { ...common, status: "few" };

  const dates = keptRecs.map((r) => r.date).sort();
  return {
    ...common,
    status: "ok",
    periodFrom: dates[0],
    periodTo: dates[dates.length - 1],
    median: medianFloor(kept),
    min: kept[0],
    max: kept[kept.length - 1],
  };
}
