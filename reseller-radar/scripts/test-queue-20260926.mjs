// 2026-09-26 回帰試験：未確認費用の損益分岐・経路・優先度・Keepa前の保留上限
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rr-test-q-"));
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;
delete process.env.KEEPA_KEY;
process.env.DATA_DIR = tmp;
import assert from "node:assert/strict";
import { calculateProfit } from "../lib/profit.mjs";
import { classifyDeal, GATE_CATEGORY } from "../lib/gate.mjs";
import { breakevenUnknownCosts, packageDims } from "../lib/breakeven.mjs";
import { routeOf, priorityOf, priceCap } from "../lib/route.mjs";

const base = { salePrice: 22000, buyPrice: 15650, referralRate: 0.1, fbaFee: 1100, supplierShipping: 0, requireFullCosts: true };
const withUnknown = (x) => calculateProfit({ ...base, inboundShipping: x, packingCost: 0, allowanceCost: 0 });
const passes = (p) => {
  const g = classifyDeal({ profit: p, matchStatus: "JAN_VERIFIED", priceRisk: { score: 10, usable: true } });
  return g.category === GATE_CATEGORY.VERIFIED_PROFIT;
};

test("損益分岐: 未確認費用が上限ちょうどなら基準を満たし、1円超えると満たさない", () => {
  const p0 = calculateProfit(base); // 納品送料・梱包・引当が未確認
  assert.deepEqual(p0.unknownItems.sort(), ["allowanceCost", "inboundShipping", "packingCost"]);
  const be = breakevenUnknownCosts(p0);
  assert.ok(be.passesAtZero);
  assert.ok(be.maxUnknownTotal > 0);
  assert.equal(passes(withUnknown(be.maxUnknownTotal)), true);
  // ゲートはROIを小数1桁に丸めて判定するため、表示する上限は数円だけ安全側になる
  assert.equal(passes(withUnknown(be.maxUnknownTotal + 20)), false);
});

test("損益分岐: 未確認費用を0円としても基準に届かないときは passesAtZero=false", () => {
  const p = calculateProfit({ ...base, buyPrice: 19000 });
  const be = breakevenUnknownCosts(p);
  assert.equal(be.passesAtZero, false);
  assert.ok(be.maxUnknownTotal < 0);
});

test("損益分岐: ゲートは未確認費用があれば条件付き候補のまま（再確認済みに上げない）", () => {
  const g = classifyDeal({ profit: calculateProfit(base), matchStatus: "JAN_VERIFIED", priceRisk: { score: 10, usable: true } });
  assert.equal(g.category, GATE_CATEGORY.CONDITIONAL);
});

test("梱包寸法: 無い値は推測せず null", () => {
  assert.equal(packageDims({}), null);
  const d = packageDims({ packageLength: 600, packageWidth: 300, packageHeight: 200, packageWeight: 5200 });
  assert.equal(d.sumCm, 110);
  assert.equal(d.weightG, 5200);
  assert.equal(packageDims({ packageWeight: 900 }).sumCm, null);
});

test("経路: 在庫処分/特価はSALE、アウトレット/訳ありはOUTLET、それ以外はNORMAL", () => {
  assert.equal(routeOf("象印 在庫処分"), "SALE");
  assert.equal(routeOf("SanDisk 特価"), "SALE");
  assert.equal(routeOf("セール"), "SALE");
  assert.equal(routeOf("Anker アウトレット"), "OUTLET");
  assert.equal(routeOf("訳あり 家電"), "OUTLET");
  assert.equal(routeOf("Anker モバイルバッテリー"), "NORMAL");
});

test("優先度: JANあり > 型番あり > どちらもなし、特価経路は加点、アウトレットは減点", () => {
  const jan = priorityOf({ jan: "4901234567890", name: "x" }, "NORMAL");
  const model = priorityOf({ name: "ソニー WH-1000XM5 ヘッドホン" }, "NORMAL");
  const none = priorityOf({ name: "かわいい 収納 ボックス" }, "NORMAL");
  assert.ok(jan > model && model > none);
  assert.ok(priorityOf({ name: "かわいい 収納 ボックス" }, "SALE") > none);
  assert.ok(priorityOf({ name: "かわいい 収納 ボックス" }, "OUTLET") < none);
});

test("保留上限: 未確認費用0円の下限で計算し、上限以下は保留しない（安い他店は捨てない）", () => {
  const e = { sale_price: 22000, costs_ex_buy: 3300 };
  const cap = priceCap(e);
  // 利益 >= 1500 かつ 利益率 >= 9.95%（判定の丸めぶん緩める）→ cap = 16511
  assert.equal(cap, 16511);
  const at = (buy) => calculateProfit({ salePrice: 22000, buyPrice: buy, referralFee: 2200, fbaFee: 1100, supplierShipping: 0 });
  // 上限より安い価格は判定で合格しうる（保留しない側）
  assert.ok(at(cap - 11).profitRate >= 10 && at(cap - 11).grossProfit >= 1500);
  // 上限を超える価格は、未確認費用0円でも判定で不合格
  assert.ok(at(cap + 1).profitRate < 10);
  assert.equal(priceCap({ sale_price: null, costs_ex_buy: 1 }), null);
  // 採算に近い商品は優先度が上がる
  assert.ok(priorityOf({ name: "x", price: 16000 }, "NORMAL", e) > priorityOf({ name: "x", price: 30000 }, "NORMAL", e));
});

test("Keepa前の保留: 同じJANの直近採算で上限を超える価格は保留、上限以下は照合へ進む", async () => {
  const db = await import("../lib/db.js");
  await db.getSetting("x"); // 初期化とマイグレーション
  await db.run("INSERT INTO asin_economics (asin, jan, match_status, sale_price, costs_ex_buy, observed_at) VALUES ('B0TEST', '4900000000001', 'JAN_VERIFIED', 22000, 3300, datetime('now'))");
  const { processQueueItem } = await import("../lib/pipeline.mjs");
  const mk = (price) => ({ task_id: 1, supplier_id: 4, payload_json: JSON.stringify({ offerKey: "t" + price, name: "テスト商品 ABC-12345", jan: "4900000000001", price, inStock: true, shipping: { status: "KNOWN", amount: 0 } }) });
  const hold = await processQueueItem(mk(17000));
  assert.equal(hold.code, "HOLD_PRICE_ABOVE_CAP");
  assert.match(hold.error, /上限16511円/);
  const go = await processQueueItem(mk(16000));
  assert.notEqual(go.code, "HOLD_PRICE_ABOVE_CAP");
  // 再確認（skipEconomics）では保留を使わず必ず照合し直す
  const rv = await processQueueItem(mk(17000), { skipEconomics: true });
  assert.notEqual(rv.code, "HOLD_PRICE_ABOVE_CAP");
  // 12時間より古い採算は使わない
  await db.run("UPDATE asin_economics SET observed_at = datetime('now', '-13 hours')");
  const old = await processQueueItem(mk(17000));
  assert.notEqual(old.code, "HOLD_PRICE_ABOVE_CAP");
});

