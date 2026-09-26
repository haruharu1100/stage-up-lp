// 2026-09-26: Amazonアカウントに「実績」（販売・手数料・返品・納品）があるかを読み取り専用で確認する。
//   書き込み系のAPIは呼ばない。出力は件数と合計だけ（注文番号・住所など個人情報は出さない）。
const HOST = "https://sellingpartnerapi-fe.amazon.com";
const MP = "A1VC38T7YXB528";
const need = ["SP_CLIENT_ID", "SP_CLIENT_SECRET", "SP_REFRESH_TOKEN"];
for (const k of need) if (!(process.env[k] || "").trim()) { console.log(`未設定: ${k}`); process.exit(0); }
const tr = await fetch("https://api.amazon.com/auth/o2/token", {
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: process.env.SP_REFRESH_TOKEN.trim(), client_id: process.env.SP_CLIENT_ID.trim(), client_secret: process.env.SP_CLIENT_SECRET.trim() }),
});
if (!tr.ok) { console.log(`認証失敗 HTTP ${tr.status}`); process.exit(0); }
const token = (await tr.json()).access_token;
const g = async (path) => {
  const r = await fetch(HOST + path, { headers: { "x-amz-access-token": token } });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, j };
};
const p = await g("/sellers/v1/marketplaceParticipations");
console.log(`出品者の参加マーケット: HTTP ${p.status}`, p.status === 200 ? (p.j.payload || []).map((x) => `${x.marketplace?.id}:${x.participation?.isParticipating ? "参加" : "不参加"}`).join(",") : JSON.stringify(p.j?.errors?.[0]?.code || ""));

// 財務イベント（直近180日）: 種類ごとの件数だけ
const after = new Date(Date.now() - 180 * 86400 * 1000).toISOString();
let next = null, pages = 0;
const counts = {};
let feeSum = { inboundTransport: 0, fbaFees: 0, refunds: 0, sales: 0 };
do {
  const q = next ? `NextToken=${encodeURIComponent(next)}` : `PostedAfter=${encodeURIComponent(after)}&MaxResultsPerPage=100`;
  const r = await g(`/finances/v0/financialEvents?${q}`);
  if (r.status !== 200) { console.log(`財務イベント: HTTP ${r.status} ${JSON.stringify(r.j?.errors?.[0]?.code || "")}`); break; }
  const ev = r.j.payload?.FinancialEvents || {};
  for (const [k, arr] of Object.entries(ev)) if (Array.isArray(arr) && arr.length) counts[k] = (counts[k] || 0) + arr.length;
  for (const s of ev.ServiceFeeEventList || []) for (const f of s.FeeList || []) if (/Inbound|Transport|Placement/i.test(f.FeeType || "")) feeSum.inboundTransport += Number(f.FeeAmount?.CurrencyAmount || 0);
  for (const s of ev.ShipmentEventList || []) for (const it of s.ShipmentItemList || []) {
    for (const c of it.ItemChargeList || []) if (c.ChargeType === "Principal") feeSum.sales += Number(c.ChargeAmount?.CurrencyAmount || 0);
    for (const f of it.ItemFeeList || []) if (/FBA/i.test(f.FeeType || "")) feeSum.fbaFees += Number(f.FeeAmount?.CurrencyAmount || 0);
  }
  for (const s of ev.RefundEventList || []) for (const it of s.ShipmentItemAdjustmentList || []) for (const c of it.ItemChargeAdjustmentList || []) if (c.ChargeType === "Principal") feeSum.refunds += Number(c.ChargeAmount?.CurrencyAmount || 0);
  next = r.j.payload?.NextToken || null;
  pages++;
  if (next) await new Promise((r) => setTimeout(r, 2100)); // 0.5回/秒
} while (next && pages < 20);
console.log(`財務イベント（直近180日・${pages}ページ）種類別件数:`, JSON.stringify(counts));
console.log(`合計（円）: 売上 ${Math.round(feeSum.sales)} / FBA手数料 ${Math.round(feeSum.fbaFees)} / 納品関連費 ${Math.round(feeSum.inboundTransport)} / 返金 ${Math.round(feeSum.refunds)}`);

// FBA納品（読み取り）: 状態で問い合わせる（期間指定は最大期間の制約で400になるため）
const st = "WORKING,READY_TO_SHIP,SHIPPED,RECEIVING,CANCELLED,DELETED,CLOSED,ERROR,IN_TRANSIT,DELIVERED,CHECKED_IN";
const sh = await g(`/fba/inbound/v0/shipments?MarketplaceId=${MP}&QueryType=SHIPMENT&ShipmentStatusList=${st}`);
console.log(`FBA納品（全期間・状態指定）: HTTP ${sh.status}`, sh.status === 200 ? `${(sh.j.payload?.ShipmentData || []).length}件 ${JSON.stringify((sh.j.payload?.ShipmentData || []).map((x) => x.ShipmentStatus))}` : JSON.stringify(sh.j?.errors?.[0] || ""));
process.exit(0);
