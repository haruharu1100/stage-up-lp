// =====================================================================
// 設定値の公開・変更ポリシー（許可リスト方式）。
// ---------------------------------------------------------------------
//   - 画面へ返してよいのは PUBLIC_SETTINGS に載っている項目だけ。
//   - 画面から変更してよいのは EDITABLE_SETTINGS に載っている項目だけ（型チェック付き）。
//   - 秘密情報（Keepaキー・SP-API・仕入れ先APIキー等）はDBにもVercelにも置かない。
//     Mac の ~/.config/reseller-radar/secrets.env だけに置き、画面には
//     ワーカーが報告する「設定済みか」(true/false) だけを出す。
// =====================================================================

// 数値の費用設定（円・%）。空文字は「未入力＝不明(UNKNOWN)」として扱う。
const yen = (min, max) => ({ type: "int", min, max, allowEmpty: true });
const pct = (min, max) => ({ type: "num", min, max, allowEmpty: true });

export const EDITABLE_SETTINGS = Object.freeze({
  include_fees: { type: "enum", values: ["0", "1"] },
  referral_rate: pct(0, 50), // 手数料が取れない場合の最後の予備値（%）
  fba_fee: yen(0, 20000), // 同上（円）
  self_ship_fee: yen(0, 20000),
  // ↓所有者が根拠を持って入力する見積（未入力なら不明→条件付き候補）
  inbound_ship_per_unit: yen(0, 20000), // 1個あたり納品送料
  packing_per_unit: yen(0, 20000), // 1個あたり梱包資材費
  allowance_rate: pct(0, 50), // 返品・保管・値下がり引当（販売価格に対する%）
  cost_estimate_note: { type: "text", max: 300 }, // 上の見積の根拠メモ
  monthly_opex: yen(0, 10000000), // 月額運用費（Keepa等）＝実現利益の計算で控除
});

export const PUBLIC_SETTINGS = Object.freeze([
  ...Object.keys(EDITABLE_SETTINGS),
  "plan",
  "feature_oneclick_search",
  "search_engine_mode",
  "feature_catalog_history",
  "feature_spapi_fees",
  "schema_version",
  "kpi_started_at",
]);

// 秘密扱いのキー（DBに存在しても絶対に返さない・書かせない）。
export const SECRET_KEYS = Object.freeze([
  "keepa_key",
  "sp_client_id",
  "sp_client_secret",
  "sp_refresh_token",
  "smtp_pass",
  "smtp_user",
  "rakuten_app_id",
  "rakuten_access_key",
  "yahoo_client_id",
  "admin_password_hash",
  "session_secret",
]);

export function pickPublicSettings(all = {}) {
  const out = {};
  for (const k of PUBLIC_SETTINGS) if (Object.prototype.hasOwnProperty.call(all, k)) out[k] = all[k];
  return out;
}

// 変更要求を検証する。{ ok, values, errors }
export function validateSettingsUpdate(body = {}) {
  const values = {};
  const errors = [];
  for (const [key, raw] of Object.entries(body || {})) {
    const rule = EDITABLE_SETTINGS[key];
    if (!rule) {
      errors.push(`${key}: 変更できない項目です`);
      continue;
    }
    const v = raw == null ? "" : String(raw).trim();
    if (rule.type === "enum") {
      if (!rule.values.includes(v)) errors.push(`${key}: 値が不正です`);
      else values[key] = v;
    } else if (rule.type === "text") {
      if (v.length > rule.max) errors.push(`${key}: 長すぎます`);
      else values[key] = v;
    } else {
      if (v === "" && rule.allowEmpty) {
        values[key] = "";
        continue;
      }
      const n = Number(v);
      const intOk = rule.type !== "int" || Number.isInteger(n);
      if (!Number.isFinite(n) || !intOk || n < rule.min || n > rule.max) errors.push(`${key}: ${rule.min}〜${rule.max} の数値で入力してください`);
      else values[key] = String(n);
    }
  }
  return { ok: errors.length === 0, values, errors };
}
