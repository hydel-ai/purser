import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "./db.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

export function defaultPolicy() {
  return JSON.parse(fs.readFileSync(path.join(root, "examples/policy-benten.json"), "utf8"));
}

export function hashApiKey(raw) {
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

export function mintApiKey() {
  const raw = `psk_${crypto.randomBytes(24).toString("base64url")}`;
  return { raw, prefix: raw.slice(0, 12), hash: hashApiKey(raw) };
}

export async function listProjectsForUser(userId) {
  return sql(
    "SELECT id, name, created_at_ms FROM projects WHERE owner_user_id = $1 ORDER BY created_at_ms DESC",
    [userId]
  );
}

export async function getProjectForUser(projectId, userId) {
  const rows = await sql(
    "SELECT id, owner_user_id, name, policy_json, created_at_ms FROM projects WHERE id = $1 AND owner_user_id = $2",
    [projectId, userId]
  );
  return rows[0] || null;
}

export async function createProject(userId, name) {
  const id = `prj_${crypto.randomBytes(8).toString("hex")}`;
  const policy = defaultPolicy();
  policy.recipients = policy.recipients || { mode: "allowlist", allow: [] };
  policy.recipients.allow = [...new Set([...(policy.recipients.allow || []), "api.runpod.io"])];
  const operatorToken = `op_${crypto.randomBytes(24).toString("base64url")}`;
  await sql(
    "INSERT INTO projects (id, owner_user_id, name, policy_json, created_at_ms, operator_token) VALUES ($1, $2, $3, $4, $5, $6)",
    [id, userId, name || "My project", JSON.stringify(policy), Date.now(), operatorToken]
  );
  const key = mintApiKey();
  const keyId = `key_${crypto.randomBytes(6).toString("hex")}`;
  await sql(
    "INSERT INTO api_keys (id, project_id, key_prefix, key_hash, label, created_at_ms) VALUES ($1, $2, $3, $4, $5, $6)",
    [keyId, id, key.prefix, key.hash, "default", Date.now()]
  );
  return { id, name: name || "My project", api_key: key.raw, key_id: keyId, key_prefix: key.prefix };
}

export async function updateProjectPolicy(projectId, userId, policy) {
  const project = await getProjectForUser(projectId, userId);
  if (!project) return null;
  await sql("UPDATE projects SET policy_json = $1 WHERE id = $2", [JSON.stringify(policy), projectId]);
  return policy;
}

export async function listKeys(projectId, userId) {
  const project = await getProjectForUser(projectId, userId);
  if (!project) return null;
  return sql(
    "SELECT id, key_prefix, label, created_at_ms, revoked_at_ms FROM api_keys WHERE project_id = $1 ORDER BY created_at_ms DESC",
    [projectId]
  );
}

export async function createKey(projectId, userId, label = "default") {
  const project = await getProjectForUser(projectId, userId);
  if (!project) return null;
  const key = mintApiKey();
  const keyId = `key_${crypto.randomBytes(6).toString("hex")}`;
  await sql(
    "INSERT INTO api_keys (id, project_id, key_prefix, key_hash, label, created_at_ms) VALUES ($1, $2, $3, $4, $5, $6)",
    [keyId, projectId, key.prefix, key.hash, label, Date.now()]
  );
  return { id: keyId, api_key: key.raw, key_prefix: key.prefix, label };
}

export async function revokeKey(projectId, userId, keyId) {
  const project = await getProjectForUser(projectId, userId);
  if (!project) return null;
  const rows = await sql(
    "UPDATE api_keys SET revoked_at_ms = $1 WHERE id = $2 AND project_id = $3 AND revoked_at_ms IS NULL RETURNING id",
    [Date.now(), keyId, projectId]
  );
  return rows[0] || false;
}

/** Resolve a live API key → project. Returns null if missing/revoked. */
export async function resolveApiKey(rawKey) {
  if (!rawKey || typeof rawKey !== "string") return null;
  const token = rawKey.replace(/^Bearer\s+/i, "").trim();
  if (!token.startsWith("psk_")) return null;
  const hash = hashApiKey(token);
  const rows = await sql(
    `SELECT k.id AS key_id, k.project_id, k.revoked_at_ms, p.policy_json, p.owner_user_id, p.name AS project_name
     FROM api_keys k JOIN projects p ON p.id = k.project_id
     WHERE k.key_hash = $1`,
    [hash]
  );
  const row = rows[0];
  if (!row || row.revoked_at_ms) return null;
  return {
    keyId: row.key_id,
    projectId: row.project_id,
    ownerUserId: row.owner_user_id,
    projectName: row.project_name,
    policy: JSON.parse(row.policy_json)
  };
}

export async function getProjectById(projectId) {
  const rows = await sql(
    "SELECT id, owner_user_id, name, policy_json, created_at_ms, operator_token FROM projects WHERE id = $1",
    [projectId]
  );
  const row = rows[0];
  if (!row) return null;
  return { ...row, policy: JSON.parse(row.policy_json) };
}

/** Random operator secret per project — never derived from project id. */
export async function getOrCreateOperatorToken(projectId) {
  const rows = await sql("SELECT operator_token FROM projects WHERE id = $1", [projectId]);
  if (!rows[0]) throw new Error(`unknown_project:${projectId}`);
  if (rows[0].operator_token) return rows[0].operator_token;
  const token = `op_${crypto.randomBytes(24).toString("base64url")}`;
  await sql(
    "UPDATE projects SET operator_token = $1 WHERE id = $2 AND (operator_token IS NULL OR operator_token = '')",
    [token, projectId]
  );
  const again = await sql("SELECT operator_token FROM projects WHERE id = $1", [projectId]);
  return again[0].operator_token || token;
}
