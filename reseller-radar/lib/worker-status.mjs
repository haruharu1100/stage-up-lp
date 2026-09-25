// Macワーカーの稼働状況を画面へ知らせる（値は出さない・設定済みかだけ）。
import os from "os";
import { execSync } from "child_process";
import { setSetting, getSetting, run } from "./db.js";
import { SECRET_KEYS } from "./settings-policy.mjs";
import { apiConfigured } from "./source-policy.mjs";
import { PIPELINE_VERSION } from "./pipeline.mjs";

let cachedVersion = null;
export function codeVersion() {
  if (cachedVersion) return cachedVersion;
  try {
    const head = execSync("git rev-parse --short=12 HEAD", { cwd: process.cwd(), stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    const dirty = execSync("git status --porcelain -- .", { cwd: process.cwd(), stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    cachedVersion = `${head}${dirty ? "+未コミット変更あり" : ""} / pipeline ${PIPELINE_VERSION}`;
  } catch {
    cachedVersion = `git不明 / pipeline ${PIPELINE_VERSION}`;
  }
  return cachedVersion;
}

export function configuredSecrets(env = process.env) {
  const has = (k) => String(env[k] || "").trim().length > 0;
  return {
    keepa: has("KEEPA_KEY"),
    spapi: has("SP_CLIENT_ID") && has("SP_CLIENT_SECRET") && has("SP_REFRESH_TOKEN"),
    rakutenApi: apiConfigured(3, env),
    yahooApi: apiConfigured(4, env),
    htmlAllowed: String(env.SOURCE_HTML_ALLOWED || "").trim() || null,
  };
}

export async function reportWorkerStatus(extra = {}) {
  const status = {
    heartbeatAt: new Date().toISOString(),
    host: os.hostname(),
    version: codeVersion(),
    configured: configuredSecrets(),
    ...extra,
  };
  await setSetting("worker_status", JSON.stringify(status));
  // 防御: 旧デプロイの未認証APIなどから秘密キーの行が書き込まれても、DBに残さない。
  await run(`DELETE FROM settings WHERE key IN (${SECRET_KEYS.map(() => "?").join(",")})`, SECRET_KEYS);
  return status;
}

export async function readWorkerStatus() {
  try {
    return JSON.parse((await getSetting("worker_status")) || "null");
  } catch {
    return null;
  }
}