test("商品一致: 実際に誤って残った例（2026-09-26 再確認）を別商品として扱う", async () => {
  const { classifyMatch } = await import("../lib/match.mjs");
  const { selectBestCandidate } = await import("../lib/amazon.js");
  // 型番が両側にあり一致しない
  const toshiba = classifyMatch({ supplierName: "【在庫処分】東芝 低騒音ダクト用換気扇 居間・事務所・店舗用 強弱付 DVF-G14RDAC3 【KK9N0D18P】", amazonTitle: "東芝 TOSHIBA ダクト用換気扇 【DVF-T14CL】" });
  assert.equal(toshiba.status, "CONFLICT");
  const makita = classifyMatch({ supplierName: "マキタ ファンジャケット FJ213DZN M　ネイビー　 空調服", amazonTitle: "[マキタ] 充電式ファンベスト(伸縮性生地) ネイビー FV213DZN (M)" });
  assert.equal(makita.status, "CONFLICT");
  // 同じ型番なら従来どおり一致
  const same = classifyMatch({ supplierName: "BJW3503 パナソニック ブレーカーＢＪＷ−５０　３Ｐ５０Ａ３０ｍＡ", amazonTitle: "パナソニック(Panasonic) 漏電ブレーカ BJW-50型 3P3E OC付 50A 30mA BJW3503" });
  assert.notEqual(same.status, "CONFLICT");
  // 仕入れJANが候補側のJAN一覧に無い＝別商品（候補から外す）
  const sel = selectBestCandidate(
    { name: "[在庫処分] アンカー Anker MagGo Power Bank (6600mAh) ホワイト モバイルバッテリー", jan: "4571411213823" },
    [{ asin: "B0CM61GJFN", title: "Anker MagGo Wireless Charging Station (Foldable 3-in-1) ホワイト", eanList: ["0194644140000"] }]
  );
  assert.equal(sel.chosen, null);
  // 候補側にJAN登録が無いときは従来どおり名前で評価（除外しない）
  const sel2 = selectBestCandidate(
    { name: "Anker MagGo Power Bank 6600mAh ホワイト モバイルバッテリー", jan: "4571411213823" },
    [{ asin: "B0X", title: "Anker MagGo Power Bank (6600mAh) ホワイト モバイルバッテリー", eanList: [] }]
  );
  assert.ok(sel2.chosen);
});

test("入数違い: Amazon 10個入り ↔ 仕入れ1個は10個分の仕入れ値で計算する", async () => {
  const { amazonPackCount } = await import("../lib/amazon.js");
  const { extractPackCount } = await import("../lib/match.mjs");
  assert.equal(amazonPackCount({ title: "コクヨ 原稿用紙Ｂ５縦書き２０×１０罫色緑５０枚入×１０" , numberOfItems: 10 }), 10);
  // 仕入れ名の「50枚入り」は中身の枚数で、10個入りと割り切れない → 照合側で除外（何個買えばよいか決められない）
  const sup = extractPackCount("【在庫処分】コクヨ 原稿用紙B5縦書き20×10罫色緑50枚入り ケー30N 爆買") || 1;
  assert.notEqual(10 % sup, 0);
  // 182円×10個=1820円で計算すると利益基準に届かない
  const p = calculateProfit({ salePrice: 2926, buyPrice: 182 * 10, referralFee: 451, fbaFee: 425, supplierShipping: 0 });
  assert.ok(p.grossProfit < 1500);
});

test("出品可否: 制限なし=ALLOWED、許可が必要=APPROVAL_REQUIRED、応答不明=UNKNOWN（出品できる扱いにしない）", async () => {
  const { parseRestrictions, getListingRestriction } = await import("../lib/spapi-restrictions.mjs");
  assert.equal(parseRestrictions({ restrictions: [] }).status, "ALLOWED");
  assert.equal(parseRestrictions({ restrictions: [{ reasons: [{ message: "このブランドには出品許可が必要です。", reasonCode: "APPROVAL_REQUIRED", links: [{}] }] }] }).status, "APPROVAL_REQUIRED");
  assert.equal(parseRestrictions({ restrictions: [{ reasons: [{ message: "出品不可", reasonCode: "NOT_ELIGIBLE" }] }] }).status, "RESTRICTED");
  assert.equal(parseRestrictions({}).status, "UNKNOWN");
  delete process.env.SP_SELLER_ID;
  assert.equal((await getListingRestriction("B000000000")).status, "UNKNOWN");
});

test("DB移行: 版の定義が1から連番で最後がSCHEMA_VERSION、実際に最新の列ができる", async () => {
  const { MIGRATIONS, SCHEMA_VERSION } = await import("../lib/migrations.mjs");
  assert.deepEqual(MIGRATIONS.map((m) => m.version), Array.from({ length: SCHEMA_VERSION }, (_, i) => i + 1));
  const db = await import("../lib/db.js");
  assert.equal(String(await db.getSetting("schema_version")), String(SCHEMA_VERSION));
  const cols = (await db.all("PRAGMA table_info(findings)")).map((c) => c.name);
  for (const c of ["listing_status", "breakeven_json", "route"]) assert.ok(cols.includes(c), c);
});

test("配分: 60/20/20 は10枠で 6/2/2、ブランド推定と配分クラス", async () => {
  const { slotPattern, guessBrandKey, brandAliases, brandStatus, allocClassOf } = await import("../lib/brand.mjs");
  const p = slotPattern({ SALE_OK: 60, APPLY: 20, EXPLORE: 20 });
  assert.equal(p.length, 10);
  assert.equal(p.filter((x) => x === "SALE_OK").length, 6);
  assert.equal(p.filter((x) => x === "APPLY").length, 2);
  assert.equal(p.filter((x) => x === "EXPLORE").length, 2);
  const idx = [{ key: "zojirushi", aliases: [...brandAliases("象印マホービン(ZOJIRUSHI)"), "象印"] }];
  assert.equal(guessBrandKey("【在庫処分】象印 炊飯器 NW-JE10", idx), "zojirushi");
  assert.equal(guessBrandKey("タイガー 炊飯器", idx), null);
  assert.equal(brandStatus({ allowed: 2, approval: 0 }), "ALLOWED");
  assert.equal(brandStatus({ allowed: 0, approval: 3 }), "APPROVAL_REQUIRED");
  assert.equal(brandStatus({ allowed: 1, approval: 1 }), "MIXED");
  const { allocStatus } = await import("../lib/brand.mjs");
  assert.equal(allocStatus({ allowed: 2, approval: 68 }), "APPROVAL_REQUIRED");
  assert.equal(allocStatus({ allowed: 5, approval: 3 }), "ALLOWED");
  assert.equal(allocClassOf("SALE", "ALLOWED").cls, "SALE_OK");
  assert.equal(allocClassOf("NORMAL", "ALLOWED").cls, "OK_NORMAL");
  assert.equal(allocClassOf("SALE", "APPROVAL_REQUIRED").cls, "APPLY");
  assert.equal(allocClassOf("SALE", "UNKNOWN").cls, "EXPLORE");
});

