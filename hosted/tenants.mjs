#!/usr/bin/env node
/**
 * Multi-tenant operator API keys for hosted Purser.
 * Keys are hashed at rest; plaintext shown once at creation.
 */
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

function hashKey(raw) {
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

function newApiKey() {
  return `purser_op_${crypto.randomBytes(24).toString("base64url")}`;
}

export function createTenantStore({ dbPath = ":memory:" } = {}) {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS operators (
      operator_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      api_key_hash TEXT NOT NULL UNIQUE,
      api_key_prefix TEXT NOT NULL,
      policy_json TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS operator_secrets (
      operator_id TEXT NOT NULL,
      name TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (operator_id, name)
    );
  `);

  function createOperator({ name, policy }) {
    const operator_id = `op_${crypto.randomBytes(6).toString("hex")}`;
    const apiKey = newApiKey();
    const now = Date.now();
    db.prepare(`
      INSERT INTO operators (operator_id, name, api_key_hash, api_key_prefix, policy_json, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(operator_id, name || "operator", hashKey(apiKey), apiKey.slice(0, 16), JSON.stringify(policy), now);
    return { operator_id, name, api_key: apiKey, created_at_ms: now };
  }

  function resolveApiKey(raw) {
    if (!raw) return null;
    const row = db.prepare("SELECT * FROM operators WHERE api_key_hash = ? AND active = 1").get(hashKey(raw));
    if (!row) return null;
    return {
      operator_id: row.operator_id,
      name: row.name,
      policy: JSON.parse(row.policy_json),
      created_at_ms: row.created_at_ms
    };
  }

  function listOperators() {
    return db.prepare("SELECT operator_id, name, api_key_prefix, created_at_ms, active FROM operators ORDER BY created_at_ms DESC").all();
  }

  function getOperator(operatorId) {
    const row = db.prepare("SELECT * FROM operators WHERE operator_id = ?").get(operatorId);
    if (!row) return null;
    return {
      operator_id: row.operator_id,
      name: row.name,
      policy: JSON.parse(row.policy_json),
      api_key_prefix: row.api_key_prefix,
      active: row.active === 1,
      created_at_ms: row.created_at_ms
    };
  }

  function updatePolicy(operatorId, policy) {
    db.prepare("UPDATE operators SET policy_json = ? WHERE operator_id = ?").run(JSON.stringify(policy), operatorId);
  }

  function setSecret(operatorId, name, value) {
    db.prepare(`
      INSERT INTO operator_secrets (operator_id, name, value) VALUES (?, ?, ?)
      ON CONFLICT(operator_id, name) DO UPDATE SET value = excluded.value
    `).run(operatorId, name, value);
  }

  function getSecret(operatorId, name) {
    const row = db.prepare("SELECT value FROM operator_secrets WHERE operator_id = ? AND name = ?").get(operatorId, name);
    return row?.value || null;
  }

  function seedDemo(policy) {
    const existing = listOperators();
    if (existing.length) return null;
    return createOperator({ name: "demo", policy });
  }

  return {
    db,
    createOperator,
    resolveApiKey,
    listOperators,
    getOperator,
    updatePolicy,
    setSecret,
    getSecret,
    seedDemo,
    close: () => db.close()
  };
}
