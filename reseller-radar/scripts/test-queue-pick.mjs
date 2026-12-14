// 待ち行列の取り出し（pickOne）の回帰テスト。
// 2026-12-14 実測: ANY枠の get(...) に await が無く Promise（常に真）が返るため
// 「|| 逆引きへの代替」が一生動かず、逆引き(REVERSE)だけが溜まると永久に0件になっていた。
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "os";
import path from "path";
import fs from "fs";
import { after } from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "queue-pick-test-"));
process.env.DATA_DIR = TMP;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;

const { pickOne } = await import("../lib/pipeline.mjs");
const { run } = await import("../lib/db.js");

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
});

async function addRow({ id, route, allocClass, priority = 0 }) {
  await run(
    `INSERT INTO crawl_queue (id, offer_key, task_id, supplier_id, supplier_name, source, payload_json, price, status, enqueued_at, last_seen_at, route, priority, alloc_class)
     VALUES (?, ?, NULL, 1, 'テスト店', 'test', '{}', 1000, 'pending', datetime('now'), datetime('now'), ?, ?, ?)`,
    [id, `offer-${id}`, route, priority, allocClass]
  );
}

test("逆引き(REVERSE)だけが溜まっているとき、ANY枠でも代替で取り出せる", async () => {
  await run("DELETE FROM crawl_queue");
  await addRow({ id: 9001, route: "REVERSE", allocClass: "REVERSE" });
  const r = await pickOne("ANY", []);
  assert.ok(r, "ANY枠が0件でも逆引きへ代替して1件取れること（await漏れだとここで undefined になる）");
  assert.equal(r.id, 9001);
  assert.equal(r.route, "REVERSE");
});

test("ANY枠に該当があるときは、そちらを先に取り出す", async () => {
  await run("DELETE FROM crawl_queue");
  await addRow({ id: 9002, route: "REVERSE", allocClass: "REVERSE", priority: 999 });
  await addRow({ id: 9003, route: "NORMAL", allocClass: "EXPLORE", priority: 1 });
  const r = await pickOne("ANY", []);
  assert.equal(r.id, 9003, "逆引きは ANY 枠では対象外。通常経路が優先されること");
});

test("除外IDを渡すとその行は取り出さない", async () => {
  await run("DELETE FROM crawl_queue");
  await addRow({ id: 9004, route: "REVERSE", allocClass: "REVERSE" });
  const r = await pickOne("ANY", [9004]);
  assert.equal(r ?? null, null);
});

test("REVERSE枠を直接指定しても取り出せる（代替表の先頭）", async () => {
  await run("DELETE FROM crawl_queue");
  await addRow({ id: 9005, route: "REVERSE", allocClass: "REVERSE" });
  const r = await pickOne("REVERSE", []);
  assert.equal(r.id, 9005);
});

test("取り出せる行が1件も無ければ null/undefined を返す（Promiseを返さない）", async () => {
  await run("DELETE FROM crawl_queue");
  const r = await pickOne("ANY", []);
  assert.equal(r ?? null, null);
});

test("last_seen_at が23時間より古い逆引きの行は取り出さない（元の設計どおり）", async () => {
  await run("DELETE FROM crawl_queue");
  await run(
    `INSERT INTO crawl_queue (id, offer_key, task_id, supplier_id, supplier_name, source, payload_json, price, status, enqueued_at, last_seen_at, route, priority, alloc_class)
     VALUES (9006, 'offer-9006', NULL, 1, 'テスト店', 'test', '{}', 1000, 'pending', datetime('now'), datetime('now','-30 hours'), 'REVERSE', 0, 'REVERSE')`
  );
  const r = await pickOne("ANY", []);
  assert.equal(r ?? null, null, "鮮度切れの行は代替でも拾わないこと");
});

test("逆引きだけが溜まった状態でも、待ち行列は QUEUE_EMPTY にならない（claimBatch を通す）", async () => {
  await run("DELETE FROM crawl_queue");
  for (const id of [9101, 9102, 9103]) {
    await run(
      `INSERT INTO crawl_queue (id, offer_key, task_id, supplier_id, supplier_name, source, payload_json, price, status, enqueued_at, last_seen_at, route, priority, alloc_class)
       VALUES (?, ?, NULL, 1, 'テスト店', 'test', '{}', 1000, 'pending', datetime('now'), datetime('now'), 'REVERSE', 0, 'REVERSE')`,
      [id, `offer-${id}`]
    );
  }
  // claimBatch と同じ取り出し方（20枠のうち ANY 枠）を3回まわして、1件も取れない状態にならないことを見る
  const got = [];
  for (let i = 0; i < 3; i++) {
    const r = await pickOne("ANY", got);
    assert.ok(r, `${i + 1}回目で取り出せなくなった（ここが止まると QUEUE_EMPTY で永久に0件になる）`);
    got.push(r.id);
  }
  assert.deepEqual([...got].sort(), [9101, 9102, 9103]);
});