test("配分: 取り出しは 6/2/2 の順で、空のクラスは代わりを取る", async () => {
  const db = await import("../lib/db.js");
  const { processQueue, createBudget } = await import("../lib/pipeline.mjs");
  await db.run("DELETE FROM crawl_queue");
  await db.run("UPDATE settings SET value = '0' WHERE key = 'reverse_share'"); // この試験は逆引き枠なしの 6/2/2 を確認する
  await db.run("INSERT INTO settings (key, value) VALUES ('alloc_mode', 'classes') ON CONFLICT(key) DO UPDATE SET value = 'classes'"); // 旧配分モード
  const add = (k, cls) => db.run("INSERT INTO crawl_queue (offer_key, task_id, supplier_id, source, payload_json, price, status, alloc_class, priority) VALUES (?, 1, 3, 'x', ?, 1000, 'pending', ?, 0)", [k, JSON.stringify({ offerKey: k, name: k, price: 1000, inStock: false }), cls]);
  for (let i = 0; i < 20; i++) await add(`s${i}`, "SALE_OK");
  for (let i = 0; i < 20; i++) await add(`a${i}`, "APPLY");
  for (let i = 0; i < 20; i++) await add(`e${i}`, "EXPLORE");
  await processQueue(createBudget({ maxMs: 60000, maxItems: 10, tokenFloor: 0 }));
  const done = await db.all("SELECT alloc_class c, COUNT(*) n FROM crawl_queue WHERE status='done' GROUP BY 1");
  const m = Object.fromEntries(done.map((r) => [r.c, r.n]));
  assert.equal(m.SALE_OK, 6); assert.equal(m.APPLY, 2); assert.equal(m.EXPLORE, 2);
  // SALE_OK が空なら代わり（OK_NORMAL→EXPLORE…）
  await db.run("DELETE FROM crawl_queue");
  for (let i = 0; i < 5; i++) await add(`x${i}`, "EXPLORE");
  await processQueue(createBudget({ maxMs: 60000, maxItems: 5, tokenFloor: 0 }));
  assert.equal((await db.get("SELECT COUNT(*) n FROM crawl_queue WHERE status='done'")).n, 5);
});

test("出品可能枠: ASINで確認済みのALLOWEDだけ。ブランド多数派は参考、不明は出品可能にしない", async () => {
  const { allocClassOf } = await import("../lib/brand.mjs");
  assert.deepEqual(allocClassOf("SALE", "ALLOWED", null), { cls: "SALE_OK", basis: "ASIN" });
  assert.deepEqual(allocClassOf("SALE", "UNKNOWN", "ALLOWED"), { cls: "EXPLORE", basis: "BRAND_HINT" });
  assert.deepEqual(allocClassOf("NORMAL", "UNKNOWN", null), { cls: "EXPLORE", basis: "NONE" });
  assert.deepEqual(allocClassOf("SALE", "UNKNOWN", "APPROVAL_REQUIRED"), { cls: "APPLY", basis: "BRAND_HINT" });
  assert.deepEqual(allocClassOf("SALE", "RESTRICTED", "ALLOWED"), { cls: "BLOCKED", basis: "ASIN" });
});

test("逆引き: 仕入れ値の上限は全ゲートの境目、入口はJAN一致必須・JANが無ければ型番一致", async () => {
  const { maxBuyPrice } = await import("../lib/breakeven.mjs");
  const { offerMatchesTarget } = await import("../lib/reverse-search.mjs");
  const S = 10000, C = 1500;
  const m = maxBuyPrice(S, C);
  const at = (b) => calculateProfit({ salePrice: S, buyPrice: b, referralFee: 1000, fbaFee: 500, supplierShipping: 0 });
  const ok = (p) => p.grossProfit >= 1500 && p.profitRate >= 10 && p.roi >= 15 && p.stress.priceDrops.find((d) => Math.abs(d.drop - 0.1) < 1e-9).profitable && p.stress.feeIncreases.find((f) => f.increase === 500).profitable;
  assert.ok(ok(at(m)));
  assert.ok(!ok(at(m + 1)));
  assert.equal(maxBuyPrice(1000, 900), 0);
  assert.equal(offerMatchesTarget({ jan: "4901234567890", name: "x" }, { jan: "4901234567890" }), true);
  assert.equal(offerMatchesTarget({ jan: "4901234567891", name: "x" }, { jan: "4901234567890" }), false);
  assert.equal(offerMatchesTarget({ jan: null, name: "パナソニック DUM5300MA 電源ユニット" }, { jan: "4547441710083", model: "DUM5300MA" }), true);
  assert.equal(offerMatchesTarget({ jan: null, name: "パナソニック 電源ユニット" }, { jan: "4547441710083", model: "DUM5300MA" }), false);
});

test("供給: 在庫処分・現品限りは1回限り、7日以上に3日観測か複数店舗なら継続、想定販売数は根拠つき推定", async () => {
  const { classifySupply, expectedMonthlySales } = await import("../lib/supply.mjs");
  assert.equal(classifySupply("【在庫処分】象印 炊飯器").type, "ONE_OFF");
  assert.equal(classifySupply("象印 炊飯器", { days: 4, spanDays: 8 }).type, "REAPPEARED");
  assert.equal(classifySupply("象印 炊飯器", { stores: 3 }).type, "REAPPEARED");
  assert.match(classifySupply("象印 炊飯器", { stores: 3 }).evidence, /証明ではない/);
  assert.equal(classifySupply("象印 炊飯器", { days: 1, spanDays: 0 }).type, "UNKNOWN");
  assert.equal(expectedMonthlySales(null, 3).value, null);
  assert.equal(expectedMonthlySales(100, 4).value, 20);
  assert.match(expectedMonthlySales(100, 4).basis, /参考値.*使わない/);
});

