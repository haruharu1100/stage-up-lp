import { test } from "node:test";
import assert from "node:assert/strict";
import os from "os";
import path from "path";
import fs from "fs";

// テスト専用の使い捨てローカルDBに隔離する（本番Turso・開発DBに触れない）。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "spapi-test-"));
process.env.DATA_DIR = TMP;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;
// 環境変数フォールバックが効かないよう明示的に消す。
delete process.env.SP_CLIENT_ID;
delete process.env.SP_CLIENT_SECRET;
delete process.env.SP_REFRESH_TOKEN;

const { setSetting } = await import("../lib/db.js");
const { parseFeesResponse, spapiConfig, isSpapiConfigured, _resetSpapiCaches } =
  await import("../lib/spapi-fees.mjs");
const { calculateProfit, PROFIT_CLASS } = await import("../lib/profit.mjs");

// ── parseFeesResponse（純粋関数） ─────────────────────────────
test("parseFeesResponse: Success応答から販売手数料とFBA手数料を実額で取り出す", () => {
  const resp = {
    payload: {
      FeesEstimateResult: {
        Status: "Success",
        FeesEstimate: {
          TotalFeesEstimate: { CurrencyCode: "JPY", Amount: 921 },
          FeeDetailList: [
            { FeeType: "ReferralFee", FinalFee: { CurrencyCode: "JPY", Amount: 500 } },
            { FeeType: "FBAFees", FinalFee: { CurrencyCode: "JPY", Amount: 421 } },
          ],
        },
      },
    },
  };
  const r = parseFeesResponse(resp);
  assert.equal(r.referralFee, 500);
  assert.equal(r.fbaFee, 421);
  assert.equal(r.total, 921);
  assert.equal(r.confirmed, true);
});

test("parseFeesResponse: payloadラッパー無し（直下）でも解釈できる", () => {
  const r = parseFeesResponse({
    FeesEstimateResult: {
      Status: "Success",
      FeesEstimate: {
        FeeDetailList: [
          { FeeType: "ReferralFee", FinalFee: { Amount: 480 } },
        ],
      },
    },
  });
  assert.equal(r.referralFee, 480);
  assert.equal(r.fbaFee, null); // FBAが無ければ0で握りつぶさずnull
  assert.equal(r.confirmed, true);
});

test("parseFeesResponse: Status!=Success は null（確定させない）", () => {
  assert.equal(
    parseFeesResponse({ FeesEstimateResult: { Status: "ClientError" } }),
    null
  );
});

test("parseFeesResponse: FeeDetailListが空/欠落は null", () => {
  assert.equal(
    parseFeesResponse({ FeesEstimateResult: { Status: "Success", FeesEstimate: { FeeDetailList: [] } } }),
    null
  );
  assert.equal(parseFeesResponse({}), null);
  assert.equal(parseFeesResponse(null), null);
});

test("parseFeesResponse: ReferralFeeが無ければ null（偽の確定を出さない）", () => {
  const r = parseFeesResponse({
    FeesEstimateResult: {
      Status: "Success",
      FeesEstimate: { FeeDetailList: [{ FeeType: "FBAFees", FinalFee: { Amount: 400 } }] },
    },
  });
  assert.equal(r, null);
});

test("parseFeesResponse: FulfillmentFees など複数のFBA系を合算する", () => {
  const r = parseFeesResponse({
    FeesEstimateResult: {
      Status: "Success",
      FeesEstimate: {
        FeeDetailList: [
          { FeeType: "ReferralFee", FinalFee: { Amount: 600 } },
          { FeeType: "FBAFees", FinalFee: { Amount: 300 } },
          { FeeType: "FulfillmentFees", FinalFee: { Amount: 120 } },
        ],
      },
    },
  });
  assert.equal(r.referralFee, 600);
  assert.equal(r.fbaFee, 420);
});

// ── spapiConfig（設定検出） ───────────────────────────────────
test("spapiConfig: フラグOFFなら null（＝連携せず推定にフォールバック）", async () => {
  _resetSpapiCaches();
  await setSetting("feature_spapi_fees", "0");
  await setSetting("sp_client_id", "id");
  await setSetting("sp_client_secret", "secret");
  await setSetting("sp_refresh_token", "token");
  assert.equal(await spapiConfig(), null);
  assert.equal(await isSpapiConfigured(), false);
});

test("spapiConfig: フラグONでも認証情報が欠ければ null", async () => {
  await setSetting("feature_spapi_fees", "1");
  await setSetting("sp_client_id", "id");
  await setSetting("sp_client_secret", "");
  await setSetting("sp_refresh_token", "token");
  assert.equal(await spapiConfig(), null);
});

test("spapiConfig: 秘密はDBに入っていても使わない（2026-09-25〜 環境変数のみ）", async () => {
  await setSetting("feature_spapi_fees", "1");
  await setSetting("sp_client_id", "id");
  await setSetting("sp_client_secret", "secret");
  await setSetting("sp_refresh_token", "token");
  delete process.env.SP_CLIENT_ID;
  delete process.env.SP_CLIENT_SECRET;
  delete process.env.SP_REFRESH_TOKEN;
  assert.equal(await spapiConfig(), null);
});

test("spapiConfig: フラグON＋環境変数に全情報ありで JP マーケットプレイスを返す", async () => {
  await setSetting("feature_spapi_fees", "1");
  process.env.SP_CLIENT_ID = "id";
  process.env.SP_CLIENT_SECRET = "secret";
  process.env.SP_REFRESH_TOKEN = "token";
  await setSetting("sp_marketplace", "JP");
  const cfg = await spapiConfig();
  delete process.env.SP_CLIENT_ID;
  delete process.env.SP_CLIENT_SECRET;
  delete process.env.SP_REFRESH_TOKEN;
  assert.ok(cfg);
  assert.equal(cfg.marketplaceId, "A1VC38T7YXB528");
  assert.equal(cfg.currency, "JPY");
  assert.ok(cfg.host.includes("sellingpartnerapi-fe"));
});

// ── 確定手数料が利益計算に効くこと（結合の意図確認） ─────────────
test("確定手数料を使うと手数料がKNOWNになり利益額が実額に一致する", () => {
  // 実額（販売手数料500 + FBA421）で計算 → feeStatus=KNOWN、手数料は推定に依存しない
  const p = calculateProfit({
    salePrice: 5000,
    buyPrice: 2000,
    referralFee: 500,
    referralConfirmed: true,
    shipMethod: "FBA",
    fbaFee: { value: 421, estimated: false },
    fbaConfirmed: true,
    supplierShipping: 0,
    inboundShipping: 0,
    otherCost: 0,
  });
  assert.equal(p.feeStatus, "KNOWN");
  assert.equal(p.class, PROFIT_CLASS.CONFIRMED); // 送料も確定なら CONFIRMED まで到達
  assert.equal(p.grossProfit, 5000 - 500 - 421 - 2000);
});

test("送料が未取得(UNKNOWN)の間は、実額手数料でも REVIEW 止まり（偽の確定を出さない）", () => {
  const p = calculateProfit({
    salePrice: 5000,
    buyPrice: 2000,
    referralFee: 500,
    referralConfirmed: true,
    shipMethod: "FBA",
    fbaFee: { value: 421, estimated: false },
    fbaConfirmed: true,
    supplierShipping: undefined, // UNKNOWN
    inboundShipping: undefined, // UNKNOWN
    otherCost: 0,
  });
  assert.equal(p.feeStatus, "KNOWN"); // 手数料自体は実額
  assert.equal(p.class, PROFIT_CLASS.REVIEW); // だが送料不明で確定はしない
});
