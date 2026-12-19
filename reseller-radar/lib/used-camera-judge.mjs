// =====================================================================
// 中古カメラ・レンズ：仕入れ判定（買う / 見送り / 相場なし）
// ---------------------------------------------------------------------
//  ・相場（台帳の売れた値段の中央値）を売価の目安に、利益を calculateProfit に渡して判定する。
//    利益の式は書き写さない。必ず lib/profit.mjs の正本を呼ぶ。
//  ・メルカリの自動取得は作らない（禁止行為ヘルプ https://help.jp.mercari.com/guide/articles/900/
//    が機械的・自動的な手段によるデータ収集を禁じているため）。相場は人が台帳へ記録する。
//  ・自動購入・自動販売はしない。判定結果を返すだけ。
//  ・不明な費用・状態を良好扱い／0円扱いにしない。不明は「見送り」にして理由を全部並べる。
//  ・費用の入力は暗黙の型変換をしない。数値で有限かつ0以上でなければ cost-invalid-<項目> にして利益を出さない。
//  ・戻し方: lib/used-camera-*.mjs・scripts/used-camera-judge.mjs・scripts/test-used-camera-judge.mjs・
//    scripts/fixtures/used-camera-ledger.example.jsonl の6ファイルを消せば完全に元に戻る（既存ファイルは無変更）。
// =====================================================================
import { calculateProfit, PROFIT_CONFIG, PROFIT_CLASS } from "./profit.mjs";
// 注意：次の reverse-search.mjs を読むと既存の db.js も読み込まれる。ただし db.js の接続は遅延生成なので、
// import しただけでは接続もファイル書き込みも起きない（テストで固定）。既存ファイルなので直さない。
import { MIN_BUY_RATIO } from "./reverse-search.mjs";
import { USED_CAMERA_CONFIG } from "./used-camera-config.mjs";
import { summarizeMarket } from "./used-camera-market.mjs";

const COST_LABEL = {
  supplierShipping: "仕入れ送料",
  packingCost: "梱包費",
  allowanceCost: "返品・値下がり引当",
  outboundShipping: "発送送料",
  referralFee: "販売手数料",
};

// 費用として受け付ける値：数値型で有限かつ0以上。文字列の数字は受け付けない（暗黙の型変換をしない）。
export const isCost = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;

const yen = (n) => (n == null ? "不明" : Number(n).toLocaleString("ja-JP") + "円");

// 送料表の引き当て。決まらなければ fee:null。サイズ条件（容積・厚さ）は判定しない。
export function lookupShipping(ship, config = USED_CAMERA_CONFIG) {
  const method = ship && ship.method;
  const table = method && Object.prototype.hasOwnProperty.call(config.shipping, method) ? config.shipping[method] : null;
  if (!table) return { fee: null, reason: method ? `配送方法「${method}」は送料表に無い` : "配送方法が未入力" };
  if (table.flat != null) return { fee: table.flat, reason: null, label: table.label };
  const size = ship.size;
  if (size != null && !isCost(size)) {
    return { fee: null, invalid: true, reason: `${table.label} のサイズ「${String(size)}」が不正（0以上の数値で指定）` };
  }
  if (size == null || !Object.prototype.hasOwnProperty.call(table.bySize, size)) {
    return { fee: null, reason: `${table.label} のサイズ「${size ?? "未入力"}」は送料表に無い` };
  }
  return { fee: table.bySize[size], reason: null, label: table.label, size };
}

// 状態の1項目を ok / ng / unknown にそろえる
function triState(v, goodValues, badValues) {
  if (v === true) return goodValues.includes("ok") ? "ok" : "ng";
  if (v === false) return "ng";
  if (typeof v === "string") {
    if (goodValues.includes(v)) return "ok";
    if (badValues.includes(v)) return "ng";
  }
  return "unknown";
}