test("逆引きの入口: 保証の加入料・不自然に安い・並行輸入の対象は外し、理由は重複なく1つ", async () => {
  const { entranceReason } = await import("../lib/reverse-search.mjs");
  const t = { jan: "5025155103418", model: "HD17 VLP", title: "Dyson ドライヤー HD17 VLP", sale_price: 26230, max_buy: 20034 };
  assert.equal(entranceReason({ name: "まごころ長期修理保証(保証5年)［加入料］商品「HD17VLP」専用加入料", price: 2682, shipping: { status: "KNOWN", amount: 0 } }, t), "service");
  assert.equal(entranceReason({ name: "Dyson HD17VLP ドライヤー", price: 2682, shipping: { status: "KNOWN", amount: 0 } }, t), "tooCheap"); // 捨てずに隔離される
  // 並行輸入は既存の状態チェック（condition）で先に外れる。どちらでも照合には回らない
  assert.ok(["condition", "itemNotDomestic"].includes(entranceReason({ name: "Dyson HD17VLP ドライヤー 並行輸入品", price: 19000 }, t)));
  assert.equal(entranceReason({ name: "Dyson HD17VLP ドライヤー 2個セット", price: 19000 }, { ...t, title: "Dyson ドライヤー HD17 VLP 1個" }), "packMismatch");
  assert.equal(entranceReason({ name: "Dyson HD17VLP ドライヤー", price: 19000, shipping: { status: "KNOWN", amount: 0 } }, t), "underCap");
  assert.equal(entranceReason({ name: "Dyson HD17VLP ドライヤー メーカー保証2年", price: 19000, shipping: { status: "KNOWN", amount: 0 } }, t), "underCap"); // メーカー保証の表記だけでは外さない
  assert.equal(entranceReason({ name: "Dyson HD17VLP ドライヤー", price: 25000 }, t), "overCap");
  assert.equal(entranceReason({ name: "別の商品", jan: "4900000000000", price: 100 }, t), "mismatch");
  assert.equal(entranceReason({ name: "WD30EURX 3TB", jan: "0801940111876", price: 16200 }, { jan: "0801940111876", title: "WD30EURX [並行輸入品]", sale_price: 59000, max_buy: 45802 }), "targetNotDomestic");
});

test("卸データ: 列名の対応・ロット全体の税込額と送料から1個あたりの仕入れ値・ネット販売不可・分からない値は不明のまま", async () => {
  const { csvObjects, mapHeaders, normalizeRow } = await import("../lib/wholesale.mjs");
  const csv = "ダイレクト商品ID,商品名,JANコード,卸価格単価（税抜）,セット卸額（税込）,ロット数,ネット販売可否,在庫状況\nD1,テスト商品A,4901234567894,1000,6600,6,可,在庫あり\nD2,テスト商品B,4901234567895,500,,4,不可,在庫なし\nD3,テスト商品C,,800,,1,,\n";
  const rows = csvObjects(csv);
  const { map } = mapHeaders(Object.keys(rows[0]));
  assert.equal(map.jan, "JANコード");
  assert.equal(map.lotInclTax, "セット卸額（税込）");
  const a = normalizeRow(rows[0], map);
  assert.equal(a.lotInclTax, 6600);
  assert.equal(a.landedUnitCost, 1100); // 6,600円 ÷ 6個（送料の列なし＝不明）
  assert.equal(a.shippingKnown, 0);
  assert.equal(a.netSaleAllowed, 1);
  assert.equal(a.inStock, true);
  assert.equal(a.stockQty, null); // 在庫数は不明のまま
  const b = normalizeRow(rows[1], map);
  assert.equal(b.lotInclTax, Math.round(500 * 4 * 1.1)); // 税抜単価×ロット×税
  assert.equal(b.netSaleAllowed, 0);
  assert.equal(b.inStock, false);
  const c = normalizeRow(rows[2], map);
  assert.equal(c.jan, null);
  assert.equal(c.netSaleAllowed, null); // 記載なし＝不明
  // 送料つき: (6,600 + 1,200) ÷ 6 = 1,300
  const d = normalizeRow({ ...rows[0], "送料": "1200" }, mapHeaders([...Object.keys(rows[0]), "送料"]).map);
  assert.equal(d.landedUnitCost, 1300);
  assert.equal(d.shippingKnown, 1);
});

test("サービス出品: 修理依頼・保証加入料は外し、メーカー保証の表記やパンク修理キットは外さない", async () => {
  const { isServiceListing } = await import("../lib/service-listing.mjs");
  assert.equal(isServiceListing("【往復送料無料】ダイソン掃除機 修理 依頼 故障 修理料金 高い技術力 修理窓口"), true);
  assert.equal(isServiceListing("まごころ長期修理保証(保証5年)［加入料］"), true);
  assert.equal(isServiceListing("ダイソン V12 メーカー保証2年"), false);
  assert.equal(isServiceListing("自転車 パンク修理キット"), false);
});

test("NETSEAの実際の列名（公式資料）: セット毎数量・セット卸額（税込）・税率区分・品切れ・ネット販売可を正しく読む。割引は支払額に使わない", async () => {
  const { csvObjects, mapHeaders, normalizeRow, taxRateOf, flag } = await import("../lib/wholesale.mjs");
  const head = "ダイレクト商品ID,サプライヤーID,商品管理番号,商品URL,商品名,ショップ名,消費者向け商品説明文,消費者向け商品説明（サイズ・容量、規格）,JANコード,商品管理枝番号,内訳,参考価格種別,上代価格（税抜）,卸価格単価（税抜）,セット毎数量,セット卸額（税込）,セット卸額（税抜）,セット卸額（消費税）,税率区分,出荷条件,画像転載可,ネット販売可,ネットオークション可,消費者直送可,品切れ";
  const row = "1000-1,1000,P1,https://www.netsea.jp/shop/1/@1,テスト鍋,テスト商店,説明,26cm,4901234567894,1,,M,3000,1500,6,9900,9000,900,標準,合計5000円以上で送料無料,○,○,×,○,×";
  const rows = csvObjects(head + "\n" + row + "\n");
  const { map, unmapped } = mapHeaders(Object.keys(rows[0]));
  assert.equal(map.lotQty, "セット毎数量");
  assert.equal(map.lotInclTax, "セット卸額（税込）");
  assert.equal(map.netSale, "ネット販売可");
  assert.equal(map.soldOut, "品切れ");
  assert.equal(map.deliveryTerms, "出荷条件");
  const w = normalizeRow(rows[0], map);
  assert.equal(w.lotQty, 6);
  assert.equal(w.landedUnitCost, 1650); // 9,900円 ÷ 6個（送料の列なし＝不明）
  assert.equal(w.shippingKnown, 0);
  assert.equal(w.inStock, true); // 品切れ=× → 在庫あり
  assert.equal(w.netSaleAllowed, 1);
  assert.equal(w.deliveryTerms, "合計5000円以上で送料無料");
  assert.equal(w.priceObservedAt, null); // CSVに取得時刻は無い
  assert.equal(taxRateOf("1"), 0.08);
  assert.equal(taxRateOf("99"), 0);
  assert.equal(flag("Y"), 1);
  assert.equal(flag("N"), 0);
  assert.equal(flag("?"), null);
  // API形式（items.set）: 割引率があっても割引前の卸額で計算
  const { flattenItems } = await import("../lib/netsea-api.mjs");
  const api = flattenItems([{ product_name: "テスト鍋", product_url: "u", shop_name: "s", jan_code: "4901234567894", delivery_terms: "1個から", ship_fee_type: "Y", ship_fee: 880, deal_net_shop_flag: "Y", direct_send_flag: "N", discount_rate: 10, update_date: "2026-09-28", stamp_ids: "3",
    set: [{ direct_item_id: "1000-1", jan_code: "4901234567894", price: 1500, set_num: 6, set_price: 9900, set_price_without_tax: 9000, consumption_tax_class: "0", sold_out_flag: "N" }] }]);
  const m2 = mapHeaders(Object.keys(api[0])).map;
  const w2 = normalizeRow(api[0], m2);
  assert.equal(w2.landedUnitCost, Math.ceil((9900 + 880) / 6)); // 割引10%は使わない・個別送料880円を按分
  assert.equal(w2.shippingKnown, 1);
  assert.match(w2.discountNote, /割引率10%.*扱わず/);
  assert.equal(w2.outlet, 1); // スタンプ3=アウトレット
  assert.equal(w2.priceObservedAt, "2026-09-28");
});

