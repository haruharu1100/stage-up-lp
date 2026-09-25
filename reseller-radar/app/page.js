"use client";

import { useEffect, useState } from "react";

function yen(n) {
  return "¥" + (Number(n) || 0).toLocaleString("ja-JP");
}

export default function NotificationsPage() {
  const [items, setItems] = useState([]);
  const [showHidden, setShowHidden] = useState(false);
  const [loading, setLoading] = useState(true);
  const [crawling, setCrawling] = useState(false);
  const [summary, setSummary] = useState(null);
  // 1ボタン検索（常駐ワーカー経路）の状態。ブラウザを閉じても継続するので、
  // ページを開くたびに実行中の依頼があれば自動で追従表示する。
  const [searchRun, setSearchRun] = useState(null);
  const [searching, setSearching] = useState(false);

  async function load(hidden) {
    setLoading(true);
    const res = await fetch(`/api/notifications?hidden=${hidden ? 1 : 0}`);
    setItems(await res.json());
    setLoading(false);
  }

  // 実行中の検索依頼を確認し、あれば進捗を追う（＝検索中に候補が順次表示される）。
  async function pollSearch() {
    try {
      const res = await fetch("/api/search");
      const data = await res.json();
      setSearchRun(data.run || null);
      if (data.run && (data.run.status === "queued" || data.run.status === "running")) {
        setSearching(true);
        load(showHidden); // 進捗のたびに最新の利益候補を取り込む
        return true; // まだ動いている
      }
      setSearching(false);
      if (data.run && data.run.status === "done") load(showHidden);
      return false;
    } catch (_) {
      setSearching(false);
      return false;
    }
  }

  // 「利益商品を検索」を1回押す＝依頼を投入して即返る。実処理はMac常駐ワーカー。
  async function startSearch() {
    setSearching(true);
    setSummary(null);
    try {
      const res = await fetch("/api/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "ui" }),
      });
      if (res.status === 409) {
        // 機能フラグOFF＝旧経路へフォールバック（従来の全タスク巡回）。
        setSearching(false);
        return crawlAll();
      }
      const data = await res.json();
      setSearchRun(data.run || null);
    } catch (e) {
      setSearchRun({ status: "error", message: String(e) });
      setSearching(false);
    }
  }

  useEffect(() => {
    load(showHidden);
  }, [showHidden]);

  // 検索の進捗ポーリング（3秒おき）。実行中でなければ静かに止まる。
  useEffect(() => {
    let timer = null;
    let alive = true;
    const tick = async () => {
      const running = await pollSearch();
      if (alive) timer = setTimeout(tick, running ? 3000 : 8000);
    };
    tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showHidden]);

  async function hide(id) {
    await fetch("/api/notifications", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, hidden: showHidden ? 0 : 1 }),
    });
    load(showHidden);
  }

  async function crawlAll() {
    setCrawling(true);
    setSummary(null);
    try {
      const res = await fetch("/api/crawl", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      setSummary(data);
      load(showHidden);
    } catch (e) {
      setSummary({ error: String(e) });
    }
    setCrawling(false);
  }

  return (
    <div>
      <div className="page-head">
        <h1>通知</h1>
        <div className="row-actions">
          <button
            className="btn secondary small"
            onClick={() => setShowHidden((v) => !v)}
          >
            {showHidden ? "通常表示に戻す" : "非表示分を見る"}
          </button>
          <button className="btn" onClick={startSearch} disabled={searching}>
            {searching ? "検索中…" : "利益商品を検索"}
          </button>
          <button className="btn secondary small" onClick={crawlAll} disabled={crawling}>
            {crawling ? "巡回中…" : "今すぐ全タスクを巡回（旧）"}
          </button>
        </div>
      </div>

      {searchRun && (searchRun.status === "queued" || searchRun.status === "running") && (
        <div className="card" style={{ borderLeft: "4px solid #1a56db" }}>
          <strong>検索中…</strong>
          <div style={{ fontSize: 13, color: "#55617a", margin: "4px 0" }}>
            {searchRun.message || "Mac常駐ワーカーが検索を進めています。ブラウザを閉じても継続します。"}
          </div>
          {searchRun.percent != null && (
            <div
              style={{
                height: 8,
                borderRadius: 6,
                background: "#e8eefb",
                overflow: "hidden",
                margin: "6px 0",
              }}
            >
              <div
                style={{
                  width: `${searchRun.percent}%`,
                  height: "100%",
                  background: "#1a56db",
                  transition: "width .4s",
                }}
              />
            </div>
          )}
          <div style={{ fontSize: 12, color: "#98a2b3" }} className="mono">
            巡回 {searchRun.doneTasks || 0}/{searchRun.totalTasks || 0} ・ 照合 {searchRun.matched || 0} ・ 通知 {searchRun.notified || 0}
          </div>
        </div>
      )}

      {searchRun && searchRun.status === "done" && (
        <div className="card" style={{ borderLeft: "4px solid #1a7f37" }}>
          <strong>検索完了</strong>
          <div style={{ fontSize: 13, color: "#55617a", marginTop: 4 }}>
            {searchRun.message || "検索が完了しました。"}
          </div>
        </div>
      )}

      {summary && (
        <div className="card">
          <strong>巡回結果</strong>
          <pre className="json">{JSON.stringify(summary, null, 2)}</pre>
        </div>
      )}

      {loading ? (
        <div className="empty">読み込み中…</div>
      ) : items.length === 0 ? (
        <div className="card empty">
          <p>
            {showHidden
              ? "非表示にした通知はありません。"
              : "まだ利益商品の通知はありません。"}
          </p>
          {!showHidden && (
            <p>
              <a href="/tasks">巡回タスクを登録</a>して「今すぐ巡回」を押すと、
              利益条件を満たす商品がここに表示されます。
            </p>
          )}
        </div>
      ) : (
        items.map((it) => (
          <div className="card notif" key={it.id}>
            {it.image_url || it.asin ? (
              <img
                className="thumb"
                src={
                  it.image_url ||
                  `https://images-na.ssl-images-amazon.com/images/P/${it.asin}.09._SCLZZZZZZZ_.jpg`
                }
                alt=""
                onError={(e) => {
                  const img = e.currentTarget;
                  if (it.asin && !img.dataset.fallback) {
                    img.dataset.fallback = "1";
                    img.src = `https://images-na.ssl-images-amazon.com/images/P/${it.asin}.09._SCLZZZZZZZ_.jpg`;
                  }
                }}
              />
            ) : (
              <div className="thumb" />
            )}
            <div className="body">
              <div className="meta">
                <span className="badge">利益条件 達成</span>
                {it.match_type === "jan" && (
                  <span className="badge" style={{ background: "#e7f7ec", color: "#1a7f37" }}>
                    JAN一致・確実
                  </span>
                )}
                {it.match_type === "model" && (
                  <span className="badge" style={{ background: "#e8f0fe", color: "#1a56db" }}>
                    型番一致・ほぼ確実
                  </span>
                )}
                {(it.match_type === "name" || !it.match_type) && (
                  <span className="badge" style={{ background: "#fdecec", color: "#b42318" }}>
                    名前のみ一致・要確認
                  </span>
                )}
                {it.condition && (
                  <span className={"badge" + (it.condition === "中古" ? " gray" : "")}>
                    {it.condition === "中古" ? "中古（中古価格で比較）" : "新品"}
                  </span>
                )}
                <span>{it.supplier_name || "仕入れ先不明"}</span>
                <span>{it.found_at}</span>
              </div>
              <div className="pname">{it.product_name}</div>
              {(it.match_type === "name" || !it.match_type) && (
                <div
                  style={{
                    fontSize: 12,
                    color: "#b42318",
                    background: "#fdecec",
                    border: "1px solid #f5c2c0",
                    borderRadius: 8,
                    padding: "6px 10px",
                    margin: "4px 0 6px",
                    lineHeight: 1.5,
                  }}
                >
                  ⚠ 商品名だけで一致した候補です。別商品（有線／無線・容量・型番違い）の恐れがあるため、
                  <b>仕入れ前に必ずJAN（{it.jan || "商品コード"}）の一致を確認</b>してください。
                </div>
              )}
              {it.amazon_title && (
                <div
                  style={{
                    fontSize: 12,
                    color: "#55617a",
                    margin: "2px 0 4px",
                    lineHeight: 1.4,
                  }}
                >
                  <span style={{ color: "#98a2b3" }}>Amazon商品名：</span>
                  {it.amazon_title}
                </div>
              )}
              <div className="subinfo">
                <span className="mono">JAN: {it.jan || "-"}</span>
                <span className="mono">ASIN: {it.asin || "-"}</span>
                {it.source_url && (
                  <a href={it.source_url} target="_blank" rel="noreferrer">
                    仕入れ元
                  </a>
                )}
                {it.product_url && (
                  <a href={it.product_url} target="_blank" rel="noreferrer">
                    Amazon
                  </a>
                )}
              </div>
            </div>
            <div className="figures">
              {it.condition && (
                <div className="small-figures mono" style={{ marginBottom: 2 }}>
                  Amazon{it.condition}価格
                </div>
              )}
              <div className="amazon-price mono">{yen(it.amazon_price)}</div>
              <div className="profit mono">
                +{yen(it.profit)}（{it.profit_rate}%）
              </div>
              <div className="small-figures mono">
                仕入 {yen(it.buy_price)} / 手数料 {yen(it.fees)}
                <br />
                販売動向(30日) {it.monthly_sales}
              </div>
              <button
                className="btn ghost small"
                style={{ marginTop: 8 }}
                onClick={() => hide(it.id)}
              >
                {showHidden ? "再表示" : "非表示"}
              </button>
            </div>
          </div>
        ))
      )}
    </div>
  );
}
