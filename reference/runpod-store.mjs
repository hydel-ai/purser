#!/usr/bin/env node
/**
 * Durable tracking of RunPod pods authorized through Purser.
 * Survives process restart so metering / hard_stop continue after recovery.
 */
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tracked_pods (
    pod_id TEXT PRIMARY KEY,
    hold_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    operator_id TEXT,
    cost_per_hr REAL NOT NULL,
    estimated_cost_per_hr REAL NOT NULL,
    granted_minor INTEGER NOT NULL,
    checkpointed_minor INTEGER NOT NULL DEFAULT 0,
    max_duration_seconds INTEGER NOT NULL,
    started_at_ms INTEGER NOT NULL,
    last_metered_at_ms INTEGER NOT NULL,
    last_uptime_seconds INTEGER NOT NULL DEFAULT 0,
    desired_status TEXT,
    gpu_type_id TEXT,
    image_name TEXT,
    hard_stop_action TEXT NOT NULL DEFAULT 'terminate',
    budget_state TEXT NOT NULL DEFAULT 'normal',
    warn_emitted INTEGER NOT NULL DEFAULT 0,
    soft_stop_emitted INTEGER NOT NULL DEFAULT 0,
    hard_stopped INTEGER NOT NULL DEFAULT 0,
    balance_floor_minor INTEGER,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    updated_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_pods_session ON tracked_pods(session_id, hard_stopped);
  CREATE INDEX IF NOT EXISTS idx_pods_active ON tracked_pods(hard_stopped, started_at_ms);

  CREATE TABLE IF NOT EXISTS checkpoint_signals (
    signal_id TEXT PRIMARY KEY,
    pod_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    budget_state TEXT NOT NULL,
    runway_seconds INTEGER,
    payload_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    acked INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_signals_session ON checkpoint_signals(session_id, created_at_ms);
`;

export function createRunpodStore({ dbPath = ":memory:" } = {}) {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = FULL;");
  db.exec(SCHEMA);

  function upsertPod(row) {
    const now = Date.now();
    db.prepare(`
      INSERT INTO tracked_pods (
        pod_id, hold_id, session_id, agent_id, principal_id, operator_id,
        cost_per_hr, estimated_cost_per_hr, granted_minor, checkpointed_minor,
        max_duration_seconds, started_at_ms, last_metered_at_ms, last_uptime_seconds,
        desired_status, gpu_type_id, image_name, hard_stop_action, budget_state,
        balance_floor_minor, metadata_json, updated_at_ms
      ) VALUES (
        @pod_id, @hold_id, @session_id, @agent_id, @principal_id, @operator_id,
        @cost_per_hr, @estimated_cost_per_hr, @granted_minor, @checkpointed_minor,
        @max_duration_seconds, @started_at_ms, @last_metered_at_ms, @last_uptime_seconds,
        @desired_status, @gpu_type_id, @image_name, @hard_stop_action, @budget_state,
        @balance_floor_minor, @metadata_json, @updated_at_ms
      )
      ON CONFLICT(pod_id) DO UPDATE SET
        cost_per_hr = excluded.cost_per_hr,
        granted_minor = excluded.granted_minor,
        checkpointed_minor = excluded.checkpointed_minor,
        last_metered_at_ms = excluded.last_metered_at_ms,
        last_uptime_seconds = excluded.last_uptime_seconds,
        desired_status = excluded.desired_status,
        budget_state = excluded.budget_state,
        warn_emitted = tracked_pods.warn_emitted,
        soft_stop_emitted = tracked_pods.soft_stop_emitted,
        hard_stopped = tracked_pods.hard_stopped,
        balance_floor_minor = COALESCE(excluded.balance_floor_minor, tracked_pods.balance_floor_minor),
        metadata_json = excluded.metadata_json,
        updated_at_ms = excluded.updated_at_ms
    `).run({
      pod_id: row.pod_id,
      hold_id: row.hold_id,
      session_id: row.session_id,
      agent_id: row.agent_id,
      principal_id: row.principal_id,
      operator_id: row.operator_id || null,
      cost_per_hr: row.cost_per_hr,
      estimated_cost_per_hr: row.estimated_cost_per_hr,
      granted_minor: row.granted_minor,
      checkpointed_minor: row.checkpointed_minor ?? 0,
      max_duration_seconds: row.max_duration_seconds,
      started_at_ms: row.started_at_ms ?? now,
      last_metered_at_ms: row.last_metered_at_ms ?? now,
      last_uptime_seconds: row.last_uptime_seconds ?? 0,
      desired_status: row.desired_status || null,
      gpu_type_id: row.gpu_type_id || null,
      image_name: row.image_name || null,
      hard_stop_action: row.hard_stop_action || "terminate",
      budget_state: row.budget_state || "normal",
      balance_floor_minor: row.balance_floor_minor ?? null,
      metadata_json: JSON.stringify(row.metadata || {}),
      updated_at_ms: now
    });
  }

  function getPod(podId) {
    const row = db.prepare("SELECT * FROM tracked_pods WHERE pod_id = ?").get(podId);
    return row ? hydrate(row) : null;
  }

  function listActivePods({ sessionId, agentId, operatorId } = {}) {
    let sql = "SELECT * FROM tracked_pods WHERE hard_stopped = 0";
    const params = [];
    if (sessionId) {
      sql += " AND session_id = ?";
      params.push(sessionId);
    }
    if (agentId) {
      sql += " AND agent_id = ?";
      params.push(agentId);
    }
    if (operatorId) {
      sql += " AND operator_id = ?";
      params.push(operatorId);
    }
    sql += " ORDER BY started_at_ms ASC";
    return db.prepare(sql).all(...params).map(hydrate);
  }

  function countActivePods({ sessionId, agentId, operatorId } = {}) {
    return listActivePods({ sessionId, agentId, operatorId }).length;
  }

  function updateMetering(podId, fields) {
    const now = Date.now();
    const sets = ["updated_at_ms = ?"];
    const params = [now];
    for (const [k, v] of Object.entries(fields)) {
      sets.push(`${k} = ?`);
      params.push(v);
    }
    params.push(podId);
    db.prepare(`UPDATE tracked_pods SET ${sets.join(", ")} WHERE pod_id = ?`).run(...params);
  }

  function markHardStopped(podId) {
    updateMetering(podId, { hard_stopped: 1, desired_status: "EXITED" });
  }

  function removePod(podId) {
    db.prepare("DELETE FROM tracked_pods WHERE pod_id = ?").run(podId);
  }

  function recordSignal({ podId, sessionId, kind, budgetState, runwaySeconds, payload }) {
    const signal_id = `sig_${crypto.randomBytes(8).toString("hex")}`;
    const created_at_ms = Date.now();
    db.prepare(`
      INSERT INTO checkpoint_signals (signal_id, pod_id, session_id, kind, budget_state, runway_seconds, payload_json, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(signal_id, podId, sessionId, kind, budgetState, runwaySeconds ?? null, JSON.stringify(payload || {}), created_at_ms);
    return { signal_id, pod_id: podId, session_id: sessionId, kind, budget_state: budgetState, runway_seconds: runwaySeconds, created_at_ms, payload };
  }

  function listSignals({ sessionId, sinceMs = 0, unackedOnly = false } = {}) {
    let sql = "SELECT * FROM checkpoint_signals WHERE created_at_ms >= ?";
    const params = [sinceMs];
    if (sessionId) {
      sql += " AND session_id = ?";
      params.push(sessionId);
    }
    if (unackedOnly) sql += " AND acked = 0";
    sql += " ORDER BY created_at_ms DESC LIMIT 200";
    return db.prepare(sql).all(...params).map((r) => ({
      signal_id: r.signal_id,
      pod_id: r.pod_id,
      session_id: r.session_id,
      kind: r.kind,
      budget_state: r.budget_state,
      runway_seconds: r.runway_seconds,
      created_at_ms: r.created_at_ms,
      acked: r.acked === 1,
      payload: JSON.parse(r.payload_json || "{}")
    }));
  }

  function ackSignal(signalId) {
    db.prepare("UPDATE checkpoint_signals SET acked = 1 WHERE signal_id = ?").run(signalId);
  }

  function close() {
    db.close();
  }

  return {
    db,
    upsertPod,
    getPod,
    listActivePods,
    countActivePods,
    updateMetering,
    markHardStopped,
    removePod,
    recordSignal,
    listSignals,
    ackSignal,
    close
  };
}

function hydrate(row) {
  return {
    ...row,
    warn_emitted: row.warn_emitted === 1,
    soft_stop_emitted: row.soft_stop_emitted === 1,
    hard_stopped: row.hard_stopped === 1,
    metadata: JSON.parse(row.metadata_json || "{}")
  };
}