test("サービス出品の商品種別: Yahoo!の修理全般(47906)・楽天の保証加入料(550695)は外し、通常カテゴリの商品は外さない", async () => {
  const { isServiceListing } = await import("../lib/service-listing.mjs");
  assert.equal(isServiceListing({ name: "ダイソン V12 本体", source: "yahoo_api", genreId: "47906", genreName: "修理全般" }), true);
  assert.equal(isServiceListing({ name: "ダイソン V12 本体", source: "rakuten_api", genreId: "550695" }), true);
  assert.equal(isServiceListing({ name: "ダイソン V12 メーカー保証2年", source: "yahoo_api", genreId: "1234", genreName: "掃除機" }), false);
  assert.equal(isServiceListing("自転車 パンク修理キット"), false);
});

test("免許・資格: 医薬品・医療機器・たばこは除外、血圧計などは確認待ち、普通の家電は対象", async () => {
  const { licenseCheck } = await import("../lib/license-filter.mjs");
  assert.equal(licenseCheck({ name: "【第2類医薬品】かぜ薬 60錠" }).level, "EXCLUDE");
  assert.equal(licenseCheck({ name: "オムロン 低周波 管理医療機器 認証番号" }).level, "EXCLUDE");
  assert.equal(licenseCheck({ name: "1dayコンタクトレンズ 30枚" }).level, "EXCLUDE");
  assert.equal(licenseCheck({ name: "加熱式たばこ 用 カートリッジ" }).level, "EXCLUDE");
  assert.equal(licenseCheck({ name: "x", categoryTree: [{ name: "ドラッグストア" }, { name: "医薬品" }] }).level, "EXCLUDE");
  assert.equal(licenseCheck({ name: "オムロン 上腕式血圧計 HCR-7106" }).level, "AMBIGUOUS");
  assert.equal(licenseCheck({ name: "タイガー 電気ポット PIG-H300K" }).level, "OK");
  assert.equal(licenseCheck({ name: "電子タバコケース レザー" }).level, "OK");
});

test("出品制限の表示は4区分で、出品不可と出品申請が必要を混同しない", async () => {
  const { listingLabel, categoryLabel, GATE_CATEGORY } = await import("../lib/gate.mjs");
  assert.equal(listingLabel("ALLOWED"), "今すぐ出品可能");
  assert.equal(listingLabel("APPROVAL_REQUIRED"), "出品申請が必要");
  assert.equal(listingLabel("RESTRICTED"), "出品不可");
  assert.equal(listingLabel(null), "確認不能");
  assert.equal(categoryLabel(GATE_CATEGORY.APPLY_CANDIDATE), "出品申請が必要（申請候補）");
});

test("利益優先モード: 出品可否のクラスで枠を分けず、優先度（利益の見込み）順。出品不可だけ最後", async () => {
  const db = await import("../lib/db.js");
  await db.run("INSERT INTO settings (key, value) VALUES ('alloc_mode', 'profit') ON CONFLICT(key) DO UPDATE SET value = 'profit'");
  await db.run("UPDATE settings SET value = '0' WHERE key = 'reverse_share'");
  const { processQueue, createBudget } = await import("../lib/pipeline.mjs?profit");
  await db.run("DELETE FROM crawl_queue");
  const add = (k, cls, pr) => db.run("INSERT INTO crawl_queue (offer_key, task_id, supplier_id, source, payload_json, price, status, alloc_class, priority) VALUES (?, 1, 3, 'x', ?, 1000, 'pending', ?, ?)", [k, JSON.stringify({ offerKey: k, name: k, price: 1000, inStock: false }), cls, pr]);
  await add("apply-high", "APPLY", 90); await add("ok-low", "SALE_OK", 10); await add("blocked-high", "BLOCKED", 99); await add("explore-mid", "EXPLORE", 50);
  await processQueue(createBudget({ maxMs: 60000, maxItems: 3, tokenFloor: 0 }));
  const done = (await db.all("SELECT offer_key FROM crawl_queue WHERE status='done' ORDER BY offer_key")).map((r) => r.offer_key);
  assert.deepEqual(done, ["apply-high", "explore-mid", "ok-low"]); // 出品申請が必要でも利益の見込みが高ければ先。出品不可は最後
});

test("実地確認で外した候補: 同じ出品が巡回で再び見つかっても候補に戻さない（在庫切れ等の失効は戻す）", async () => {
  const db = await import("../lib/db.js");
  await db.getSetting("x");
  const { saveFinding } = await import("../lib/pipeline.mjs");
  const ins = async (key) => (await db.run("INSERT INTO findings (offer_key, asin, product_name, display_category, expired_at) VALUES (?, 'B0STICKY', 'テスト', 'EXPIRED', datetime('now'))", [key])).lastId;
  const log = (id, code) => db.run("INSERT INTO candidate_status_log (target, target_id, asin, old_status, new_status, reason_code, reason_text, decided_by, decided_at) VALUES ('findings', ?, 'B0STICKY', 'APPLY_CANDIDATE', 'EXPIRED', ?, 'テスト', 'field-check', datetime('now'))", [id, code]);
  const args = (key) => [{ id: null }, { offerKey: key, name: "テスト", price: 1000, link: "https://example.test/x", image: "x" }, { asin: "B0STICKY", conservativeSalePrice: 5000, productUrl: "https://example.test/dp" }, { profit: 2000, rate: 40, fees: 900 }, { category: "APPLY_CANDIDATE", reasons: [] }, {}];
  const a = await ins("sticky-mismatch");
  await log(a, "MISMATCH");
  const r1 = await saveFinding(...args("sticky-mismatch"));
  assert.equal(r1.heldByFieldCheck, "MISMATCH");
  const row1 = await db.get("SELECT display_category, expired_at FROM findings WHERE id = ?", [a]);
  assert.equal(row1.display_category, "EXPIRED");
  assert.ok(row1.expired_at);
  const b = await ins("sticky-soldout");
  await log(b, "SOLD_OUT");
  const r2 = await saveFinding(...args("sticky-soldout"));
  assert.equal(r2.heldByFieldCheck, undefined);
  const row2 = await db.get("SELECT display_category, expired_at FROM findings WHERE id = ?", [b]);
  assert.equal(row2.display_category, "APPLY_CANDIDATE");
  assert.equal(row2.expired_at, null);
});

