// Keepa APIキーが環境変数（Macの secrets.env）に設定されているかだけを確認する（値は絶対に表示しない）。
const s = String(process.env.KEEPA_KEY || "").trim();
console.log(s.length > 0 ? `PRESENT (length=${s.length})` : "MISSING");
process.exit(0);
