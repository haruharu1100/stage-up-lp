"use client";

import { useEffect, useState } from "react";
import { stopLabel } from "@/lib/stop-labels.mjs";

function yen(n) {
  return n == null ? "—" : "¥" + (Number(n) || 0).toLocaleString("ja-JP");
}
function jst(s) {
  if (!s) return "—";
  const d = new Date(String(s).includes("T") ? s : String(s).replace(" ", "T") + "Z");
  return isNaN(d) ? s : d.toLocaleString("ja-JP", { hour12: false });
}

const STOP_LABEL = {
  TIME_BUDGET: "時間の上限で区切り（未処理は次回へ）",
  KEEPA_QUOTA_LOW: "Keepa残量で区切り（次回続きから）",
  CANCELED: "取り消し",
  QUEUE_EMPTY: "未処理なし（すべて処理済み）",
  KEEPA_KEY_MISSING: "KeepaキーがMacに未設定",
};

function StatusPanel({ status }) {
  if (!status) return null;
  const w = status.worker || {};
  const c = w.configured || {};
  const waiting = (status.fetch24h || []).filter((r) => ["WAITING_CREDENTIALS", "TERMS_UNVERIFIED", "PROHIBITED"].includes(r.outcome)).reduce((a, r) => a + r.c, 0);
  const failed = (status.fetch24h || []).filter((r) => !["OK", "EMPTY_RESULT", "WAITING_CREDENTIALS", "TERMS_UNVERIFIED", "PROHIBITED"].includes(r.outcome)).reduce((a, r) => a + r.c, 0);
  return (
    <div className="card" style={{ fontSize: 13 }}>
      <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
        <div>
          <b>Macワーカー：</b>
          {w.online ? <span style={{ color: "#1a7f37" }}>オンライン</span> : <span style={{ color: "#b42318" }}>オフライン（検索は実行されません）</span>}
          <span style={{ color: "#98a2b3" }}>（最終応答 {jst(w.heartbeatAt)}）</span>
        </div>
        <div><b>未処理キュー：</b>{status.queue.pending}件</div>
        <div><b>直近24時間の取得：</b>失敗 {failed} ／ 認証・規約待ち {waiting}</div>
      </div>
      <div style={{ marginTop: 6 }}>
        <b>取得元：</b>
        楽天 {c.rakutenApi ? "公式API 設定済み" : <span style={{ color: "#b42318" }}>公式APIの認証待ち（画面の自動取得は規約で禁止）</span>} ／
        Yahoo! {c.yahooApi ? "公式API 設定済み" : <span style={{ color: "#b42318" }}>公式APIの認証待ち</span>} ／
        Keepa {c.keepa ? "設定済み" : <span style={{ color: "#b42318" }}>未設定</span>} ／
        SP-API {c.spapi ? "設定済み" : "未設定"}
      </div>
      <div style={{ marginTop: 4, color: "#98a2b3" }} className="mono">
        画面の版 {status.web.build.commit} ／ Macの版 {w.version || "—"} ／ DB版 {status.web.schemaInDb}（期待 {status.web.schemaExpected}）
      </div>
    </div>
  );
}