test("まとめ売りの個数: 中身の枚数（10枚入）と「10個セット」を取り違えない。「4点セット」は1商品", async () => {
  const { extractSetCount } = await import("../lib/match.mjs");
  assert.equal(extractSetCount("コクヨ 賞状用紙「OA対応」B5 横書き用 10枚 [カ-SJ205] 10個セット"), 10);
  assert.equal(extractSetCount("メール便発送 コクヨ 賞状用紙(OA対応) ヨコ書き用(タテ型) 10枚入 B5 カ-SJ205"), null);
  assert.equal(extractSetCount("ティファール インジニオ・ネオ IHパレット アミ セット4 L835S4 4点セット"), null);
  assert.equal(extractSetCount("洗剤 詰め替え 3箱セット"), 3);
  assert.equal(extractSetCount("乾電池 単3 2セット"), 2);
  assert.equal(extractSetCount("乾電池 単3 8本入"), null);
});

test("再判定の条件: 価格だけの変化では戻さず、商品名（入数・状態の表記）・JAN・ASINが変われば再判定する", async () => {
  const db = await import("../lib/db.js");
  await db.getSetting("x");
  const { saveFinding, changedForRejudge } = await import("../lib/pipeline.mjs");
  const prev = { asin: "B0X", jan: "4900000000002", product_name: "テスト商品 10パック ばら売り" };
  assert.deepEqual(changedForRejudge(prev, { jan: "4900000000002", name: "テスト商品　10パック  ばら売り" }, { asin: "B0X" }), []); // 空白の違いは同じ
  assert.equal(changedForRejudge(prev, { jan: "4900000000002", name: "テスト商品 未開封BOX" }, { asin: "B0X" }).length, 1);
  assert.equal(changedForRejudge(prev, { jan: "4900000000003", name: prev.product_name }, { asin: "B0X" }).length, 1);
  assert.equal(changedForRejudge(prev, { jan: prev.jan, name: prev.product_name }, { asin: "B0Y" }).length, 1);
  // 本番と同じ流れ: 実地確認で商品違いとして失効 → 同じ出品が値下げされて再取得 → 戻らない → 商品名が変わって再取得 → 再判定される
  const id = (await db.run("INSERT INTO findings (offer_key, asin, jan, product_name, display_category, expired_at) VALUES ('rejudge-1', 'B0X', '4900000000002', 'テスト商品 10パック ばら売り', 'EXPIRED', datetime('now'))")).lastId;
  await db.run("INSERT INTO candidate_status_log (target, target_id, asin, old_status, new_status, reason_code, reason_text, decided_by, decided_at) VALUES ('findings', ?, 'B0X', 'APPLY_CANDIDATE', 'EXPIRED', 'MISMATCH', 'テスト', 'field-check', datetime('now'))", [id]);
  const call = (name, price) => saveFinding({ id: null }, { offerKey: "rejudge-1", name, jan: "4900000000002", price, link: "https://example.test/x", image: "x" }, { asin: "B0X", conservativeSalePrice: 20000, productUrl: "https://example.test/dp" }, { profit: 5000, rate: 25, fees: 3000 }, { category: "APPLY_CANDIDATE", reasons: [] }, {});
  assert.equal((await call("テスト商品 10パック ばら売り", 9000)).heldByFieldCheck, "MISMATCH");
  assert.equal((await db.get("SELECT expired_at FROM findings WHERE id = ?", [id])).expired_at != null, true);
  assert.equal((await call("テスト商品 未開封BOX シュリンク付き", 9000)).heldByFieldCheck, undefined);
  const row = await db.get("SELECT display_category, expired_at FROM findings WHERE id = ?", [id]);
  assert.equal(row.display_category, "APPLY_CANDIDATE");
  assert.equal(row.expired_at, null);
  assert.ok(await db.get("SELECT 1 FROM candidate_status_log WHERE target_id = ? AND reason_code = 'REJUDGE_ALLOWED'", [id]));
});

test("まとめ売りの個数: 他の商品例でも「中身の数」と「セット数」を取り違えない", async () => {
  const { extractSetCount } = await import("../lib/match.mjs");
  assert.equal(extractSetCount("エリエール トイレットペーパー 12ロール ダブル 4パックセット"), 4);
  assert.equal(extractSetCount("不織布マスク 50枚入 2箱セット"), 2);
  assert.equal(extractSetCount("ハンドソープ 詰替用 3個組"), 3);
  assert.equal(extractSetCount("ボールペン 黒 10本入 ×5セット"), 5);
  assert.equal(extractSetCount("単3電池 4本パック"), null);
  assert.equal(extractSetCount("ゴミ袋 45L 30枚入り"), null);
  assert.equal(extractSetCount("工具セット 108点セット"), null);
  assert.equal(extractSetCount("フライパン 9点セット 取っ手のとれる"), null);
  assert.equal(extractSetCount("ポケモンカード 拡張パック 1BOX 30パック入り"), null);
});

test("費用で外した候補（COST_OVER_CAP）: 同じ値段なら戻さず、仕入れ値が下がるか売値が5%超上がれば再判定", async () => {
  const { changedForRejudge } = await import("../lib/pipeline.mjs");
  const prev = { asin: "B0T", jan: "4900000000009", product_name: "タミヤ キット", buy_price: 13380, amazon_price: 18181 };
  const it = (price) => ({ jan: prev.jan, name: prev.product_name, price });
  assert.deepEqual(changedForRejudge(prev, it(13380), { asin: "B0T", conservativeSalePrice: 18500 }, "COST_OVER_CAP"), []);
  assert.equal(changedForRejudge(prev, it(12000), { asin: "B0T", conservativeSalePrice: 18181 }, "COST_OVER_CAP").length, 1);
  assert.equal(changedForRejudge(prev, it(13380), { asin: "B0T", conservativeSalePrice: 19500 }, "COST_OVER_CAP").length, 1);
  // 商品違いで外したものは値段が変わっても戻さない
  assert.deepEqual(changedForRejudge(prev, it(9000), { asin: "B0T", conservativeSalePrice: 30000 }, "MISMATCH"), []);
});