// 状態の検査。不明・不良を全部列挙する。
function checkCondition(input, config) {
  const reasons = [];
  const shown = {};
  const unknown = (code, text) => reasons.push({ code, text });

  if (typeof input.grade !== "string" || !Object.prototype.hasOwnProperty.call(config.grades, input.grade)) {
    unknown("grade-invalid", "状態ランクが不明（S/A/B/C/J のどれか）");
  }
  shown.working = input.working === "ok" || input.working === "ng" ? input.working : "unknown";
  if (shown.working === "unknown") unknown("working-unknown", "動作確認が不明");
  if (shown.working === "ng") unknown("working-ng", "動作不良");

  if (input.kind === "body") {
    shown.shutter = triState(input.shutterOk, ["ok"], ["ng"]);
    if (shown.shutter === "unknown") unknown("shutter-unknown", "シャッター動作が不明");
    if (shown.shutter === "ng") unknown("shutter-ng", "シャッター不良");
  } else if (input.kind === "lens") {
    for (const [key, label] of [["fungus", "カビ"], ["haze", "曇り"], ["balsam", "バルサム切れ"]]) {
      const v = input[key];
      if (v === "none") shown[key] = "none";
      else if (typeof v === "string" && v && v !== "unknown") {
        shown[key] = v;
        unknown(`${key}-present`, `${label}あり（${v}）`);
      } else {
        shown[key] = "unknown";
        unknown(`${key}-unknown`, `${label}の有無が不明`);
      }
    }
  } else {
    unknown("kind-invalid", "種別（body/lens）が不明");
  }
  // 任意項目は未入力を「不明」と表示し、良好扱いしない
  shown.accessories = input.accessories ?? "不明";
  shown.shutterCount = input.shutterCount ?? "不明";
  shown.note = input.note ?? "不明";
  return { reasons, shown };
}

/**
 * 仕入れ判定。
 * @param {object} input 仕様は設計書の「入力」を参照
 * @param {{records:object[]|null, now?:Date, config?:object, ledgerError?:string}} ctx
 * @returns verdict: "buy" | "skip" | "no-market"
 *   config には minProfitAmount / minProfitRate / minRoi を足して基準を上書きできる（既定は PROFIT_CONFIG）。
 */
