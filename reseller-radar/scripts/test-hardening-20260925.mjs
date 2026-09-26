// 2026-09-25 修正の回帰試験（認証・設定の許可リスト・取得失敗判定・規約ポリシー・公式API・状態・候補選択・キュー・実現利益）
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// DBは隔離した一時ファイル（本番に触れない）
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rr-test-"));
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;
process.env.DATA_DIR = tmp;

const env = { SESSION_SECRET: "x".repeat(40) };

test("セッション: 正しい署名は通り、改ざん・期限切れ・鍵なしは拒否", async () => {
  const { signSession, verifySession } = await import("../lib/session.mjs");
  const tok = await signSession({}, env);
  assert.ok(await verifySession(tok, {}, env));
  const [p, s] = tok.split(".");
  assert.equal(await verifySession(p + "x." + s, {}, env), null);
  assert.equal(await verifySession(tok, { now: Date.now() + 13 * 3600 * 1000 }, env), null);
  assert.equal(await verifySession(tok, {}, { SESSION_SECRET: "short" }), null);
  assert.equal(await verifySession(tok, {}, { SESSION_SECRET: "y".repeat(40) }), null);
});

test("認証: パスワードはscryptで照合、未設定なら全員拒否(401)", async () => {
  const { hashPassword, verifyPassword, requireAdmin } = await import("../lib/auth.mjs");
  const { signSession } = await import("../lib/session.mjs");
  const h = hashPassword("correct horse");
  assert.ok(verifyPassword("correct horse", h));
  assert.ok(!verifyPassword("wrong", h));
  const e2 = { ...env, ADMIN_PASSWORD_HASH: h };
  const noCookie = await requireAdmin(new Request("https://x/api/settings"), e2);
  assert.equal(noCookie.status, 401);
  const tok = await signSession({}, e2);
  const ok = await requireAdmin(new Request("https://x/api/settings", { headers: { cookie: `rr_session=${tok}` } }), e2);
  assert.equal(ok, null);
  const unconfigured = await requireAdmin(new Request("https://x/api/settings", { headers: { cookie: `rr_session=${tok}` } }), { SESSION_SECRET: env.SESSION_SECRET });
  assert.equal(unconfigured.status, 401);
});

test("設定: 秘密は返さず・書かせない（許可リスト）", async () => {
  const { pickPublicSettings, validateSettingsUpdate } = await import("../lib/settings-policy.mjs");
  const pub = pickPublicSettings({ keepa_key: "SECRET", sp_client_secret: "S", referral_rate: "10", admin_password_hash: "h" });
  assert.deepEqual(Object.keys(pub), ["referral_rate"]);
  const v = validateSettingsUpdate({ keepa_key: "x", referral_rate: "12" });
  assert.equal(v.ok, false);
  assert.ok(v.errors.join().includes("keepa_key"));
  assert.equal(validateSettingsUpdate({ inbound_ship_per_unit: "" }).values.inbound_ship_per_unit, "");
  assert.equal(validateSettingsUpdate({ packing_per_unit: "-1" }).ok, false);
});

test("取得判定: 実例のブロック画面(HTTP200)は失敗、0件表示は正当な0件", async () => {
  const { classifyFetchedPage, FETCH_OUTCOME } = await import("../lib/fetch-guard.mjs");
  const yahooBlock = "<html><head><title> Yahoo! JAPAN - ご覧になろうとしているページは現在表示できません。 </title></head><body>" + "x".repeat(3500) + "</body></html>";
  assert.equal(classifyFetchedPage({ url: "https://shopping.yahoo.co.jp/search?p=a", html: yahooBlock }).outcome, FETCH_OUTCOME.BLOCKED);
  const akamai = "<html><head></head><body>Reference #18.4cd02e17.1790306315.ce93522d</body></html>";
  assert.equal(classifyFetchedPage({ url: "https://search.rakuten.co.jp/search/mall/a/", html: akamai }).outcome, FETCH_OUTCOME.BLOCKED);
  const noStruct = "<html><body>" + "y".repeat(5000) + "</body></html>";
  assert.equal(classifyFetchedPage({ url: "https://shopping.yahoo.co.jp/search?p=a", html: noStruct }).outcome, FETCH_OUTCOME.NO_STRUCTURE);
  const empty = '<html><script id="__NEXT_DATA__">{}</script><body>' + "z".repeat(3000) + "該当する商品が見つかりません</body></html>";
  assert.equal(classifyFetchedPage({ url: "https://shopping.yahoo.co.jp/search?p=a", html: empty }).outcome, FETCH_OUTCOME.EMPTY_RESULT);
  assert.equal(classifyFetchedPage({ url: "https://x", httpStatus: 503, html: "" }).outcome, FETCH_OUTCOME.FETCH_ERROR);
  assert.equal(classifyFetchedPage({ url: "https://x", html: "a".repeat(3000), extractedCount: 5 }).outcome, FETCH_OUTCOME.OK);
});

