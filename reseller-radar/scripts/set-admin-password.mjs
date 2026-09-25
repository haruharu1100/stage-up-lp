// 管理者パスワードのハッシュとセッション署名鍵を作る（Vercelの環境変数に登録する値）。
//   使い方: node scripts/set-admin-password.mjs            … ランダムな強いパスワードを作り、Macの本人専用ファイルへ保存
//           node scripts/set-admin-password.mjs --print-env … 保存済みファイルからVercel登録用の値を表示（パスワード自体は表示しない）
import fs from "fs";
import crypto from "crypto";
import { hashPassword } from "../lib/auth.mjs";

const dir = `${process.env.HOME}/.config/reseller-radar`;
const file = `${dir}/admin-login.env`;
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
if (process.argv.includes("--print-env")) {
  const t = fs.readFileSync(file, "utf8");
  for (const l of t.split("\n")) if (/^(ADMIN_PASSWORD_HASH|SESSION_SECRET)=/.test(l)) console.log(l);
  process.exit(0);
}
if (fs.existsSync(file)) {
  console.log(`既に ${file} があります（上書きしません）。作り直す場合は手動で削除してください。`);
  process.exit(1);
}
const password = crypto.randomBytes(18).toString("base64url");
const lines = [
  "# 仕入れセンサー 管理者ログイン（本人専用）。ADMIN_PASSWORD は画面のログインに使う。",
  `ADMIN_PASSWORD=${password}`,
  `ADMIN_PASSWORD_HASH=${hashPassword(password)}`,
  `SESSION_SECRET=${crypto.randomBytes(32).toString("hex")}`,
];
fs.writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
console.log(`作成しました: ${file}（パーミッション600）。パスワードはこのファイルの ADMIN_PASSWORD です。`);
