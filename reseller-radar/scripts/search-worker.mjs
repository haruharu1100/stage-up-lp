// =====================================================================
// Mac常駐ワーカー：1ボタン検索の依頼(search_runs)を取得して実行する。（Ver3.0 §11）
// ---------------------------------------------------------------------
//   - 依頼キューをポーリングし、queued（またはリース切れのrunning）をアトミックに取得。
//   - 取得したら有効タスクを順に巡回し、1タスクごとに心拍＋進捗を書く
//     ＝ブラウザを閉じても検索は継続し、画面はポーリングで候補を順次表示できる。
//   - Mac停止・通信断でリースが切れた依頼は、再起動後にこのワーカーが安全に再開する。
//   - 二重起動は search_runs のリースで排他される（別ワーカーが同じ依頼を取れない）。
//
// 実行: node scripts/search-worker.mjs
// launchd（com.reseller-radar.search-worker）から常駐起動する。
// =====================================================================

import os from "os";
import {
  claimNextRun,
  heartbeatRun,
  completeRun,
  failRun,
  RUN_STATUS,
} from "../lib/search-runs.mjs";
import { runEnabledTasksOnce } from "../lib/crawler.js";

const OWNER = `${os.hostname()}#${process.pid}`;
const LEASE_MS = parseInt(process.env.SEARCH_LEASE_MS || "180000", 10) || 180000; // 3分
const POLL_MS = parseInt(process.env.SEARCH_POLL_MS || "5000", 10) || 5000; // 5秒間隔で依頼確認
const IDLE_LOG_EVERY = 60; // 無依頼ログは60回に1回だけ（ログ肥大を防ぐ）

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = () => new Date().toLocaleString("ja-JP", { hour12: false });
let idleTicks = 0;
let stopping = false;

process.on("SIGTERM", () => {
  stopping = true;
});
process.on("SIGINT", () => {
  stopping = true;
});

async function processRun(run) {
  console.log(`==== ${ts()} 検索依頼 #${run.id} を取得（owner=${OWNER}）====`);
  const errors = [];
  try {
    const { totals, summary, budgetStop } = await runEnabledTasksOnce(async (p) => {
      // 1タスクごとにリース延長＋進捗更新（画面へ順次反映される土台）。
      const ok = await heartbeatRun(run.id, OWNER, LEASE_MS, {
        total_tasks: p.total,
        done_tasks: p.done,
        extracted: p.extracted,
        matched: p.matched,
        notified: p.notified,
        message:
          p.phase === "start"
            ? "検索を開始しました。"
            : `巡回中… ${p.done}/${p.total}（直近: ${p.lastTask || ""}）`,
      });
      if (!ok) {
        // リースを失った（別ワーカーが再開 or 取消）＝これ以上進めない。
        throw new Error("LEASE_LOST");
      }
    });

    for (const s of summary) {
      if (s.errors && s.errors.length) errors.push(...s.errors);
    }
    const uniqueErrors = [...new Set(errors)].slice(0, 20);
    // 共有予算で途中打ち切りした場合は、その理由を分かりやすく添える（正常終了扱い）。
    const budgetNote = budgetStop
      ? budgetStop === "tokens"
        ? "（Amazon照合の残枠が少なくなったため、今回はここで安全に打ち切りました。次回に続きを探します）"
        : budgetStop === "time"
        ? "（時間の上限に達したため、今回はここで打ち切りました。次回に続きを探します）"
        : "（1回の探索上限に達したため、今回はここで打ち切りました）"
      : "";
    await completeRun(run.id, OWNER, {
      total_tasks: totals.total,
      done_tasks: totals.done,
      extracted: totals.extracted,
      matched: totals.matched,
      notified: totals.notified,
      message: `検索完了：${totals.done}タスクを巡回、照合${totals.matched}件、通知${totals.notified}件。${budgetNote}`,
      errors_json: JSON.stringify(uniqueErrors),
    });
    console.log(
      `==== ${ts()} 検索依頼 #${run.id} 完了（巡回${totals.done}/${totals.total} 照合${totals.matched} 通知${totals.notified}）====`
    );
  } catch (e) {
    const msg = e && e.message === "LEASE_LOST" ? "リースを失ったため中断（別処理が引き継ぎます）" : e.message || String(e);
    if (e && e.message === "LEASE_LOST") {
      console.log(`==== ${ts()} 検索依頼 #${run.id} リース喪失で中断 ====`);
      return; // status は他ワーカーが再開するので触らない
    }
    await failRun(run.id, OWNER, msg);
    console.log(`==== ${ts()} 検索依頼 #${run.id} 失敗: ${msg} ====`);
  }
}

async function main() {
  console.log(`==== ${ts()} 検索ワーカー起動（owner=${OWNER} / lease=${LEASE_MS}ms / poll=${POLL_MS}ms）====`);
  while (!stopping) {
    let run = null;
    try {
      run = await claimNextRun(OWNER, LEASE_MS);
    } catch (e) {
      console.log(`==== ${ts()} 依頼取得エラー: ${e.message || e} ====`);
      await sleep(POLL_MS);
      continue;
    }
    if (!run) {
      idleTicks++;
      if (idleTicks % IDLE_LOG_EVERY === 0) {
        console.log(`==== ${ts()} 待機中（依頼なし）====`);
      }
      await sleep(POLL_MS);
      continue;
    }
    idleTicks = 0;
    if (run.status !== RUN_STATUS.RUNNING) {
      // claim後は running のはず。想定外なら次へ。
      await sleep(POLL_MS);
      continue;
    }
    await processRun(run);
  }
  console.log(`==== ${ts()} 検索ワーカー停止 ====`);
}

main().catch((e) => {
  console.error(`検索ワーカー致命的エラー: ${e && e.stack ? e.stack : e}`);
  process.exit(1);
});
