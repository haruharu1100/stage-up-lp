import { requireAdmin } from "@/lib/auth.mjs";
import { NextResponse } from "next/server";
import {
  enqueueSearchRun,
  getRun,
  getLatestRun,
  getActiveRun,
  summarizeRun,
  isOneClickEnabled,
  getSearchEngineMode,
  cancelRun,
} from "@/lib/search-runs";

export const runtime = "nodejs";
export const maxDuration = 30;

// POST /api/search … 「利益商品を検索」を1回押すと、検索“依頼”を投入して即返す（202）。
//   実処理はMac常駐ワーカーが行う＝ブラウザを閉じても検索は継続する。
//   二重クリック/cron/定期巡回の重複投入は enqueue 側で1件に束ねる（排他）。
export async function POST(req) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const enabled = await isOneClickEnabled();
  if (!enabled) {
    // 機能フラグOFF＝旧経路へ戻す指示。UIは従来の手動巡回にフォールバックする。
    return NextResponse.json(
      { error: "1ボタン検索は無効化されています（旧巡回をご利用ください）。", disabled: true },
      { status: 409 }
    );
  }
  const body = await req.json().catch(() => ({}));
  const source = body && body.source ? String(body.source).slice(0, 20) : "ui";
  const mode = await getSearchEngineMode();
  const res = await enqueueSearchRun({ source, mode });
  const run = await getRun(res.runId);
  return NextResponse.json(
    { runId: res.runId, reused: res.reused, run: await summarizeRun(run) },
    { status: res.reused ? 200 : 202 }
  );
}

// GET /api/search?id=123 … 依頼の進捗を返す（idなしなら実行中→最新の順で返す）。
//   画面はこれをポーリングして進捗バー＆状態を表示する（候補自体は /api/findings で取得）。
export async function GET(req) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const { searchParams } = new URL(req.url);
  const id = searchParams.get("id");
  let run = null;
  if (id) {
    run = await getRun(Number(id));
  } else {
    run = (await getActiveRun()) || (await getLatestRun());
  }
  if (!run) return NextResponse.json({ run: null });
  return NextResponse.json({ run: await summarizeRun(run) });
}

// DELETE /api/search?id=123 … 検索を取り消す（実行中なら次の1件の前で止まる。結果は保存済み）。
export async function DELETE(req) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const { searchParams } = new URL(req.url);
  const id = Number(searchParams.get("id") || 0);
  if (!id) return NextResponse.json({ error: "id が必要です。" }, { status: 400 });
  await cancelRun(id);
  return NextResponse.json({ run: await summarizeRun(await getRun(id)) });
}
