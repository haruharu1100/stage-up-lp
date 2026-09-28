"use client";

import { useEffect, useState } from "react";

function yen(n) {
  return n == null ? "—" : "¥" + (Number(n) || 0).toLocaleString("ja-JP");
}
function jst(s) {
  if (!s) return "—";
  const d = new Date(String(s).includes("T") ? s : String(s).replace(" ", "T") + "Z");
  return isNaN(d) ? s : d.toLocaleString("ja-JP", { hour12: false });
}

const SECTIONS = [
  {
    key: "VERIFIED_PROFIT",
    title: "再確認済み利益候補",
    lead:
      "商品一致（JAN／型番）・在庫あり・仕入れ価格（公式APIまたは構造化データ）・必要費用（確認済み or 根拠付き見積）がそろい、" +
      "利益1,500円以上／利益率10%以上／ROI15%以上／価格-10%・手数料+500円でも黒字を満たした商品です。",
    color: "#1a7f37",
    bg: "#e7f7ec",
    empty: "現在0件です。",
  },
  {
    key: "CONDITIONAL",
    title: "費用確認待ち（条件付き候補）",
    lead:
      "数字は条件を満たしますが、必要な費用（仕入送料・納品送料・梱包費・返品/保管引当）や在庫に未確認が残っています。" +
      "表示の利益は「未確認の費用を0円とした上限」です。設定画面で費用の見積を入れるか、仕入れ前にご自身で確認してください。",
    color: "#9a6700",
    bg: "#fff8e5",
    empty: "現在0件です。",
  },
  {
    key: "APPLY_CANDIDATE",
    title: "出品申請が必要（申請候補）",
    lead:
      "商品一致（JAN／型番）・現在の仕入れ価格と在庫を確認し、利益基準に届いた商品ですが、この出品アカウントでは出品申請（ブランドの許可）が必要です。" +
      "今は出品できないため、利益確定でも購入推奨でもありません。申請に必要な書類は商品の申請画面で確認できます。",
    color: "#6639ba",
    bg: "#f3effc",
    empty: "現在0件です。",
  },
  {
    key: "MANUAL_REVIEW",
    title: "要確認",
    lead:
      "商品一致・商品状態（箱破損/アウトレット/並行輸入/予約など）・バリエーション・値崩れのいずれかが未確認です。別商品や状態違いの恐れがあります。",
    color: "#b42318",
    bg: "#fdecec",
    empty: "現在0件です。",
  },
];

const COST_LABEL = {
  supplierShipping: "仕入送料",
  inboundShipping: "納品送料",
  packing: "梱包費",
  allowance: "返品・保管・値下がり引当",
  referralFee: "販売手数料",
  fbaFee: "FBA手数料",
};
const STATUS_LABEL = { KNOWN: "確認済み", ESTIMATED: "見積", UNKNOWN: "未確認", NOT_APPLICABLE: "対象外" };

