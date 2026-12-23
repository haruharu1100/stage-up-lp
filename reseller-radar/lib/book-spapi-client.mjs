// =====================================================================
// 本の仕入れ判定：SP-APIとの通信だけを担当する（判定はしない）
// ---------------------------------------------------------------------
//  ・ISBN引き当て: GET /catalog/2022-04-01/items?identifiers=<ISBN>&identifiersType=EAN&includedData=summaries,salesRanks
//    ★既存の spLookupByJan は使わない。buildProduct が新品価格もBuy Box価格も無いと null を返すため、
//      絶版本で「ASINが無い」と「新品価格が無い」を区別できなくなる。ここではカタログの結果だけで区別する。
//  ・価格: GET /products/pricing/v0/items/{Asin}/offers を ItemCondition=Used と New の2回。
//    ★未確認: Used の呼び出しで新品のBuy Boxも取れるかは分かっていない。確認できるまで2回呼ぶ（--save-raw で実応答を残せる）。
//  ・間隔制御 2200ms（価格）・600ms（カタログ）、429 は 5・10・20秒で再試行（既存の amazon-spapi.mjs と同じ値）。
//    時計と fetch は差し替え可能。
//  ・鍵は環境変数のみ。無ければ SPAPI_NOT_CONFIGURED。鍵の値をログ・エラー文に出さない。
//  ・getAccessToken / REGION_ENDPOINT は lib/spapi-fees.mjs から読む（そのファイルの db.js の接続は遅延生成。import だけでは触れない）。
//  ・getConfirmedFees / recordRankHistory はここでは読まない（呼び出し側が動的 import する）。
// =====================================================================
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAccessToken, REGION_ENDPOINT } from "./spapi-fees.mjs";

export const MIN_GAP_MS = Object.freeze({ catalog: 600, price: 2200 });
export const RETRY_WAITS_MS = Object.freeze([5000, 10000, 20000]);

export function readSpapiEnv(env = process.env) {
  const clientId = (env.SP_CLIENT_ID || "").trim();
  const clientSecret = (env.SP_CLIENT_SECRET || "").trim();
  const refreshToken = (env.SP_REFRESH_TOKEN || "").trim();
  if (!clientId || !clientSecret || !refreshToken) return null;
  const region = String(env.SP_MARKETPLACE || "JP").trim().toUpperCase();
  const ep = REGION_ENDPOINT[region] || REGION_ENDPOINT.JP;
  return { clientId, clientSecret, refreshToken, ...ep };
}

export function isConfigured(env = process.env) {
  return readSpapiEnv(env) != null;
}

function mkErr(code, msg) { const e = new Error(msg); e.code = code; return e; }

