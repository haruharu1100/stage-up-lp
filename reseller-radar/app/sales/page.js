"use client";
import { useEffect, useState } from "react";

const yen = (n) => (n == null ? "確定できない" : "¥" + Math.round(Number(n) || 0).toLocaleString("ja-JP"));

export default function SalesPage() {
  const [months, setMonths] = useState(null);
  const [msg, setMsg] = useState("");
  async function load() {
    const d = await (await fetch("/api/ledger")).json();
    setMonths(d.months || []);
  }
  useEffect(() => { load(); }, []);

  async function upload(kind, file) {
    if (!file) return;
    const csv = await file.text();
    const r = await (await fetch("/api/ledger", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind, csv }) })).json();
    setMsg(`${kind === "amazon" ? "Amazonレポート" : "仕入れ記録"}: 取り込み ${r.imported ?? 0}件${r.skipped ? `・重複スキップ ${r.skipped}件` : ""}${r.errors && r.errors.length ? `・エラー ${r.errors.join(" / ")}` : ""}`);
    load();
  }

  return (
    <div>
      <div className="page-head"><h1>販売実績（実現利益）</h1></div>
      <div className="card" style={{ fontSize: 13 }}>
        月100万円の判定は、<b>実際に売れた商品</b>について「Amazonの入金明細の合計 − 販売した個数ぶんの仕入原価（先入先出・送料/梱包込み）− 月額運用費」で行います。
        未販売の在庫・ポイントの見込み・候補画面の見込利益は含めません。仕入れ記録が無い販売がある月は「確定できない」と表示します。
      </div>
      <div className="card">
        <div className="field">
          <label>① 仕入れ記録CSV（見出し: purchased_on, asin, sku, jan, supplier, product_name, qty, unit_cost, shipping, other_cost, note）</label>
          <input type="file" accept=".csv,text/csv" onChange={(e) => upload("purchases", e.target.files[0])} />
        </div>
        <div className="field">
          <label>② Amazon セラーセントラル「日付範囲レポート」CSV（レポート → ペイメント → 日付範囲レポート → トランザクション）</label>
          <input type="file" accept=".csv,text/csv" onChange={(e) => upload("amazon", e.target.files[0])} />
        </div>
        {msg && <p style={{ fontSize: 13 }}>{msg}</p>}
      </div>
      <div className="card">
        <h2 style={{ marginTop: 0 }}>月別</h2>
        {months == null ? <p>読み込み中…</p> : months.length === 0 ? <p>まだ記録がありません（実現利益は検証できない状態です）。</p> : (
          <table className="kv">
            <thead><tr><th>月</th><th>販売個数</th><th>商品売上</th><th>Amazon明細合計</th><th>仕入原価</th><th>運用費</th><th>実現利益（税引前）</th><th>その月の仕入れ支出</th><th>注意</th></tr></thead>
            <tbody>
              {months.map((m) => (
                <tr key={m.month}>
                  <td>{m.month}</td><td>{m.units_sold}</td><td>{yen(m.product_sales)}</td><td>{yen(m.amazon_total)}</td><td>{yen(m.cogs)}</td><td>{yen(m.opex)}</td>
                  <td><b>{yen(m.realized_profit)}</b></td><td>{yen(m.purchases_cash)}</td><td style={{ fontSize: 12 }}>{m.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
