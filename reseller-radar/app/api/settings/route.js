import { NextResponse } from "next/server";
import { getAllSettings, setSetting } from "@/lib/db";

const MASK = "********";
// パスワード/秘密鍵の類はGETでマスクし、POSTでマスク値なら上書きしない。
const SECRET_KEYS = ["smtp_pass", "sp_client_secret", "sp_refresh_token"];

export async function GET() {
  const all = await getAllSettings();
  for (const k of SECRET_KEYS) if (all[k]) all[k] = MASK; // 秘密はマスクして返す
  return NextResponse.json(all);
}

export async function POST(req) {
  const b = await req.json();
  for (const [key, value] of Object.entries(b)) {
    // マスク値のまま送られてきたら上書きしない（誤って伏字で保存しないため）
    if (SECRET_KEYS.includes(key) && value === MASK) continue;
    await setSetting(key, value);
  }
  return NextResponse.json({ ok: true });
}
