#!/usr/bin/env node
/** Durable tracking of RunPod pods so metering survives process restart. */
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tracked_pods (
    pod_id TEXT PRIMARY KEY,
    hold_id TEXT NOT NULL,
    hold_token TEXT,
    session_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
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
    hard_stop_action TEXT NOT NULL DEFAULT 'terminate',
    budget_state TEXT NOT NULL DEFAULT 'normal',
    warn_emitted INTEGER NOT NULL DEFAULT 0,
    soft_stop_emitted INTEGER NOT NULL DEFAULT 0,
    hard_stopped INTEGER NOT NULL DEFAULT 0,
    balance_floor_minor INTEGER,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    updated_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_pods_active ON tracked_pods(hard_stopped, session_id);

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

  CREATE TABLE IF NOT EXISTS pending_stops (
    pod_id TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pending_launches (
    tag TEXT PRIMARY KEY,
    hold_id TEXT NOT NULL,
    hold_token TEXT,
    session_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    estimated_hourly REAL,
    gpu_type_id TEXT,
    duration_seconds INTEGER,
    granted_minor INTEGER,
    budget_state TEXT,
    balance_floor_minor INTEGER,
    bal_cap REAL,
    clean_misses INTEGER NOT NULL DEFAULT 0,
    first_clean_miss_at_ms INTEGER,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS billing_settlements (
    settlement_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    pod_ids_json TEXT NOT NULL,
    metered_minor INTEGER NOT NULL,
    balance_before_usd REAL,
    started_at_ms INTEGER NOT NULL,
    stopped_at_ms INTEGER NOT NULL,
    settle_after_ms INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    reason TEXT,
    provider_minor INTEGER,
    delta_minor INTEGER,
    source TEXT,
    receipt_decision TEXT,
    updated_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_settlements_pending
    ON billing_settlements(status, settle_after_ms);
`

function hydrate(row) {
  return {
    ...row,
    warn_emitted: row.warn_emitted === 1,
    soft_stop_emitted: row.soft_stop_emitted === 1,
    hard_stopped: row.hard_stopped === 1,
    metadata: JSON.parse(row.metadata_json || "{}")
  };
}

export function createRunpodStore({ dbPath = ":memory:" } = {}) {
  if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
  db.exec(SCHEMA);
  try {
    db.exec("ALTER TABLE tracked_pods ADD COLUMN hold_token TEXT");
  } catch {
    /* already present */
  }

  function upsertPod(row) {
    const now = Date.now();
    db.prepare(`
      INSERT INTO tracked_pods (
        pod_id, hold_id, hold_token, session_id, agent_id, principal_id,
        cost_per_hr, estimated_cost_per_hr, granted_minor, checkpointed_minor,
        max_duration_seconds, started_at_ms, last_metered_at_ms, last_uptime_seconds,
        desired_status, gpu_type_id, hard_stop_action, budget_state,
        balance_floor_minor, metadata_json, updated_at_ms
      ) VALUES (
        @pod_id, @hold_id, @hold_token, @session_id, @agent_id, @principal_id,
        @cost_per_hr, @estimated_cost_per_hr, @granted_minor, @checkpointed_minor,
        @max_duration_seconds, @started_at_ms, @last_metered_at_ms, @last_uptime_seconds,
        @desired_status, @gpu_type_id, @hard_stop_action, @budget_state,
        @balance_floor_minor, @metadata_json, @updated_at_ms
      )
      ON CONFLICT(pod_id) DO UPDATE SET
        hold_token=COALESCE(excluded.hold_token, tracked_pods.hold_token),
        cost_per_hr=excluded.cost_per_hr, granted_minor=excluded.granted_minor,
        checkpointed_minor=excluded.checkpointed_minor, last_metered_at_ms=excluded.last_metered_at_ms,
        last_uptime_seconds=excluded.last_uptime_seconds, desired_status=excluded.desired_status,
        budget_state=excluded.budget_state,
        balance_floor_minor=COALESCE(excluded.balance_floor_minor, tracked_pods.balance_floor_minor),
        metadata_json=excluded.metadata_json, updated_at_ms=excluded.updated_at_ms
    `).run({
      pod_id: row.pod_id,
      hold_id: row.hold_id,
      hold_token: row.hold_token || null,
      session_id: row.session_id,
      agent_id: row.agent_id,
      principal_id: row.principal_id,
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

  function listActivePods({ sessionId, agentId, principalId } = {}) {
    let sql = "SELECT * FROM tracked_pods WHERE hard_stopped = 0";
    const params = [];
    if (sessionId) { sql += " AND session_id = ?"; params.push(sessionId); }
    if (agentId) { sql += " AND agent_id = ?"; params.push(agentId); }
    if (principalId) { sql += " AND principal_id = ?"; params.push(principalId); }
    return db.prepare(sql + " ORDER BY started_at_ms ASC").all(...params).map(hydrate);
  }

  function updateMetering(podId, fields) {
    const sets = ["updated_at_ms = ?"];
    const params = [Date.now()];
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

  function recordSignal({ podId, sessionId, kind, budgetState, runwaySeconds, payload }) {
    const signal_id = `sig_${crypto.randomBytes(8).toString("hex")}`;
    const created_at_ms = Date.now();
    db.prepare(`
      INSERT INTO checkpoint_signals (signal_id, pod_id, session_id, kind, budget_state, runway_seconds, payload_json, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(signal_id, podId, sessionId, kind, budgetState, runwaySeconds ?? null, JSON.stringify(payload || {}), created_at_ms);
    return { signal_id, pod_id: podId, session_id: sessionId, kind, budget_state: budgetState, runway_seconds: runwaySeconds, created_at_ms, payload };
  }

  function listSignals({ sessionId, unackedOnly = false, kind } = {}) {
    let sql = "SELECT * FROM checkpoint_signals WHERE 1=1";
    const params = [];
    if (sessionId) { sql += " AND session_id = ?"; params.push(sessionId); }
    if (kind) { sql += " AND kind = ?"; params.push(kind); }
    if (unackedOnly) sql += " AND acked = 0";
    return db.prepare(sql + " ORDER BY created_at_ms DESC LIMIT 200").all(...params).map((r) => ({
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

  /** Mark matching unacked signals resolved (acked=1). */
  function ackSignals({ kind, sessionId } = {}) {
    let sql = "UPDATE checkpoint_signals SET acked = 1 WHERE acked = 0";
    const params = [];
    if (kind) { sql += " AND kind = ?"; params.push(kind); }
    if (sessionId) { sql += " AND session_id = ?"; params.push(sessionId); }
    return db.prepare(sql).run(...params).changes;
  }

  function upsertPendingStop({ podId, reason, attempts, nextAtMs }) {
    const now = Date.now();
    db.prepare(`
      INSERT INTO pending_stops (pod_id, reason, attempts, next_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(pod_id) DO UPDATE SET
        reason = excluded.reason, attempts = excluded.attempts,
        next_at_ms = excluded.next_at_ms, updated_at_ms = excluded.updated_at_ms
    `).run(podId, reason, attempts, nextAtMs, now);
  }

  function listPendingStops() {
    return db.prepare("SELECT pod_id, reason, attempts, next_at_ms FROM pending_stops").all()
      .map((r) => ({ podId: r.pod_id, reason: r.reason, attempts: r.attempts, nextAtMs: r.next_at_ms }));
  }

  function deletePendingStop(podId) {
    db.prepare("DELETE FROM pending_stops WHERE pod_id = ?").run(podId);
  }

  function upsertPendingLaunch(row) {
    const now = Date.now();
    db.prepare(`
      INSERT INTO pending_launches (
        tag, hold_id, hold_token, session_id, agent_id, principal_id,
        estimated_hourly, gpu_type_id, duration_seconds, granted_minor, budget_state,
        balance_floor_minor, bal_cap, clean_misses, first_clean_miss_at_ms,
        created_at_ms, updated_at_ms
      ) VALUES (
        @tag, @hold_id, @hold_token, @session_id, @agent_id, @principal_id,
        @estimated_hourly, @gpu_type_id, @duration_seconds, @granted_minor, @budget_state,
        @balance_floor_minor, @bal_cap, @clean_misses, @first_clean_miss_at_ms,
        @created_at_ms, @updated_at_ms
      )
      ON CONFLICT(tag) DO UPDATE SET
        clean_misses = excluded.clean_misses,
        first_clean_miss_at_ms = excluded.first_clean_miss_at_ms,
        updated_at_ms = excluded.updated_at_ms
    `).run({
      tag: row.tag,
      hold_id: row.holdId,
      hold_token: row.holdToken || null,
      session_id: row.sessionId,
      agent_id: row.agentId,
      principal_id: row.principalId,
      estimated_hourly: row.estimatedHourly ?? null,
      gpu_type_id: row.gpuTypeId || null,
      duration_seconds: row.duration ?? null,
      granted_minor: row.grantedMinor ?? null,
      budget_state: row.budgetState || "normal",
      balance_floor_minor: row.balanceFloor ?? null,
      bal_cap: row.balCap ?? null,
      clean_misses: row.cleanMisses ?? 0,
      first_clean_miss_at_ms: row.firstCleanMissAtMs ?? null,
      created_at_ms: row.createdAtMs ?? now,
      updated_at_ms: now
    });
  }

  function listPendingLaunches() {
    return db.prepare("SELECT * FROM pending_launches").all().map((r) => ({
      tag: r.tag,
      holdId: r.hold_id,
      holdToken: r.hold_token,
      sessionId: r.session_id,
      agentId: r.agent_id,
      principalId: r.principal_id,
      estimatedHourly: r.estimated_hourly,
      gpuTypeId: r.gpu_type_id,
      duration: r.duration_seconds,
      grantedMinor: r.granted_minor,
      budgetState: r.budget_state,
      balanceFloor: r.balance_floor_minor,
      balCap: r.bal_cap,
      cleanMisses: r.clean_misses,
      firstCleanMissAtMs: r.first_clean_miss_at_ms,
      createdAtMs: r.created_at_ms,
      key: "" // never persisted
    }));
  }

  function deletePendingLaunch(tag) {
    db.prepare("DELETE FROM pending_launches WHERE tag = ?").run(tag);
  }

  function upsertBillingSettlement(row) {
    const now = Date.now();
    const settlement_id = row.settlementId || `settle_${crypto.randomBytes(8).toString("hex")}`;
    db.prepare(`
      INSERT INTO billing_settlements (
        settlement_id, session_id, agent_id, principal_id, pod_ids_json,
        metered_minor, balance_before_usd, started_at_ms, stopped_at_ms, settle_after_ms,
        status, reason, provider_minor, delta_minor, source, receipt_decision, updated_at_ms
      ) VALUES (
        @settlement_id, @session_id, @agent_id, @principal_id, @pod_ids_json,
        @metered_minor, @balance_before_usd, @started_at_ms, @stopped_at_ms, @settle_after_ms,
        @status, @reason, @provider_minor, @delta_minor, @source, @receipt_decision, @updated_at_ms
      )
      ON CONFLICT(settlement_id) DO UPDATE SET
        status = excluded.status,
        reason = excluded.reason,
        provider_minor = excluded.provider_minor,
        delta_minor = excluded.delta_minor,
        source = excluded.source,
        receipt_decision = excluded.receipt_decision,
        metered_minor = excluded.metered_minor,
        updated_at_ms = excluded.updated_at_ms
    `).run({
      settlement_id,
      session_id: row.sessionId,
      agent_id: row.agentId,
      principal_id: row.principalId,
      pod_ids_json: JSON.stringify(row.podIds || []),
      metered_minor: row.meteredMinor ?? 0,
      balance_before_usd: row.balanceBeforeUsd ?? null,
      started_at_ms: row.startedAtMs,
      stopped_at_ms: row.stoppedAtMs,
      settle_after_ms: row.settleAfterMs,
      status: row.status || "pending",
      reason: row.reason || null,
      provider_minor: row.providerMinor ?? null,
      delta_minor: row.deltaMinor ?? null,
      source: row.source || null,
      receipt_decision: row.receiptDecision || null,
      updated_at_ms: now
    });
    return settlement_id;
  }

  function listPendingSettlements({ dueBeforeMs } = {}) {
    let sql = "SELECT * FROM billing_settlements WHERE status = 'pending'";
    const params = [];
    if (dueBeforeMs != null) {
      sql += " AND settle_after_ms <= ?";
      params.push(dueBeforeMs);
    }
    return db.prepare(sql + " ORDER BY settle_after_ms ASC").all(...params).map((r) => ({
      settlementId: r.settlement_id,
      sessionId: r.session_id,
      agentId: r.agent_id,
      principalId: r.principal_id,
      podIds: JSON.parse(r.pod_ids_json || "[]"),
      meteredMinor: r.metered_minor,
      balanceBeforeUsd: r.balance_before_usd,
      startedAtMs: r.started_at_ms,
      stoppedAtMs: r.stopped_at_ms,
      settleAfterMs: r.settle_after_ms,
      status: r.status,
      reason: r.reason,
      providerMinor: r.provider_minor,
      deltaMinor: r.delta_minor,
      source: r.source,
      receiptDecision: r.receipt_decision
    }));
  }

  function getBillingSettlement(settlementId) {
    const r = db.prepare("SELECT * FROM billing_settlements WHERE settlement_id = ?").get(settlementId);
    if (!r) return null;
    return {
      settlementId: r.settlement_id,
      sessionId: r.session_id,
      agentId: r.agent_id,
      principalId: r.principal_id,
      podIds: JSON.parse(r.pod_ids_json || "[]"),
      meteredMinor: r.metered_minor,
      balanceBeforeUsd: r.balance_before_usd,
      startedAtMs: r.started_at_ms,
      stoppedAtMs: r.stopped_at_ms,
      settleAfterMs: r.settle_after_ms,
      status: r.status,
      reason: r.reason,
      providerMinor: r.provider_minor,
      deltaMinor: r.delta_minor,
      source: r.source,
      receiptDecision: r.receipt_decision
    };
  }

  function updateBillingSettlement(settlementId, fields) {
    const map = {
      status: "status",
      reason: "reason",
      providerMinor: "provider_minor",
      deltaMinor: "delta_minor",
      source: "source",
      receiptDecision: "receipt_decision",
      meteredMinor: "metered_minor",
      balanceBeforeUsd: "balance_before_usd"
    };
    const sets = ["updated_at_ms = ?"];
    const params = [Date.now()];
    for (const [k, v] of Object.entries(fields)) {
      const col = map[k];
      if (!col) continue;
      sets.push(`${col} = ?`);
      params.push(v);
    }
    params.push(settlementId);
    db.prepare(`UPDATE billing_settlements SET ${sets.join(", ")} WHERE settlement_id = ?`).run(...params);
  }

  return {
    db,
    upsertPod,
    getPod,
    listActivePods,
    countActivePods: (q) => listActivePods(q).length,
    listPods: ({ sessionId, hardStopped } = {}) => {
      let sql = "SELECT * FROM tracked_pods WHERE 1=1";
      const params = [];
      if (sessionId) { sql += " AND session_id = ?"; params.push(sessionId); }
      if (hardStopped === true) sql += " AND hard_stopped = 1";
      if (hardStopped === false) sql += " AND hard_stopped = 0";
      return db.prepare(sql + " ORDER BY started_at_ms ASC").all(...params).map(hydrate);
    },
    updateMetering,
    markHardStopped,
    recordSignal,
    listSignals,
    ackSignals,
    upsertPendingStop,
    listPendingStops,
    deletePendingStop,
    upsertPendingLaunch,
    listPendingLaunches,
    deletePendingLaunch,
    upsertBillingSettlement,
    listPendingSettlements,
    getBillingSettlement,
    updateBillingSettlement,
    close: () => db.close()
  };
}