test("NETSEA受け入れ: Shift_JISのCSVを読み、必須列を検査し、除外→1個原価→送料確認待ち→属性相違→利益→出品制限の順に判定", async () => {
  const w = await import("../lib/wholesale.mjs");
  // 文字コード: Shift_JIS（「あ」=0x82A0）とUTF-8(BOM)
  assert.equal(w.decodeCsvBuffer(Buffer.from([0x82, 0xa0])).encoding, "Shift_JIS");
  assert.equal(w.decodeCsvBuffer(Buffer.from([0xef, 0xbb, 0xbf, 0x41])).text, "A");
  const csv = [
    "ダイレクト商品ID,商品名,JANコード,セット毎数量,セット卸額（税込）,税率区分,品切れ,ネット販売可,出荷条件",
    "A1,サンプル 保温ボトル 500ml ブラック,4900000000011,6,6600,0,,可,",
    "A2,サンプル 緑茶 ペットボトル 500ml×24本,4900000000028,1,2000,1,,可,",
    "A3,サンプル 保温ボトル 350ml,4900000000035,1,1000,0,Y,可,",
    "A4,サンプル マグ,4900000000042,1,1000,0,,不可,",
    "A5,サンプル 訳あり マグ,4900000000059,1,1000,0,,可,",
    "A6,サンプル ボトル JANなし,,1,1000,0,,可,",
    "A7,サンプル 医薬品 かぜ薬,4900000000066,1,1000,0,,可,",
  ].join("\n");
  const rows = w.csvObjects(csv);
  const { map } = w.mapHeaders(Object.keys(rows[0]));
  assert.deepEqual(w.checkRequiredColumns(map, "netsea"), []);
  assert.deepEqual(w.checkRequiredColumns(w.mapHeaders(["商品名", "JANコード"]).map, "netsea").length, 2);
  const n = rows.map((r) => w.normalizeRow(r, map));
  assert.equal(n[0].landedUnitCost, 1100); // 6,600円÷6個
  assert.equal(n[0].shippingKnown, 0); // 送料の列なし＝不明（0円にしない）
  assert.equal(w.preCheck(n[0]), null);
  // 食品は商品名だけでは決めきれない場合があるので、Amazonの分類（SP-API/Keepa）でも必ず外す
  assert.equal(w.screenCandidates(n[1], [{ asin: "B0T", title: "サンプル 緑茶 500ml×24本", categoryTree: ["食品・飲料・お酒", "水・ソフトドリンク", "お茶飲料"] }]).ok.length, 0);
  assert.equal(w.preCheck({ ...n[1], name: "サンプル プロテイン ホエイ 1kg" }).status, "FOOD_OR_RESTRICTED");
  assert.equal(w.preCheck(n[2]).status, "SOLD_OUT");
  assert.equal(w.preCheck(n[3]).status, "NET_SALE_NG");
  assert.equal(w.preCheck(n[4]).status, "CONDITION");
  assert.equal(w.preCheck(n[5]).status, "NO_JAN");
  assert.ok(["LICENSE_REQUIRED", "FOOD_OR_RESTRICTED"].includes(w.preCheck(n[6]).status));
  assert.equal(w.preCheck(n[0], { amazonSale: "NO" }).status, "AMAZON_NG");
  // 属性の相違（容量違い）は外す
  const sc = w.screenCandidates(n[0], [{ asin: "B0A", title: "サンプル 保温ボトル 500ml ブラック" }, { asin: "B0B", title: "サンプル 保温ボトル 1000ml ブラック" }]);
  assert.deepEqual(sc.ok.map((c) => c.asin), ["B0A"]);
  assert.deepEqual(w.measureConflicts("マスク 50枚入", "マスク 30枚入り"), ["中身の数（50 ↔ 30）"]);
  assert.deepEqual(w.measureConflicts("洗剤 1.5L", "洗剤 1500ml 詰替"), []);
  assert.equal(w.measureConflicts("モバイルバッテリー 10000mAh", "モバイルバッテリー 20000mAh").length, 1);
  // 利益: Amazonが3個セットなら3個分で比較。送料不明は通過しても「送料確認待ち」
  const econ = { sale_price: 5000, costs_ex_buy: 1500 }; // 上限は約2,000円
  assert.equal(w.judgeProfit(n[0], { title: "サンプル 保温ボトル 500ml" }, econ).status, "UNDER_CAP_SHIP_PENDING");
  const three = w.judgeProfit(n[0], { title: "サンプル 保温ボトル 500ml 3個セット" }, econ);
  assert.equal(three.mult, 3);
  assert.equal(three.status, "OVER_CAP");
  assert.equal(w.judgeProfit({ ...n[0], shippingKnown: 1 }, { title: "サンプル 保温ボトル 500ml" }, econ).status, "UNDER_CAP");
  // 試験のまとめ: 誤一致率は目視まで未確認
  const s = w.trialSummary({ rows: 7, totalRows: 7, status: { UNDER_CAP_SHIP_PENDING: 1, OVER_CAP: 1, ATTR_MISMATCH: 1, SOLD_OUT: 1 }, keepaLookups: 2, keepaTokens: 2 });
  assert.match(s.誤一致率, /確定するものではない/);
  assert.equal(s.利益条件通過, 1);
});

test("継続供給: 数量不明は月間利益0円、単発は単発利益に分ける、費用未確認は費用込み利益なし", async () => {
  const { supplyRow, shopCount } = await import("../lib/supply-metrics.mjs");
  const base = { display_category: "VERIFIED_PROFIT", unknown_costs: null, expired_at: null, profit: 3000, supply_type: "REPEAT" };
  assert.equal(supplyRow(base).monthly_profit, 0); // 数量不明
  assert.equal(supplyRow({ ...base, monthly_procurable_evidence: 20, monthly_sellable_evidence: 10 }).monthly_profit, 30000);
  const one = supplyRow({ ...base, supply_type: "ONE_OFF", monthly_procurable_evidence: 20, monthly_sellable_evidence: 10 });
  assert.equal(one.monthly_profit, 0);
  assert.equal(one.one_off_profit, 3000);
  const apply = supplyRow({ ...base, display_category: "APPLY_CANDIDATE", unknown_costs: "inbound" });
  assert.equal(apply.unit_profit_confirmed, null);
  assert.equal(apply.monthly_profit, 0);
  assert.equal(shopCount(["yahoo:a:1", "yahoo:a:2", "rakuten:a:3", "yahoo:b:9"]), 3);
});