test("規約ポリシー: 楽天HTMLは常に不可・APIは認証情報があるときだけ・未確認HTMLは所有者許可時のみ", async () => {
  const { resolveAccess, detailPageAllowed } = await import("../lib/source-policy.mjs");
  assert.equal(resolveAccess(3, {}).method, null);
  assert.equal(resolveAccess(3, {}).status, "WAITING_CREDENTIALS");
  assert.equal(resolveAccess(3, { SOURCE_HTML_ALLOWED: "3" }).method, null, "楽天は許可リストに入れてもHTML不可");
  assert.equal(resolveAccess(3, { RAKUTEN_APP_ID: "a", RAKUTEN_ACCESS_KEY: "b" }).method, "api");
  assert.equal(resolveAccess(4, {}).status, "WAITING_CREDENTIALS");
  assert.equal(resolveAccess(4, { YAHOO_CLIENT_ID: "c" }).kind, "yahoo");
  assert.equal(resolveAccess(8, {}).status, "TERMS_UNVERIFIED");
  assert.equal(resolveAccess(8, { SOURCE_HTML_ALLOWED: "8" }).method, "html");
  assert.equal(detailPageAllowed("https://item.rakuten.co.jp/shop/x/", { SOURCE_HTML_ALLOWED: "3,4" }), false);
});

test("公式API: 楽天の送料込み/送料別・バリエーション価格幅・Yahooの送料無料/JAN/在庫を正しく変換", async () => {
  const { normalizeRakutenItem, normalizeYahooItem, keywordFromTaskUrl } = await import("../lib/sources/official-api.mjs");
  const r = normalizeRakutenItem({ itemName: "CORSAIR RM850x", itemPrice: 20922, itemUrl: "https://item.rakuten.co.jp/jism/x/", itemCode: "jism:x", shopName: "ジェイズ", postageFlag: 0, availability: 1, itemPriceMin1: 20922, itemPriceMax1: 20922 });
  assert.equal(r.price, 20922);
  assert.equal(r.shipping.status, "KNOWN");
  assert.equal(r.inStock, true);
  assert.equal(r.variantUnresolved, false);
  const r2 = normalizeRakutenItem({ itemName: "色違い", itemPrice: 1980, itemUrl: "https://item.rakuten.co.jp/a/b/", itemCode: "a:b", postageFlag: 1, availability: 1, itemPriceMin1: 1980, itemPriceMax1: 2980 });
  assert.equal(r2.variantUnresolved, true);
  assert.equal(r2.shipping.status, "UNKNOWN");
  const y = normalizeYahooItem({ name: "IO DATA SSD", url: "https://store.shopping.yahoo.co.jp/s/x.html", price: 37828, janCode: "4957180188324", inStock: true, condition: "new", shipping: { code: 2 }, seller: { sellerId: "s", name: "S" }, code: "s_x" });
  assert.equal(y.jan, "4957180188324");
  assert.equal(y.shipping.amount, 0);
  const y2 = normalizeYahooItem({ name: "n", url: "https://u", price: 100, shipping: { code: 3 }, inStock: false });
  assert.equal(y2.shipping.status, "UNKNOWN");
  assert.equal(y2.inStock, false);
  // 実際の応答（2026-09-25 実測）は {Items:[{…}]}（formatVersion=2）。Item で包まれる形にも対応
  assert.equal(normalizeRakutenItem({ Item: { itemName: "x", itemPrice: 13800, itemUrl: "https://item.rakuten.co.jp/a/b/", itemCode: "a:b", postageFlag: 0, availability: 1 } }).price, 13800);
  assert.equal(keywordFromTaskUrl("https://search.rakuten.co.jp/search/mall/ASUS%20%E3%83%AB%E3%83%BC%E3%82%BF%E3%83%BC/?used=0"), "ASUS ルーター");
  assert.equal(keywordFromTaskUrl("https://shopping.yahoo.co.jp/search?p=%E3%82%BB%E3%83%BC%E3%83%AB&used=0"), "セール");
});

