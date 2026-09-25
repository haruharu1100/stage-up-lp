import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth.mjs";
import { getAllSettings, setSetting } from "@/lib/db";
import { pickPublicSettings, validateSettingsUpdate } from "@/lib/settings-policy.mjs";

export const runtime = "nodejs";

function parseJson(s) {
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
}

// GET … 許可リストの設定値＋「秘密情報が設定済みか」（Macワーカーの報告）だけを返す。
export async function GET(req) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const all = await getAllSettings();
  const worker = parseJson(all.worker_status);
  return NextResponse.json(
    {
      settings: pickPublicSettings(all),
      // 値そのもの・伏字は返さない。設定済みかどうかだけ。
      secrets: worker && worker.configured ? worker.configured : null,
      worker: worker
        ? { heartbeatAt: worker.heartbeatAt || null, version: worker.version || null, host: worker.host || null }
        : null,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

// POST … 許可リストにある非秘密の項目だけを、型チェックのうえ保存する。
export async function POST(req) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const body = await req.json().catch(() => ({}));
  const v = validateSettingsUpdate(body);
  if (!v.ok) return NextResponse.json({ error: v.errors.join(" / ") }, { status: 400 });
  for (const [k, val] of Object.entries(v.values)) await setSetting(k, val);
  return NextResponse.json({ ok: true, saved: Object.keys(v.values) });
}
