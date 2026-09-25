// 本番Turso DBを丸ごとローカルSQLiteへバックアップ（読み取りのみ）
import { createClient } from "@libsql/client";
import fs from "fs";
const src = createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 13);
const path = `${process.env.HOME}/backups/reseller-radar/turso-${stamp}Z.db`;
const dst = createClient({ url: "file:" + path });
const tabs = (await src.execute("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")).rows;
let total = 0;
for (const t of tabs) {
  await dst.execute(t.sql);
  const rows = (await src.execute(`SELECT * FROM "${t.name}"`)).rows;
  const cols = (await src.execute(`PRAGMA table_info("${t.name}")`)).rows.map((c) => c.name);
  const stmts = rows.map((r) => ({ sql: `INSERT INTO "${t.name}" (${cols.map((c) => `"${c}"`).join(",")}) VALUES (${cols.map(() => "?").join(",")})`, args: cols.map((c) => r[c] ?? null) }));
  for (let i = 0; i < stmts.length; i += 500) await dst.batch(stmts.slice(i, i + 500), "write");
  total += rows.length; console.log(t.name, rows.length);
}
for (const ix of (await src.execute("SELECT sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")).rows) { try { await dst.execute(ix.sql); } catch {} }
fs.chmodSync(path, 0o600);
console.log("BACKUP", path, "rows", total);