test("状態: 監査の実例（箱破損・アウトレット展示品・B品・並行輸入・予約）を検出", async () => {
  const { conditionCodes } = await import("../lib/condition.mjs");
  assert.ok(conditionCodes("TP-Link TL-SG1048【箱破損・未使用品】").includes("BOX_DAMAGE"));
  assert.ok(conditionCodes("【アウトレット 展示品・保証書なし】AT-LP8X").includes("DISPLAY"));
  assert.ok(conditionCodes("◆【アウトレット・B品】オイルヒーター").includes("B_GRADE"));
  assert.ok(conditionCodes("Crucial BX500 並行輸入品").includes("IMPORT"));
  assert.ok(conditionCodes("(9月16日発売予定/予約分)タミヤ").includes("PREORDER"));
  assert.ok(conditionCodes("E6319YO ◆0830_4凹【アウトレット品】").includes("BOX_DAMAGE"));
  assert.deepEqual(conditionCodes("Razer BlackShark V2 X ヘッドセット"), []);
});

test("名前検索: 候補を全件評価し、先頭の別容量品ではなく一致する候補を選ぶ／複数残れば要確認", async () => {
  const { selectBestCandidate, packMismatch } = await import("../lib/amazon.js");
  const list = [
    { asin: "A1", title: "SanDisk Ultra microSDXC 256GB SDSQUAC-256G", eanList: [], model: null },
    { asin: "A2", title: "SanDisk Ultra microSDXC 128GB SDSQUAC-128G", eanList: [], model: "SDSQUAC-128G" },
  ];
  const sel = selectBestCandidate({ name: "サンディスク microSDXC 128GB SDSQUAC-128G" }, list);
  assert.equal(sel.chosen.asin, "A2");
  assert.equal(sel.evaluated, 2);
  const amb = selectBestCandidate({ name: "Anker 充電器 USB-C" }, [
    { asin: "B1", title: "Anker 充電器 USB-C 65W" },
    { asin: "B2", title: "Anker 充電器 USB-C 30W" },
  ]);
  assert.ok(amb.status === "NAME_AMBIGUOUS" || amb.chosen === null || amb.status !== "MODEL_VERIFIED");
  // 単品 ↔ 3本セット（ぺんてる実例）
  assert.equal(packMismatch("ぺんてる オレンズAT デュアルグリップタイプ", { title: "（まとめ買い）ぺんてる オレンズAT 【3本セット】" }), true);
  assert.equal(packMismatch("Razer BlackShark V2 X", { title: "Razer BlackShark V2 X", numberOfItems: 1 }), false);
});

test("キュー: 予算で区切っても未処理は残り、次回は古い順に続きから処理する", async () => {
  const db = await import("../lib/db.js");
  const { processQueue, createBudget, queueStats } = await import("../lib/pipeline.mjs");
  await db.run("DELETE FROM crawl_queue");
  for (let i = 1; i <= 3; i++) {
    await db.run(
      "INSERT INTO crawl_queue (offer_key, task_id, supplier_id, source, payload_json, price, status, enqueued_at) VALUES (?, 1, 3, 'rakuten_api', ?, 1000, 'pending', datetime('now', ?))",
      [`k${i}`, JSON.stringify({ offerKey: `k${i}`, name: `商品${i}`, price: 1000, inStock: false }), `-${10 - i} minutes`]
    );
  }
  const r1 = await processQueue(createBudget({ maxMs: 60000, maxItems: 1, tokenFloor: 0 }));
  assert.equal(r1.processed, 1);
  assert.equal(r1.stopReason, "ITEM_BUDGET");
  const done1 = await db.get("SELECT offer_key FROM crawl_queue WHERE status='done'");
  assert.equal(done1.offer_key, "k1", "最も古いものから処理");
  assert.equal((await queueStats()).pending, 2);
  const r2 = await processQueue(createBudget({ maxMs: 60000, tokenFloor: 0 }));
  assert.equal(r2.processed, 2);
  assert.equal(r2.stopReason, "QUEUE_EMPTY");
  assert.equal(r2.counts.SOLD_OUT, 2);
});