test("厳密な漏斗: 購入可能までは順に絞り、その先は費用と出品区分を別々に記録する（費用待ちでも申請候補・出品不可が消えない）", async () => {
  const { stageOf } = await import("../lib/strict-funnel.mjs");
  const ok = { result: "SAVED_APPLY_CANDIDATE", last_match_status: "JAN_VERIFIED", f_id: 1, cat: "APPLY_CANDIDATE", profit: 3000, profit_rate: 20, roi: 30, stress_drop10_ok: 1, stress_fee500_ok: 1, in_stock: 1, listing_status: "APPROVAL_REQUIRED", unknown_costs: "inbound" };
  assert.equal(stageOf({ ...ok, last_match_status: "MODEL_UNVERIFIED" }).reached, 0); // 旧集計で「一致0・通過1」になった型
  const a = stageOf(ok);
  assert.deepEqual([a.reached, a.cost, a.listing, a.supply], [3, "費用待ち", "申請必要", "継続未確認"]);
  const r = stageOf({ ...ok, cat: "MANUAL_REVIEW", listing_status: "RESTRICTED" });
  assert.deepEqual([r.reached, r.cost, r.listing], [3, "費用待ち", "出品不可"]); // 出品不可も表に残る
  assert.equal(stageOf({ ...ok, listing_status: null }).listing, "確認不能");
  const v = stageOf({ ...ok, cat: "VERIFIED_PROFIT", unknown_costs: null, listing_status: "ALLOWED", monthly_profit: 5000 });
  assert.deepEqual([v.cost, v.listing, v.supply], ["費用確認済み", "出品可能", "継続供給"]);
  assert.equal(stageOf({ ...ok, one_off: 1 }).supply, "単発");
  assert.equal(stageOf({ ...ok, expired_at: "x", status_reason_code: "MISMATCH" }).reached, 1);
  assert.equal(stageOf({ ...ok, in_stock: null }).reached, 2);
  assert.equal(stageOf({ result: "STALE_PRICE" }).reached, 0);
});

test("販路条件: ネット販売可はAmazon許可の証拠にしない。商品単位の禁止は仕入れ先全体の許可より優先。根拠なしは販路条件確認待ち", async () => {
  const { decideChannel } = await import("../lib/channel-terms.mjs");
  const w = await import("../lib/wholesale.mjs");
  assert.equal(decideChannel([], { jan: "4900000000011" }).status, "PENDING");
  const wideYes = { sku: null, jan: null, kind: "SUPPLIER_REPLY", amazon: "YES", evidence: "Amazon自社出品は可" };
  assert.equal(decideChannel([wideYes], { jan: "4900000000011" }).status, "AMAZON_OK");
  const itemNo = { sku: null, jan: "4900000000011", kind: "PRODUCT_PAGE", amazon: "NO", evidence: "Amazon・モール販売禁止" };
  assert.equal(decideChannel([wideYes, itemNo], { jan: "4900000000011" }).status, "AMAZON_NG");
  assert.equal(decideChannel([wideYes, itemNo], { jan: "4900000000028" }).status, "AMAZON_OK"); // 別商品には効かない
  assert.equal(decideChannel([{ ...wideYes, amazon: "NO", evidence: "モール販売禁止" }], { jan: "1" }).status, "AMAZON_NG");
  // 購入推奨に上げない理由: CSVだけだと在庫数・送料・最低注文額・販路条件が不足
  const row = w.normalizeRow(w.csvObjects("ダイレクト商品ID,商品名,JANコード,セット毎数量,セット卸額（税込）,ネット販売可\nA1,テスト,4900000000011,2,2000,可")[0], w.mapHeaders(["ダイレクト商品ID", "商品名", "JANコード", "セット毎数量", "セット卸額（税込）", "ネット販売可"]).map);
  const b = w.purchaseBlockers(row, { status: "PENDING" });
  for (const k of ["最低注文額", "送料", "在庫数", "Amazon販売条件"]) assert.ok(b.some((x) => x.includes(k)), k);
  assert.ok(!b.some((x) => x.includes("税込ロット額")));
  assert.equal(w.purchaseBlockers({ ...row, minOrder: "5000円", shippingKnown: 1, stockQty: 10 }, { status: "AMAZON_OK" }).length, 0);
  // 見本: 利益通過は全件、他は種類ごとに抽出
  const pools = { profit: [{ jan: "1", 卸の商品名: "a" }, { jan: "2", 卸の商品名: "b" }], ATTR_MISMATCH: Array.from({ length: 15 }, (_, i) => ({ jan: "x" + i, 卸の商品名: "m" })), PACK_MISMATCH: [], MULTI_ASIN: [], CONDITION: [], OVER_CAP: [], packWords: [] };
  const sm = w.pickSamples(pools);
  assert.equal(sm.filter((x) => x.抽出理由.includes("全件")).length, 2);
  assert.equal(sm.filter((x) => x.抽出理由.includes("属性")).length, 10);
});

test("月の確定利益: 販売実績なしは「記録上0円・検証未開始」、費用が1つでも未取得なら確定しない、全部そろえば確定", async () => {
  const { computeMonth } = await import("../lib/realized-profit.mjs");
  assert.equal(computeMonth("2026-10", [], []).status, "NOT_STARTED");
  assert.match(computeMonth("2026-10", [], []).label, /記録上0円・検証未開始/);
  const sale = { posted_on: "2026/10/05 10:00:00 JST", sku: "S1", txn_type: "注文", qty: 2, product_sales: 20000, shipping_credits: 0, promo: 0, selling_fees: -2000, fba_fees: -900, other_fees: 0, total: 17100 };
  const buy = { purchased_on: "2026-10-01", sku: "S1", qty: 5, unit_cost: 6000, shipping: 500, other_cost: 100 };
  const r1 = computeMonth("2026-10", [sale], [buy]);
  assert.equal(r1.status, "INCOMPLETE"); // 納品送料・保管料の記録なし
  assert.equal(r1.profit, null);
  assert.ok(r1.missing.some((x) => x.includes("FBA納品送料")) && r1.missing.some((x) => x.includes("保管料")));
  const inbound = { posted_on: "2026/10/03", sku: "", txn_type: "FBA納品手数料（パートナーキャリア）", qty: 0, total: -600 };
  const storage = { posted_on: "2026/10/31", sku: "", txn_type: "FBA在庫保管手数料", qty: 0, total: -50 };
  const r2 = computeMonth("2026-10", [sale, inbound, storage], [buy]);
  assert.equal(r2.status, "CONFIRMED");
  // 20000 − 2000 − 900 − 600 − 50 − 仕入原価2個12000 − 仕入送料200 − 梱包費40 = 4210
  assert.equal(r2.profit, 4210);
  const r3 = computeMonth("2026-10", [sale, inbound, storage], [{ ...buy, shipping: null }]);
  assert.ok(r3.missing.some((x) => x.includes("仕入送料")));
  const r4 = computeMonth("2026-10", [sale, inbound, storage], [{ ...buy, qty: 1 }]);
  assert.ok(r4.missing.some((x) => x.includes("仕入原価")));
});
