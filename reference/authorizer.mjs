#!/usr/bin/env node
import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const GENESIS_HASH = "0".repeat(64);
const DEFAULT_OPERATOR_TOKEN = "amf_operator_dev_token";

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
}

export function sha256Hex(str) {
  return crypto.createHash("sha256").update(str).digest("hex");
}

function isLookalikeAddress(payee, allowlist) {
  if (typeof payee !== "string" || !/^0x[a-fA-F0-9]{40}$/.test(payee)) return false;
  const p = payee.toLowerCase();
  for (const a of allowlist || []) {
    if (typeof a !== "string" || !/^0x[a-fA-F0-9]{40}$/.test(a)) continue;
    const al = a.toLowerCase();
    if (al === p) return false;
    if (p.slice(0, 6) === al.slice(0, 6) && p.slice(-4) === al.slice(-4)) {
      return true;
    }
  }
  return false;
}

function windowStartMs(nowMs, periodKind, windowType) {
  if (windowType === "calendar") {
    const d = new Date(nowMs);
    if (periodKind === "day") {
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    }
    if (periodKind === "month") {
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    }
  }
  if (periodKind === "day") return nowMs - 24 * 60 * 60 * 1000;
  if (periodKind === "month") return nowMs - 30 * 24 * 60 * 60 * 1000;
  return 0;
}

function convertWithRate(amountMinor, scale, unitScale, rateNum, rateDen) {
  const scaleDiff = unitScale - scale;
  let num = BigInt(amountMinor) * BigInt(rateNum);
  let den = BigInt(rateDen);
  if (scaleDiff > 0) num *= 10n ** BigInt(scaleDiff);
  else if (scaleDiff < 0) den *= 10n ** BigInt(-scaleDiff);
  const converted = (num + den - 1n) / den;
  if (converted > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { ok: false, code: "cost_unknown" };
  }
  return { ok: true, minor: Number(converted) };
}