export default function HomePage() {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState(null);
  const [searchRun, setSearchRun] = useState(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    setLoading(true);
    const [n, s] = await Promise.all([fetch("/api/notifications"), fetch("/api/status")]);
    setItems(await n.json());
    setStatus(await s.json());
    setLoading(false);
  }

  async function poll() {
    try {
      const d = await (await fetch("/api/search")).json();
      setSearchRun(d.run || null);
      return d.run && (d.run.status === "queued" || d.run.status === "running");
    } catch {
      return false;
    }
  }

  async function startSearch() {
    setBusy(true);
    const res = await fetch("/api/search", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ source: "ui" }) });
    const d = await res.json().catch(() => ({}));
    setSearchRun(d.run || { status: "error", message: d.error });
    setBusy(false);
  }

  async function cancel() {
    if (!searchRun) return;
    const d = await (await fetch(`/api/search?id=${searchRun.runId}`, { method: "DELETE" })).json();
    setSearchRun(d.run);
  }

  async function logout() {
    await fetch("/api/auth/logout", { method: "POST" });
    window.location.href = "/login";
  }

  useEffect(() => {
    load();
    let alive = true;
    let timer;
    const tick = async () => {
      const running = await poll();
      if (running) load();
      if (alive) timer = setTimeout(tick, running ? 3000 : 10000);
    };
    tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, []);

  const running = searchRun && (searchRun.status === "queued" || searchRun.status === "running");
  const workerOnline = status && status.worker && status.worker.online;
  return (
    <div>
      <div className="page-head">
        <h1>仕入れセンサー</h1>
        <div className="row-actions">
          <button className="btn" onClick={startSearch} disabled={busy || running}>{running ? "検索中…" : "利益商品を検索"}</button>
          {running && <button className="btn secondary small" onClick={cancel}>取り消す</button>}
          <button className="btn ghost small" onClick={logout}>ログアウト</button>
        </div>
      </div>

      <StatusPanel status={status} />

      {searchRun && (
        <div className="card" style={{ borderLeft: `4px solid ${running ? "#1a56db" : searchRun.status === "done" ? "#1a7f37" : "#b42318"}` }}>
          <strong>
            {searchRun.kind === "reverify" ? "再確認" : "検索"} #{searchRun.runId}：
            {searchRun.status === "queued"
              ? workerOnline ? "受付済み（Macが取りかかるのを待っています）" : "受付済み（Macがオフラインのため待機中）"
              : searchRun.status === "running" ? "実行中" : searchRun.status === "done" ? "完了" : searchRun.status === "canceled" ? "取り消し" : "エラー"}
          </strong>
          <div style={{ fontSize: 13, color: "#55617a", margin: "4px 0" }}>{searchRun.message || ""}</div>
          <div style={{ fontSize: 12, color: "#98a2b3" }} className="mono">
            開始 {jst(searchRun.startedAt)} ／ 最初の結果 {jst(searchRun.firstResultAt)} ／ 終了 {jst(searchRun.finishedAt)}
            {searchRun.stopReason ? ` ／ 区切り理由: ${stopLabel(STOP_LABEL, searchRun.stopReason)}` : ""}
            {searchRun.queueRemaining != null ? ` ／ 未処理 ${searchRun.queueRemaining}件` : ""}
          </div>
        </div>
      )}

      <h2>再確認済み利益候補の通知</h2>
      <p style={{ fontSize: 13, color: "#55617a" }}>
        一致・在庫・仕入れ価格・費用がそろった候補だけを通知します。条件付き・要確認は <a href="/results">巡回結果</a> へ。
        旧判定の通知は再判定で失効させました（<a href="/api/notifications?invalid=1" target="_blank" rel="noreferrer">失効理由の一覧</a>）。
      </p>
      {loading ? (
        <div className="empty">読み込み中…</div>
      ) : !Array.isArray(items) || items.length === 0 ? (
        <div className="card empty">現在、再確認済み利益候補の通知はありません。</div>
      ) : (
        items.map((it) => (
          <div className="card notif" key={it.id}>
            {it.image_url ? <img className="thumb" src={it.image_url} alt="" /> : <div className="thumb" />}
            <div className="body">
              <div className="meta">
                <span className="badge">再確認済み利益候補</span>
                <span>{it.supplier_name}</span>
                <span>{jst(it.found_at)}</span>
              </div>
              <div className="pname">{it.product_name}</div>
              <div className="subinfo">
                <span className="mono">ASIN: {it.asin || "-"}</span>
                {it.source_url && <a href={it.source_url} target="_blank" rel="noreferrer">仕入れ先</a>}
                {it.product_url && <a href={it.product_url} target="_blank" rel="noreferrer">Amazon</a>}
                <a href="/results">詳細・再確認</a>
              </div>
            </div>
            <div className="figures">
              <div className="amazon-price mono">{yen(it.amazon_price)}</div>
              <div className="profit mono">+{yen(it.profit)}（{it.profit_rate}%・見込み）</div>
              <div className="small-figures mono">仕入 {yen(it.buy_price)} / 費用 {yen(it.fees)}</div>
            </div>
          </div>
        ))
      )}
    </div>
  );
}