function Detail({ id, onReverified }) {
  const [data, setData] = useState(null);
  const [rv, setRv] = useState(null);
  async function load() {
    const r = await fetch(`/api/findings?id=${id}`);
    setData(await r.json());
  }
  useEffect(() => {
    load();
  }, [id]);

  async function reverify() {
    setRv({ status: "queued", message: "再確認を依頼しました…" });
    const r = await fetch("/api/reverify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ findingId: id }) });
    const d = await r.json();
    if (!r.ok) return setRv({ status: "error", message: d.error || "失敗しました" });
    const runId = d.runId;
    for (let i = 0; i < 60; i++) {
      await new Promise((z) => setTimeout(z, 3000));
      const s = await (await fetch(`/api/search?id=${runId}`)).json();
      setRv(s.run);
      if (s.run && ["done", "error", "canceled"].includes(s.run.status)) break;
    }
    await load();
    onReverified && onReverified();
  }

  if (!data) return <div style={{ fontSize: 12, color: "#55617a" }}>読み込み中…</div>;
  if (data.error) return <div style={{ color: "#b42318" }}>{data.error}</div>;
  const f = data.finding;
  let costs = null;
  let be = null;
  let dims = null;
  try {
    costs = f.cost_status_json ? JSON.parse(f.cost_status_json) : null;
    be = f.breakeven_json ? JSON.parse(f.breakeven_json) : null;
    dims = f.package_dims_json ? JSON.parse(f.package_dims_json) : null;
  } catch {}
  return (
    <div className="detail-box" style={{ borderTop: "1px solid #e4e7ec", marginTop: 8, paddingTop: 8, fontSize: 13 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <button className="btn small" onClick={reverify} disabled={rv && (rv.status === "queued" || rv.status === "running")}>
          価格・在庫を再確認
        </button>
        {rv && <span style={{ fontSize: 12, color: "#55617a" }}>{rv.message || rv.status}</span>}
      </div>
      <table className="kv" style={{ marginTop: 8, borderCollapse: "collapse" }}>
        <tbody>
          <tr><th>仕入れ価格の出所</th><td>{f.price_source || "—"}（確認 {jst(f.supplier_observed_at)}）</td></tr>
          <tr><th>在庫</th><td>{f.in_stock == null ? "未確認" : f.in_stock ? "あり" : "なし"}</td></tr>
          <tr><th>Amazon価格</th><td>{yen(f.amazon_price)}（新品最安と30日平均の低い方・確認 {jst(f.amazon_observed_at || f.found_at)}）</td></tr>
          <tr><th>需要（市場全体）</th><td>
            Amazon表示の過去1か月の購入数: {f.market_monthly_sold != null ? `${f.market_monthly_sold}+` : "取得できず"}
            ／ 30日間のランキング変動回数: {f.rank_drops_30 ?? "—"}（※販売個数ではない・自社の販売数ではない）
          </td></tr>
          <tr><th>商品一致</th><td>{f.match_status || "—"}{f.attribute_conflicts ? `（注意: ${f.attribute_conflicts}）` : ""}</td></tr>
          <tr><th>状態の注意</th><td>{f.condition_flags || "なし"}</td></tr>
          <tr><th>出品できるか</th><td style={{ color: f.listing_status && f.listing_status !== "ALLOWED" ? "#b42318" : undefined }}>
            {{ ALLOWED: "今すぐ出品可能", APPROVAL_REQUIRED: "出品申請が必要", RESTRICTED: "出品不可", UNKNOWN: "確認不能" }[f.listing_status] || "確認不能"}
            {f.listing_reasons ? `（${f.listing_reasons}）` : ""}{f.listing_checked_at ? ` 確認 ${jst(f.listing_checked_at)}` : ""}
          </td></tr>
          <tr><th>購入可能数量</th><td>{f.purchasable_qty ?? "不明（取得元から取れない）"}</td></tr>
        </tbody>
      </table>
      {costs && (
        <>
          <div style={{ fontWeight: 600, marginTop: 8 }}>費用の内訳</div>
          <table className="kv" style={{ borderCollapse: "collapse" }}>
            <tbody>
              {Object.entries(costs).map(([k, v]) =>
                v ? (
                  <tr key={k}>
                    <th>{COST_LABEL[k] || k}</th>
                    <td style={{ color: v.status === "UNKNOWN" ? "#b42318" : undefined }}>
                      {STATUS_LABEL[v.status] || v.status}
                      {v.amount != null ? ` ${yen(v.amount)}` : ""}
                      {v.source ? `（${v.source}）` : ""}
                    </td>
                  </tr>
                ) : null
              )}
            </tbody>
          </table>
        </>
      )}
      {be && (
        <>
          <div style={{ fontWeight: 600, marginTop: 8 }}>未確認の費用の損益分岐</div>
          <div style={{ fontSize: 12, color: "#55617a" }}>
            未確認の費用（{be.unknownItems.map((k) => COST_LABEL[k] || k).join("・")}）は0円や一律の割合で埋めていません。
            その<b>合計</b>が次の金額までなら利益基準を満たします（実額が分かるまで「条件付き候補」のままです）。
          </div>
          <div style={{ fontSize: 15, margin: "4px 0" }}>
            {be.passesAtZero ? (
              <>合計 <b>{yen(be.maxUnknownTotal)}</b> まで（いちばん厳しい条件: {be.bindingRule}）</>
            ) : (
              <span style={{ color: "#b42318" }}>未確認の費用が0円でも基準に届きません（{be.bindingRule}）</span>
            )}
          </div>
          <table className="kv" style={{ borderCollapse: "collapse" }}>
            <tbody>
              {be.limits.map((l) => (
                <tr key={l.key}><th>{l.label}</th><td>{l.max >= 0 ? `${yen(l.max)} まで` : "満たせない"}</td></tr>
              ))}
              <tr><th>梱包サイズ・重量</th><td>
                {dims
                  ? `${dims.sumCm != null ? `3辺合計 約${dims.sumCm}cm（${dims.lengthMm}×${dims.widthMm}×${dims.heightMm}mm）` : "寸法不明"} / ${dims.weightG != null ? `${(dims.weightG / 1000).toFixed(2)}kg` : "重量不明"}（Amazon登録値）`
                  : "取得できず"}
              </td></tr>
            </tbody>
          </table>
          <div style={{ fontWeight: 600, marginTop: 6 }}>費用別の許容上限（今の仕入れ値で）</div>
          <table className="kv" style={{ borderCollapse: "collapse" }}>
            <tbody>
              {be.unknownItems.map((k) => (
                <tr key={k}><th>{COST_LABEL[k] || k}</th><td>{be.passesAtZero ? `${yen(be.maxUnknownTotal)} まで（他の未確認費用が0円の場合。複数あるときは合計でこの額まで）` : "余地なし"}</td></tr>
              ))}
            </tbody>
          </table>
          {data.maxBuy && data.maxBuy.value != null && (
            <div style={{ marginTop: 4 }}>検討できる仕入れ値の上限（未確認費用0円の場合）: <b>{yen(data.maxBuy.value)}</b>（Amazon {yen(data.maxBuy.salePrice)}・手数料込み・{jst(String(data.maxBuy.observedAt).replace(" ", "T") + "Z")} 時点）</div>
          )}
          <div style={{ fontSize: 12, color: "#55617a" }}>※未確認の費用は0円を実費として扱っていません（実額が入るまで条件付き）。ROIは安全側（未確認の費用をすべて仕入れに投じた現金に含める）で計算。</div>
        </>
      )}
      <div style={{ fontWeight: 600, marginTop: 8 }}>同じ商品の店舗オファー（{data.offers.length}件）</div>
      <ul style={{ margin: "4px 0", paddingLeft: 18 }}>
        {data.offers.map((o) => (
          <li key={o.id}>
            {o.supplier_name} {yen(o.buy_price)}（{o.display_category}{o.expired_at ? "・失効" : ""}）
            {o.source_url && <> <a href={o.source_url} target="_blank" rel="noreferrer">開く</a></>}
          </li>
        ))}
      </ul>
      {data.history.length > 0 && (
        <>
          <div style={{ fontWeight: 600, marginTop: 8 }}>状態の履歴</div>
          <ul style={{ margin: "4px 0", paddingLeft: 18, fontSize: 12 }}>
            {data.history.map((h, i) => (
              <li key={i}>{jst(h.decided_at)} {h.old_status || "—"} → {h.new_status}（{h.reason_code}）{h.reason_text}</li>
            ))}
          </ul>
        </>
      )}
      <div style={{ fontSize: 12, color: "#55617a", marginTop: 6 }}>判定理由: {f.gate_reasons || "—"}</div>
    </div>
  );
}

function Card({ it, sec, onChanged }) {
  const [open, setOpen] = useState(false);
  const plus = Number(it.profit) >= 0;
  return (
    <div className="deal-card">
      {it.image_url ? <img className="thumb" src={it.image_url} alt="" /> : <div className="thumb empty-thumb">画像なし</div>}
      <div className="deal-main">
        <div className="deal-top">
          <span className="badge" style={{ background: sec.bg, color: sec.color }}>{sec.title}</span>
          <span>{it.supplier_name || "仕入れ先不明"}</span>
          {it.offer_count > 1 && <span>／ 同じ商品の店舗 {it.offer_count}件</span>}
        </div>
        <div className="deal-name">{it.product_name}</div>
        {it.amazon_title && <div style={{ fontSize: 12, color: "#55617a", margin: "2px 0 6px" }}>Amazon商品名：{it.amazon_title}</div>}
        {it.display_category !== "VERIFIED_PROFIT" && it.gate_reasons && (
          <div style={{ fontSize: 12, color: sec.color, background: sec.bg, borderRadius: 8, padding: "6px 10px", margin: "4px 0 8px" }}>
            {it.gate_reasons}
          </div>
        )}
        <div className="deal-sub">
          <span className="mono">JAN: {it.jan || "-"}</span>
          <span className="mono">ASIN: {it.asin || "-"}</span>
          {it.roi != null && <span className="mono">ROI {it.roi}%</span>}
          <span className="mono">確認 {jst(it.supplier_observed_at)}</span>
        </div>
        <div className="deal-actions">
          {it.source_url && <a className="btn small" href={it.source_url} target="_blank" rel="noreferrer">仕入れ先を開く</a>}
          {it.product_url && <a className="btn secondary small" href={it.product_url} target="_blank" rel="noreferrer">Amazonで見る</a>}
          <button className="btn secondary small" onClick={() => setOpen((v) => !v)}>{open ? "詳細を閉じる" : "詳細"}</button>
        </div>
        {open && <Detail id={it.id} onReverified={onChanged} />}
      </div>
      <div className="deal-figures">
        <div className="deal-prices">
          <div className="pcol"><div className="plabel">仕入れ価格</div><div className="pval">{yen(it.buy_price)}</div></div>
          <div className="pcol"><div className="plabel">Amazon（保守価格）</div><div className="pval amazon">{yen(it.amazon_price)}</div></div>
        </div>
        <div className={"deal-profit" + (plus ? "" : " minus")}>
          {plus ? "+" : ""}{yen(it.profit)}
          {it.display_category === "CONDITIONAL" && <span style={{ fontSize: 12 }}>（上限）</span>}
        </div>
        <div className={"deal-rate" + (plus ? "" : " minus")}>利益率 {it.profit_rate}%</div>
        <div className="deal-fee">費用 {yen(it.fees)}{it.unknown_costs ? "（未確認あり）" : ""}</div>
      </div>
    </div>
  );
}

export default function ResultsPage() {
  const [rows, setRows] = useState(null);
  const [view, setView] = useState("active");
  async function load() {
    const r = await fetch(view === "expired" ? "/api/findings?view=expired" : "/api/findings");
    setRows(await r.json());
  }
  useEffect(() => {
    load();
  }, [view]);

  return (
    <div>
      <div className="page-head">
        <h1>巡回結果</h1>
        <div className="row-actions">
          <button className="btn secondary small" onClick={() => setView(view === "active" ? "expired" : "active")}>
            {view === "active" ? "失効した候補（理由つき）を見る" : "有効な候補に戻る"}
          </button>
        </div>
      </div>
      <div className="card" style={{ fontSize: 13, background: "#eef4ff" }}>
        表示の利益はすべて<b>見込み</b>です（実際に売れた利益ではありません）。「需要」はAmazon市場全体の数字で、あなたの販売数ではありません。
        ポイントは利益に含めていません。仕入れ直前に「詳細 → 価格・在庫を再確認」を押してください。
      </div>
      {rows == null && <p>読み込み中…</p>}
      {rows && rows.error && <p style={{ color: "#b42318" }}>{rows.error}</p>}
      {Array.isArray(rows) && view === "expired" && (
        <div className="card">
          <h2 style={{ marginTop: 0 }}>失効した候補（{rows.length}件）</h2>
          <table className="kv">
            <thead><tr><th>失効日時</th><th>商品</th><th>仕入れ</th><th>理由</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}><td>{jst(r.expired_at)}</td><td>{r.product_name}</td><td>{yen(r.buy_price)}</td><td style={{ fontSize: 12 }}>{r.status_reason_code}: {r.gate_reasons}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {Array.isArray(rows) && view === "active" &&
        SECTIONS.map((sec) => {
          const list = rows.filter((r) => r.display_category === sec.key);
          return (
            <section key={sec.key} style={{ marginBottom: 24 }}>
              <h2 style={{ color: sec.color }}>{sec.title}（{list.length}件）</h2>
              <p style={{ fontSize: 13, color: "#55617a" }}>{sec.lead}</p>
              {list.length === 0 ? <p className="empty">{sec.empty}</p> : list.map((it) => <Card key={it.id} it={it} sec={sec} onChanged={load} />)}
            </section>
          );
        })}
    </div>
  );
}