export function createAuthorizer({
  policy,
  dbPath = ":memory:",
  authorizerId,
  operatorToken = DEFAULT_OPERATOR_TOKEN
}) {
  if (!policy || !policy.version || !policy.unit_of_account || policy.scale === undefined || !policy.defaults) {
    throw new Error("Invalid policy: missing required fields");
  }

  const instanceId = authorizerId || "authz_" + crypto.randomBytes(6).toString("hex");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS holds (
      hold_id TEXT PRIMARY KEY,
      idempotency_key TEXT UNIQUE NOT NULL,
      action_hash TEXT NOT NULL,
      session_id TEXT NOT NULL,
      root_session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      rail TEXT NOT NULL,
      payee TEXT,
      action_kind TEXT NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'work',
      granted_minor INTEGER NOT NULL,
      checkpointed_minor INTEGER NOT NULL DEFAULT 0,
      actual_minor INTEGER,
      overage_minor INTEGER DEFAULT 0,
      asset TEXT NOT NULL,
      scale INTEGER NOT NULL,
      fx_rate_num INTEGER NOT NULL DEFAULT 1,
      fx_rate_den INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      allowance_expires_at_ms INTEGER,
      updated_at_ms INTEGER NOT NULL,
      settlement_ref TEXT,
      delivery TEXT,
      response_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_holds_status_exp ON holds(status, expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_holds_session ON holds(root_session_id, status);
    CREATE INDEX IF NOT EXISTS idx_holds_agent ON holds(agent_id, created_at_ms);
    CREATE INDEX IF NOT EXISTS idx_holds_principal ON holds(principal_id, created_at_ms);
    CREATE INDEX IF NOT EXISTS idx_holds_settlement ON holds(settlement_ref);

    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      root_session_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      killed INTEGER NOT NULL DEFAULT 0,
      killed_at_ms INTEGER,
      kill_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS reports (
      report_id TEXT PRIMARY KEY,
      idempotency_key TEXT UNIQUE NOT NULL,
      payload_hash TEXT NOT NULL,
      session_id TEXT NOT NULL,
      root_session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      rail TEXT NOT NULL,
      payee TEXT,
      actual_minor INTEGER NOT NULL,
      asset TEXT NOT NULL,
      scale INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      settlement_ref TEXT,
      delivery TEXT,
      response_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS refunds (
      refund_id TEXT PRIMARY KEY,
      idempotency_key TEXT UNIQUE NOT NULL,
      hold_id TEXT NOT NULL,
      settlement_ref TEXT,
      session_id TEXT NOT NULL,
      root_session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      rail TEXT NOT NULL,
      amount_minor INTEGER NOT NULL,
      asset TEXT NOT NULL,
      scale INTEGER NOT NULL,
      credit_status TEXT NOT NULL,
      reason TEXT,
      refund_ref TEXT,
      created_at_ms INTEGER NOT NULL,
      approved_at_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_refunds_hold ON refunds(hold_id);
    CREATE INDEX IF NOT EXISTS idx_refunds_session ON refunds(root_session_id, credit_status);

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      idempotency_key TEXT PRIMARY KEY,
      endpoint TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      status_code INTEGER NOT NULL,
      response_json TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS balances (
      balance_id TEXT PRIMARY KEY,
      session_id TEXT,
      rail TEXT,
      balance_minor INTEGER NOT NULL,
      burn_rate_minor_per_sec REAL NOT NULL DEFAULT 0,
      low_threshold_minor INTEGER NOT NULL DEFAULT 0,
      low_runway_seconds INTEGER,
      updated_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS alerts (
      alert_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      session_id TEXT,
      scope TEXT,
      payload_json TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS receipts (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      authorizer_id TEXT NOT NULL,
      receipt_id TEXT UNIQUE NOT NULL,
      session_id TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      hash TEXT NOT NULL,
      body_json TEXT NOT NULL
    );
  `);

  const stmtLastReceipt = db.prepare(
    "SELECT seq, hash FROM receipts WHERE authorizer_id = ? ORDER BY seq DESC LIMIT 1"
  );
  const stmtInsertReceipt = db.prepare(
    "INSERT INTO receipts (authorizer_id, receipt_id, session_id, prev_hash, hash, body_json) VALUES (?, ?, ?, ?, ?, ?)"
  );

  function appendReceipt(fields) {
    const last = stmtLastReceipt.get(instanceId);
    const seq = last ? last.seq + 1 : 1;
    const prev_hash = last ? last.hash : GENESIS_HASH;
    const receipt_id = `rcpt_${instanceId}_${String(seq).padStart(6, "0")}`;
    const bodyWithoutHash = {
      receipt_id,
      authorizer_id: instanceId,
      seq,
      ts: new Date().toISOString(),
      policy_version: policy.version,
      mandate_id: policy.policy_id || "default",
      prev_hash,
      ...fields
    };
    const hash = sha256Hex(canonicalJson(bodyWithoutHash));
    const receipt = { ...bodyWithoutHash, hash };
    stmtInsertReceipt.run(instanceId, receipt_id, receipt.session_id, prev_hash, hash, JSON.stringify(receipt));
    return receipt;
  }

  function recordAlert({ kind, sessionId, scope, payload }) {
    const alert_id = "alrt_" + crypto.randomBytes(6).toString("hex");
    db.prepare(
      "INSERT INTO alerts (alert_id, kind, session_id, scope, payload_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(alert_id, kind, sessionId || null, scope || null, JSON.stringify(payload || {}), Date.now());
    return alert_id;
  }

  function checkOperatorAuth(headers = {}) {
    const caller = String(headers["x-amf-caller"] || "").toLowerCase();
    if (caller === "agent") return false;
    const authHeader = String(headers["authorization"] || "");
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const tokenHeader = String(headers["x-amf-operator-token"] || "").trim();
    const provided = bearer || tokenHeader;
    return provided.length > 0 && provided === operatorToken;
  }

  function expireStaleHolds(nowMs) {
    const stale = db
      .prepare(
        "SELECT * FROM holds WHERE status IN ('held', 'pending') AND (expires_at_ms <= ? OR (allowance_expires_at_ms IS NOT NULL AND allowance_expires_at_ms <= ?))"
      )
      .all(nowMs, nowMs);
    for (const h of stale) {
      db.prepare("UPDATE holds SET status = 'expired', updated_at_ms = ? WHERE hold_id = ?").run(nowMs, h.hold_id);
      appendReceipt({
        decision: h.action_kind === "allowance" ? "allowance_released" : "expired",
        hold_id: h.hold_id,
        idempotency_key: h.idempotency_key,
        action_hash: h.action_hash,
        session_id: h.session_id,
        agent_id: h.agent_id,
        principal_id: h.principal_id,
        rail: h.rail,
        payee: h.payee || undefined,
        purpose: h.purpose || "work",
        amount_minor: h.granted_minor,
        asset: h.asset,
        scale: h.scale,
        mandate_check: "holds",
        delivery: "not_applicable"
      });
    }
    return stale.length;
  }

  function resolveAssetRate(asset, scale) {
    if (asset === policy.unit_of_account && (scale === undefined || scale === policy.scale)) {
      return { ok: true, scale: policy.scale, rateNum: 1, rateDen: 1 };
    }
    const assetCfg = policy.assets?.[asset];
    if (!assetCfg) return { ok: false, code: "unsupported_asset" };
    return {
      ok: true,
      scale: scale ?? assetCfg.scale,
      rateNum: assetCfg.rate_to_unit_numerator,
      rateDen: assetCfg.rate_to_unit_denominator
    };
  }

  function convertToUnit(amountMinor, asset, scale) {
    const r = resolveAssetRate(asset, scale);
    if (!r.ok) return r;
    const conv = convertWithRate(amountMinor, r.scale, policy.scale, r.rateNum, r.rateDen);
    if (!conv.ok) return conv;
    return { ok: true, minor: conv.minor, rateNum: r.rateNum, rateDen: r.rateDen, effectiveScale: r.scale };
  }

  function sumScope(whereSql, params) {
    const hRow = db
      .prepare(
        `SELECT
          COALESCE(SUM(CASE WHEN status = 'held' THEN MAX(0, granted_minor - checkpointed_minor) ELSE 0 END), 0) AS held,
          COALESCE(SUM(CASE
            WHEN status IN ('committed', 'committed_late') THEN actual_minor
            WHEN status = 'held' THEN checkpointed_minor
            ELSE 0 END), 0) AS committed
        FROM holds WHERE ${whereSql}`
      )
      .get(...params);
    const rRow = db
      .prepare(`SELECT COALESCE(SUM(actual_minor), 0) AS reported FROM reports WHERE ${whereSql}`)
      .get(...params);
    const refRow = db
      .prepare(`SELECT COALESCE(SUM(CASE WHEN credit_status = 'credited' THEN amount_minor ELSE 0 END), 0) AS refunded FROM refunds WHERE ${whereSql}`)
      .get(...params);
    const rawCommitted = Number(hRow.committed) + Number(rRow.reported) - Number(refRow.refunded);
    return {
      held: Number(hRow.held),
      committed: Math.max(0, rawCommitted)
    };
  }

  function estimateSessionBurnRate(rootSessionId, nowMs) {
    const sess = db.prepare("SELECT created_at_ms FROM sessions WHERE root_session_id = ? ORDER BY created_at_ms ASC LIMIT 1").get(rootSessionId);
    if (!sess) return 0;
    const elapsedSec = Math.max(1, (nowMs - sess.created_at_ms) / 1000);
    const s = sumScope("root_session_id = ?", [rootSessionId]);
    if (s.committed <= 0) return 0;
    return s.committed / elapsedSec;
  }

  function buildScopeEntry({ limitMinor, held, committed, refusalCode, scopeCfg, defs, burnRate, inheritReserve = false }) {
    const rawReserve = scopeCfg?.shutdown_reserve_minor ?? (inheritReserve ? defs.shutdown_reserve_minor : 0) ?? 0;
    const reserve = Math.min(limitMinor, rawReserve);
    const totalUsed = held + committed;
    const overLimit = totalUsed > limitMinor;
    const remaining = Math.max(0, limitMinor - totalUsed);
    const normalAvailable = Math.max(0, remaining - reserve);
    const reserveRemaining = Math.min(remaining, reserve);
    const lowPct = scopeCfg?.low_budget_threshold_pct ?? defs.low_budget_threshold_pct;
    const lowRunway = scopeCfg?.low_runway_seconds ?? defs.low_runway_seconds;
    const runwaySeconds = burnRate > 0 ? Math.floor(remaining / burnRate) : null;

    let budgetLow = false;
    if (typeof lowPct === "number" && limitMinor > 0 && (remaining * 100) / limitMinor <= lowPct) {
      budgetLow = true;
    }
    if (typeof lowRunway === "number" && runwaySeconds !== null && runwaySeconds <= lowRunway) {
      budgetLow = true;
    }
    if (reserve > 0 && remaining <= reserve) {
      budgetLow = true;
    }

    let state = "normal";
    if (overLimit || remaining === 0) state = "hard_stop";
    else if (reserve > 0 && normalAvailable === 0) state = "soft_stop";
    else if (budgetLow) state = "warn";

    return {
      limit_minor: limitMinor,
      held_minor: held,
      committed_minor: committed,
      remaining_minor: remaining,
      over_limit: overLimit,
      shutdown_reserve_minor: reserve,
      normal_available_minor: normalAvailable,
      reserve_remaining_minor: reserveRemaining,
      budget_low: budgetLow,
      runway_seconds: runwaySeconds,
      budget_state: state,
      refusal_code: refusalCode
    };
  }

  function computeScopes({ rootSessionId, agentId, principalId, rail, nowMs }) {
    const scopes = {};
    const defs = policy.defaults || {};
    const agentCfg = policy.agents?.[agentId] || {};
    const princCfg = policy.principals?.[principalId] || {};
    const orgCfg = policy.org || {};
    const railCfg = policy.rails?.[rail] || {};
    const burnRate = estimateSessionBurnRate(rootSessionId, nowMs);

    // Session scope
    const sessionLimit = [defs.per_session_minor, agentCfg.per_session_minor, princCfg.per_session_minor]
      .filter((v) => typeof v === "number")
      .reduce((a, b) => Math.min(a, b), Infinity);
    if (Number.isFinite(sessionLimit)) {
      const s = sumScope("root_session_id = ?", [rootSessionId]);
      scopes.session = buildScopeEntry({
        limitMinor: sessionLimit,
        held: s.held,
        committed: s.committed,
        refusalCode: "over_per_session",
        scopeCfg: defs,
        defs,
        burnRate,
        inheritReserve: true
      });
    }

    // Agent day/month
    const agentDayLimit = [defs.per_day_minor, agentCfg.per_day_minor]
      .filter((v) => typeof v === "number")
      .reduce((a, b) => Math.min(a, b), Infinity);
    if (Number.isFinite(agentDayLimit)) {
      const start = windowStartMs(nowMs, "day", agentCfg.period_window || defs.period_window || "rolling");
      const s = sumScope("agent_id = ? AND created_at_ms >= ?", [agentId, start]);
      scopes.agent_day = buildScopeEntry({
        limitMinor: agentDayLimit,
        held: s.held,
        committed: s.committed,
        refusalCode: "over_per_agent",
        scopeCfg: agentCfg,
        defs,
        burnRate
      });
    }
    if (typeof agentCfg.per_month_minor === "number") {
      const start = windowStartMs(nowMs, "month", agentCfg.period_window || defs.period_window || "rolling");
      const s = sumScope("agent_id = ? AND created_at_ms >= ?", [agentId, start]);
      scopes.agent_month = buildScopeEntry({
        limitMinor: agentCfg.per_month_minor,
        held: s.held,
        committed: s.committed,
        refusalCode: "over_per_agent",
        scopeCfg: agentCfg,
        defs,
        burnRate
      });
    }

    // Principal day/month
    if (typeof princCfg.per_day_minor === "number") {
      const start = windowStartMs(nowMs, "day", princCfg.period_window || defs.period_window || "rolling");
      const s = sumScope("principal_id = ? AND created_at_ms >= ?", [principalId, start]);
      scopes.principal_day = buildScopeEntry({
        limitMinor: princCfg.per_day_minor,
        held: s.held,
        committed: s.committed,
        refusalCode: "over_per_principal",
        scopeCfg: princCfg,
        defs,
        burnRate
      });
    }
    if (typeof princCfg.per_month_minor === "number") {
      const start = windowStartMs(nowMs, "month", princCfg.period_window || defs.period_window || "rolling");
      const s = sumScope("principal_id = ? AND created_at_ms >= ?", [principalId, start]);
      scopes.principal_month = buildScopeEntry({
        limitMinor: princCfg.per_month_minor,
        held: s.held,
        committed: s.committed,
        refusalCode: "over_per_principal",
        scopeCfg: princCfg,
        defs,
        burnRate
      });
    }

    // Org day/month
    if (typeof orgCfg.per_day_minor === "number") {
      const start = windowStartMs(nowMs, "day", orgCfg.period_window || "calendar");
      const s = sumScope("created_at_ms >= ?", [start]);
      scopes.org_day = buildScopeEntry({
        limitMinor: orgCfg.per_day_minor,
        held: s.held,
        committed: s.committed,
        refusalCode: "over_per_org",
        scopeCfg: orgCfg,
        defs,
        burnRate
      });
    }
    if (typeof orgCfg.per_month_minor === "number") {
      const start = windowStartMs(nowMs, "month", orgCfg.period_window || "calendar");
      const s = sumScope("created_at_ms >= ?", [start]);
      scopes.org_month = buildScopeEntry({
        limitMinor: orgCfg.per_month_minor,
        held: s.held,
        committed: s.committed,
        refusalCode: "over_per_org",
        scopeCfg: orgCfg,
        defs,
        burnRate
      });
    }

    // Rail day/month
    if (typeof railCfg.per_day_minor === "number") {
      const start = windowStartMs(nowMs, "day", railCfg.period_window || defs.period_window || "rolling");
      const s = sumScope("rail = ? AND created_at_ms >= ?", [rail, start]);
      scopes.rail_day = buildScopeEntry({
        limitMinor: railCfg.per_day_minor,
        held: s.held,
        committed: s.committed,
        refusalCode: "over_per_rail",
        scopeCfg: railCfg,
        defs,
        burnRate
      });
    }

    return scopes;
  }

  function summarizeBudgetSignals(scopes, rootSessionId, rail) {
    const rank = { normal: 0, warn: 1, soft_stop: 2, hard_stop: 3 };
    let worstState = "normal";
    let budgetLow = false;
    let minRunway = null;
    let minReserveRem = null;
    const breached = [];

    for (const [name, s] of Object.entries(scopes)) {
      if (rank[s.budget_state] > rank[worstState]) worstState = s.budget_state;
      if (s.budget_low) budgetLow = true;
      if (s.runway_seconds !== null && (minRunway === null || s.runway_seconds < minRunway)) {
        minRunway = s.runway_seconds;
      }
      if (s.shutdown_reserve_minor > 0 && (minReserveRem === null || s.reserve_remaining_minor < minReserveRem)) {
        minReserveRem = s.reserve_remaining_minor;
      }
      if (s.over_limit) breached.push(name);
    }

    // Also incorporate registered prepaid balances (e.g. RunPod GPU balance)
    const bals = db
      .prepare("SELECT * FROM balances WHERE (session_id IS NULL OR session_id = ?) AND (rail IS NULL OR rail = ?)")
      .all(rootSessionId || "", rail || "");
    for (const b of bals) {
      const balRunway = b.burn_rate_minor_per_sec > 0 ? Math.floor(b.balance_minor / b.burn_rate_minor_per_sec) : null;
      if (balRunway !== null && (minRunway === null || balRunway < minRunway)) {
        minRunway = balRunway;
      }
      const lowByAmt = b.balance_minor <= b.low_threshold_minor;
      const lowByRunway = b.low_runway_seconds !== null && balRunway !== null && balRunway <= b.low_runway_seconds;
      if (lowByAmt || lowByRunway) {
        budgetLow = true;
        if (rank.warn > rank[worstState]) worstState = "warn";
      }
    }

    return {
      budget_state: worstState,
      budget_low: budgetLow,
      runway_seconds: minRunway,
      reserve_remaining_minor: minReserveRem ?? 0,
      breached_scopes: breached
    };
  }

  function budgetSignalHeaders(signals, tight) {
    return {
      ...(tight ? { "X-Agent-Budget-Remaining": String(tight.remaining), "X-Agent-Budget-Scope": tight.scope } : {}),
      "X-Agent-Budget-State": signals.budget_state,
      ...(signals.budget_low ? { "X-Agent-Budget-Low": "true" } : {}),
      ...(signals.runway_seconds !== null ? { "X-Agent-Runway-Seconds": String(signals.runway_seconds) } : {})
    };
  }

  function remainingMap(scopes) {
    const out = {};
    for (const [k, v] of Object.entries(scopes)) out[k] = v.remaining_minor;
    return out;
  }

  function tightestRemaining(scopes) {
    let best = null;
    for (const [k, v] of Object.entries(scopes)) {
      if (!best || v.remaining_minor < best.remaining) {
        best = { scope: k, remaining: v.remaining_minor };
      }
    }
    return best;
  }

  function makeRefusal({
    status,
    error,
    code,
    retry,
    scope,
    sessionId,
    limitMinor,
    remainingMinor,
    budgetState,
    checkpointAllowed,
    reserveRemainingMinor,
    message,
    receiptFields
  }) {
    let receipt_id;
    if (receiptFields) {
      const r = appendReceipt({
        decision: "refused",
        code,
        mandate_check: "fails",
        delivery: "not_applicable",
        ...(budgetState ? { budget_state: budgetState } : {}),
        ...receiptFields
      });
      receipt_id = r.receipt_id;
    }
    return {
      status,
      body: {
        error,
        code,
        retry,
        ...(scope ? { scope } : {}),
        ...(sessionId ? { session_id: sessionId } : {}),
        ...(limitMinor !== undefined ? { limit_minor: limitMinor } : {}),
        ...(remainingMinor !== undefined ? { remaining_minor: remainingMinor } : {}),
        ...(budgetState ? { budget_state: budgetState } : {}),
        ...(checkpointAllowed !== undefined ? { checkpoint_allowed: checkpointAllowed } : {}),
        ...(reserveRemainingMinor !== undefined ? { reserve_remaining_minor: reserveRemainingMinor } : {}),
        asset: policy.unit_of_account,
        scale: policy.scale,
        ...(receipt_id ? { receipt_id } : {}),
        message
      },
      headers: {
        "X-Agent-Decision": "refused",
        "X-Agent-Refusal-Code": code,
        "X-Agent-Retry": retry,
        ...(receipt_id ? { "X-Agent-Receipt": receipt_id } : {}),
        ...(remainingMinor !== undefined ? { "X-Agent-Budget-Remaining": String(remainingMinor) } : {}),
        ...(scope ? { "X-Agent-Budget-Scope": scope } : {}),
        ...(budgetState ? { "X-Agent-Budget-State": budgetState } : {}),
        ...(budgetState === "warn" || budgetState === "soft_stop" || budgetState === "hard_stop"
          ? { "X-Agent-Budget-Low": "true" }
          : {})
      }
    };
  }

  function checkUnifiedIdempotency(idemKey, payloadHash, expectedEndpoint) {
    const existing = db.prepare("SELECT * FROM idempotency_keys WHERE idempotency_key = ?").get(idemKey);
    if (!existing) return null;
    if (existing.endpoint === expectedEndpoint) {
      if (existing.payload_hash === payloadHash) {
        return {
          status: 200,
          body: JSON.parse(existing.response_json),
          headers: { "X-Agent-Decision": "allowed", "X-Idempotent-Replay": "true" }
        };
      }
      return makeRefusal({
        status: 409,
        error: "conflict",
        code: "idempotency_conflict",
        retry: "fix_request",
        scope: "payment",
        message: "idempotency_key reused with a different request payload."
      });
    }
    // Cross-endpoint replay (e.g. /v1/report after /v1/authorize+commit with same idempotency_key)
    return {
      status: 200,
      body: {
        status: "deduplicated",
        deduplicated: true,
        original_endpoint: existing.endpoint,
        idempotency_key: idemKey
      },
      headers: { "X-Agent-Decision": "allowed", "X-Idempotent-Replay": "true" }
    };
  }

  function saveIdempotency(idemKey, endpoint, payloadHash, statusCode, responseBody, nowMs) {
    db.prepare(
      "INSERT OR IGNORE INTO idempotency_keys (idempotency_key, endpoint, payload_hash, status_code, response_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(idemKey, endpoint, payloadHash, statusCode, JSON.stringify(responseBody), nowMs);
  }

  function authorize(reqBody, headerIdemKey) {
    const nowMs = Date.now();
    if (!reqBody || typeof reqBody !== "object") {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "do_not_retry",
        retry: "fix_request",
        scope: "payment",
        message: "Request body must be a JSON object."
      });
    }

    const idempotency_key = reqBody.idempotency_key || headerIdemKey;
    if (!idempotency_key || typeof idempotency_key !== "string") {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "do_not_retry",
        retry: "fix_request",
        scope: "payment",
        message: "Missing required idempotency_key."
      });
    }

    if (policy.require_session_id !== false && (!reqBody.session_id || typeof reqBody.session_id !== "string")) {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "session_required",
        retry: "fix_request",
        scope: "session",
        message: "session_id is required by policy."
      });
    }

    const {
      session_id,
      parent_session_id,
      agent_id,
      principal_id,
      rail,
      payee,
      estimated_max_minor,
      asset,
      scale,
      ttl_seconds,
      agent_cap_minor,
      action_kind = "spend",
      purpose = "work",
      allowance_expires_at
    } = reqBody;

    if (!["work", "checkpoint", "shutdown"].includes(purpose)) {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "do_not_retry",
        retry: "fix_request",
        scope: "payment",
        sessionId: session_id,
        message: "purpose must be one of work, checkpoint, shutdown."
      });
    }

    if (!agent_id || !principal_id || !rail || !asset) {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "do_not_retry",
        retry: "fix_request",
        scope: "payment",
        sessionId: session_id,
        message: "Missing required fields: agent_id, principal_id, rail, asset."
      });
    }

    if (typeof estimated_max_minor !== "number" || !Number.isInteger(estimated_max_minor) || estimated_max_minor < 0) {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "cost_unknown",
        retry: "fix_request",
        scope: "payment",
        sessionId: session_id,
        message: "estimated_max_minor must be a non-negative integer."
      });
    }

    const conv = convertToUnit(estimated_max_minor, asset, scale);
    if (!conv.ok) {
      return makeRefusal({
        status: 403,
        error: "invalid_request",
        code: conv.code,
        retry: "fix_request",
        scope: "payment",
        sessionId: session_id,
        message: `Unsupported or unconvertible asset: ${asset}.`
      });
    }
    const unitAmount = conv.minor;

    const action_hash = sha256Hex(
      canonicalJson({
        session_id,
        parent_session_id: parent_session_id || null,
        agent_id,
        principal_id,
        rail,
        payee: payee || null,
        estimated_max_minor,
        asset,
        scale: conv.effectiveScale,
        action_kind,
        purpose
      })
    );

    const receiptBase = {
      idempotency_key,
      action_hash,
      session_id,
      ...(parent_session_id ? { parent_session_id } : {}),
      agent_id,
      principal_id,
      rail,
      ...(payee ? { payee } : {}),
      purpose,
      amount_minor: unitAmount,
      asset: policy.unit_of_account,
      scale: policy.scale
    };

    db.exec("BEGIN IMMEDIATE");
    try {
      expireStaleHolds(nowMs);

      // 1. Unified idempotency replay / conflict
      const idemHit = checkUnifiedIdempotency(idempotency_key, action_hash, "authorize");
      if (idemHit) {
        db.exec("COMMIT");
        return idemHit;
      }

      // 2. Resolve root_session_id for sub-agent inheritance
      let rootSessionId = session_id;
      if (parent_session_id) {
        const parentRow = db.prepare("SELECT root_session_id, principal_id FROM sessions WHERE session_id = ?").get(parent_session_id);
        if (parentRow && parentRow.principal_id === principal_id) rootSessionId = parentRow.root_session_id;
      }
      db.prepare(
        "INSERT OR IGNORE INTO sessions (session_id, root_session_id, principal_id, agent_id, created_at_ms) VALUES (?, ?, ?, ?, ?)"
      ).run(session_id, rootSessionId, principal_id, agent_id, nowMs);

      // 3. Kill switches
      const ks = policy.kill_switch || {};
      const sessRow = db.prepare("SELECT killed FROM sessions WHERE session_id = ?").get(session_id);
      const rootRow = db.prepare("SELECT killed FROM sessions WHERE session_id = ?").get(rootSessionId);
      if (
        ks.all === true ||
        sessRow?.killed === 1 ||
        rootRow?.killed === 1 ||
        (ks.paused_sessions || []).includes(session_id) ||
        (ks.paused_sessions || []).includes(rootSessionId) ||
        (ks.paused_agents || []).includes(agent_id) ||
        (ks.paused_principals || []).includes(principal_id)
      ) {
        const out = makeRefusal({
          status: 403,
          error: "budget_refused",
          code: "kill_switch",
          retry: "do_not_retry",
          scope: "session",
          sessionId: session_id,
          budgetState: "hard_stop",
          checkpointAllowed: false,
          message: "Spend blocked by kill switch.",
          receiptFields: receiptBase
        });
        db.exec("COMMIT");
        return out;
      }

      // 4. Recipient checks
      const recCfg = policy.recipients || { mode: "open_with_checks", lookalike_check: true };
      let payee_check = "unknown";
      if (payee) {
        if ((recCfg.deny || []).includes(payee)) {
          const out = makeRefusal({
            status: 403,
            error: "budget_refused",
            code: "recipient_not_allowed",
            retry: "do_not_retry",
            scope: "recipient",
            sessionId: session_id,
            message: `Recipient ${payee} is on the deny list.`,
            receiptFields: { ...receiptBase, payee_check: "denied" }
          });
          db.exec("COMMIT");
          return out;
        }
        if (recCfg.lookalike_check !== false && isLookalikeAddress(payee, recCfg.allow || [])) {
          const out = makeRefusal({
            status: 403,
            error: "budget_refused",
            code: "recipient_lookalike",
            retry: "do_not_retry",
            scope: "recipient",
            sessionId: session_id,
            message: `Recipient ${payee} resembles an allowlisted address (possible address poisoning).`,
            receiptFields: { ...receiptBase, payee_check: "lookalike" }
          });
          db.exec("COMMIT");
          return out;
        }
        if (recCfg.mode === "allowlist" && !(recCfg.allow || []).includes(payee)) {
          const out = makeRefusal({
            status: 403,
            error: "budget_refused",
            code: "recipient_not_allowed",
            retry: "do_not_retry",
            scope: "recipient",
            sessionId: session_id,
            message: `Recipient ${payee} is not on the operator allowlist.`,
            receiptFields: { ...receiptBase, payee_check: "denied" }
          });
          db.exec("COMMIT");
          return out;
        }
        payee_check = (recCfg.allow || []).includes(payee) ? "allowlisted" : "unknown";
      }

      // 5. Per-payment cap (operator cap intersected with optional lower agent_cap_minor)
      const defs = policy.defaults || {};
      const agentCfg = policy.agents?.[agent_id] || {};
      const princCfg = policy.principals?.[principal_id] || {};
      const railCfg = policy.rails?.[rail] || {};
      const opPerPay = [
        defs.per_payment_minor,
        agentCfg.per_payment_minor,
        princCfg.per_payment_minor,
        railCfg.per_payment_minor
      ]
        .filter((v) => typeof v === "number")
        .reduce((a, b) => Math.min(a, b), Infinity);

      let effectivePerPay = opPerPay;
      if (typeof agent_cap_minor === "number" && Number.isInteger(agent_cap_minor) && agent_cap_minor >= 0) {
        effectivePerPay = Math.min(effectivePerPay, agent_cap_minor);
      }
      if (Number.isFinite(effectivePerPay) && unitAmount > effectivePerPay) {
        const out = makeRefusal({
          status: 403,
          error: "budget_refused",
          code: "over_per_payment",
          retry: "do_not_retry",
          scope: "payment",
          sessionId: session_id,
          limitMinor: effectivePerPay,
          remainingMinor: effectivePerPay,
          message: `Requested ${unitAmount} exceeds per-payment limit ${effectivePerPay}.`,
          receiptFields: { ...receiptBase, payee_check }
        });
        db.exec("COMMIT");
        return out;
      }

      // 6. Multi-scope budget + shutdown_reserve (soft_stop / hard_stop) check
      const scopes = computeScopes({ rootSessionId, agentId: agent_id, principalId: principal_id, rail, nowMs });
      const isCheckpoint = purpose === "checkpoint" || purpose === "shutdown";

      for (const [scopeName, s] of Object.entries(scopes)) {
        // Hard over-limit or zero remaining refuses EVERYTHING (including checkpoint)
        if (s.over_limit || s.remaining_minor === 0) {
          const out = makeRefusal({
            status: 403,
            error: "budget_refused",
            code: isCheckpoint ? "budget_hard_stop" : s.refusal_code,
            retry: "do_not_retry",
            scope: scopeName,
            sessionId: session_id,
            limitMinor: s.limit_minor,
            remainingMinor: s.remaining_minor,
            budgetState: "hard_stop",
            checkpointAllowed: false,
            reserveRemainingMinor: 0,
            message: `Scope '${scopeName}' reached hard stop (remaining ${s.remaining_minor} of ${s.limit_minor}).`,
            receiptFields: { ...receiptBase, payee_check }
          });
          db.exec("COMMIT");
          return out;
        }

        if (!isCheckpoint && unitAmount > s.normal_available_minor) {
          // soft_stop applies when scope is in/entering the shutdown reserve (normal_available === 0 or request fits in remaining but crosses into reserve)
          const inReserveBoundary = s.shutdown_reserve_minor > 0 && s.reserve_remaining_minor > 0 && (s.normal_available_minor === 0 || unitAmount <= s.remaining_minor);
          if (inReserveBoundary) {
            const out = makeRefusal({
              status: 403,
              error: "budget_refused",
              code: "budget_soft_stop",
              retry: "do_not_retry",
              scope: scopeName,
              sessionId: session_id,
              limitMinor: s.limit_minor,
              remainingMinor: s.remaining_minor,
              budgetState: "soft_stop",
              checkpointAllowed: true,
              reserveRemainingMinor: s.reserve_remaining_minor,
              message: `Scope '${scopeName}' entered soft_stop: normal work refused; ${s.reserve_remaining_minor} reserved for purpose='checkpoint' or 'shutdown'.`,
              receiptFields: { ...receiptBase, payee_check }
            });
            db.exec("COMMIT");
            return out;
          }
          const out = makeRefusal({
            status: 403,
            error: "budget_refused",
            code: s.refusal_code,
            retry: "do_not_retry",
            scope: scopeName,
            sessionId: session_id,
            limitMinor: s.limit_minor,
            remainingMinor: s.remaining_minor,
            budgetState: "hard_stop",
            checkpointAllowed: false,
            reserveRemainingMinor: 0,
            message: `Insufficient budget in scope '${scopeName}' (requested ${unitAmount}, remaining ${s.remaining_minor} of ${s.limit_minor}).`,
            receiptFields: { ...receiptBase, payee_check }
          });
          db.exec("COMMIT");
          return out;
        }

        if (isCheckpoint && unitAmount > s.remaining_minor) {
          const out = makeRefusal({
            status: 403,
            error: "budget_refused",
            code: "budget_hard_stop",
            retry: "do_not_retry",
            scope: scopeName,
            sessionId: session_id,
            limitMinor: s.limit_minor,
            remainingMinor: s.remaining_minor,
            budgetState: "hard_stop",
            checkpointAllowed: false,
            reserveRemainingMinor: s.reserve_remaining_minor,
            message: `Checkpoint spend ${unitAmount} exceeds remaining reserve ${s.remaining_minor} in scope '${scopeName}'.`,
            receiptFields: { ...receiptBase, payee_check }
          });
          db.exec("COMMIT");
          return out;
        }
      }

      // 7. Create hold
      const resCfg = policy.reservations || {};
      const defaultTtl = resCfg.default_lease_seconds || 300;
      const maxTtl = resCfg.max_lease_seconds || 900;
      const effectiveTtl = Math.min(maxTtl, Math.max(1, Number.isInteger(ttl_seconds) ? ttl_seconds : defaultTtl));
      const expiresAtMs = nowMs + effectiveTtl * 1000;
      const allowanceExpiresAtMs = allowance_expires_at ? Date.parse(allowance_expires_at) : null;
      const hold_id = "hold_" + crypto.randomBytes(8).toString("hex");

      const postScopes = {};
      for (const [k, v] of Object.entries(scopes)) {
        const nextRem = Math.max(0, v.remaining_minor - unitAmount);
        postScopes[k] = buildScopeEntry({
          limitMinor: v.limit_minor,
          held: v.held_minor + unitAmount,
          committed: v.committed_minor,
          refusalCode: v.refusal_code,
          scopeCfg: {
            shutdown_reserve_minor: v.shutdown_reserve_minor,
            low_budget_threshold_pct: policy.defaults?.low_budget_threshold_pct,
            low_runway_seconds: policy.defaults?.low_runway_seconds
          },
          defs,
          burnRate: estimateSessionBurnRate(rootSessionId, nowMs)
        });
        postScopes[k].remaining_minor = nextRem;
      }
      const remAfter = remainingMap(postScopes);
      const signals = summarizeBudgetSignals(postScopes, rootSessionId, rail);

      const receipt = appendReceipt({
        decision: "held",
        hold_id,
        ...receiptBase,
        payee_check,
        mandate_check: "holds",
        delivery: "not_applicable",
        budget_state: signals.budget_state,
        remaining_after: remAfter
      });

      if (signals.budget_low) {
        recordAlert({
          kind: "budget_low",
          sessionId: session_id,
          scope: tightestRemaining(postScopes)?.scope,
          payload: { budget_state: signals.budget_state, runway_seconds: signals.runway_seconds, remaining: remAfter }
        });
      }

      const responseBody = {
        hold_id,
        status: "held",
        idempotency_key,
        session_id,
        granted_minor: unitAmount,
        asset: policy.unit_of_account,
        scale: policy.scale,
        expires_at: new Date(expiresAtMs).toISOString(),
        remaining: remAfter,
        budget_state: signals.budget_state,
        budget_low: signals.budget_low,
        runway_seconds: signals.runway_seconds,
        reserve_remaining_minor: signals.reserve_remaining_minor,
        locked_fx_rate: {
          numerator: conv.rateNum,
          denominator: conv.rateDen,
          unit_of_account: policy.unit_of_account
        },
        receipt_id: receipt.receipt_id,
        action_hash
      };

      db.prepare(`
        INSERT INTO holds (
          hold_id, idempotency_key, action_hash, session_id, root_session_id,
          agent_id, principal_id, rail, payee, action_kind, purpose, granted_minor,
          asset, scale, fx_rate_num, fx_rate_den, status, created_at_ms, expires_at_ms,
          allowance_expires_at_ms, updated_at_ms, response_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'held', ?, ?, ?, ?, ?)
      `).run(
        hold_id,
        idempotency_key,
        action_hash,
        session_id,
        rootSessionId,
        agent_id,
        principal_id,
        rail,
        payee || null,
        action_kind,
        purpose,
        unitAmount,
        asset,
        conv.effectiveScale,
        conv.rateNum,
        conv.rateDen,
        nowMs,
        expiresAtMs,
        Number.isFinite(allowanceExpiresAtMs) ? allowanceExpiresAtMs : null,
        nowMs,
        JSON.stringify(responseBody)
      );

      saveIdempotency(idempotency_key, "authorize", action_hash, 201, responseBody, nowMs);

      db.exec("COMMIT");
      const tight = tightestRemaining(postScopes);
      return {
        status: 201,
        body: responseBody,
        headers: {
          "X-Agent-Decision": "allowed",
          "X-Agent-Receipt": receipt.receipt_id,
          ...budgetSignalHeaders(signals, tight)
        }
      };
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      return makeRefusal({
        status: 503,
        error: "service_unavailable",
        code: "ledger_unavailable",
        retry: "do_not_retry",
        scope: "system",
        sessionId: session_id,
        message: "Ledger transaction failed; failing closed."
      });
    }
  }

  function extendHold(holdId, reqBody) {
    const nowMs = Date.now();
    if (!reqBody || typeof reqBody.additional_ttl_seconds !== "number" || !Number.isInteger(reqBody.additional_ttl_seconds) || reqBody.additional_ttl_seconds < 1) {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "do_not_retry",
        retry: "fix_request",
        scope: "payment",
        message: "additional_ttl_seconds must be a positive integer."
      });
    }
    const addMinor = reqBody.additional_minor ?? 0;
    if (!Number.isInteger(addMinor) || addMinor < 0) {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "cost_unknown",
        retry: "fix_request",
        scope: "payment",
        message: "additional_minor must be a non-negative integer."
      });
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      expireStaleHolds(nowMs);
      const hold = db.prepare("SELECT * FROM holds WHERE hold_id = ?").get(holdId);
      if (!hold) {
        db.exec("COMMIT");
        return makeRefusal({ status: 404, error: "invalid_request", code: "invalid_state_transition", retry: "fix_request", scope: "payment", message: `Hold ${holdId} not found.` });
      }
      if (hold.status !== "held") {
        db.exec("COMMIT");
        return makeRefusal({ status: 409, error: "conflict", code: "invalid_state_transition", retry: "do_not_retry", scope: "payment", sessionId: hold.session_id, message: `Cannot extend hold in state '${hold.status}'.` });
      }

      const scopes = computeScopes({
        rootSessionId: hold.root_session_id,
        agentId: hold.agent_id,
        principalId: hold.principal_id,
        rail: hold.rail,
        nowMs
      });

      const isCheckpoint = hold.purpose === "checkpoint" || hold.purpose === "shutdown";
      if (addMinor > 0) {
        for (const [scopeName, s] of Object.entries(scopes)) {
          const allowed = isCheckpoint ? s.remaining_minor : s.normal_available_minor;
          if (addMinor > allowed) {
            const isSoft = !isCheckpoint && s.shutdown_reserve_minor > 0 && s.reserve_remaining_minor > 0;
            const out = makeRefusal({
              status: 403,
              error: "budget_refused",
              code: isSoft ? "budget_soft_stop" : s.refusal_code,
              retry: "do_not_retry",
              scope: scopeName,
              sessionId: hold.session_id,
              limitMinor: s.limit_minor,
              remainingMinor: s.remaining_minor,
              budgetState: isSoft ? "soft_stop" : "hard_stop",
              checkpointAllowed: isSoft,
              reserveRemainingMinor: s.reserve_remaining_minor,
              message: `Extension of ${addMinor} refused in scope '${scopeName}'.`
            });
            db.exec("COMMIT");
            return out;
          }
        }
      }

      const maxTtl = policy.reservations?.max_lease_seconds || 900;
      const addedTtl = Math.min(maxTtl, reqBody.additional_ttl_seconds);
      const newExpiresAtMs = Math.max(nowMs, hold.expires_at_ms) + addedTtl * 1000;
      const newGranted = hold.granted_minor + addMinor;

      db.prepare("UPDATE holds SET expires_at_ms = ?, granted_minor = ?, updated_at_ms = ? WHERE hold_id = ?")
        .run(newExpiresAtMs, newGranted, nowMs, holdId);

      const postScopes = computeScopes({
        rootSessionId: hold.root_session_id,
        agentId: hold.agent_id,
        principalId: hold.principal_id,
        rail: hold.rail,
        nowMs
      });
      const rem = remainingMap(postScopes);
      const signals = summarizeBudgetSignals(postScopes, hold.root_session_id, hold.rail);

      const receipt = appendReceipt({
        decision: "extended",
        hold_id: hold.hold_id,
        idempotency_key: hold.idempotency_key,
        action_hash: hold.action_hash,
        session_id: hold.session_id,
        agent_id: hold.agent_id,
        principal_id: hold.principal_id,
        rail: hold.rail,
        payee: hold.payee || undefined,
        purpose: hold.purpose,
        amount_minor: addMinor,
        asset: policy.unit_of_account,
        scale: policy.scale,
        mandate_check: "holds",
        delivery: "not_applicable",
        budget_state: signals.budget_state,
        remaining_after: rem
      });

      db.exec("COMMIT");
      const tight = tightestRemaining(postScopes);
      return {
        status: 200,
        body: {
          hold_id: hold.hold_id,
          status: "held",
          granted_minor: newGranted,
          checkpointed_minor: hold.checkpointed_minor,
          expires_at: new Date(newExpiresAtMs).toISOString(),
          remaining: rem,
          budget_state: signals.budget_state,
          budget_low: signals.budget_low,
          runway_seconds: signals.runway_seconds,
          reserve_remaining_minor: signals.reserve_remaining_minor,
          receipt_id: receipt.receipt_id
        },
        headers: {
          "X-Agent-Decision": "allowed",
          "X-Agent-Receipt": receipt.receipt_id,
          ...budgetSignalHeaders(signals, tight)
        }
      };
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
      return makeRefusal({ status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry", scope: "system", message: "Ledger error during extend." });
    }
  }

  function checkpointHold(holdId, reqBody, headerIdemKey) {
    const nowMs = Date.now();
    if (!reqBody || typeof reqBody.checkpoint_minor !== "number" || !Number.isInteger(reqBody.checkpoint_minor) || reqBody.checkpoint_minor <= 0) {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "cost_unknown",
        retry: "fix_request",
        scope: "payment",
        message: "checkpoint_minor must be a positive integer."
      });
    }
    const idemKey = reqBody.idempotency_key || headerIdemKey;
    const payloadHash = sha256Hex(canonicalJson({ holdId, checkpoint_minor: reqBody.checkpoint_minor, settlement_ref: reqBody.settlement_ref || null }));

    db.exec("BEGIN IMMEDIATE");
    try {
      expireStaleHolds(nowMs);
      if (idemKey) {
        const hit = checkUnifiedIdempotency(idemKey, payloadHash, "checkpoint");
        if (hit) { db.exec("COMMIT"); return hit; }
      }

      const hold = db.prepare("SELECT * FROM holds WHERE hold_id = ?").get(holdId);
      if (!hold) {
        db.exec("COMMIT");
        return makeRefusal({ status: 404, error: "invalid_request", code: "invalid_state_transition", retry: "fix_request", scope: "payment", message: `Hold ${holdId} not found.` });
      }
      if (hold.status !== "held") {
        db.exec("COMMIT");
        return makeRefusal({ status: 409, error: "conflict", code: "invalid_state_transition", retry: "do_not_retry", scope: "payment", sessionId: hold.session_id, message: `Cannot checkpoint hold in state '${hold.status}'.` });
      }

      const conv = convertWithRate(reqBody.checkpoint_minor, hold.scale, policy.scale, hold.fx_rate_num, hold.fx_rate_den);
      const cpUnit = conv.minor;
      const newCheckpointed = hold.checkpointed_minor + cpUnit;
      const extraNeeded = Math.max(0, newCheckpointed - hold.granted_minor);

      if (extraNeeded > 0) {
        const scopes = computeScopes({
          rootSessionId: hold.root_session_id,
          agentId: hold.agent_id,
          principalId: hold.principal_id,
          rail: hold.rail,
          nowMs
        });
        for (const [scopeName, s] of Object.entries(scopes)) {
          if (extraNeeded > s.remaining_minor) {
            const out = makeRefusal({
              status: 403,
              error: "budget_refused",
              code: s.refusal_code,
              retry: "do_not_retry",
              scope: scopeName,
              sessionId: hold.session_id,
              limitMinor: s.limit_minor,
              remainingMinor: s.remaining_minor,
              budgetState: "hard_stop",
              checkpointAllowed: false,
              message: `Checkpoint exceeds remaining budget in scope '${scopeName}'.`
            });
            db.exec("COMMIT");
            return out;
          }
        }
      }

      const newGranted = Math.max(hold.granted_minor, newCheckpointed);
      db.prepare("UPDATE holds SET checkpointed_minor = ?, granted_minor = ?, updated_at_ms = ? WHERE hold_id = ?")
        .run(newCheckpointed, newGranted, nowMs, holdId);

      const postScopes = computeScopes({
        rootSessionId: hold.root_session_id,
        agentId: hold.agent_id,
        principalId: hold.principal_id,
        rail: hold.rail,
        nowMs
      });
      const rem = remainingMap(postScopes);
      const signals = summarizeBudgetSignals(postScopes, hold.root_session_id, hold.rail);

      const receipt = appendReceipt({
        decision: "checkpoint_committed",
        hold_id: hold.hold_id,
        ...(idemKey ? { idempotency_key: idemKey } : {}),
        action_hash: hold.action_hash,
        session_id: hold.session_id,
        agent_id: hold.agent_id,
        principal_id: hold.principal_id,
        rail: hold.rail,
        payee: hold.payee || undefined,
        purpose: hold.purpose,
        amount_minor: cpUnit,
        asset: policy.unit_of_account,
        scale: policy.scale,
        mandate_check: "holds",
        settlement_ref: reqBody.settlement_ref,
        delivery: reqBody.delivery || "delivered",
        budget_state: signals.budget_state,
        remaining_after: rem
      });

      const body = {
        hold_id: hold.hold_id,
        status: "held",
        checkpoint_minor: cpUnit,
        total_checkpointed_minor: newCheckpointed,
        granted_minor: newGranted,
        remaining: rem,
        budget_state: signals.budget_state,
        budget_low: signals.budget_low,
        runway_seconds: signals.runway_seconds,
        reserve_remaining_minor: signals.reserve_remaining_minor,
        receipt_id: receipt.receipt_id
      };
      if (idemKey) saveIdempotency(idemKey, "checkpoint", payloadHash, 200, body, nowMs);

      db.exec("COMMIT");
      const tight = tightestRemaining(postScopes);
      return {
        status: 200,
        body,
        headers: {
          "X-Agent-Decision": "allowed",
          "X-Agent-Receipt": receipt.receipt_id,
          ...budgetSignalHeaders(signals, tight)
        }
      };
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
      return makeRefusal({ status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry", scope: "system", message: "Ledger error during checkpoint." });
    }
  }

  function commitHold(holdId, reqBody) {
    const nowMs = Date.now();
    if (!reqBody || typeof reqBody.actual_minor !== "number" || !Number.isInteger(reqBody.actual_minor) || reqBody.actual_minor < 0) {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "cost_unknown",
        retry: "fix_request",
        scope: "payment",
        message: "actual_minor must be a non-negative integer."
      });
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      expireStaleHolds(nowMs);
      const hold = db.prepare("SELECT * FROM holds WHERE hold_id = ?").get(holdId);
      if (!hold) {
        db.exec("COMMIT");
        return makeRefusal({ status: 404, error: "invalid_request", code: "invalid_state_transition", retry: "fix_request", scope: "payment", message: `Hold ${holdId} not found.` });
      }

      // Convert actual_minor using FX rate locked at authorize time
      const conv = convertWithRate(reqBody.actual_minor, hold.scale, policy.scale, hold.fx_rate_num, hold.fx_rate_den);
      const actualUnit = conv.minor;

      if (hold.status === "committed" || hold.status === "committed_late") {
        db.exec("COMMIT");
        if (hold.actual_minor === actualUnit) {
          return {
            status: 200,
            body: {
              hold_id: hold.hold_id,
              status: hold.status,
              granted_minor: hold.granted_minor,
              actual_minor: hold.actual_minor,
              overage_minor: hold.overage_minor,
              asset: policy.unit_of_account,
              scale: policy.scale
            },
            headers: { "X-Agent-Decision": "allowed" }
          };
        }
        return makeRefusal({
          status: 409,
          error: "conflict",
          code: "invalid_state_transition",
          retry: "fix_request",
          scope: "payment",
          sessionId: hold.session_id,
          message: `Hold ${holdId} already committed with a different actual_minor.`
        });
      }

      const isLate = hold.status === "expired";
      const hasProof = (typeof reqBody.settlement_ref === "string" && reqBody.settlement_ref.trim().length > 0) || Boolean(reqBody.proof);
      if (isLate && !hasProof) {
        db.exec("COMMIT");
        return makeRefusal({
          status: 409,
          error: "conflict",
          code: "invalid_state_transition",
          retry: "do_not_retry",
          scope: "payment",
          sessionId: hold.session_id,
          message: "Cannot late-commit an expired hold without settlement_ref or settlement proof."
        });
      }
      if (!isLate && hold.status !== "held") {
        db.exec("COMMIT");
        return makeRefusal({
          status: 409,
          error: "conflict",
          code: "invalid_state_transition",
          retry: "do_not_retry",
          scope: "payment",
          sessionId: hold.session_id,
          message: `Cannot commit hold in state '${hold.status}'.`
        });
      }

      const finalActual = Math.max(actualUnit, hold.checkpointed_minor);
      const overage = Math.max(0, finalActual - hold.granted_minor);
      if (!isLate && overage > 0 && !(hold.rail === "llm" && policy.allow_metered_overage !== false)) {
        db.exec("COMMIT");
        return makeRefusal({
          status: 409,
          error: "conflict",
          code: "overage_not_allowed",
          retry: "do_not_retry",
          scope: "payment",
          sessionId: hold.session_id,
          limitMinor: hold.granted_minor,
          message: `Actual spend ${finalActual} exceeds granted hold ${hold.granted_minor} on non-metered rail '${hold.rail}'.`
        });
      }

      const nextStatus = isLate ? "committed_late" : "committed";
      const delivery = reqBody.delivery || "delivered";
      db.prepare(
        "UPDATE holds SET status = ?, actual_minor = ?, overage_minor = ?, settlement_ref = ?, delivery = ?, updated_at_ms = ? WHERE hold_id = ?"
      ).run(nextStatus, finalActual, overage, reqBody.settlement_ref || null, delivery, nowMs, holdId);

      const scopes = computeScopes({
        rootSessionId: hold.root_session_id,
        agentId: hold.agent_id,
        principalId: hold.principal_id,
        rail: hold.rail,
        nowMs
      });
      const rem = remainingMap(scopes);
      const signals = summarizeBudgetSignals(scopes, hold.root_session_id, hold.rail);
      const overLimit = signals.breached_scopes.length > 0;

      const receipt = appendReceipt({
        decision: nextStatus,
        hold_id: hold.hold_id,
        idempotency_key: hold.idempotency_key,
        action_hash: hold.action_hash,
        session_id: hold.session_id,
        agent_id: hold.agent_id,
        principal_id: hold.principal_id,
        rail: hold.rail,
        payee: hold.payee || undefined,
        purpose: hold.purpose,
        amount_minor: finalActual,
        ...(overage > 0 ? { overage_minor: overage } : {}),
        ...(overLimit ? { over_limit: true, breached_scopes: signals.breached_scopes } : {}),
        asset: policy.unit_of_account,
        scale: policy.scale,
        mandate_check: overLimit ? "fails" : "holds",
        settlement_ref: reqBody.settlement_ref,
        delivery,
        budget_state: signals.budget_state,
        remaining_after: rem
      });

      let alert_id;
      if (isLate && overLimit) {
        alert_id = recordAlert({
          kind: "over_limit_late_commit",
          sessionId: hold.session_id,
          scope: signals.breached_scopes[0],
          payload: { hold_id: hold.hold_id, actual_minor: finalActual, budget_exceeded: signals.breached_scopes.length > 0,
        breached_scopes: signals.breached_scopes, settlement_ref: reqBody.settlement_ref }
        });
      }

      db.exec("COMMIT");
      const tight = tightestRemaining(scopes);
      return {
        status: 200,
        body: {
          hold_id: hold.hold_id,
          status: nextStatus,
          granted_minor: hold.granted_minor,
          actual_minor: finalActual,
          released_minor: Math.max(0, hold.granted_minor - finalActual),
          overage_minor: overage,
          over_limit: overLimit,
          breached_scopes: signals.breached_scopes,
          ...(alert_id ? { alert_id } : {}),
          asset: policy.unit_of_account,
          scale: policy.scale,
          remaining: rem,
          budget_state: signals.budget_state,
          budget_low: signals.budget_low,
          runway_seconds: signals.runway_seconds,
          reserve_remaining_minor: signals.reserve_remaining_minor,
          receipt_id: receipt.receipt_id
        },
        headers: {
          "X-Agent-Decision": "allowed",
          "X-Agent-Receipt": receipt.receipt_id,
          ...budgetSignalHeaders(signals, tight)
        }
      };
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
      return makeRefusal({ status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry", scope: "system", message: "Ledger error during commit." });
    }
  }

  function releaseHold(holdId, reqBody) {
    const nowMs = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      expireStaleHolds(nowMs);
      const hold = db.prepare("SELECT * FROM holds WHERE hold_id = ?").get(holdId);
      if (!hold) {
        db.exec("COMMIT");
        return makeRefusal({ status: 404, error: "invalid_request", code: "invalid_state_transition", retry: "fix_request", scope: "payment", message: `Hold ${holdId} not found.` });
      }
      if (hold.status === "released") {
        db.exec("COMMIT");
        return { status: 200, body: { hold_id: hold.hold_id, status: "released", released_minor: hold.granted_minor }, headers: { "X-Agent-Decision": "allowed" } };
      }
      if (hold.status !== "held") {
        db.exec("COMMIT");
        return makeRefusal({ status: 409, error: "conflict", code: "invalid_state_transition", retry: "do_not_retry", scope: "payment", sessionId: hold.session_id, message: `Cannot release hold in state '${hold.status}'.` });
      }

      const reason = reqBody?.reason || "cancelled";
      const isAllowanceRevoke = hold.action_kind === "allowance" && (reason === "allowance_revoked" || reason === "allowance_expired");
      db.prepare("UPDATE holds SET status = 'released', delivery = 'not_applicable', updated_at_ms = ? WHERE hold_id = ?").run(nowMs, holdId);

      const scopes = computeScopes({
        rootSessionId: hold.root_session_id,
        agentId: hold.agent_id,
        principalId: hold.principal_id,
        rail: hold.rail,
        nowMs
      });
      const rem = remainingMap(scopes);

      const receipt = appendReceipt({
        decision: isAllowanceRevoke ? "allowance_released" : "released",
        hold_id: hold.hold_id,
        idempotency_key: hold.idempotency_key,
        action_hash: hold.action_hash,
        session_id: hold.session_id,
        agent_id: hold.agent_id,
        principal_id: hold.principal_id,
        rail: hold.rail,
        payee: hold.payee || undefined,
        purpose: hold.purpose,
        amount_minor: hold.granted_minor,
        asset: policy.unit_of_account,
        scale: policy.scale,
        mandate_check: "holds",
        delivery: "not_applicable",
        remaining_after: rem
      });

      db.exec("COMMIT");
      return {
        status: 200,
        body: {
          hold_id: hold.hold_id,
          status: "released",
          reason,
          released_minor: hold.granted_minor,
          remaining: rem,
          receipt_id: receipt.receipt_id
        },
        headers: { "X-Agent-Decision": "allowed", "X-Agent-Receipt": receipt.receipt_id }
      };
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
      return makeRefusal({ status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry", scope: "system", message: "Ledger error during release." });
    }
  }

  function reportSpend(reqBody, headerIdemKey) {
    const nowMs = Date.now();
    if (!reqBody || typeof reqBody !== "object") {
      return makeRefusal({ status: 400, error: "invalid_request", code: "do_not_retry", retry: "fix_request", scope: "payment", message: "Body must be JSON object." });
    }
    const idempotency_key = reqBody.idempotency_key || headerIdemKey;
    const { session_id, parent_session_id, agent_id, principal_id, rail, payee, actual_minor, asset, scale, settlement_ref, delivery = "delivered" } = reqBody;
    if (!idempotency_key || !session_id || !agent_id || !principal_id || !rail || !asset) {
      return makeRefusal({ status: 400, error: "invalid_request", code: "do_not_retry", retry: "fix_request", scope: "payment", message: "Missing required fields for /v1/report." });
    }
    if (typeof actual_minor !== "number" || !Number.isInteger(actual_minor) || actual_minor < 0) {
      return makeRefusal({ status: 400, error: "invalid_request", code: "cost_unknown", retry: "fix_request", scope: "payment", message: "actual_minor must be a non-negative integer." });
    }
    const conv = convertToUnit(actual_minor, asset, scale);
    if (!conv.ok) {
      return makeRefusal({ status: 400, error: "invalid_request", code: conv.code, retry: "fix_request", scope: "payment", message: `Unsupported asset ${asset}.` });
    }
    const unitActual = conv.minor;
    const payload_hash = sha256Hex(canonicalJson({ session_id, agent_id, principal_id, rail, payee: payee || null, actual_minor, asset, settlement_ref: settlement_ref || null }));

    db.exec("BEGIN IMMEDIATE");
    try {
      expireStaleHolds(nowMs);
      const idemHit = checkUnifiedIdempotency(idempotency_key, payload_hash, "report");
      if (idemHit) {
        db.exec("COMMIT");
        return idemHit;
      }

      let rootSessionId = session_id;
      if (parent_session_id) {
        const p = db.prepare("SELECT root_session_id FROM sessions WHERE session_id = ?").get(parent_session_id);
        rootSessionId = p ? p.root_session_id : parent_session_id;
      }
      db.prepare(
        "INSERT OR IGNORE INTO sessions (session_id, root_session_id, principal_id, agent_id, created_at_ms) VALUES (?, ?, ?, ?, ?)"
      ).run(session_id, rootSessionId, principal_id, agent_id, nowMs);

      const report_id = "rep_" + crypto.randomBytes(8).toString("hex");
      db.prepare(`
        INSERT INTO reports (
          report_id, idempotency_key, payload_hash, session_id, root_session_id,
          agent_id, principal_id, rail, payee, actual_minor, asset, scale,
          created_at_ms, settlement_ref, delivery, response_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')
      `).run(
        report_id, idempotency_key, payload_hash, session_id, rootSessionId,
        agent_id, principal_id, rail, payee || null, unitActual, policy.unit_of_account,
        policy.scale, nowMs, settlement_ref || null, delivery
      );

      const scopes = computeScopes({ rootSessionId, agentId: agent_id, principalId: principal_id, rail, nowMs });
      const rem = remainingMap(scopes);
      const signals = summarizeBudgetSignals(scopes, rootSessionId, rail);

      const receipt = appendReceipt({
        decision: "reported",
        idempotency_key,
        session_id,
        agent_id,
        principal_id,
        rail,
        payee: payee || undefined,
        amount_minor: unitActual,
        asset: policy.unit_of_account,
        scale: policy.scale,
        mandate_check: signals.breached_scopes.length > 0 ? "fails" : "holds",
        ...(signals.breached_scopes.length > 0 ? { over_limit: true, breached_scopes: signals.breached_scopes } : {}),
        settlement_ref,
        delivery,
        budget_state: signals.budget_state,
        remaining_after: rem
      });

      const responseBody = {
        report_id,
        status: "recorded",
        budget_exceeded: signals.breached_scopes.length > 0,
        actual_minor: unitActual,
        asset: policy.unit_of_account,
        scale: policy.scale,
        breached: signals.breached_scopes.length > 0,
        breached_scopes: signals.breached_scopes,
        remaining: rem,
        budget_state: signals.budget_state,
        budget_low: signals.budget_low,
        receipt_id: receipt.receipt_id
      };
      db.prepare("UPDATE reports SET response_json = ? WHERE report_id = ?").run(JSON.stringify(responseBody), report_id);
      saveIdempotency(idempotency_key, "report", payload_hash, 201, responseBody, nowMs);

      db.exec("COMMIT");
      return { status: 201, body: responseBody, headers: { "X-Agent-Decision": "allowed", "X-Agent-Receipt": receipt.receipt_id } };
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
      return makeRefusal({ status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry", scope: "system", message: "Ledger error during report." });
    }
  }

  function recordRefund(reqBody, headers = {}) {
    const nowMs = Date.now();
    if (!checkOperatorAuth(headers)) {
      return makeRefusal({
        status: 403,
        error: "forbidden",
        code: "unauthorized_caller",
        retry: "do_not_retry",
        scope: "system",
        message: "POST /v1/refunds is operator- or rail-webhook-authenticated only and is never agent-callable."
      });
    }
    if (!reqBody || typeof reqBody !== "object") {
      return makeRefusal({ status: 400, error: "invalid_request", code: "do_not_retry", retry: "fix_request", scope: "payment", message: "Body must be JSON object." });
    }
    const idempotency_key = reqBody.idempotency_key || headers["idempotency-key"];
    const { hold_id, settlement_ref, amount_minor, reason, refund_ref } = reqBody;
    if (!idempotency_key || (!hold_id && !settlement_ref)) {
      return makeRefusal({ status: 400, error: "invalid_request", code: "do_not_retry", retry: "fix_request", scope: "payment", message: "idempotency_key and either hold_id or settlement_ref are required." });
    }
    if (typeof amount_minor !== "number" || !Number.isInteger(amount_minor) || amount_minor <= 0) {
      return makeRefusal({ status: 400, error: "invalid_request", code: "cost_unknown", retry: "fix_request", scope: "payment", message: "amount_minor must be a positive integer." });
    }

    const payloadHash = sha256Hex(canonicalJson({ hold_id: hold_id || null, settlement_ref: settlement_ref || null, amount_minor, refund_ref: refund_ref || null }));

    db.exec("BEGIN IMMEDIATE");
    try {
      const idemHit = checkUnifiedIdempotency(idempotency_key, payloadHash, "refund");
      if (idemHit) {
        db.exec("COMMIT");
        return idemHit;
      }

      const hold = hold_id
        ? db.prepare("SELECT * FROM holds WHERE hold_id = ?").get(hold_id)
        : db.prepare("SELECT * FROM holds WHERE settlement_ref = ? ORDER BY updated_at_ms DESC LIMIT 1").get(settlement_ref);

      if (!hold || !["committed", "committed_late"].includes(hold.status)) {
        db.exec("COMMIT");
        return makeRefusal({
          status: 404,
          error: "invalid_request",
          code: "invalid_state_transition",
          retry: "fix_request",
          scope: "payment",
          message: "Committed hold matching hold_id or settlement_ref not found."
        });
      }

      const conv = convertWithRate(amount_minor, hold.scale, policy.scale, hold.fx_rate_num, hold.fx_rate_den);
      const refundUnit = conv.minor;

      const prevRef = db
        .prepare("SELECT COALESCE(SUM(amount_minor), 0) AS total FROM refunds WHERE hold_id = ?")
        .get(hold.hold_id);
      if (Number(prevRef.total) + refundUnit > hold.actual_minor) {
        db.exec("COMMIT");
        return makeRefusal({
          status: 409,
          error: "conflict",
          code: "refund_exceeds_committed",
          retry: "do_not_retry",
          scope: "payment",
          sessionId: hold.session_id,
          limitMinor: hold.actual_minor,
          remainingMinor: Math.max(0, hold.actual_minor - Number(prevRef.total)),
          message: `Refund total ${Number(prevRef.total) + refundUnit} exceeds original committed amount ${hold.actual_minor}.`
        });
      }

      const mode = policy.refund_crediting || "operator_approval";
      let credit_status = mode === "auto" ? "credited" : "pending_approval";

      // Anti-refund-looping guard on auto crediting
      if (credit_status === "credited" && typeof policy.max_refund_credits_per_day_minor === "number") {
        const dayStart = windowStartMs(nowMs, "day", "rolling");
        const dayCreds = db
          .prepare("SELECT COALESCE(SUM(amount_minor), 0) AS total FROM refunds WHERE root_session_id = ? AND credit_status = 'credited' AND created_at_ms >= ?")
          .get(hold.root_session_id, dayStart);
        if (Number(dayCreds.total) + refundUnit > policy.max_refund_credits_per_day_minor) {
          credit_status = "pending_approval";
          recordAlert({
            kind: "refund_loop_guard_triggered",
            sessionId: hold.session_id,
            scope: "session",
            payload: { hold_id: hold.hold_id, refund_unit: refundUnit, day_credited: Number(dayCreds.total) }
          });
        }
      }

      const refund_id = "rfnd_" + crypto.randomBytes(8).toString("hex");
      db.prepare(`
        INSERT INTO refunds (
          refund_id, idempotency_key, hold_id, settlement_ref, session_id, root_session_id,
          agent_id, principal_id, rail, amount_minor, asset, scale, credit_status,
          reason, refund_ref, created_at_ms, approved_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        refund_id, idempotency_key, hold.hold_id, hold.settlement_ref || settlement_ref || null,
        hold.session_id, hold.root_session_id, hold.agent_id, hold.principal_id, hold.rail,
        refundUnit, policy.unit_of_account, policy.scale, credit_status,
        reason || null, refund_ref || null, nowMs, credit_status === "credited" ? nowMs : null
      );

      const scopes = computeScopes({
        rootSessionId: hold.root_session_id,
        agentId: hold.agent_id,
        principalId: hold.principal_id,
        rail: hold.rail,
        nowMs
      });
      const rem = remainingMap(scopes);

      const receipt = appendReceipt({
        decision: "refunded",
        hold_id: hold.hold_id,
        refund_id,
        credit_status,
        idempotency_key,
        session_id: hold.session_id,
        agent_id: hold.agent_id,
        principal_id: hold.principal_id,
        rail: hold.rail,
        payee: hold.payee || undefined,
        amount_minor: refundUnit,
        asset: policy.unit_of_account,
        scale: policy.scale,
        mandate_check: "holds",
        settlement_ref: refund_ref || hold.settlement_ref || undefined,
        delivery: "not_applicable",
        remaining_after: rem
      });

      const responseBody = {
        refund_id,
        hold_id: hold.hold_id,
        amount_minor: refundUnit,
        asset: policy.unit_of_account,
        scale: policy.scale,
        credit_status,
        remaining: rem,
        receipt_id: receipt.receipt_id
      };
      saveIdempotency(idempotency_key, "refund", payloadHash, 201, responseBody, nowMs);

      db.exec("COMMIT");
      return {
        status: 201,
        body: responseBody,
        headers: { "X-Agent-Decision": "allowed", "X-Agent-Receipt": receipt.receipt_id }
      };
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
      return makeRefusal({ status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry", scope: "system", message: "Ledger error during refund." });
    }
  }

  function approveRefund(refundId, headers = {}) {
    const nowMs = Date.now();
    if (!checkOperatorAuth(headers)) {
      return makeRefusal({
        status: 403,
        error: "forbidden",
        code: "unauthorized_caller",
        retry: "do_not_retry",
        scope: "system",
        message: "POST /v1/refunds/{id}/approve requires operator authentication."
      });
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const ref = db.prepare("SELECT * FROM refunds WHERE refund_id = ?").get(refundId);
      if (!ref) {
        db.exec("COMMIT");
        return makeRefusal({ status: 404, error: "invalid_request", code: "invalid_state_transition", retry: "fix_request", scope: "payment", message: `Refund ${refundId} not found.` });
      }
      if (ref.credit_status === "credited") {
        db.exec("COMMIT");
        return { status: 200, body: { refund_id: ref.refund_id, credit_status: "credited" }, headers: {} };
      }
      db.prepare("UPDATE refunds SET credit_status = 'credited', approved_at_ms = ? WHERE refund_id = ?").run(nowMs, refundId);

      const scopes = computeScopes({
        rootSessionId: ref.root_session_id,
        agentId: ref.agent_id,
        principalId: ref.principal_id,
        rail: ref.rail,
        nowMs
      });
      const rem = remainingMap(scopes);

      const receipt = appendReceipt({
        decision: "refund_credited",
        hold_id: ref.hold_id,
        refund_id: ref.refund_id,
        credit_status: "credited",
        session_id: ref.session_id,
        agent_id: ref.agent_id,
        principal_id: ref.principal_id,
        rail: ref.rail,
        amount_minor: ref.amount_minor,
        asset: policy.unit_of_account,
        scale: policy.scale,
        mandate_check: "holds",
        delivery: "not_applicable",
        remaining_after: rem
      });

      db.exec("COMMIT");
      return {
        status: 200,
        body: { refund_id: ref.refund_id, credit_status: "credited", remaining: rem, receipt_id: receipt.receipt_id },
        headers: { "X-Agent-Receipt": receipt.receipt_id }
      };
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
      return makeRefusal({ status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry", scope: "system", message: "Ledger error approving refund." });
    }
  }

  function upsertBalance(balanceId, reqBody) {
    const nowMs = Date.now();
    if (!reqBody || typeof reqBody.balance_minor !== "number" || !Number.isInteger(reqBody.balance_minor) || reqBody.balance_minor < 0) {
      return makeRefusal({ status: 400, error: "invalid_request", code: "cost_unknown", retry: "fix_request", scope: "system", message: "balance_minor must be a non-negative integer." });
    }
    const burnRate = typeof reqBody.burn_rate_minor_per_sec === "number" ? Math.max(0, reqBody.burn_rate_minor_per_sec) : 0;
    const lowThresh = Number.isInteger(reqBody.low_threshold_minor) ? reqBody.low_threshold_minor : 0;
    const lowRunway = Number.isInteger(reqBody.low_runway_seconds) ? reqBody.low_runway_seconds : null;
    db.prepare(`
      INSERT INTO balances (balance_id, session_id, rail, balance_minor, burn_rate_minor_per_sec, low_threshold_minor, low_runway_seconds, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(balance_id) DO UPDATE SET
        session_id = excluded.session_id,
        rail = excluded.rail,
        balance_minor = excluded.balance_minor,
        burn_rate_minor_per_sec = excluded.burn_rate_minor_per_sec,
        low_threshold_minor = excluded.low_threshold_minor,
        low_runway_seconds = excluded.low_runway_seconds,
        updated_at_ms = excluded.updated_at_ms
    `).run(balanceId, reqBody.session_id || null, reqBody.rail || null, reqBody.balance_minor, burnRate, lowThresh, lowRunway, nowMs);

    const runway = burnRate > 0 ? Math.floor(reqBody.balance_minor / burnRate) : null;
    const budgetLow = reqBody.balance_minor <= lowThresh || (lowRunway !== null && runway !== null && runway <= lowRunway);
    return {
      status: 200,
      body: { balance_id: balanceId, balance_minor: reqBody.balance_minor, runway_seconds: runway, budget_low: budgetLow },
      headers: budgetLow ? { "X-Agent-Budget-Low": "true" } : {}
    };
  }

  function killSession(sessionId, reqBody) {
    const nowMs = Date.now();
    const reason = reqBody?.reason || "operator_kill";
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId);
      const rootSessionId = existing ? existing.root_session_id : sessionId;
      db.prepare(
        "INSERT OR IGNORE INTO sessions (session_id, root_session_id, principal_id, agent_id, created_at_ms) VALUES (?, ?, 'operator', 'operator', ?)"
      ).run(sessionId, rootSessionId, nowMs);
      db.prepare("UPDATE sessions SET killed = 1, killed_at_ms = ?, kill_reason = ? WHERE session_id = ? OR root_session_id = ?")
        .run(nowMs, reason, sessionId, rootSessionId);

      const activeHolds = db
        .prepare("SELECT hold_id, granted_minor FROM holds WHERE (session_id = ? OR root_session_id = ?) AND status = 'held'")
        .all(sessionId, rootSessionId);
      // Keep in-flight holds committable so settled spend is never dropped; all new authorizes are blocked by killed=1.

      const receipt = appendReceipt({
        decision: "killed",
        session_id: sessionId,
        agent_id: existing?.agent_id || "operator",
        principal_id: existing?.principal_id || "operator",
        rail: "system",
        amount_minor: 0,
        asset: policy.unit_of_account,
        scale: policy.scale,
        mandate_check: "holds",
        delivery: "not_applicable",
        budget_state: "hard_stop"
      });

      db.exec("COMMIT");
      return {
        status: 200,
        body: {
          session_id: sessionId,
          status: "killed",
          reason,
          released_holds: activeHolds.length,
          receipt_id: receipt.receipt_id
        },
        headers: { "X-Agent-Decision": "refused", "X-Agent-Receipt": receipt.receipt_id, "X-Agent-Budget-State": "hard_stop" }
      };
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
      return makeRefusal({ status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry", scope: "system", message: "Ledger error during kill." });
    }
  }

  function getSessionBudget(sessionId, query) {
    const nowMs = Date.now();
    db.exec("BEGIN IMMEDIATE");
    expireStaleHolds(nowMs);
    const sess = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId);
    const rootSessionId = sess ? sess.root_session_id : sessionId;
    const agentId = query.get("agent_id") || sess?.agent_id || "unknown";
    const principalId = query.get("principal_id") || sess?.principal_id || "unknown";
    const rail = query.get("rail") || "llm";
    const scopes = computeScopes({ rootSessionId, agentId, principalId, rail, nowMs });
    const signals = summarizeBudgetSignals(scopes, rootSessionId, rail);
    db.exec("COMMIT");
    const tight = tightestRemaining(scopes);
    return {
      status: 200,
      body: {
        session_id: sessionId,
        root_session_id: rootSessionId,
        killed: sess?.killed === 1,
        unit_of_account: policy.unit_of_account,
        scale: policy.scale,
        budget_state: sess?.killed === 1 ? "hard_stop" : signals.budget_state,
        budget_low: signals.budget_low,
        runway_seconds: signals.runway_seconds,
        reserve_remaining_minor: signals.reserve_remaining_minor,
        breached_scopes: signals.breached_scopes,
        scopes
      },
      headers: budgetSignalHeaders(signals, tight)
    };
  }

  function getReceipts(sessionId) {
    const rows = sessionId
      ? db.prepare("SELECT body_json FROM receipts WHERE session_id = ? ORDER BY seq ASC").all(sessionId)
      : db.prepare("SELECT body_json FROM receipts ORDER BY seq ASC").all();
    return {
      status: 200,
      body: { authorizer_id: instanceId, receipts: rows.map((r) => JSON.parse(r.body_json)) },
      headers: {}
    };
  }

  function getAlerts(sessionId) {
    const rows = sessionId
      ? db.prepare("SELECT * FROM alerts WHERE session_id = ? ORDER BY created_at_ms ASC").all(sessionId)
      : db.prepare("SELECT * FROM alerts ORDER BY created_at_ms ASC").all();
    return {
      status: 200,
      body: { alerts: rows.map((r) => ({ ...r, payload: JSON.parse(r.payload_json) })) },
      headers: {}
    };
  }

  function startServer(port = 8787, host = "127.0.0.1") {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      let jsonBody = null;
      if (raw.length > 0) {
        try {
          jsonBody = JSON.parse(raw);
        } catch {
          const out = makeRefusal({ status: 400, error: "invalid_request", code: "do_not_retry", retry: "fix_request", scope: "system", message: "Malformed JSON body." });
          res.writeHead(out.status, { "Content-Type": "application/json", ...out.headers });
          return res.end(JSON.stringify(out.body));
        }
      }

      let out;
      if (req.method === "GET" && url.pathname === "/health") {
        out = { status: 200, body: { status: "ok", policy_version: policy.version, authorizer_id: instanceId }, headers: {} };
      } else if (req.method === "POST" && url.pathname === "/v1/authorize") {
        out = authorize(jsonBody, req.headers["idempotency-key"]);
      } else if (req.method === "POST" && /^\/v1\/holds\/[^/]+\/commit$/.test(url.pathname)) {
        out = commitHold(decodeURIComponent(url.pathname.split("/")[3]), jsonBody);
      } else if (req.method === "POST" && /^\/v1\/holds\/[^/]+\/release$/.test(url.pathname)) {
        out = releaseHold(decodeURIComponent(url.pathname.split("/")[3]), jsonBody);
      } else if (req.method === "POST" && /^\/v1\/holds\/[^/]+\/extend$/.test(url.pathname)) {
        out = extendHold(decodeURIComponent(url.pathname.split("/")[3]), jsonBody);
      } else if (req.method === "POST" && /^\/v1\/holds\/[^/]+\/checkpoint$/.test(url.pathname)) {
        out = checkpointHold(decodeURIComponent(url.pathname.split("/")[3]), jsonBody, req.headers["idempotency-key"]);
      } else if (req.method === "POST" && url.pathname === "/v1/report") {
        out = reportSpend(jsonBody, req.headers["idempotency-key"]);
      } else if (req.method === "POST" && url.pathname === "/v1/refunds") {
        out = recordRefund(jsonBody, req.headers);
      } else if (req.method === "POST" && /^\/v1\/refunds\/[^/]+\/approve$/.test(url.pathname)) {
        out = approveRefund(decodeURIComponent(url.pathname.split("/")[3]), req.headers);
      } else if (req.method === "POST" && /^\/v1\/balances\/[^/]+$/.test(url.pathname)) {
        out = upsertBalance(decodeURIComponent(url.pathname.split("/")[3]), jsonBody);
      } else if (req.method === "POST" && /^\/v1\/sessions\/[^/]+\/kill$/.test(url.pathname)) {
        out = killSession(decodeURIComponent(url.pathname.split("/")[3]), jsonBody);
      } else if (req.method === "GET" && /^\/v1\/sessions\/[^/]+\/budget$/.test(url.pathname)) {
        out = getSessionBudget(decodeURIComponent(url.pathname.split("/")[3]), url.searchParams);
      } else if (req.method === "GET" && url.pathname === "/v1/receipts") {
        out = getReceipts(url.searchParams.get("session_id"));
      } else if (req.method === "GET" && url.pathname === "/v1/alerts") {
        out = getAlerts(url.searchParams.get("session_id"));
      } else {
        out = { status: 404, body: { error: "invalid_request", code: "do_not_retry", retry: "fix_request", message: "Route not found." }, headers: {} };
      }

      res.writeHead(out.status, { "Content-Type": "application/json", ...out.headers });
      res.end(JSON.stringify(out.body));
    });

    return new Promise((resolve) => {
      server.listen(port, host, () => resolve({ server, address: server.address(), db, authorizer_id: instanceId }));
    });
  }

  return {
    db,
    authorizer_id: instanceId,
    operatorToken,
    startServer,
    authorize,
    extendHold,
    checkpointHold,
    commitHold,
    releaseHold,
    reportSpend,
    recordRefund,
    approveRefund,
    upsertBalance,
    killSession,
    getSessionBudget,
    getReceipts,
    getAlerts
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const getArg = (flag, def) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1] : def;
  };
  const policyPath = getArg("--policy", "examples/policy.json");
  const port = Number(getArg("--port", "8787"));
  const dbPath = getArg("--db", ":memory:");
  const authorizerId = getArg("--id", undefined);
  const policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
  const auth = createAuthorizer({ policy, dbPath, authorizerId });
  const { address } = await auth.startServer(port);
  console.log(`AMF v0.2 authorizer (${auth.authorizer_id}) listening on http://${address.address}:${address.port} (policy=${policyPath}, db=${dbPath})`);
}
