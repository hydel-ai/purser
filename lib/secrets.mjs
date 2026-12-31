import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { databaseUrlOrEmpty } from "./db.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const secretFile = path.join(root, "hosted-data", "auth-secret");

/** Session secret for Auth.js — env, then Postgres row, then local file. Never asked of the user. */
export async function getOrCreateAuthSecret() {
  if (process.env.AUTH_SECRET?.trim()) return process.env.AUTH_SECRET.trim();

  if (databaseUrlOrEmpty()) {
    const { sql } = await import("./db.mjs");
    const rows = await sql("SELECT value FROM app_secrets WHERE name = $1", ["AUTH_SECRET"]);
    if (rows[0]?.value) return rows[0].value;
    const value = crypto.randomBytes(32).toString("base64url");
    await sql(
      "INSERT INTO app_secrets (name, value, created_at_ms) VALUES ($1, $2, $3) ON CONFLICT (name) DO NOTHING",
      ["AUTH_SECRET", value, Date.now()]
    );
    const again = await sql("SELECT value FROM app_secrets WHERE name = $1", ["AUTH_SECRET"]);
    return again[0]?.value || value;
  }

  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  if (fs.existsSync(secretFile)) return fs.readFileSync(secretFile, "utf8").trim();
  const value = crypto.randomBytes(32).toString("base64url");
  fs.writeFileSync(secretFile, value, { mode: 0o600 });
  return value;
}

export function oauthConfigured() {
  const gh = process.env.AUTH_GITHUB_ID && process.env.AUTH_GITHUB_SECRET;
  const google = process.env.AUTH_GOOGLE_ID && process.env.AUTH_GOOGLE_SECRET;
  return Boolean(gh || google);
}

/**
 * Dev login (Continue as Dev User) is opt-in only.
 * Never enabled merely because OAuth secrets are missing.
 * Never enabled on a published Cursor app or NODE_ENV=production.
 */
export function isDevAuthMode() {
  if (process.env.CURSOR_APP_ID?.trim()) return false;
  if (process.env.NODE_ENV === "production") return false;
  return process.env.PURSER_DEV_MODE === "1";
}

export function authModeLabel() {
  if (isDevAuthMode()) return "local_dev";
  if (oauthConfigured()) return "oauth";
  return "none";
}
