// 2026-09-26: 過去のFBA納品（読み取り専用）から「1個あたりの納品送料」の実績を出す。
//   Amazonパートナーキャリア（Amazon経由で運送を手配）の納品は運賃がAmazonに記録されている。
//   自分で運送会社を手配した納品は運賃がAmazonに無い（＝不明。0円にしない）。
//   出力: 納品ごとの 作成日・個数・箱数・運賃（分かるものだけ）と、1個あたり運賃の実績。個人情報は出さない。
import fs from "node:fs";
const HOST = "https://sellingpartnerapi-fe.amazon.com";
const MP = "A1VC38T7YXB528";
const tr = await fetch("https://api.amazon.com/auth/o2/token", {
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: process.env.SP_REFRESH_TOKEN.trim(), client_id: process.env.SP_CLIENT_ID.trim(), client_secret: process.env.SP_CLIENT_SECRET.trim() }),
});
const token = (await tr.json()).access_token;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const g = async (path) => {
  for (let i = 0; i < 5; i++) {
    const r = await fetch(HOST + path, { headers: { "x-amz-access-token": token } });
    if (r.status === 429) { await sleep(3000); continue; }
    let j = null; try { j = await r.json(); } catch {}
    return { status: r.status, j };
  }
  return { status: 429, j: null };
};
const st = "WORKING,READY_TO_SHIP,SHIPPED,RECEIVING,CANCELLED,DELETED,CLOSED,ERROR,IN_TRANSIT,DELIVERED,CHECKED_IN";
let shipments = [];
let r = await g(`/fba/inbound/v0/shipments?MarketplaceId=${MP}&QueryType=SHIPMENT&ShipmentStatusList=${st}`);
shipments.push(...(r.j?.payload?.ShipmentData || []));
while (r.j?.payload?.NextToken) {
  await sleep(600);
  r = await g(`/fba/inbound/v0/shipments?MarketplaceId=${MP}&QueryType=NEXT_TOKEN&NextToken=${encodeURIComponent(r.j.payload.NextToken)}`);
  shipments.push(...(r.j?.payload?.ShipmentData || []));
}
const rows = [];
for (const s of shipments) {
  await sleep(600);
  const items = await g(`/fba/inbound/v0/shipments/${s.ShipmentId}/items?MarketplaceId=${MP}`);
  const list = items.j?.payload?.ItemData || [];
  const units = list.reduce((a, x) => a + Number(x.QuantityShipped || 0), 0);
  const received = list.reduce((a, x) => a + Number(x.QuantityReceived || 0), 0);
  await sleep(600);
  const t = await g(`/fba/inbound/v0/shipments/${s.ShipmentId}/transport`);
  const td = t.j?.payload?.TransportContent;
  const partnered = td?.TransportHeader?.IsPartnered;
  const type = td?.TransportHeader?.ShipmentType || null;
  const est = td?.TransportDetails?.PartneredSmallParcelData?.PartneredEstimate?.Amount?.Value ?? td?.TransportDetails?.PartneredLtlData?.PartneredEstimate?.Amount?.Value ?? null;
  const boxes = (td?.TransportDetails?.PartneredSmallParcelData?.PackageList || td?.TransportDetails?.NonPartneredSmallParcelData?.PackageList || []).length || null;
  const carrier = td?.TransportDetails?.NonPartneredSmallParcelData?.PackageList?.[0]?.CarrierName || td?.TransportDetails?.PartneredSmallParcelData?.PackageList?.[0]?.CarrierName || null;
  rows.push({ name: String(s.ShipmentName || "").slice(0, 40), status: s.ShipmentStatus, fc: s.DestinationFulfillmentCenterId, skus: list.length, units, received, partnered: partnered ?? null, type, boxes, carrier, estimateYen: est != null ? Math.round(Number(est)) : null, transportHttp: t.status });
}
fs.writeFileSync(process.env.OUT || "/tmp/inbound-history.json", JSON.stringify(rows, null, 1));
const withCost = rows.filter((x) => x.estimateYen != null && x.units > 0);
const totUnits = rows.reduce((a, x) => a + x.units, 0);
console.log(`納品 ${rows.length}件 / 出荷個数 合計 ${totUnits} / 受領 合計 ${rows.reduce((a, x) => a + x.received, 0)}`);
console.log(`パートナーキャリア(運賃記録あり) ${withCost.length}件 / 自己手配 ${rows.filter((x) => x.partnered === false).length}件 / 不明 ${rows.filter((x) => x.partnered == null).length}件`);
console.log(`運送会社: ${JSON.stringify(rows.reduce((m, x) => ((m[x.carrier || "不明"] = (m[x.carrier || "不明"] || 0) + 1), m), {}))}`);
if (withCost.length) {
  const cost = withCost.reduce((a, x) => a + x.estimateYen, 0), u = withCost.reduce((a, x) => a + x.units, 0);
  const per = withCost.map((x) => x.estimateYen / x.units).sort((a, b) => a - b);
  console.log(`運賃記録のある納品: 運賃合計 ${cost}円 / ${u}個 = 1個あたり平均 ${Math.round(cost / u)}円（中央値 ${Math.round(per[Math.floor(per.length / 2)])}円・最小 ${Math.round(per[0])}円・最大 ${Math.round(per[per.length - 1])}円）`);
}
console.log(`箱数が分かる納品 ${rows.filter((x) => x.boxes).length}件 / 1箱あたり個数 中央値 ${(() => { const a = rows.filter((x) => x.boxes && x.units).map((x) => x.units / x.boxes).sort((a, b) => a - b); return a.length ? Math.round(a[Math.floor(a.length / 2)] * 10) / 10 : "-"; })()}`);
process.exit(0);