export function createBookSpapiClient({ env = process.env, fetchImpl, clock, getToken = getAccessToken, saveRawDir = null } = {}) {
  const clk = clock || { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
  const next = { catalog: 0, price: 0 };
  const doFetch = (...a) => (fetchImpl || globalThis.fetch)(...a);

  const redact = (msg, cfg) => {
    let m = String(msg == null ? "" : msg);
    for (const v of [cfg && cfg.clientSecret, cfg && cfg.refreshToken, cfg && cfg.clientId]) if (v) m = m.split(v).join("***");
    return m;
  };

  async function throttle(kind) {
    const now = clk.now();
    const start = Math.max(now, next[kind]);
    next[kind] = start + MIN_GAP_MS[kind];
    if (start > now) await clk.sleep(start - now);
  }

  // GET。429 は 5→10→20秒で最大3回再試行。404 は null。それ以外の失敗は例外（鍵は伏せる）。
  async function spGet(kind, cfg, path) {
    for (let attempt = 0; ; attempt++) {
      await throttle(kind);
      let res;
      try {
        const token = await getToken(cfg);
        res = await doFetch(`${cfg.host}${path}`, { headers: { "x-amz-access-token": token } });
      } catch (e) {
        throw mkErr(e && e.code ? e.code : "SPAPI_REQUEST_FAILED", redact(e && e.message ? e.message : e, cfg));
      }
      if (res.status === 429) {
        if (attempt >= RETRY_WAITS_MS.length) throw mkErr("SPAPI_RATE_LIMITED", "SP-API が混雑しています（HTTP 429・3回待っても回復せず）。");
        await clk.sleep(RETRY_WAITS_MS[attempt]);
        continue;
      }
      if (res.status === 404) return null;
      if (!res.ok) throw mkErr("SPAPI_HTTP_ERROR", `SP-API エラー（HTTP ${res.status}）`);
      try {
        return await res.json();
      } catch {
        throw mkErr("SPAPI_BAD_RESPONSE", "SP-API の応答を読めませんでした");
      }
    }
  }

  function saveRaw(name, json) {
    if (!saveRawDir) return null;
    mkdirSync(saveRawDir, { recursive: true });
    const file = join(saveRawDir, `${name}-${clk.now()}.json`);
    writeFileSync(file, JSON.stringify(json, null, 2));
    return file;
  }

  function config() {
    const cfg = readSpapiEnv(env);
    if (!cfg) throw mkErr("SPAPI_NOT_CONFIGURED", "SP-API の設定（SP_CLIENT_ID / SP_CLIENT_SECRET / SP_REFRESH_TOKEN）が足りません（SPAPI_NOT_CONFIGURED）。");
    return cfg;
  }

  // salesRanks の classificationRanks / displayGroupRanks に、正の順位が1つでもあるか
  function hasPositiveRank(it) {
    const rks = Array.isArray(it && it.salesRanks) ? it.salesRanks : [];
    return rks.some((rk) => rk && [rk.classificationRanks, rk.displayGroupRanks].some((arr) => Array.isArray(arr) && arr.some((o) => o && typeof o.rank === "number" && o.rank > 0)));
  }

  // ISBN-13 → { status:"found"|"not_found"|"ambiguous", asin, candidates[], salesRank, rankCategory }
  async function lookupAsinByIsbn(isbn) {
    const cfg = config();
    const q = `identifiers=${encodeURIComponent(isbn)}&identifiersType=EAN&marketplaceIds=${cfg.marketplaceId}&includedData=summaries,salesRanks`;
    const j = await spGet("catalog", cfg, `/catalog/2022-04-01/items?${q}`);
    saveRaw(`catalog-${isbn}`, j);
    const items = j && Array.isArray(j.items) ? j.items.filter((x) => x && typeof x.asin === "string" && x.asin) : [];
    if (!items.length) return { status: "not_found", asin: null, candidates: [] };
    const candidates = items.map((x) => x.asin);
    let pool = items;
    if (items.length > 1) {
      // 本のランキングを持つ候補だけに絞る（中身の無いゴミ登録を機械的に除く）。ちょうど1件のときだけ採用し、推測では選ばない
      pool = items.filter(hasPositiveRank);
      if (pool.length !== 1) return { status: "ambiguous", asin: null, candidates };
    }
    const it = pool[0];
    // 注意: salesRank は salesRanks[0] の最初の順位だけを見る。上の絞り込み（hasPositiveRank）は salesRanks 全体を走査するので範囲が違う
    // （順位が salesRanks[1] 側にしか無い候補は found になっても salesRank: null になる）
    const rk = Array.isArray(it.salesRanks) ? it.salesRanks[0] : null;
    const obj = rk ? (Array.isArray(rk.displayGroupRanks) && rk.displayGroupRanks[0]) || (Array.isArray(rk.classificationRanks) && rk.classificationRanks[0]) || null : null;
    const rank = obj && typeof obj.rank === "number" && obj.rank > 0 ? obj.rank : null;
    const sm = Array.isArray(it.summaries) ? it.summaries[0] : null;
    return { status: "found", asin: it.asin, candidates, salesRank: rank, rankCategory: obj ? String(obj.title || obj.websiteDisplayGroup || "") || null : null, title: sm && sm.itemName ? sm.itemName : null };
  }

  // ItemCondition は "Used" か "New"。404 は null。
  async function getItemOffers(asin, itemCondition) {
    const cfg = config();
    const path = `/products/pricing/v0/items/${encodeURIComponent(asin)}/offers?MarketplaceId=${cfg.marketplaceId}&ItemCondition=${encodeURIComponent(itemCondition)}`;
    const j = await spGet("price", cfg, path);
    saveRaw(`offers-${itemCondition}-${asin}`, j);
    return j;
  }

  return { isConfigured: () => isConfigured(env), lookupAsinByIsbn, getItemOffers };
}