test("取得: 認証情報が無い取得元は『認証待ち』として記録し、0件を正常終了にしない", async () => {
  const db = await import("../lib/db.js");
  const { fetchTask } = await import("../lib/pipeline.mjs");
  delete process.env.RAKUTEN_APP_ID;
  const r = await fetchTask({ id: 999, supplier_id: 3, url: "https://search.rakuten.co.jp/search/mall/NETGEAR/", name: "楽天 NETGEAR" });
  assert.equal(r.outcome, "WAITING_CREDENTIALS");
  const log = await db.get("SELECT outcome FROM source_fetch_log WHERE task_id = 999 ORDER BY id DESC LIMIT 1");
  assert.equal(log.outcome, "WAITING_CREDENTIALS");
});

test("実現利益: 先入先出で原価を引き、仕入れ記録の無い販売があれば確定しない", async () => {
  const db = await import("../lib/db.js");
  const { importPurchases, importAmazonReport, realizedProfitByMonth } = await import("../lib/ledger.mjs");
  await db.run("DELETE FROM purchases");
  await db.run("DELETE FROM sales_ledger");
  const p = await importPurchases("purchased_on,asin,sku,qty,unit_cost,shipping,other_cost\n2026-09-01,B1,SKU1,2,1000,200,0\n");
  assert.equal(p.imported, 1);
  const amazon = [
    '"説明行"',
    '"日付/時間","決済番号","トランザクションの種類","注文番号","SKU","説明","数量","商品売上","手数料","FBA 手数料","合計"',
    '"2026/09/10 10:00:00 JST","1","注文","o1","SKU1","x","1","3,000","-300","-400","2,300"',
    '"2026/09/12 10:00:00 JST","1","注文","o2","SKU9","y","1","5,000","-500","-400","4,100"',
  ].join("\n");
  const a = await importAmazonReport(amazon);
  assert.equal(a.imported, 2);
  assert.equal((await importAmazonReport(amazon)).skipped, 2, "同じ行は二重に取り込まない");
  const m = (await realizedProfitByMonth()).find((x) => x.month === "2026-09");
  assert.equal(m.units_sold, 2);
  assert.equal(m.cogs, 1100);
  assert.equal(m.realized_profit, null, "SKU9 の原価が無いので確定しない");
  assert.equal(m.purchases_cash, 2200);
});

test("高速化: 型番が取れる商品は型番で検索（店舗間で共有）・型番らしくない語は使わない", async () => {
  const { modelSearchTerm } = await import("../lib/amazon.js");
  assert.equal(modelSearchTerm("CORSAIR｜コルセア 電源ユニット RM850x -2024- Cybenetics Gold ATX3.1 850W（ブラック） CP-9020270-JP").term, "CP-9020270-JP");
  assert.equal(modelSearchTerm("ネットギア NETGEAR ギガビット8ポート アンマネージプラススイッチ GS308E-300JPS").key, "gs308e300jps");
  assert.equal(modelSearchTerm("Hape ハペ E0347 ウォーク ア ロング パピー 1歳 木製"), null, "短い・確度の低いコードは使わない");
});

test("高速化: 状態が悪い商品はKeepaを使う前に外す（照合前除外）", async () => {
  const db = await import("../lib/db.js");
  const { processQueueItem } = await import("../lib/pipeline.mjs");
  const r = await processQueueItem({ task_id: 1, supplier_id: 4, payload_json: JSON.stringify({ name: "TP-Link TL-SG1048【箱破損・未使用品】", price: 12870, inStock: true }) });
  assert.equal(r.code, "CONDITION_SKIP");
});

test("並行処理: 件数の予算を超えて取り出さない・中断した processing は次回 pending に戻る", async () => {
  const db = await import("../lib/db.js");
  const { processQueue, createBudget } = await import("../lib/pipeline.mjs");
  await db.run("DELETE FROM crawl_queue");
  for (let i = 1; i <= 5; i++) {
    await db.run("INSERT INTO crawl_queue (offer_key, task_id, supplier_id, source, payload_json, price, status, enqueued_at) VALUES (?, 1, 3, 'rakuten_api', ?, 1000, 'pending', datetime('now', ?))", [`p${i}`, JSON.stringify({ offerKey: `p${i}`, name: `商品${i}`, price: 1000, inStock: false }), `-${10 - i} minutes`]);
  }
  await db.run("UPDATE crawl_queue SET status='processing', processed_at=datetime('now','-2 hours') WHERE offer_key='p5'");
  const r1 = await processQueue(createBudget({ maxMs: 60000, maxItems: 2, tokenFloor: 0 }));
  assert.equal(r1.processed, 2);
  const r2 = await processQueue(createBudget({ maxMs: 60000, tokenFloor: 0 }));
  assert.equal(r2.processed, 3, "中断した p5 も再開して処理する");
  assert.equal((await db.get("SELECT COUNT(*) c FROM crawl_queue WHERE status='done'")).c, 5);
});

