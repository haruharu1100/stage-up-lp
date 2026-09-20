"use client";

import { useEffect, useState } from "react";
import { PLANS, PLAN_LABELS, dealLimitLabel } from "@/lib/plans";

export default function SettingsPage() {
  const [s, setS] = useState(null);
  const [notice, setNotice] = useState(null);

  async function load() {
    const res = await fetch("/api/settings");
    setS(await res.json());
  }
  useEffect(() => {
    load();
  }, []);

  function set(k, v) {
    setS((prev) => ({ ...prev, [k]: v }));
  }

  async function save(e) {
    e.preventDefault();
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(s),
    });
    if (res.ok) {
      setNotice({ msg: "設定を保存しました。" });
      load();
    } else {
      setNotice({ err: true, msg: "保存に失敗しました。" });
    }
  }

  if (!s) return <div className="empty">読み込み中…</div>;

  return (
    <div>
      <div className="page-head">
        <h1>設定</h1>
      </div>

      {notice && (
        <div className={"notice" + (notice.err ? " err" : "")}>{notice.msg}</div>
      )}

      <form onSubmit={save}>
        <div className="card">
          <strong>ご利用プラン</strong>
          <div className="field" style={{ marginTop: 12 }}>
            <label>プラン</label>
            <div className="seg">
              {PLANS.map((p) => (
                <button
                  type="button"
                  key={p}
                  className={(s.plan || "free") === p ? "on" : ""}
                  onClick={() => set("plan", p)}
                >
                  {PLAN_LABELS[p]}
                </button>
              ))}
            </div>
          </div>
          <p style={{ color: "#6b7280", fontSize: 13, margin: "4px 0 0" }}>
            1回の巡回で表示される利益商品の上限：
            {dealLimitLabel(s.plan || "free")}
            （フリー=1件 / スタンダード=10件 / プロ=無制限）
          </p>
        </div>

        <div className="card">
          <strong>Amazon照合（Keepa）</strong>
          <div className="field" style={{ marginTop: 12 }}>
            <label>Keepa APIキー</label>
            <input
              type="password"
              value={s.keepa_key || ""}
              onChange={(e) => set("keepa_key", e.target.value)}
              placeholder="keepa.com で取得（有料）"
            />
          </div>
        </div>

        <div className="card">
          <strong>Amazon手数料の実額取得（SP-API・任意）</strong>
          <p style={{ color: "#6b7280", fontSize: 13, margin: "6px 0 10px" }}>
            Amazon公式の見積API（SP-API）に接続すると、いままで「推定（10%・450円）」だった
            販売手数料・FBA手数料が商品ごとの「実額」になり、利益額の精度が上がります。
            （満額の「確定（自動仕入れ可）」表示には、別途 仕入送料・納品送料の入力も必要です）
            未設定・OFFのときは従来どおり推定値で安全に動きます。
            <br />
            ※接続にはAmazonセラーセントラルでの開発者登録（LWA認証情報）が必要です。
          </p>
          <div className="field">
            <label>SP-API連携</label>
            <div className="seg">
              <button
                type="button"
                className={s.feature_spapi_fees === "1" ? "on" : ""}
                onClick={() => set("feature_spapi_fees", "1")}
              >
                有効（実額を使う）
              </button>
              <button
                type="button"
                className={s.feature_spapi_fees !== "1" ? "on" : ""}
                onClick={() => set("feature_spapi_fees", "0")}
              >
                無効（推定のまま）
              </button>
            </div>
          </div>
          <div className="grid2">
            <div className="field">
              <label>LWA クライアントID（sp_client_id）</label>
              <input
                type="text"
                value={s.sp_client_id || ""}
                onChange={(e) => set("sp_client_id", e.target.value)}
                placeholder="amzn1.application-oa2-client...."
              />
            </div>
            <div className="field">
              <label>LWA クライアントシークレット</label>
              <input
                type="password"
                value={s.sp_client_secret || ""}
                onChange={(e) => set("sp_client_secret", e.target.value)}
                placeholder="（保存後は伏字表示）"
              />
            </div>
            <div className="field">
              <label>リフレッシュトークン（refresh_token）</label>
              <input
                type="password"
                value={s.sp_refresh_token || ""}
                onChange={(e) => set("sp_refresh_token", e.target.value)}
                placeholder="Atzr|...."
              />
            </div>
            <div className="field">
              <label>マーケットプレイス</label>
              <input
                type="text"
                value={s.sp_marketplace || "JP"}
                onChange={(e) => set("sp_marketplace", e.target.value)}
                placeholder="JP"
              />
            </div>
          </div>
        </div>

        <div className="card">
          <strong>メール通知（SMTP）</strong>
          <div className="field" style={{ marginTop: 12 }}>
            <label>通知先メールアドレス</label>
            <input
              type="email"
              value={s.notify_email || ""}
              onChange={(e) => set("notify_email", e.target.value)}
            />
          </div>
          <div className="grid2">
            <div className="field">
              <label>SMTPホスト</label>
              <input
                type="text"
                value={s.smtp_host || ""}
                onChange={(e) => set("smtp_host", e.target.value)}
                placeholder="smtp.gmail.com"
              />
            </div>
            <div className="field">
              <label>SMTPポート</label>
              <input
                type="number"
                value={s.smtp_port || ""}
                onChange={(e) => set("smtp_port", e.target.value)}
              />
            </div>
            <div className="field">
              <label>SMTPユーザー</label>
              <input
                type="text"
                value={s.smtp_user || ""}
                onChange={(e) => set("smtp_user", e.target.value)}
              />
            </div>
            <div className="field">
              <label>SMTPパスワード</label>
              <input
                type="password"
                value={s.smtp_pass || ""}
                onChange={(e) => set("smtp_pass", e.target.value)}
              />
            </div>
          </div>
        </div>

        <div className="card">
          <strong>手数料・利益計算</strong>
          <div className="field" style={{ marginTop: 12 }}>
            <label>手数料の扱い</label>
            <div className="seg">
              <button
                type="button"
                className={s.include_fees === "1" ? "on" : ""}
                onClick={() => set("include_fees", "1")}
              >
                手数料を含める
              </button>
              <button
                type="button"
                className={s.include_fees === "0" ? "on" : ""}
                onClick={() => set("include_fees", "0")}
              >
                含めない
              </button>
            </div>
          </div>
          <div className="grid3">
            <div className="field">
              <label>販売手数料率（%）</label>
              <input
                type="number"
                value={s.referral_rate || ""}
                onChange={(e) => set("referral_rate", e.target.value)}
              />
            </div>
            <div className="field">
              <label>FBA配送代行料（円）</label>
              <input
                type="number"
                value={s.fba_fee || ""}
                onChange={(e) => set("fba_fee", e.target.value)}
              />
            </div>
            <div className="field">
              <label>自己発送送料（円）</label>
              <input
                type="number"
                value={s.self_ship_fee || ""}
                onChange={(e) => set("self_ship_fee", e.target.value)}
              />
            </div>
          </div>
        </div>

        <div className="card">
          <strong>自動巡回</strong>
          <div className="field" style={{ marginTop: 12, maxWidth: 200 }}>
            <label>巡回時刻（0〜23時）</label>
            <input
              type="number"
              min="0"
              max="23"
              value={s.cron_hour || ""}
              onChange={(e) => set("cron_hour", e.target.value)}
            />
          </div>
          <p style={{ color: "#6b7280", fontSize: 13 }}>
            この時刻に毎日1回、全タスクを自動巡回します（cronデーモン起動時）。
          </p>
        </div>

        <button className="btn" type="submit">
          設定を保存
        </button>
      </form>
    </div>
  );
}