export function judgeUsedCamera(input = {}, { records = null, now = new Date(), config = USED_CAMERA_CONFIG, ledgerError } = {}) {
  const market = summarizeMarket(records, { model: input.model, grade: input.grade, now, config, ledgerError, kind: input.kind });
  const profitCfg = { ...PROFIT_CONFIG };
  for (const key of ["minProfitAmount", "minProfitRate", "minRoi"]) {
    if (config[key] != null) profitCfg[key] = config[key];
  }
  const out = {
    verdict: null, reasons: [], market,
    medianPrice: null, grossProfit: null, profitRate: null, roi: null,
    breakevenSalePrice: null, maxBuyPrice: null, profitClass: null,
    costs: null, condition: null, shipping: null,
    input: { kind: input.kind ?? null, model: input.model ?? null, name: input.name ?? null, grade: input.grade ?? null, buyPrice: input.buyPrice ?? null },
    thresholds: { ...profitCfg, minBuyRatio: MIN_BUY_RATIO },
  };

  // 1. 相場が ok 以外 → 相場なし
  if (market.status !== "ok") {
    out.verdict = "no-market";
    out.reasons.push({ code: "market-" + market.status, text: marketStatusText(market) });
    if (typeof input.grade !== "string" || !Object.prototype.hasOwnProperty.call(config.grades, input.grade)) {
      out.reasons.push({ code: "grade-invalid", text: "状態ランクが不明（S/A/B/C/J のどれか）" });
    }
    return out;
  }
  out.medianPrice = market.median;

  // 2. 見送り（不明）
  const skipUnknown = [];
  const cond = checkCondition(input, config);
  out.condition = cond.shown;
  skipUnknown.push(...cond.reasons);

  const buyPrice = input.buyPrice;
  const buyOk = isCost(buyPrice) && buyPrice > 0;
  const invalid = new Set(); // 入力が不正だった費用の項目名
  const addInvalid = (name, label) => {
    invalid.add(name);
    skipUnknown.push({ code: "cost-invalid-" + name, text: `${label}の入力が不正（0以上の数値で入力。文字列・NaN・負の値は受け付けない）` });
  };
  if (!buyOk) addInvalid("buyPrice", "仕入れ値");
  const checkOpt = (name, label) => {
    const v = input[name];
    if (v != null && !isCost(v)) { addInvalid(name, label); return null; }
    return v ?? null;
  };
  const supplierShipping = checkOpt("supplierShipping", "仕入れ送料");
  const packingCost = checkOpt("packingCost", "梱包費");
  const allowanceCost = checkOpt("allowanceCost", "返品・値下がり引当");
  const otherInput = checkOpt("otherCost", "その他経費");
  const payoutInput = checkOpt("payoutFee", "振込手数料");

  const ship = lookupShipping(input.ship, config);
  out.shipping = ship;
  if (ship.invalid) addInvalid("ship.size", "送料のサイズ");
  else if (ship.fee == null) skipUnknown.push({ code: "ship-unknown", text: "送料が決まらない: " + ship.reason });

  const salePrice = market.median;
  const referralFee = Math.floor(salePrice * config.mercariFeeRate.value);
  const payoutFee = payoutInput != null ? payoutInput : config.payoutFee.value;
  const otherCost = payoutFee + (otherInput != null ? otherInput : 0);

  let profit = null;
  if (buyOk) {
    profit = calculateProfit({
      shipMethod: "self",
      salePrice,
      buyPrice,
      referralFee,
      referralConfirmed: true,
      outboundShipping: ship.fee,
      otherCost,
      supplierShipping,
      packingCost,
      allowanceCost,
      requireFullCosts: true,
    }, profitCfg);
    for (const item of profit.unknownItems) {
      if (item === "outboundShipping" || invalid.has(item)) continue; // 別の理由で報告済み
      skipUnknown.push({ code: "cost-unknown-" + item, text: `${COST_LABEL[item] ?? item}が未入力（0円扱いにしない）` });
    }
  }
  const costUnknown = !profit || profit.unknownItems.length > 0 || invalid.size > 0;

  // 費用が不明・不正なら利益は確定できないので null のまま。
  if (profit && !costUnknown) {
    out.grossProfit = profit.grossProfit;
    out.profitRate = profit.profitRate;
    out.roi = profit.roi;
    out.breakevenSalePrice = profit.breakevenSalePrice;
    out.maxBuyPrice = buyPrice + profit.grossProfit;
    out.profitClass = profit.class;
    out.costs = {
      referralFee, outboundShipping: ship.fee, payoutFee, otherCostInput: otherInput ?? 0,
      supplierShipping, packingCost, allowanceCost,
      totalExBuy: profit.fees,
    };
  }

  // 3. 見送り（基準未達）。買値の安すぎ判定は費用に依存しないので、費用不明でも評価する
  const skipBasis = [];
  if (buyOk && buyPrice < salePrice * MIN_BUY_RATIO) {
    skipBasis.push({ code: "buy-too-cheap", text: `仕入れ値が相場中央値の${Math.round(MIN_BUY_RATIO * 100)}%未満（別商品・付属品のみ・部品取り・詐欺の疑い）` });
  }
  if (profit && !costUnknown) {
    if (profit.grossProfit < profitCfg.minProfitAmount) {
      skipBasis.push({ code: "profit-amount-low", text: `利益額 ${yen(profit.grossProfit)} が基準 ${yen(profitCfg.minProfitAmount)} 未満` });
    }
    if (profit.profitRate < profitCfg.minProfitRate) {
      skipBasis.push({ code: "profit-rate-low", text: `利益率 ${profit.profitRate}% が基準 ${profitCfg.minProfitRate}% 未満` });
    }
    if (profit.roi != null && profit.roi < profitCfg.minRoi) {
      skipBasis.push({ code: "roi-low", text: `投じたお金に対する利回り（ROI）${profit.roi}% が基準 ${profitCfg.minRoi}% 未満` });
    }
    if (profit.grossProfit < 0) {
      skipBasis.push({ code: "buy-over-breakeven", text: `仕入れ値が損益分岐（${yen(buyPrice + profit.grossProfit)}）を超えている` });
    }
  }

  out.reasons.push(...skipUnknown, ...skipBasis);
  if (out.reasons.length > 0) {
    out.verdict = "skip";
    return out;
  }
  // 4. 全費用が確定で基準合格 → 買う
  if (profit.class === PROFIT_CLASS.CONFIRMED && profit.passesMargin) {
    out.verdict = "buy";
    out.reasons.push({ code: "pass", text: "全費用が確定値で、利益額・利益率・ROIが基準以上" });
  } else {
    out.verdict = "skip";
    out.reasons.push({ code: "profit-not-confirmed", text: `利益が確定扱いにならない（${profit.class}）` });
  }
  return out;
}