test("取り出し順: 優先度（JANあり等）の高い順に取りつつ、最も古い商品も毎回1件は進める（探索枠）", async () => {
  const db = await import("../lib/db.js");
  const { processQueue, createBudget } = await import("../lib/pipeline.mjs");
  const { priorityOf } = await import("../lib/route.mjs");
  await db.run("DELETE FROM crawl_queue");
  // 2026-09-26: 優先度は取得時（enqueue）に付く。ここでは同じ計算で付けて入れる。
  const add = (k, jan, min) => {
    const it = { offerKey: k, name: k, price: 1000, inStock: false, jan };
    return db.run("INSERT INTO crawl_queue (offer_key, task_id, supplier_id, source, payload_json, price, status, enqueued_at, priority) VALUES (?, 1, 3, 'x', ?, 1000, 'pending', datetime('now', ?), ?)", [k, JSON.stringify(it), `-${min} minutes`, priorityOf(it, "NORMAL")]);
  };
  await add("old-nojan-1", null, 50); await add("old-nojan-2", null, 40); await add("new-jan-1", "4901234567894", 5); await add("new-jan-2", "4901234567895", 4);
  await processQueue(createBudget({ maxMs: 60000, maxItems: 3, tokenFloor: 0 }));
  const done = (await db.all("SELECT offer_key FROM crawl_queue WHERE status='done' ORDER BY offer_key")).map((r) => r.offer_key);
  assert.deepEqual(done, ["new-jan-1", "new-jan-2", "old-nojan-1"]);
});

test("取得しすぎ防止: 48時間以上未処理の商品は stale にし、再取得されたら pending に戻る", async () => {
  const db = await import("../lib/db.js");
  const { markStaleQueue } = await import("../lib/pipeline.mjs");
  await db.run("DELETE FROM crawl_queue");
  await db.run("INSERT INTO crawl_queue (offer_key, task_id, supplier_id, source, payload_json, price, status, last_seen_at) VALUES ('old', 1, 4, 'yahoo_api', '{}', 1000, 'pending', datetime('now','-3 days'))");
  await db.run("INSERT INTO crawl_queue (offer_key, task_id, supplier_id, source, payload_json, price, status, last_seen_at) VALUES ('new', 1, 4, 'yahoo_api', '{}', 1000, 'pending', datetime('now'))");
  assert.equal(await markStaleQueue(), 1);
  assert.equal((await db.get("SELECT status FROM crawl_queue WHERE offer_key='old'")).status, "stale");
  assert.equal((await db.get("SELECT status FROM crawl_queue WHERE offer_key='new'")).status, "pending");
});

test("照合し直して条件を満たさなくなったら、以前の候補を理由つきで失効させる", async () => {
  const db = await import("../lib/db.js");
  const { processQueue, createBudget } = await import("../lib/pipeline.mjs");
  await db.run("DELETE FROM crawl_queue");
  await db.run("INSERT INTO findings (offer_key, asin, product_name, display_category, profit) VALUES ('re1', 'B0TEST', 'x', 'MANUAL_REVIEW', 5000)");
  await db.run("INSERT INTO crawl_queue (offer_key, task_id, supplier_id, source, payload_json, price, status) VALUES ('re1', 1, 4, 'yahoo_api', ?, 1000, 'pending')", [JSON.stringify({ offerKey: "re1", name: "x", price: 1000, inStock: false })]);
  await processQueue(createBudget({ maxMs: 60000, tokenFloor: 0 }));
  const f = await db.get("SELECT display_category, status_reason_code FROM findings WHERE offer_key='re1'");
  assert.equal(f.display_category, "EXPIRED");
  assert.equal(f.status_reason_code, "SOLD_OUT");
});
