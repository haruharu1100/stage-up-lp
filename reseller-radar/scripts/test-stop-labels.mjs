// 区切り理由コードの読み替え（2026-12-24 KEEPA_TOKENS → KEEPA_QUOTA_LOW の改名の安全網）
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { STOP_ALIAS, resolveStopCode, stopLabel } from "../lib/stop-labels.mjs";

const LABELS = { KEEPA_QUOTA_LOW: "残量で区切り", TIME_BUDGET: "時間で区切り" };

test("1 古い名前は今の名前に読み替わる", () => {
  assert.equal(resolveStopCode("KEEPA_TOKENS"), "KEEPA_QUOTA_LOW");
  assert.equal(stopLabel(LABELS, "KEEPA_TOKENS"), "残量で区切り");
  // 新旧どちらでも同じ見出しが出る
  assert.equal(stopLabel(LABELS, "KEEPA_TOKENS"), stopLabel(LABELS, "KEEPA_QUOTA_LOW"));
});

test("2 読み替えの要らないコードはそのまま", () => {
  assert.equal(resolveStopCode("TIME_BUDGET"), "TIME_BUDGET");
  assert.equal(stopLabel(LABELS, "TIME_BUDGET"), "時間で区切り");
});

test("3 見出しの無いコードはコードのまま出す（作り話をしない）", () => {
  assert.equal(stopLabel(LABELS, "NANDESORE"), "NANDESORE");
  assert.equal(resolveStopCode("NANDESORE"), "NANDESORE");
});

test("4 空・未設定は空文字", () => {
  assert.equal(stopLabel(LABELS, null), "");
  assert.equal(stopLabel(LABELS, undefined), "");
  assert.equal(stopLabel(LABELS, ""), "");
});

test("5 出す側のコードと、受ける側の見出し表が一致している（改名の取り残し検出）", () => {
  const emitted = fs.readFileSync(new URL("../lib/pipeline.mjs", import.meta.url), "utf8");
  // 出す側が古い名前に戻っていないこと
  assert.ok(emitted.includes('stopReason = "KEEPA_QUOTA_LOW"'), "lib/pipeline.mjs が今の名前を出していない");
  assert.ok(!/stopReason = "KEEPA_TOKENS"/.test(emitted), "lib/pipeline.mjs が古い名前を出している");

  for (const f of ["../app/page.js", "../scripts/search-worker.mjs"]) {
    const s = fs.readFileSync(new URL(f, import.meta.url), "utf8");
    assert.ok(/KEEPA_QUOTA_LOW:/.test(s), `${f} の見出し表に今の名前が無い`);
    assert.ok(!/KEEPA_TOKENS:/.test(s), `${f} の見出し表に古い名前が残っている`);
    assert.ok(s.includes("stop-labels.mjs"), `${f} が読み替えを通していない`);
  }
});

test("6 読み替え表の中身（増やすときは必ずここも増やす）", () => {
  assert.equal(STOP_ALIAS.size, 1);
  assert.equal(STOP_ALIAS.get("KEEPA_TOKENS"), "KEEPA_QUOTA_LOW");
});