function marketStatusText(m) {
  switch (m.status) {
    case "few": return `相場の件数不足（${m.count}件／必要${m.needed}件。外れ値除外${m.excluded}件・直近${m.windowDays}日の売れた実績${m.soldInWindow}件）`;
    case "no-sold": return `直近${m.windowDays}日に売れた実績が0件（同型番・同ランク）`;
    case "listed-only": return `出品中の値段しか無い（${m.listedCount}件）。売れた実績が無いので相場にしない`;
    case "unavailable": return "相場を取得できない: " + ({
      "ledger-missing": "台帳ファイルが無い", "ledger-unreadable": "台帳ファイルを読めない", "model-missing": "型番が未入力",
    }[m.reason] ?? m.reason);
    default: return "相場なし";
  }
}

// 既定は日本語の文だけ。{debug:true} のときだけ内部コードを付ける。
export function formatVerdictJa(r, { debug = false } = {}) {
  const head = { buy: "【買う】", skip: "【見送り】", "no-market": "【相場なし】" }[r.verdict] ?? "【不明】";
  const L = [];
  L.push(`${head} ${r.input.model ?? "型番不明"} ${r.input.name ?? ""} ランク${r.input.grade ?? "不明"} 仕入れ値${yen(r.input.buyPrice)}`.trim());
  const m = r.market;
  if (m.status === "ok") {
    L.push(`相場: 中央値${yen(m.median)}（${m.count}件・${m.periodFrom}〜${m.periodTo}・最安${yen(m.min)}／最高${yen(m.max)}・外れ値除外${m.excluded}件${m.excluded ? "［" + m.excludedPrices.map(yen).join("、") + "］" : ""}）`);
  } else {
    L.push("相場: " + marketStatusText(m));
  }
  if (r.grossProfit != null) {
    L.push(`利益: ${yen(r.grossProfit)}／利益率${r.profitRate}%／投じたお金に対する利回り（ROI）${r.roi == null ? "不明" : r.roi + "%"}／損益分岐の仕入れ上限${yen(r.maxBuyPrice)}`);
  } else {
    L.push("利益: 不明（確定できないので出さない）");
  }
  if (r.condition) {
    const c = r.condition;
    const parts = [`動作${c.working}`];
    if (c.shutter != null) parts.push(`シャッター${c.shutter}`);
    for (const [k, label] of [["fungus", "カビ"], ["haze", "曇り"], ["balsam", "バルサム切れ"]]) if (c[k] != null) parts.push(`${label}:${c[k]}`);
    parts.push(`付属品:${c.accessories}`, `ショット数:${c.shutterCount}`, `備考:${c.note}`);
    L.push("状態: " + parts.join("／"));
  }
  L.push("理由:");
  for (const x of r.reasons) L.push(`  - ${debug ? `[${x.code}] ` : ""}${x.text}`);
  L.push("※送料のサイズ条件（容積・厚さ）は未確認・入力者の責任。状態ランクは暫定。");
  return L.join("\n");
}
