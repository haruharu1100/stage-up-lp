"use client";

import { useEffect, useState } from "react";

// 設定画面（2026-09-25 改修）
//   ・秘密情報（Keepa/SP-API/楽天・Yahoo!のAPIキー）はここでは入力しない。
//     Mac の ~/.config/reseller-radar/secrets.env にだけ置き、画面には「設定済みか」だけを表示する。
//   ・費用の見積（納品送料・梱包費・引当率）は空欄＝未確認。未確認のままだと候補は「条件付き」になる。
const COST_FIELDS = [
  ["inbound_ship_per_unit", "1個あたりの納品送料（円）", "例: 1箱の送料 ÷ 1箱に入る個数"],
  ["packing_per_unit", "1個あたりの梱包資材費（円）", "段ボール・緩衝材・ラベル等"],
  ["allowance_rate", "返品・保管・値下がり引当（販売価格に対する%）", "例: 3"],
];

export default function SettingsPage() {
  const [data, setData] = useState(null);
  const [form, setForm] = useState({});
  const [notice, setNotice] = useState(null);

  async function load() {
    const res = await fetch("/api/settings");
    const d = await res.json();
    setData(d);
    setForm(d.settings || {});
  }
  useEffect(() => {
    load();
  }, []);

  const set = (k, v) => setForm((p) => ({ ...p, [k]: v }));

  async function save(e) {
    e.preventDefault();
    const keys = ["include_fees", "referral_rate", "fba_fee", "self_ship_fee", "inbound_ship_per_unit", "packing_per_unit", "allowance_rate", "cost_estimate_note", "monthly_opex"];
    const body = Object.fromEntries(keys.map((k) => [k, form[k] ?? ""]));
    const res = await fetch("/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const d = await res.json().catch(() => ({}));
    setNotice(res.ok ? { msg: "保存しました。次の判定から使われます。" } : { err: true, msg: d.error || "保存に失敗しました。" });
    if (res.ok) load();
  }

  if (!data) return <div className="empty">読み込み中…</div>;
  if (data.error) return <div className="notice err">{data.error}</div>;
  const sec = data.secrets || {};
  const yes = (b) => (b ? <span style={{ color: "#1a7f37" }}>設定済み</span> : <span style={{ color: "#b42318" }}>未設定</span>);

  return (
    <div>
      <div className="page-head"><h1>設定</h1></div>
      {notice && <div className={"notice" + (notice.err ? " err" : "")}>{notice.msg}</div>}

      <div className="card">
        <strong>外部サービスのキー（Macに保存・画面では入力しません）</strong>
        <table className="kv" style={{ marginTop: 8 }}>
          <tbody>
            <tr><th>Keepa</th><td>{yes(sec.keepa)}</td></tr>
            <tr><th>Amazon SP-API（手数料見積）</th><td>{yes(sec.spapi)}</td></tr>
            <tr><th>楽天 公式API</th><td>{yes(sec.rakutenApi)}（未設定の間、楽天からは取得しません。画面の自動取得は楽天の規約で禁止）</td></tr>
            <tr><th>Yahoo!ショッピング 公式API</th><td>{yes(sec.yahooApi)}（未設定の間、Yahoo!からは取得しません）</td></tr>
          </tbody>
        </table>
        <p style={{ fontSize: 12, color: "#6b7280" }}>
          設定・変更は Mac の <code>~/.config/reseller-radar/secrets.env</code> を編集します（手順書: docs/秘密情報の再発行と設定手順.md）。
          Macワーカー最終応答: {data.worker ? data.worker.heartbeatAt : "なし"}
        </p>
      </div>

      <form onSubmit={save}>
        <div className="card">
          <strong>費用の見積（空欄＝未確認）</strong>
          <p style={{ fontSize: 13, color: "#55617a" }}>
            ここが空欄のあいだは、その費用を0円とみなさず「未確認」として扱い、候補は<b>条件付き候補</b>になります。
            根拠のある金額（実際の請求書・見積など）を入れてください。
          </p>
          {COST_FIELDS.map(([k, label, hint]) => (
            <div className="field" key={k}>
              <label>{label}</label>
              <input type="number" min="0" value={form[k] ?? ""} placeholder={hint} onChange={(e) => set(k, e.target.value)} />
            </div>
          ))}
          <div className="field">
            <label>見積の根拠メモ（例: ヤマト 120サイズ 1箱1,450円・1箱20個）</label>
            <input type="text" value={form.cost_estimate_note ?? ""} onChange={(e) => set("cost_estimate_note", e.target.value)} />
          </div>
          <div className="field">
            <label>月額の運用費（円・実現利益の計算で控除）</label>
            <input type="number" min="0" value={form.monthly_opex ?? ""} onChange={(e) => set("monthly_opex", e.target.value)} />
          </div>
        </div>

        <div className="card">
          <strong>手数料の予備値（SP-API・Keepaから取れないときだけ使用）</strong>
          <div className="grid3">
            <div className="field"><label>販売手数料率（%）</label><input type="number" value={form.referral_rate ?? ""} onChange={(e) => set("referral_rate", e.target.value)} /></div>
            <div className="field"><label>FBA配送代行料（円）</label><input type="number" value={form.fba_fee ?? ""} onChange={(e) => set("fba_fee", e.target.value)} /></div>
            <div className="field"><label>自己発送送料（円）</label><input type="number" value={form.self_ship_fee ?? ""} onChange={(e) => set("self_ship_fee", e.target.value)} /></div>
          </div>
        </div>

        <button className="btn" type="submit">設定を保存</button>
      </form>
    </div>
  );
}
