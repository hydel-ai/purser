#!/usr/bin/env node
import { envVar, resolveOperatorToken } from "./env.mjs";
import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";
import { createStorage } from "./storage/index.mjs";

const GENESIS_HASH = "0".repeat(64);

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
    if (periodKind === "day") return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    if (periodKind === "month") return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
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
  databaseUrl = envVar("DATABASE_URL"),
  schema,
  authorizerId,
  operatorToken
} = {}) {
  operatorToken = resolveOperatorToken(operatorToken);
  if (!policy || !policy.version || !policy.unit_of_account || policy.scale === undefined || !policy.defaults) {
    throw new Error("Invalid policy: missing required fields");
  }

  const instanceId = authorizerId || "authz_" + crypto.randomBytes(6).toString("hex");
  const storage = createStorage({ databaseUrl, dbPath, schema });

  async function appendReceipt(tx, fields, pendingExports) {
    await tx.lockScopes([`receipt_chain:${instanceId}`]);
    const last = await tx.get(
      "SELECT seq, hash FROM receipts WHERE authorizer_id = ? ORDER BY seq DESC LIMIT 1",
      [instanceId]
    );
    const seq = last ? Number(last.seq) + 1 : 1;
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
    await tx.run(
      "INSERT INTO receipts (authorizer_id, seq, receipt_id, session_id, prev_hash, hash, body_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [instanceId, seq, receipt_id, receipt.session_id, prev_hash, hash, JSON.stringify(receipt)]
    );
    return receipt;
  }

  async function flushExports() {
    // Receipts are durable in storage; JSONL export / anchoring live on the ROADMAP.
  }

  async function recordAlert(tx, { kind, sessionId, scope, payload }) {
    const alert_id = "alrt_" + crypto.randomBytes(6).toString("hex");
    await tx.run(
      "INSERT INTO alerts (alert_id, kind, session_id, scope, payload_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
      [alert_id, kind, sessionId || null, scope || null, JSON.stringify(payload || {}), Date.now()]
    );
    return alert_id;
  }

  function checkOperatorAuth(headers = {}) {
    const legacyCaller = String(headers["x-amf-caller"] || "").toLowerCase();
    const caller = legacyCaller === "agent" ? "agent" : String(headers["x-purser-caller"] || legacyCaller).toLowerCase();
    if (caller === "agent") return false;
    const authHeader = String(headers["authorization"] || "");
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const tokenHeader = String(
      headers["x-purser-operator-token"] || headers["x-amf-operator-token"] || headers["x-operator-token"] || ""
    ).trim();
    // Prefer dedicated operator headers so a pass-through provider Bearer cannot be confused.
    const provided = tokenHeader || (bearer === operatorToken ? bearer : "");
    return provided.length > 0 && provided === operatorToken;
  }

  function assertHoldAccess(hold, reqBody = {}, headers = {}) {
    if (checkOperatorAuth(headers)) return null;
    const token = String(reqBody?.hold_token || headers["x-purser-hold-token"] || "").trim();
    if (hold.hold_token && token && token === hold.hold_token) return null;
    return makeRefusal(null, {
      status: 403,
      error: "forbidden",
      code: "unauthorized_caller",
      retry: "do_not_retry",
      scope: "payment",
      sessionId: hold.session_id,
      message: "Hold mutation requires the hold_token from authorize (or operator credentials)."
    });
  }

  async function expireStaleHolds(tx, nowMs, pendingExports) {
    const stale = await tx.all(
      "SELECT * FROM holds WHERE status IN ('held', 'pending') AND (expires_at_ms <= ? OR (allowance_expires_at_ms IS NOT NULL AND allowance_expires_at_ms <= ?))",
      [nowMs, nowMs]
    );
    for (const h of stale) {
      await tx.run("UPDATE holds SET status = 'expired', updated_at_ms = ? WHERE hold_id = ?", [nowMs, h.hold_id]);
      await appendReceipt(tx, {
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
        amount_minor: Number(h.granted_minor),
        asset: policy.unit_of_account,
        scale: policy.scale,
        mandate_check: "holds",
        delivery: "not_applicable"
      }, pendingExports);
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

  async function sumScope(tx, whereSql, params) {
    const hRow = await tx.get(
      `SELECT
        COALESCE(SUM(CASE WHEN status = 'held' THEN MAX(0, granted_minor - checkpointed_minor) ELSE 0 END), 0) AS held,
        COALESCE(SUM(CASE
          WHEN status IN ('committed', 'committed_late') THEN actual_minor
          WHEN status = 'held' THEN checkpointed_minor
          ELSE 0 END), 0) AS committed
      FROM holds WHERE ${whereSql}`,
      params
    );
    const rRow = await tx.get(`SELECT COALESCE(SUM(actual_minor), 0) AS reported FROM reports WHERE ${whereSql}`, params);
    const refRow = await tx.get(
      `SELECT COALESCE(SUM(CASE WHEN credit_status = 'credited' THEN amount_minor ELSE 0 END), 0) AS refunded FROM refunds WHERE ${whereSql}`,
      params
    );
    const rawCommitted = Number(hRow.committed) + Number(rRow.reported) - Number(refRow.refunded);
    return { held: Number(hRow.held), committed: Math.max(0, rawCommitted) };
  }

  async function estimateSessionBurnRate(tx, rootSessionId, nowMs) {
    const sess = await tx.get(
      "SELECT created_at_ms FROM sessions WHERE root_session_id = ? ORDER BY created_at_ms ASC LIMIT 1",
      [rootSessionId]
    );
    if (!sess) return 0;
    const elapsedSec = Math.max(1, (nowMs - Number(sess.created_at_ms)) / 1000);
    const lowRunway = Number(policy.defaults?.low_runway_seconds) || 60;
    // No runway-based budget_low until we've observed at least low_runway_seconds —
    // early committed/elapsed ratios are UNKNOWN, not a real burn rate.
    if (elapsedSec < lowRunway) return 0;
    const windowSec = Math.max(elapsedSec, 60);
    const s = await sumScope(tx, "root_session_id = ?", [rootSessionId]);
    return s.committed > 0 ? s.committed / windowSec : 0;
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
    if (typeof lowPct === "number" && limitMinor > 0 && (remaining * 100) / limitMinor <= lowPct) budgetLow = true;
    if (typeof lowRunway === "number" && runwaySeconds !== null && runwaySeconds <= lowRunway) budgetLow = true;
    if (reserve > 0 && remaining <= reserve) budgetLow = true;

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

  async function computeScopes(tx, { rootSessionId, agentId, principalId, rail, nowMs }) {
    const scopes = {};
    const defs = policy.defaults || {};
    const agentCfg = policy.agents?.[agentId] || {};
    const princCfg = policy.principals?.[principalId] || {};
    const orgCfg = policy.org || {};
    const railCfg = policy.rails?.[rail] || {};
    const burnRate = await estimateSessionBurnRate(tx, rootSessionId, nowMs);

    const sessionLimit = [defs.per_session_minor, agentCfg.per_session_minor, princCfg.per_session_minor]
      .filter((v) => typeof v === "number")
      .reduce((a, b) => Math.min(a, b), Infinity);
    if (Number.isFinite(sessionLimit)) {
      const s = await sumScope(tx, "root_session_id = ?", [rootSessionId]);
      scopes.session = buildScopeEntry({
        limitMinor: sessionLimit, held: s.held, committed: s.committed,
        refusalCode: "over_per_session", scopeCfg: defs, defs, burnRate, inheritReserve: true
      });
    }

    const agentDayLimit = [defs.per_day_minor, agentCfg.per_day_minor]
      .filter((v) => typeof v === "number")
      .reduce((a, b) => Math.min(a, b), Infinity);
    if (Number.isFinite(agentDayLimit)) {
      const start = windowStartMs(nowMs, "day", agentCfg.period_window || defs.period_window || "rolling");
      const s = await sumScope(tx, "agent_id = ? AND created_at_ms >= ?", [agentId, start]);
      scopes.agent_day = buildScopeEntry({
        limitMinor: agentDayLimit, held: s.held, committed: s.committed,
        refusalCode: "over_per_agent", scopeCfg: agentCfg, defs, burnRate
      });
    }
    if (typeof agentCfg.per_month_minor === "number") {
      const start = windowStartMs(nowMs, "month", agentCfg.period_window || defs.period_window || "rolling");
      const s = await sumScope(tx, "agent_id = ? AND created_at_ms >= ?", [agentId, start]);
      scopes.agent_month = buildScopeEntry({
        limitMinor: agentCfg.per_month_minor, held: s.held, committed: s.committed,
        refusalCode: "over_per_agent", scopeCfg: agentCfg, defs, burnRate
      });
    }

    if (typeof princCfg.per_day_minor === "number") {
      const start = windowStartMs(nowMs, "day", princCfg.period_window || defs.period_window || "rolling");
      const s = await sumScope(tx, "principal_id = ? AND created_at_ms >= ?", [principalId, start]);
      scopes.principal_day = buildScopeEntry({
        limitMinor: princCfg.per_day_minor, held: s.held, committed: s.committed,
        refusalCode: "over_per_principal", scopeCfg: princCfg, defs, burnRate
      });
    }
    if (typeof princCfg.per_month_minor === "number") {
      const start = windowStartMs(nowMs, "month", princCfg.period_window || defs.period_window || "rolling");
      const s = await sumScope(tx, "principal_id = ? AND created_at_ms >= ?", [principalId, start]);
      scopes.principal_month = buildScopeEntry({
        limitMinor: princCfg.per_month_minor, held: s.held, committed: s.committed,
        refusalCode: "over_per_principal", scopeCfg: princCfg, defs, burnRate
      });
    }

    if (typeof orgCfg.per_day_minor === "number") {
      const start = windowStartMs(nowMs, "day", orgCfg.period_window || "calendar");
      const s = await sumScope(tx, "created_at_ms >= ?", [start]);
      scopes.org_day = buildScopeEntry({
        limitMinor: orgCfg.per_day_minor, held: s.held, committed: s.committed,
        refusalCode: "over_per_org", scopeCfg: orgCfg, defs, burnRate
      });
    }
    if (typeof orgCfg.per_month_minor === "number") {
      const start = windowStartMs(nowMs, "month", orgCfg.period_window || "calendar");
      const s = await sumScope(tx, "created_at_ms >= ?", [start]);
      scopes.org_month = buildScopeEntry({
        limitMinor: orgCfg.per_month_minor, held: s.held, committed: s.committed,
        refusalCode: "over_per_org", scopeCfg: orgCfg, defs, burnRate
      });
    }

    if (typeof railCfg.per_day_minor === "number") {
      const start = windowStartMs(nowMs, "day", railCfg.period_window || defs.period_window || "rolling");
      const s = await sumScope(tx, "rail = ? AND created_at_ms >= ?", [rail, start]);
      scopes.rail_day = buildScopeEntry({
        limitMinor: railCfg.per_day_minor, held: s.held, committed: s.committed,
        refusalCode: "over_per_rail", scopeCfg: railCfg, defs, burnRate
      });
    }

    return scopes;
  }

  async function summarizeBudgetSignals(tx, scopes, rootSessionId, rail) {
    const rank = { normal: 0, warn: 1, soft_stop: 2, hard_stop: 3 };
    let worstState = "normal";
    let budgetLow = false;
    let minRunway = null;
    let minReserveRem = null;
    const breached = [];

    for (const [name, s] of Object.entries(scopes)) {
      if (rank[s.budget_state] > rank[worstState]) worstState = s.budget_state;
      if (s.budget_low) budgetLow = true;
      if (s.runway_seconds !== null && (minRunway === null || s.runway_seconds < minRunway)) minRunway = s.runway_seconds;
      if (s.shutdown_reserve_minor > 0 && (minReserveRem === null || s.reserve_remaining_minor < minReserveRem)) {
        minReserveRem = s.reserve_remaining_minor;
      }
      if (s.over_limit) breached.push(name);
    }

    const bals = await tx.all(
      "SELECT * FROM balances WHERE (session_id IS NULL OR session_id = ?) AND (rail IS NULL OR rail = ?)",
      [rootSessionId || "", rail || ""]
    );
    for (const b of bals) {
      const balMinor = Number(b.balance_minor);
      const burn = Number(b.burn_rate_minor_per_sec);
      const balRunway = burn > 0 ? Math.floor(balMinor / burn) : null;
      if (balRunway !== null && (minRunway === null || balRunway < minRunway)) minRunway = balRunway;
      const lowByAmt = balMinor <= Number(b.low_threshold_minor);
      const lowByRunway = b.low_runway_seconds !== null && balRunway !== null && balRunway <= Number(b.low_runway_seconds);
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
      if (!best || v.remaining_minor < best.remaining) best = { scope: k, remaining: v.remaining_minor };
    }
    return best;
  }

  async function makeRefusal(tx, opts, pendingExports) {
    const {
      status, error, code, retry, scope, sessionId, limitMinor, remainingMinor,
      budgetState, checkpointAllowed, reserveRemainingMinor, message, receiptFields
    } = opts;
    let receipt_id;
    if (receiptFields && tx) {
      const r = await appendReceipt(tx, {
        decision: "refused",
        code,
        mandate_check: "fails",
        delivery: "not_applicable",
        ...(budgetState ? { budget_state: budgetState } : {}),
        ...receiptFields
      }, pendingExports);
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

  async function checkUnifiedIdempotency(tx, idemKey, payloadHash, expectedEndpoint) {
    const existing = await tx.get("SELECT * FROM idempotency_keys WHERE idempotency_key = ?", [idemKey]);
    if (!existing) return null;
    if (existing.endpoint === expectedEndpoint) {
      if (existing.payload_hash === payloadHash) {
        return {
          status: 200,
          body: JSON.parse(existing.response_json),
          headers: { "X-Agent-Decision": "allowed", "X-Idempotent-Replay": "true" }
        };
      }
      return makeRefusal(null, {
        status: 409, error: "conflict", code: "idempotency_conflict", retry: "fix_request",
        scope: "payment", message: "idempotency_key reused with a different request payload."
      });
    }
    return {
      status: 200,
      body: { status: "deduplicated", deduplicated: true, original_endpoint: existing.endpoint, idempotency_key: idemKey },
      headers: { "X-Agent-Decision": "allowed", "X-Idempotent-Replay": "true" }
    };
  }

  async function saveIdempotency(tx, idemKey, endpoint, payloadHash, statusCode, responseBody, nowMs) {
    await tx.run(
      "INSERT OR IGNORE INTO idempotency_keys (idempotency_key, endpoint, payload_hash, status_code, response_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
      [idemKey, endpoint, payloadHash, statusCode, JSON.stringify(responseBody), nowMs]
    );
  }

  async function authorize(reqBody, headerIdemKey) {
    const nowMs = Date.now();
    if (!reqBody || typeof reqBody !== "object") {
      return makeRefusal(null, { status: 400, error: "invalid_request", code: "do_not_retry", retry: "fix_request", scope: "payment", message: "Request body must be a JSON object." });
    }
    const idempotency_key = reqBody.idempotency_key || headerIdemKey;
    if (!idempotency_key || typeof idempotency_key !== "string") {
      return makeRefusal(null, { status: 400, error: "invalid_request", code: "do_not_retry", retry: "fix_request", scope: "payment", message: "Missing required idempotency_key." });
    }
    if (policy.require_session_id !== false && (!reqBody.session_id || typeof reqBody.session_id !== "string")) {
      return makeRefusal(null, { status: 400, error: "invalid_request", code: "session_required", retry: "fix_request", scope: "session", message: "session_id is required by policy." });
    }

    const {
      session_id, parent_session_id, agent_id, principal_id, rail, payee,
      estimated_max_minor, asset, scale, ttl_seconds, agent_cap_minor,
      action_kind = "spend", purpose = "work", allowance_expires_at
    } = reqBody;

    if (!["work", "checkpoint", "shutdown"].includes(purpose)) {
      return makeRefusal(null, { status: 400, error: "invalid_request", code: "do_not_retry", retry: "fix_request", scope: "payment", sessionId: session_id, message: "purpose must be work, checkpoint, or shutdown." });
    }
    if (!agent_id || !principal_id || !rail || !asset) {
      return makeRefusal(null, { status: 400, error: "invalid_request", code: "do_not_retry", retry: "fix_request", scope: "payment", sessionId: session_id, message: "Missing required fields: agent_id, principal_id, rail, asset." });
    }
    if (typeof estimated_max_minor !== "number" || !Number.isInteger(estimated_max_minor) || estimated_max_minor < 0) {
      return makeRefusal(null, { status: 400, error: "invalid_request", code: "cost_unknown", retry: "fix_request", scope: "payment", sessionId: session_id, message: "estimated_max_minor must be a non-negative integer." });
    }

    const conv = convertToUnit(estimated_max_minor, asset, scale);
    if (!conv.ok) {
      return makeRefusal(null, { status: 403, error: "invalid_request", code: conv.code, retry: "fix_request", scope: "payment", sessionId: session_id, message: `Unsupported or unconvertible asset: ${asset}.` });
    }
    const unitAmount = conv.minor;

    const action_hash = sha256Hex(canonicalJson({
      session_id, parent_session_id: parent_session_id || null, agent_id, principal_id,
      rail, payee: payee || null, estimated_max_minor, asset, scale: conv.effectiveScale, action_kind, purpose
    }));

    const receiptBase = {
      idempotency_key, action_hash, session_id,
      ...(parent_session_id ? { parent_session_id } : {}),
      agent_id, principal_id, rail, ...(payee ? { payee } : {}),
      purpose, amount_minor: unitAmount, asset: policy.unit_of_account, scale: policy.scale
    };

    const pendingExports = [];
    try {
      const result = await storage.transaction(async (tx) => {
        // Resolve root session first (with cross-principal hijack guard)
        let rootSessionId = session_id;
        if (parent_session_id) {
          const parentRow = await tx.get("SELECT root_session_id, principal_id FROM sessions WHERE session_id = ?", [parent_session_id]);
          if (parentRow && parentRow.principal_id === principal_id) rootSessionId = parentRow.root_session_id;
        }

        // Acquire sorted row-level scope locks (atomic multi-scope reservation across processes)
        await tx.lockScopes([
          `idem:${idempotency_key}`,
          `session:${rootSessionId}`,
          `agent:${agent_id}`,
          `principal:${principal_id}`,
          `rail:${rail}`,
          "org:global"
        ]);

        await expireStaleHolds(tx, nowMs, pendingExports);

        const idemHit = await checkUnifiedIdempotency(tx, idempotency_key, action_hash, "authorize");
        if (idemHit) return idemHit;

        await tx.run(
          "INSERT OR IGNORE INTO sessions (session_id, root_session_id, principal_id, agent_id, created_at_ms) VALUES (?, ?, ?, ?, ?)",
          [session_id, rootSessionId, principal_id, agent_id, nowMs]
        );

        const ks = policy.kill_switch || {};
        const sessRow = await tx.get("SELECT killed FROM sessions WHERE session_id = ?", [session_id]);
        const rootRow = await tx.get("SELECT killed FROM sessions WHERE session_id = ?", [rootSessionId]);
        if (
          ks.all === true || sessRow?.killed === 1 || rootRow?.killed === 1 ||
          (ks.paused_sessions || []).includes(session_id) || (ks.paused_sessions || []).includes(rootSessionId) ||
          (ks.paused_agents || []).includes(agent_id) || (ks.paused_principals || []).includes(principal_id)
        ) {
          return makeRefusal(tx, {
            status: 403, error: "budget_refused", code: "kill_switch", retry: "do_not_retry",
            scope: "session", sessionId: session_id, budgetState: "hard_stop", checkpointAllowed: false,
            message: "Spend blocked by kill switch.", receiptFields: receiptBase
          }, pendingExports);
        }

        const recCfg = policy.recipients || { mode: "open_with_checks", lookalike_check: true };
        let payee_check = "unknown";
        if (payee) {
          if ((recCfg.deny || []).includes(payee)) {
            return makeRefusal(tx, {
              status: 403, error: "budget_refused", code: "recipient_not_allowed", retry: "do_not_retry",
              scope: "recipient", sessionId: session_id, message: `Recipient ${payee} is on the deny list.`,
              receiptFields: { ...receiptBase, payee_check: "denied" }
            }, pendingExports);
          }
          if (recCfg.lookalike_check !== false && isLookalikeAddress(payee, recCfg.allow || [])) {
            return makeRefusal(tx, {
              status: 403, error: "budget_refused", code: "recipient_lookalike", retry: "do_not_retry",
              scope: "recipient", sessionId: session_id, message: `Recipient ${payee} resembles an allowlisted address.`,
              receiptFields: { ...receiptBase, payee_check: "lookalike" }
            }, pendingExports);
          }
          if (recCfg.mode === "allowlist" && !(recCfg.allow || []).includes(payee)) {
            return makeRefusal(tx, {
              status: 403, error: "budget_refused", code: "recipient_not_allowed", retry: "do_not_retry",
              scope: "recipient", sessionId: session_id, message: `Recipient ${payee} is not on the operator allowlist.`,
              receiptFields: { ...receiptBase, payee_check: "denied" }
            }, pendingExports);
          }
          payee_check = (recCfg.allow || []).includes(payee) ? "allowlisted" : "unknown";
        }

        const defs = policy.defaults || {};
        const agentCfg = policy.agents?.[agent_id] || {};
        const princCfg = policy.principals?.[principal_id] || {};
        const railCfg = policy.rails?.[rail] || {};
        const opPerPay = [defs.per_payment_minor, agentCfg.per_payment_minor, princCfg.per_payment_minor, railCfg.per_payment_minor]
          .filter((v) => typeof v === "number")
          .reduce((a, b) => Math.min(a, b), Infinity);

        let effectivePerPay = opPerPay;
        if (typeof agent_cap_minor === "number" && Number.isInteger(agent_cap_minor) && agent_cap_minor >= 0) {
          effectivePerPay = Math.min(effectivePerPay, agent_cap_minor);
        }
        if (Number.isFinite(effectivePerPay) && unitAmount > effectivePerPay) {
          return makeRefusal(tx, {
            status: 403, error: "budget_refused", code: "over_per_payment", retry: "do_not_retry",
            scope: "payment", sessionId: session_id, limitMinor: effectivePerPay, remainingMinor: effectivePerPay,
            message: `Requested ${unitAmount} exceeds per-payment limit ${effectivePerPay}.`,
            receiptFields: { ...receiptBase, payee_check }
          }, pendingExports);
        }

        const scopes = await computeScopes(tx, { rootSessionId, agentId: agent_id, principalId: principal_id, rail, nowMs });
        const isCheckpoint = purpose === "checkpoint" || purpose === "shutdown";

        for (const [scopeName, s] of Object.entries(scopes)) {
          if (s.over_limit || s.remaining_minor === 0) {
            return makeRefusal(tx, {
              status: 403, error: "budget_refused", code: isCheckpoint ? "budget_hard_stop" : s.refusal_code,
              retry: "do_not_retry", scope: scopeName, sessionId: session_id, limitMinor: s.limit_minor,
              remainingMinor: s.remaining_minor, budgetState: "hard_stop", checkpointAllowed: false,
              reserveRemainingMinor: 0, message: `Scope '${scopeName}' reached hard stop.`,
              receiptFields: { ...receiptBase, payee_check }
            }, pendingExports);
          }
          if (!isCheckpoint && unitAmount > s.normal_available_minor) {
            const inReserveBoundary = s.shutdown_reserve_minor > 0 && s.reserve_remaining_minor > 0 && (s.normal_available_minor === 0 || unitAmount <= s.remaining_minor);
            if (inReserveBoundary) {
              return makeRefusal(tx, {
                status: 403, error: "budget_refused", code: "budget_soft_stop", retry: "do_not_retry",
                scope: scopeName, sessionId: session_id, limitMinor: s.limit_minor, remainingMinor: s.remaining_minor,
                budgetState: "soft_stop", checkpointAllowed: true, reserveRemainingMinor: s.reserve_remaining_minor,
                message: `Scope '${scopeName}' entered soft_stop; ${s.reserve_remaining_minor} reserved for checkpoint/shutdown.`,
                receiptFields: { ...receiptBase, payee_check }
              }, pendingExports);
            }
            return makeRefusal(tx, {
              status: 403, error: "budget_refused", code: s.refusal_code, retry: "do_not_retry",
              scope: scopeName, sessionId: session_id, limitMinor: s.limit_minor, remainingMinor: s.remaining_minor,
              budgetState: "hard_stop", checkpointAllowed: false, reserveRemainingMinor: 0,
              message: `Insufficient budget in scope '${scopeName}' (requested ${unitAmount}, remaining ${s.remaining_minor}).`,
              receiptFields: { ...receiptBase, payee_check }
            }, pendingExports);
          }
          if (isCheckpoint && unitAmount > s.remaining_minor) {
            return makeRefusal(tx, {
              status: 403, error: "budget_refused", code: "budget_hard_stop", retry: "do_not_retry",
              scope: scopeName, sessionId: session_id, limitMinor: s.limit_minor, remainingMinor: s.remaining_minor,
              budgetState: "hard_stop", checkpointAllowed: false, reserveRemainingMinor: s.reserve_remaining_minor,
              message: `Checkpoint spend ${unitAmount} exceeds remaining reserve ${s.remaining_minor}.`,
              receiptFields: { ...receiptBase, payee_check }
            }, pendingExports);
          }
        }

        const resCfg = policy.reservations || {};
        const defaultTtl = resCfg.default_lease_seconds || 300;
        const maxTtl = resCfg.max_lease_seconds || 900;
        const effectiveTtl = Math.min(maxTtl, Math.max(1, Number.isInteger(ttl_seconds) ? ttl_seconds : defaultTtl));
        const expiresAtMs = nowMs + effectiveTtl * 1000;
        const allowanceExpiresAtMs = allowance_expires_at ? Date.parse(allowance_expires_at) : null;
        const hold_id = "hold_" + crypto.randomBytes(8).toString("hex");
        const hold_token = crypto.randomBytes(24).toString("base64url");

        // Insert hold first so post-scopes reflect durable state
        await tx.run(`
          INSERT INTO holds (
            hold_id, idempotency_key, action_hash, session_id, root_session_id,
            agent_id, principal_id, rail, payee, action_kind, purpose, granted_minor,
            asset, scale, fx_rate_num, fx_rate_den, status, created_at_ms, expires_at_ms,
            allowance_expires_at_ms, updated_at_ms, response_json, hold_token
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'held', ?, ?, ?, ?, '{}', ?)
        `, [
          hold_id, idempotency_key, action_hash, session_id, rootSessionId,
          agent_id, principal_id, rail, payee || null, action_kind, purpose, unitAmount,
          asset, conv.effectiveScale, conv.rateNum, conv.rateDen, nowMs, expiresAtMs,
          Number.isFinite(allowanceExpiresAtMs) ? allowanceExpiresAtMs : null, nowMs,
          hold_token
        ]);

        const postScopes = await computeScopes(tx, { rootSessionId, agentId: agent_id, principalId: principal_id, rail, nowMs });
        const remAfter = remainingMap(postScopes);
        const signals = await summarizeBudgetSignals(tx, postScopes, rootSessionId, rail);

        const receipt = await appendReceipt(tx, {
          decision: "held", hold_id, ...receiptBase, payee_check, mandate_check: "holds",
          delivery: "not_applicable", budget_state: signals.budget_state, remaining_after: remAfter
        }, pendingExports);

        if (signals.budget_low) {
          await recordAlert(tx, {
            kind: "budget_low", sessionId: session_id, scope: tightestRemaining(postScopes)?.scope,
            payload: { budget_state: signals.budget_state, runway_seconds: signals.runway_seconds, remaining: remAfter }
          });
        }

        const responseBody = {
          hold_id, hold_token, status: "held", idempotency_key, session_id, granted_minor: unitAmount,
          asset: policy.unit_of_account, scale: policy.scale, expires_at: new Date(expiresAtMs).toISOString(),
          remaining: remAfter, budget_state: signals.budget_state, budget_low: signals.budget_low,
          runway_seconds: signals.runway_seconds, reserve_remaining_minor: signals.reserve_remaining_minor,
          locked_fx_rate: { numerator: conv.rateNum, denominator: conv.rateDen, unit_of_account: policy.unit_of_account },
          receipt_id: receipt.receipt_id, action_hash
        };

        await tx.run("UPDATE holds SET response_json = ? WHERE hold_id = ?", [JSON.stringify(responseBody), hold_id]);
        await saveIdempotency(tx, idempotency_key, "authorize", action_hash, 201, responseBody, nowMs);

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
      });

      await flushExports(pendingExports);
      return result;
    } catch {
      return makeRefusal(null, {
        status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry",
        scope: "system", sessionId: session_id, message: "Ledger transaction failed; failing closed."
      });
    }
  }

  async function extendHold(holdId, reqBody, headers = {}) {
    const nowMs = Date.now();
    if (!reqBody || typeof reqBody.additional_ttl_seconds !== "number" || !Number.isInteger(reqBody.additional_ttl_seconds) || reqBody.additional_ttl_seconds < 1) {
      return makeRefusal(null, { status: 400, error: "invalid_request", code: "do_not_retry", retry: "fix_request", scope: "payment", message: "additional_ttl_seconds must be a positive integer." });
    }
    const addMinor = reqBody.additional_minor ?? 0;
    if (!Number.isInteger(addMinor) || addMinor < 0) {
      return makeRefusal(null, { status: 400, error: "invalid_request", code: "cost_unknown", retry: "fix_request", scope: "payment", message: "additional_minor must be a non-negative integer." });
    }
    const pendingExports = [];
    try {
      const result = await storage.transaction(async (tx) => {
        await expireStaleHolds(tx, nowMs, pendingExports);
        const hold = await tx.get("SELECT * FROM holds WHERE hold_id = ?", [holdId]);
        if (!hold) return makeRefusal(null, { status: 404, error: "invalid_request", code: "invalid_state_transition", retry: "fix_request", scope: "payment", message: `Hold ${holdId} not found.` });
        const denied = assertHoldAccess(hold, reqBody, headers);
        if (denied) return denied;
        await tx.lockScopes([`session:${hold.root_session_id}`, `agent:${hold.agent_id}`, `principal:${hold.principal_id}`, `rail:${hold.rail}`, "org:global"]);
        if (hold.status !== "held") return makeRefusal(null, { status: 409, error: "conflict", code: "invalid_state_transition", retry: "do_not_retry", scope: "payment", sessionId: hold.session_id, message: `Cannot extend hold in state '${hold.status}'.` });

        const scopes = await computeScopes(tx, { rootSessionId: hold.root_session_id, agentId: hold.agent_id, principalId: hold.principal_id, rail: hold.rail, nowMs });
        const isCheckpoint = hold.purpose === "checkpoint" || hold.purpose === "shutdown";
        if (addMinor > 0) {
          for (const [scopeName, s] of Object.entries(scopes)) {
            const allowed = isCheckpoint ? s.remaining_minor : s.normal_available_minor;
            if (addMinor > allowed) {
              const isSoft = !isCheckpoint && s.shutdown_reserve_minor > 0 && s.reserve_remaining_minor > 0 && (s.normal_available_minor === 0 || addMinor <= s.remaining_minor);
              return makeRefusal(null, {
                status: 403, error: "budget_refused", code: isSoft ? "budget_soft_stop" : s.refusal_code,
                retry: "do_not_retry", scope: scopeName, sessionId: hold.session_id, limitMinor: s.limit_minor,
                remainingMinor: s.remaining_minor, budgetState: isSoft ? "soft_stop" : "hard_stop",
                checkpointAllowed: isSoft, reserveRemainingMinor: s.reserve_remaining_minor,
                message: `Extension of ${addMinor} refused in scope '${scopeName}'.`
              });
            }
          }
        }

        const maxTtl = policy.reservations?.max_lease_seconds || 900;
        const addedTtl = Math.min(maxTtl, reqBody.additional_ttl_seconds);
        const newExpiresAtMs = Math.max(nowMs, Number(hold.expires_at_ms)) + addedTtl * 1000;
        const newGranted = Number(hold.granted_minor) + addMinor;
        await tx.run("UPDATE holds SET expires_at_ms = ?, granted_minor = ?, updated_at_ms = ? WHERE hold_id = ?", [newExpiresAtMs, newGranted, nowMs, holdId]);

        const postScopes = await computeScopes(tx, { rootSessionId: hold.root_session_id, agentId: hold.agent_id, principalId: hold.principal_id, rail: hold.rail, nowMs });
        const rem = remainingMap(postScopes);
        const signals = await summarizeBudgetSignals(tx, postScopes, hold.root_session_id, hold.rail);

        const receipt = await appendReceipt(tx, {
          decision: "extended", hold_id: hold.hold_id, idempotency_key: hold.idempotency_key,
          action_hash: hold.action_hash, session_id: hold.session_id, agent_id: hold.agent_id,
          principal_id: hold.principal_id, rail: hold.rail, payee: hold.payee || undefined,
          purpose: hold.purpose, amount_minor: addMinor, asset: policy.unit_of_account, scale: policy.scale,
          mandate_check: "holds", delivery: "not_applicable", budget_state: signals.budget_state, remaining_after: rem
        }, pendingExports);

        const tight = tightestRemaining(postScopes);
        return {
          status: 200,
          body: {
            hold_id: hold.hold_id, status: "held", granted_minor: newGranted,
            checkpointed_minor: Number(hold.checkpointed_minor), expires_at: new Date(newExpiresAtMs).toISOString(),
            remaining: rem, budget_state: signals.budget_state, budget_low: signals.budget_low,
            runway_seconds: signals.runway_seconds, reserve_remaining_minor: signals.reserve_remaining_minor,
            receipt_id: receipt.receipt_id
          },
          headers: { "X-Agent-Decision": "allowed", "X-Agent-Receipt": receipt.receipt_id, ...budgetSignalHeaders(signals, tight) }
        };
      });
      await flushExports(pendingExports);
      return result;
    } catch {
      return makeRefusal(null, { status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry", scope: "system", message: "Ledger error during extend." });
    }
  }

  async function checkpointHold(holdId, reqBody, headerIdemKey, headers = {}) {
    const nowMs = Date.now();
    if (!reqBody || typeof reqBody.checkpoint_minor !== "number" || !Number.isInteger(reqBody.checkpoint_minor) || reqBody.checkpoint_minor <= 0) {
      return makeRefusal(null, { status: 400, error: "invalid_request", code: "cost_unknown", retry: "fix_request", scope: "payment", message: "checkpoint_minor must be a positive integer." });
    }
    const idemKey = reqBody.idempotency_key || headerIdemKey;
    const payloadHash = sha256Hex(canonicalJson({ holdId, checkpoint_minor: reqBody.checkpoint_minor, settlement_ref: reqBody.settlement_ref || null }));
    const pendingExports = [];
    try {
      const result = await storage.transaction(async (tx) => {
        await expireStaleHolds(tx, nowMs, pendingExports);
        if (idemKey) {
          const hit = await checkUnifiedIdempotency(tx, idemKey, payloadHash, "checkpoint");
          if (hit) return hit;
        }
        const hold = await tx.get("SELECT * FROM holds WHERE hold_id = ?", [holdId]);
        if (!hold) return makeRefusal(null, { status: 404, error: "invalid_request", code: "invalid_state_transition", retry: "fix_request", scope: "payment", message: `Hold ${holdId} not found.` });
        const denied = assertHoldAccess(hold, reqBody, headers);
        if (denied) return denied;
        await tx.lockScopes([`session:${hold.root_session_id}`, `agent:${hold.agent_id}`, `principal:${hold.principal_id}`, `rail:${hold.rail}`, "org:global"]);
        if (hold.status !== "held") return makeRefusal(null, { status: 409, error: "conflict", code: "invalid_state_transition", retry: "do_not_retry", scope: "payment", sessionId: hold.session_id, message: `Cannot checkpoint hold in state '${hold.status}'.` });

        const conv = convertWithRate(reqBody.checkpoint_minor, Number(hold.scale), policy.scale, Number(hold.fx_rate_num), Number(hold.fx_rate_den));
        const cpUnit = conv.minor;
        const newCheckpointed = Number(hold.checkpointed_minor) + cpUnit;
        const extraNeeded = Math.max(0, newCheckpointed - Number(hold.granted_minor));

        if (extraNeeded > 0) {
          const scopes = await computeScopes(tx, { rootSessionId: hold.root_session_id, agentId: hold.agent_id, principalId: hold.principal_id, rail: hold.rail, nowMs });
          for (const [scopeName, s] of Object.entries(scopes)) {
            if (extraNeeded > s.remaining_minor) {
              return makeRefusal(null, {
                status: 403, error: "budget_refused", code: s.refusal_code, retry: "do_not_retry",
                scope: scopeName, sessionId: hold.session_id, limitMinor: s.limit_minor,
                remainingMinor: s.remaining_minor, budgetState: "hard_stop", checkpointAllowed: false,
                message: `Checkpoint exceeds remaining budget in scope '${scopeName}'.`
              });
            }
          }
        }

        const newGranted = Math.max(Number(hold.granted_minor), newCheckpointed);
        await tx.run("UPDATE holds SET checkpointed_minor = ?, granted_minor = ?, updated_at_ms = ? WHERE hold_id = ?", [newCheckpointed, newGranted, nowMs, holdId]);

        const postScopes = await computeScopes(tx, { rootSessionId: hold.root_session_id, agentId: hold.agent_id, principalId: hold.principal_id, rail: hold.rail, nowMs });
        const rem = remainingMap(postScopes);
        const signals = await summarizeBudgetSignals(tx, postScopes, hold.root_session_id, hold.rail);

        const receipt = await appendReceipt(tx, {
          decision: "checkpoint_committed", hold_id: hold.hold_id, ...(idemKey ? { idempotency_key: idemKey } : {}),
          action_hash: hold.action_hash, session_id: hold.session_id, agent_id: hold.agent_id,
          principal_id: hold.principal_id, rail: hold.rail, payee: hold.payee || undefined,
          purpose: hold.purpose, amount_minor: cpUnit, asset: policy.unit_of_account, scale: policy.scale,
          mandate_check: "holds", settlement_ref: reqBody.settlement_ref, delivery: reqBody.delivery || "delivered",
          budget_state: signals.budget_state, remaining_after: rem
        }, pendingExports);

        const body = {
          hold_id: hold.hold_id, status: "held", checkpoint_minor: cpUnit, total_checkpointed_minor: newCheckpointed,
          granted_minor: newGranted, remaining: rem, budget_state: signals.budget_state, budget_low: signals.budget_low,
          runway_seconds: signals.runway_seconds, reserve_remaining_minor: signals.reserve_remaining_minor,
          receipt_id: receipt.receipt_id
        };
        if (idemKey) await saveIdempotency(tx, idemKey, "checkpoint", payloadHash, 200, body, nowMs);

        const tight = tightestRemaining(postScopes);
        return {
          status: 200, body,
          headers: { "X-Agent-Decision": "allowed", "X-Agent-Receipt": receipt.receipt_id, ...budgetSignalHeaders(signals, tight) }
        };
      });
      await flushExports(pendingExports);
      return result;
    } catch {
      return makeRefusal(null, { status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry", scope: "system", message: "Ledger error during checkpoint." });
    }
  }

  async function commitHold(holdId, reqBody, headers = {}) {
    const nowMs = Date.now();
    if (!reqBody || typeof reqBody.actual_minor !== "number" || !Number.isInteger(reqBody.actual_minor) || reqBody.actual_minor < 0) {
      return makeRefusal(null, { status: 400, error: "invalid_request", code: "cost_unknown", retry: "fix_request", scope: "payment", message: "actual_minor must be a non-negative integer." });
    }
    const pendingExports = [];
    try {
      const result = await storage.transaction(async (tx) => {
        await expireStaleHolds(tx, nowMs, pendingExports);
        const hold = await tx.get("SELECT * FROM holds WHERE hold_id = ?", [holdId]);
        if (!hold) return makeRefusal(null, { status: 404, error: "invalid_request", code: "invalid_state_transition", retry: "fix_request", scope: "payment", message: `Hold ${holdId} not found.` });
        const denied = assertHoldAccess(hold, reqBody, headers);
        if (denied) return denied;
        await tx.lockScopes([`session:${hold.root_session_id}`, `agent:${hold.agent_id}`, `principal:${hold.principal_id}`, `rail:${hold.rail}`, "org:global"]);

        const conv = convertWithRate(reqBody.actual_minor, Number(hold.scale), policy.scale, Number(hold.fx_rate_num), Number(hold.fx_rate_den));
        const actualUnit = conv.minor;

        if (hold.status === "committed" || hold.status === "committed_late") {
          if (Number(hold.actual_minor) === actualUnit) {
            return {
              status: 200,
              body: {
                hold_id: hold.hold_id, status: hold.status, granted_minor: Number(hold.granted_minor),
                actual_minor: Number(hold.actual_minor), overage_minor: Number(hold.overage_minor),
                asset: policy.unit_of_account, scale: policy.scale
              },
              headers: { "X-Agent-Decision": "allowed" }
            };
          }
          return makeRefusal(null, { status: 409, error: "conflict", code: "invalid_state_transition", retry: "fix_request", scope: "payment", sessionId: hold.session_id, message: `Hold ${holdId} already committed with a different actual_minor.` });
        }

        const isLate = hold.status === "expired";
        const hasProof = (typeof reqBody.settlement_ref === "string" && reqBody.settlement_ref.trim().length > 0) || Boolean(reqBody.proof);
        if (isLate && !hasProof) {
          return makeRefusal(null, { status: 409, error: "conflict", code: "invalid_state_transition", retry: "do_not_retry", scope: "payment", sessionId: hold.session_id, message: "Cannot late-commit an expired hold without settlement_ref or proof." });
        }
        if (!isLate && hold.status !== "held") {
          return makeRefusal(null, { status: 409, error: "conflict", code: "invalid_state_transition", retry: "do_not_retry", scope: "payment", sessionId: hold.session_id, message: `Cannot commit hold in state '${hold.status}'.` });
        }

        const finalActual = Math.max(actualUnit, Number(hold.checkpointed_minor));
        const overage = Math.max(0, finalActual - Number(hold.granted_minor));
        if (!isLate && overage > 0 && !(hold.rail === "llm" && policy.allow_metered_overage !== false)) {
          return makeRefusal(null, {
            status: 409, error: "conflict", code: "overage_not_allowed", retry: "do_not_retry",
            scope: "payment", sessionId: hold.session_id, limitMinor: Number(hold.granted_minor),
            message: `Actual spend ${finalActual} exceeds granted hold ${hold.granted_minor} on non-metered rail '${hold.rail}'.`
          });
        }

        const nextStatus = isLate ? "committed_late" : "committed";
        const delivery = reqBody.delivery || "delivered";
        await tx.run(
          "UPDATE holds SET status = ?, actual_minor = ?, overage_minor = ?, settlement_ref = ?, delivery = ?, updated_at_ms = ? WHERE hold_id = ?",
          [nextStatus, finalActual, overage, reqBody.settlement_ref || null, delivery, nowMs, holdId]
        );

        const scopes = await computeScopes(tx, { rootSessionId: hold.root_session_id, agentId: hold.agent_id, principalId: hold.principal_id, rail: hold.rail, nowMs });
        const rem = remainingMap(scopes);
        const signals = await summarizeBudgetSignals(tx, scopes, hold.root_session_id, hold.rail);
        const overLimit = signals.breached_scopes.length > 0;

        const receipt = await appendReceipt(tx, {
          decision: nextStatus, hold_id: hold.hold_id, idempotency_key: hold.idempotency_key,
          action_hash: hold.action_hash, session_id: hold.session_id, agent_id: hold.agent_id,
          principal_id: hold.principal_id, rail: hold.rail, payee: hold.payee || undefined,
          purpose: hold.purpose, amount_minor: finalActual,
          ...(overage > 0 ? { overage_minor: overage } : {}),
          ...(overLimit ? { over_limit: true, breached_scopes: signals.breached_scopes } : {}),
          asset: policy.unit_of_account, scale: policy.scale,
          mandate_check: overLimit ? "fails" : "holds", settlement_ref: reqBody.settlement_ref,
          delivery, budget_state: signals.budget_state, remaining_after: rem
        }, pendingExports);

        let alert_id;
        if (isLate && overLimit) {
          alert_id = await recordAlert(tx, {
            kind: "over_limit_late_commit", sessionId: hold.session_id, scope: signals.breached_scopes[0],
            payload: { hold_id: hold.hold_id, actual_minor: finalActual, breached_scopes: signals.breached_scopes, settlement_ref: reqBody.settlement_ref }
          });
        }

        const tight = tightestRemaining(scopes);
        return {
          status: 200,
          body: {
            hold_id: hold.hold_id, status: nextStatus, granted_minor: Number(hold.granted_minor),
            actual_minor: finalActual, released_minor: Math.max(0, Number(hold.granted_minor) - finalActual),
            overage_minor: overage, over_limit: overLimit, breached_scopes: signals.breached_scopes,
            ...(alert_id ? { alert_id } : {}), asset: policy.unit_of_account, scale: policy.scale,
            remaining: rem, budget_state: signals.budget_state, budget_low: signals.budget_low,
            runway_seconds: signals.runway_seconds, reserve_remaining_minor: signals.reserve_remaining_minor,
            receipt_id: receipt.receipt_id
          },
          headers: { "X-Agent-Decision": "allowed", "X-Agent-Receipt": receipt.receipt_id, ...budgetSignalHeaders(signals, tight) }
        };
      });
      await flushExports(pendingExports);
      return result;
    } catch {
      return makeRefusal(null, { status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry", scope: "system", message: "Ledger error during commit." });
    }
  }

  async function releaseHold(holdId, reqBody, headers = {}) {
    const nowMs = Date.now();
    const pendingExports = [];
    try {
      const result = await storage.transaction(async (tx) => {
        await expireStaleHolds(tx, nowMs, pendingExports);
        const hold = await tx.get("SELECT * FROM holds WHERE hold_id = ?", [holdId]);
        if (!hold) return makeRefusal(null, { status: 404, error: "invalid_request", code: "invalid_state_transition", retry: "fix_request", scope: "payment", message: `Hold ${holdId} not found.` });
        const denied = assertHoldAccess(hold, reqBody || {}, headers);
        if (denied) return denied;
        await tx.lockScopes([`session:${hold.root_session_id}`, `agent:${hold.agent_id}`, `principal:${hold.principal_id}`, `rail:${hold.rail}`, "org:global"]);
        if (hold.status === "released") {
          return { status: 200, body: { hold_id: hold.hold_id, status: "released", released_minor: Number(hold.granted_minor) }, headers: { "X-Agent-Decision": "allowed" } };
        }
        if (hold.status !== "held") {
          return makeRefusal(null, { status: 409, error: "conflict", code: "invalid_state_transition", retry: "do_not_retry", scope: "payment", sessionId: hold.session_id, message: `Cannot release hold in state '${hold.status}'.` });
        }

        const reason = reqBody?.reason || "cancelled";
        const isAllowanceRevoke = hold.action_kind === "allowance" && (reason === "allowance_revoked" || reason === "allowance_expired");
        await tx.run("UPDATE holds SET status = 'released', delivery = 'not_applicable', updated_at_ms = ? WHERE hold_id = ?", [nowMs, holdId]);

        const scopes = await computeScopes(tx, { rootSessionId: hold.root_session_id, agentId: hold.agent_id, principalId: hold.principal_id, rail: hold.rail, nowMs });
        const rem = remainingMap(scopes);

        const receipt = await appendReceipt(tx, {
          decision: isAllowanceRevoke ? "allowance_released" : "released",
          hold_id: hold.hold_id, idempotency_key: hold.idempotency_key, action_hash: hold.action_hash,
          session_id: hold.session_id, agent_id: hold.agent_id, principal_id: hold.principal_id,
          rail: hold.rail, payee: hold.payee || undefined, purpose: hold.purpose,
          amount_minor: Number(hold.granted_minor), asset: policy.unit_of_account, scale: policy.scale,
          mandate_check: "holds", delivery: "not_applicable", remaining_after: rem
        }, pendingExports);

        return {
          status: 200,
          body: { hold_id: hold.hold_id, status: "released", reason, released_minor: Number(hold.granted_minor), remaining: rem, receipt_id: receipt.receipt_id },
          headers: { "X-Agent-Decision": "allowed", "X-Agent-Receipt": receipt.receipt_id }
        };
      });
      await flushExports(pendingExports);
      return result;
    } catch {
      return makeRefusal(null, { status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry", scope: "system", message: "Ledger error during release." });
    }
  }

  async function reportSpend(reqBody, headerIdemKey) {
    const nowMs = Date.now();
    if (!reqBody || typeof reqBody !== "object") return makeRefusal(null, { status: 400, error: "invalid_request", code: "do_not_retry", retry: "fix_request", scope: "payment", message: "Body must be JSON object." });
    const idempotency_key = reqBody.idempotency_key || headerIdemKey;
    const { session_id, parent_session_id, agent_id, principal_id, rail, payee, actual_minor, asset, scale, settlement_ref, delivery = "delivered", code } = reqBody;
    const allowedDecisions = new Set(["reported", "billing_true_up", "billing_unreconciled"]);
    const decision = allowedDecisions.has(reqBody.decision) ? reqBody.decision : "reported";
    if (!idempotency_key || !session_id || !agent_id || !principal_id || !rail || !asset) {
      return makeRefusal(null, { status: 400, error: "invalid_request", code: "do_not_retry", retry: "fix_request", scope: "payment", message: "Missing required fields for /v1/report." });
    }
    if (typeof actual_minor !== "number" || !Number.isInteger(actual_minor) || actual_minor < 0) {
      return makeRefusal(null, { status: 400, error: "invalid_request", code: "cost_unknown", retry: "fix_request", scope: "payment", message: "actual_minor must be a non-negative integer." });
    }
    const conv = convertToUnit(actual_minor, asset, scale);
    if (!conv.ok) return makeRefusal(null, { status: 403, error: "invalid_request", code: conv.code, retry: "fix_request", scope: "payment", message: `Unsupported asset ${asset}.` });
    const unitActual = conv.minor;
    // billing_unreconciled records audit only (amount may be 0) without guessing spend.
    const countsTowardBudget = decision !== "billing_unreconciled";
    const payload_hash = sha256Hex(canonicalJson({
      session_id, agent_id, principal_id, rail, payee: payee || null,
      actual_minor, asset, settlement_ref: settlement_ref || null, decision
    }));
    const pendingExports = [];

    try {
      const result = await storage.transaction(async (tx) => {
        let rootSessionId = session_id;
        if (parent_session_id) {
          const p = await tx.get("SELECT root_session_id, principal_id FROM sessions WHERE session_id = ?", [parent_session_id]);
          if (p && p.principal_id === principal_id) rootSessionId = p.root_session_id;
        }
        await tx.lockScopes([`idem:${idempotency_key}`, `session:${rootSessionId}`, `agent:${agent_id}`, `principal:${principal_id}`, `rail:${rail}`, "org:global"]);
        await expireStaleHolds(tx, nowMs, pendingExports);

        const idemHit = await checkUnifiedIdempotency(tx, idempotency_key, payload_hash, "report");
        if (idemHit) return idemHit;

        await tx.run(
          "INSERT OR IGNORE INTO sessions (session_id, root_session_id, principal_id, agent_id, created_at_ms) VALUES (?, ?, ?, ?, ?)",
          [session_id, rootSessionId, principal_id, agent_id, nowMs]
        );

        const report_id = "rep_" + crypto.randomBytes(8).toString("hex");
        const reportMinor = countsTowardBudget ? unitActual : 0;
        await tx.run(`
          INSERT INTO reports (
            report_id, idempotency_key, payload_hash, session_id, root_session_id,
            agent_id, principal_id, rail, payee, actual_minor, asset, scale,
            created_at_ms, settlement_ref, delivery, response_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')
        `, [
          report_id, idempotency_key, payload_hash, session_id, rootSessionId,
          agent_id, principal_id, rail, payee || null, reportMinor, policy.unit_of_account,
          policy.scale, nowMs, settlement_ref || null, delivery
        ]);

        const scopes = await computeScopes(tx, { rootSessionId, agentId: agent_id, principalId: principal_id, rail, nowMs });
        const rem = remainingMap(scopes);
        const signals = await summarizeBudgetSignals(tx, scopes, rootSessionId, rail);

        const receipt = await appendReceipt(tx, {
          decision, idempotency_key, session_id, agent_id, principal_id, rail,
          payee: payee || undefined, amount_minor: unitActual, asset: policy.unit_of_account, scale: policy.scale,
          mandate_check: signals.breached_scopes.length > 0 ? "fails" : "holds",
          ...(signals.breached_scopes.length > 0 ? { over_limit: true, breached_scopes: signals.breached_scopes } : {}),
          ...(code ? { code } : {}),
          settlement_ref, delivery, budget_state: signals.budget_state, remaining_after: rem
        }, pendingExports);

        const responseBody = {
          report_id, status: "recorded", decision, budget_exceeded: signals.breached_scopes.length > 0,
          actual_minor: unitActual, asset: policy.unit_of_account, scale: policy.scale,
          breached_scopes: signals.breached_scopes, remaining: rem,
          budget_state: signals.budget_state, budget_low: signals.budget_low, receipt_id: receipt.receipt_id
        };
        await tx.run("UPDATE reports SET response_json = ? WHERE report_id = ?", [JSON.stringify(responseBody), report_id]);
        await saveIdempotency(tx, idempotency_key, "report", payload_hash, 201, responseBody, nowMs);

        return { status: 201, body: responseBody, headers: { "X-Agent-Decision": "allowed", "X-Agent-Receipt": receipt.receipt_id } };
      });
      await flushExports(pendingExports);
      return result;
    } catch {
      return makeRefusal(null, { status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry", scope: "system", message: "Ledger error during report." });
    }
  }

  async function recordRefund(reqBody, headers = {}) {
    const nowMs = Date.now();
    if (!checkOperatorAuth(headers)) {
      return makeRefusal(null, { status: 403, error: "forbidden", code: "unauthorized_caller", retry: "do_not_retry", scope: "system", message: "POST /v1/refunds is operator- or rail-webhook-authenticated only and is never agent-callable." });
    }
    if (!reqBody || typeof reqBody !== "object") return makeRefusal(null, { status: 400, error: "invalid_request", code: "do_not_retry", retry: "fix_request", scope: "payment", message: "Body must be JSON object." });
    const idempotency_key = reqBody.idempotency_key || headers["idempotency-key"];
    const { hold_id, settlement_ref, amount_minor, reason, refund_ref } = reqBody;
    if (!idempotency_key || (!hold_id && !settlement_ref)) {
      return makeRefusal(null, { status: 400, error: "invalid_request", code: "do_not_retry", retry: "fix_request", scope: "payment", message: "idempotency_key and either hold_id or settlement_ref are required." });
    }
    if (typeof amount_minor !== "number" || !Number.isInteger(amount_minor) || amount_minor <= 0) {
      return makeRefusal(null, { status: 400, error: "invalid_request", code: "cost_unknown", retry: "fix_request", scope: "payment", message: "amount_minor must be a positive integer." });
    }
    const payloadHash = sha256Hex(canonicalJson({ hold_id: hold_id || null, settlement_ref: settlement_ref || null, amount_minor, refund_ref: refund_ref || null }));
    const pendingExports = [];

    try {
      const result = await storage.transaction(async (tx) => {
        await tx.lockScopes([`idem:${idempotency_key}`]);
        const idemHit = await checkUnifiedIdempotency(tx, idempotency_key, payloadHash, "refund");
        if (idemHit) return idemHit;

        const hold = hold_id
          ? await tx.get("SELECT * FROM holds WHERE hold_id = ?", [hold_id])
          : await tx.get("SELECT * FROM holds WHERE settlement_ref = ? ORDER BY updated_at_ms DESC LIMIT 1", [settlement_ref]);
        if (!hold || !["committed", "committed_late"].includes(hold.status)) {
          return makeRefusal(null, { status: 404, error: "invalid_request", code: "invalid_state_transition", retry: "fix_request", scope: "payment", message: "Committed hold matching hold_id or settlement_ref not found." });
        }
        await tx.lockScopes([`session:${hold.root_session_id}`, `agent:${hold.agent_id}`, `principal:${hold.principal_id}`, `rail:${hold.rail}`, "org:global"]);

        const conv = convertWithRate(amount_minor, Number(hold.scale), policy.scale, Number(hold.fx_rate_num), Number(hold.fx_rate_den));
        const refundUnit = conv.minor;
        const prevRef = await tx.get("SELECT COALESCE(SUM(amount_minor), 0) AS total FROM refunds WHERE hold_id = ?", [hold.hold_id]);
        if (Number(prevRef.total) + refundUnit > Number(hold.actual_minor)) {
          return makeRefusal(null, {
            status: 409, error: "conflict", code: "refund_exceeds_committed", retry: "do_not_retry",
            scope: "payment", sessionId: hold.session_id, limitMinor: Number(hold.actual_minor),
            remainingMinor: Math.max(0, Number(hold.actual_minor) - Number(prevRef.total)),
            message: `Refund total ${Number(prevRef.total) + refundUnit} exceeds original committed amount ${hold.actual_minor}.`
          });
        }

        const mode = policy.refund_crediting || "operator_approval";
        let credit_status = mode === "auto" ? "credited" : "pending_approval";
        if (credit_status === "credited" && typeof policy.max_refund_credits_per_day_minor === "number") {
          const dayStart = windowStartMs(nowMs, "day", "rolling");
          const dayCreds = await tx.get(
            "SELECT COALESCE(SUM(amount_minor), 0) AS total FROM refunds WHERE root_session_id = ? AND credit_status = 'credited' AND created_at_ms >= ?",
            [hold.root_session_id, dayStart]
          );
          if (Number(dayCreds.total) + refundUnit > policy.max_refund_credits_per_day_minor) {
            credit_status = "pending_approval";
            await recordAlert(tx, { kind: "refund_loop_guard_triggered", sessionId: hold.session_id, scope: "session", payload: { hold_id: hold.hold_id, refund_unit: refundUnit } });
          }
        }

        const refund_id = "rfnd_" + crypto.randomBytes(8).toString("hex");
        await tx.run(`
          INSERT INTO refunds (
            refund_id, idempotency_key, hold_id, settlement_ref, session_id, root_session_id,
            agent_id, principal_id, rail, amount_minor, asset, scale, credit_status,
            reason, refund_ref, created_at_ms, approved_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          refund_id, idempotency_key, hold.hold_id, hold.settlement_ref || settlement_ref || null,
          hold.session_id, hold.root_session_id, hold.agent_id, hold.principal_id, hold.rail,
          refundUnit, policy.unit_of_account, policy.scale, credit_status,
          reason || null, refund_ref || null, nowMs, credit_status === "credited" ? nowMs : null
        ]);

        const scopes = await computeScopes(tx, { rootSessionId: hold.root_session_id, agentId: hold.agent_id, principalId: hold.principal_id, rail: hold.rail, nowMs });
        const rem = remainingMap(scopes);

        const receipt = await appendReceipt(tx, {
          decision: "refunded", hold_id: hold.hold_id, refund_id, credit_status, idempotency_key,
          session_id: hold.session_id, agent_id: hold.agent_id, principal_id: hold.principal_id,
          rail: hold.rail, payee: hold.payee || undefined, amount_minor: refundUnit,
          asset: policy.unit_of_account, scale: policy.scale, mandate_check: "holds",
          settlement_ref: refund_ref || hold.settlement_ref || undefined, delivery: "not_applicable", remaining_after: rem
        }, pendingExports);

        const responseBody = { refund_id, hold_id: hold.hold_id, amount_minor: refundUnit, asset: policy.unit_of_account, scale: policy.scale, credit_status, remaining: rem, receipt_id: receipt.receipt_id };
        await saveIdempotency(tx, idempotency_key, "refund", payloadHash, 201, responseBody, nowMs);

        return { status: 201, body: responseBody, headers: { "X-Agent-Decision": "allowed", "X-Agent-Receipt": receipt.receipt_id } };
      });
      await flushExports(pendingExports);
      return result;
    } catch {
      return makeRefusal(null, { status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry", scope: "system", message: "Ledger error during refund." });
    }
  }

  async function approveRefund(refundId, headers = {}) {
    const nowMs = Date.now();
    if (!checkOperatorAuth(headers)) {
      return makeRefusal(null, { status: 403, error: "forbidden", code: "unauthorized_caller", retry: "do_not_retry", scope: "system", message: "POST /v1/refunds/{id}/approve requires operator authentication." });
    }
    const pendingExports = [];
    try {
      const result = await storage.transaction(async (tx) => {
        const ref = await tx.get("SELECT * FROM refunds WHERE refund_id = ?", [refundId]);
        if (!ref) return makeRefusal(null, { status: 404, error: "invalid_request", code: "invalid_state_transition", retry: "fix_request", scope: "payment", message: `Refund ${refundId} not found.` });
        await tx.lockScopes([`session:${ref.root_session_id}`, `agent:${ref.agent_id}`, `principal:${ref.principal_id}`, `rail:${ref.rail}`, "org:global"]);
        if (ref.credit_status === "credited") return { status: 200, body: { refund_id: ref.refund_id, credit_status: "credited" }, headers: {} };

        await tx.run("UPDATE refunds SET credit_status = 'credited', approved_at_ms = ? WHERE refund_id = ?", [nowMs, refundId]);
        const scopes = await computeScopes(tx, { rootSessionId: ref.root_session_id, agentId: ref.agent_id, principalId: ref.principal_id, rail: ref.rail, nowMs });
        const rem = remainingMap(scopes);

        const receipt = await appendReceipt(tx, {
          decision: "refund_credited", hold_id: ref.hold_id, refund_id: ref.refund_id, credit_status: "credited",
          session_id: ref.session_id, agent_id: ref.agent_id, principal_id: ref.principal_id, rail: ref.rail,
          amount_minor: Number(ref.amount_minor), asset: policy.unit_of_account, scale: policy.scale,
          mandate_check: "holds", delivery: "not_applicable", remaining_after: rem
        }, pendingExports);

        return { status: 200, body: { refund_id: ref.refund_id, credit_status: "credited", remaining: rem, receipt_id: receipt.receipt_id }, headers: { "X-Agent-Receipt": receipt.receipt_id } };
      });
      await flushExports(pendingExports);
      return result;
    } catch {
      return makeRefusal(null, { status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry", scope: "system", message: "Ledger error approving refund." });
    }
  }

  async function upsertBalance(balanceId, reqBody, headers = {}) {
    if (!checkOperatorAuth(headers)) {
      return makeRefusal(null, {
        status: 403,
        error: "forbidden",
        code: "unauthorized_caller",
        retry: "do_not_retry",
        scope: "system",
        message: "POST /v1/balances is operator-authenticated only."
      });
    }
    const nowMs = Date.now();
    if (!reqBody || typeof reqBody.balance_minor !== "number" || !Number.isInteger(reqBody.balance_minor) || reqBody.balance_minor < 0) {
      return makeRefusal(null, { status: 400, error: "invalid_request", code: "cost_unknown", retry: "fix_request", scope: "system", message: "balance_minor must be a non-negative integer." });
    }
    const burnRate = typeof reqBody.burn_rate_minor_per_sec === "number" ? Math.max(0, reqBody.burn_rate_minor_per_sec) : 0;
    const lowThresh = Number.isInteger(reqBody.low_threshold_minor) ? reqBody.low_threshold_minor : 0;
    const lowRunway = Number.isInteger(reqBody.low_runway_seconds) ? reqBody.low_runway_seconds : null;
    await storage.run(`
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
    `, [balanceId, reqBody.session_id || null, reqBody.rail || null, reqBody.balance_minor, burnRate, lowThresh, lowRunway, nowMs]);

    const runway = burnRate > 0 ? Math.floor(reqBody.balance_minor / burnRate) : null;
    const budgetLow = reqBody.balance_minor <= lowThresh || (lowRunway !== null && runway !== null && runway <= lowRunway);
    return {
      status: 200,
      body: { balance_id: balanceId, balance_minor: reqBody.balance_minor, runway_seconds: runway, budget_low: budgetLow },
      headers: budgetLow ? { "X-Agent-Budget-Low": "true" } : {}
    };
  }

  async function killSession(sessionId, reqBody, headers = {}) {
    if (!checkOperatorAuth(headers)) {
      return makeRefusal(null, {
        status: 403,
        error: "forbidden",
        code: "unauthorized_caller",
        retry: "do_not_retry",
        scope: "system",
        message: "POST /v1/sessions/{id}/kill is operator-authenticated only."
      });
    }
    const nowMs = Date.now();
    const reason = reqBody?.reason || "operator_kill";
    const pendingExports = [];
    try {
      const result = await storage.transaction(async (tx) => {
        const existing = await tx.get("SELECT * FROM sessions WHERE session_id = ?", [sessionId]);
        const rootSessionId = existing ? existing.root_session_id : sessionId;
        await tx.lockScopes([`session:${rootSessionId}`]);
        await tx.run(
          "INSERT OR IGNORE INTO sessions (session_id, root_session_id, principal_id, agent_id, created_at_ms) VALUES (?, ?, 'operator', 'operator', ?)",
          [sessionId, rootSessionId, nowMs]
        );
        await tx.run(
          "UPDATE sessions SET killed = 1, killed_at_ms = ?, kill_reason = ? WHERE session_id = ? OR root_session_id = ?",
          [nowMs, reason, sessionId, rootSessionId]
        );
        const receipt = await appendReceipt(tx, {
          decision: "killed", session_id: sessionId,
          agent_id: existing?.agent_id || "operator", principal_id: existing?.principal_id || "operator",
          rail: "system", amount_minor: 0, asset: policy.unit_of_account, scale: policy.scale,
          mandate_check: "holds", delivery: "not_applicable", budget_state: "hard_stop"
        }, pendingExports);

        return {
          status: 200,
          body: { session_id: sessionId, status: "killed", reason, receipt_id: receipt.receipt_id },
          headers: { "X-Agent-Decision": "refused", "X-Agent-Receipt": receipt.receipt_id, "X-Agent-Budget-State": "hard_stop" }
        };
      });
      await flushExports(pendingExports);
      return result;
    } catch {
      return makeRefusal(null, { status: 503, error: "service_unavailable", code: "ledger_unavailable", retry: "do_not_retry", scope: "system", message: "Ledger error during kill." });
    }
  }

  async function getSessionBudget(sessionId, query) {
    const nowMs = Date.now();
    const pendingExports = [];
    const result = await storage.transaction(async (tx) => {
      await expireStaleHolds(tx, nowMs, pendingExports);
      const sess = await tx.get("SELECT * FROM sessions WHERE session_id = ?", [sessionId]);
      const rootSessionId = sess ? sess.root_session_id : sessionId;
      const agentId = query?.get?.("agent_id") || sess?.agent_id || "unknown";
      const principalId = query?.get?.("principal_id") || sess?.principal_id || "unknown";
      const rail = query?.get?.("rail") || "llm";
      const scopes = await computeScopes(tx, { rootSessionId, agentId, principalId, rail, nowMs });
      const signals = await summarizeBudgetSignals(tx, scopes, rootSessionId, rail);
      const tight = tightestRemaining(scopes);
      return {
        status: 200,
        body: {
          session_id: sessionId, root_session_id: rootSessionId, killed: sess?.killed === 1,
          unit_of_account: policy.unit_of_account, scale: policy.scale,
          budget_state: sess?.killed === 1 ? "hard_stop" : signals.budget_state,
          budget_low: signals.budget_low, runway_seconds: signals.runway_seconds,
          reserve_remaining_minor: signals.reserve_remaining_minor, breached_scopes: signals.breached_scopes,
          scopes
        },
        headers: budgetSignalHeaders(signals, tight)
      };
    });
    await flushExports(pendingExports);
    return result;
  }

  async function getReceipts(sessionId, filterAuthorizerId = instanceId, headers = {}) {
    if (!sessionId && !checkOperatorAuth(headers)) {
      return makeRefusal(null, {
        status: 400,
        error: "invalid_request",
        code: "session_required",
        retry: "fix_request",
        scope: "session",
        message: "session_id is required to list receipts."
      });
    }
    const rows = sessionId
      ? await storage.all("SELECT body_json FROM receipts WHERE session_id = ? AND authorizer_id = ? ORDER BY seq ASC", [sessionId, filterAuthorizerId])
      : await storage.all("SELECT body_json FROM receipts WHERE authorizer_id = ? ORDER BY seq ASC", [filterAuthorizerId]);
    return {
      status: 200,
      body: { authorizer_id: filterAuthorizerId, receipts: rows.map((r) => JSON.parse(r.body_json)) },
      headers: {}
    };
  }

  async function getAlerts(sessionId) {
    const rows = sessionId
      ? await storage.all("SELECT * FROM alerts WHERE session_id = ? ORDER BY created_at_ms ASC", [sessionId])
      : await storage.all("SELECT * FROM alerts ORDER BY created_at_ms ASC", []);
    return {
      status: 200,
      body: { alerts: rows.map((r) => ({ ...r, payload: JSON.parse(r.payload_json) })) },
      headers: {}
    };
  }

  async function startServer(port = 8787, host = "127.0.0.1") {
    await storage.init();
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
          const out = await makeRefusal(null, { status: 400, error: "invalid_request", code: "do_not_retry", retry: "fix_request", scope: "system", message: "Malformed JSON body." });
          res.writeHead(out.status, { "Content-Type": "application/json", ...out.headers });
          return res.end(JSON.stringify(out.body));
        }
      }

      let out;
      if (req.method === "GET" && url.pathname === "/health") {
        out = { status: 200, body: { status: "ok", policy_version: policy.version, authorizer_id: instanceId, storage: storage.kind }, headers: {} };
      } else if (req.method === "POST" && url.pathname === "/v1/authorize") {
        out = await authorize(jsonBody, req.headers["idempotency-key"]);
      } else if (req.method === "POST" && /^\/v1\/holds\/[^/]+\/commit$/.test(url.pathname)) {
        out = await commitHold(decodeURIComponent(url.pathname.split("/")[3]), jsonBody, req.headers);
      } else if (req.method === "POST" && /^\/v1\/holds\/[^/]+\/release$/.test(url.pathname)) {
        out = await releaseHold(decodeURIComponent(url.pathname.split("/")[3]), jsonBody, req.headers);
      } else if (req.method === "POST" && /^\/v1\/holds\/[^/]+\/extend$/.test(url.pathname)) {
        out = await extendHold(decodeURIComponent(url.pathname.split("/")[3]), jsonBody, req.headers);
      } else if (req.method === "POST" && /^\/v1\/holds\/[^/]+\/checkpoint$/.test(url.pathname)) {
        out = await checkpointHold(decodeURIComponent(url.pathname.split("/")[3]), jsonBody, req.headers["idempotency-key"], req.headers);
      } else if (req.method === "POST" && url.pathname === "/v1/report") {
        out = await reportSpend(jsonBody, req.headers["idempotency-key"]);
      } else if (req.method === "POST" && url.pathname === "/v1/refunds") {
        out = await recordRefund(jsonBody, req.headers);
      } else if (req.method === "POST" && /^\/v1\/refunds\/[^/]+\/approve$/.test(url.pathname)) {
        out = await approveRefund(decodeURIComponent(url.pathname.split("/")[3]), req.headers);
      } else if (req.method === "POST" && /^\/v1\/balances\/[^/]+$/.test(url.pathname)) {
        out = await upsertBalance(decodeURIComponent(url.pathname.split("/")[3]), jsonBody, req.headers);
      } else if (req.method === "POST" && /^\/v1\/sessions\/[^/]+\/kill$/.test(url.pathname)) {
        out = await killSession(decodeURIComponent(url.pathname.split("/")[3]), jsonBody, req.headers);
      } else if (req.method === "GET" && /^\/v1\/sessions\/[^/]+\/budget$/.test(url.pathname)) {
        out = await getSessionBudget(decodeURIComponent(url.pathname.split("/")[3]), url.searchParams);
      } else if (req.method === "GET" && url.pathname === "/v1/receipts") {
        out = await getReceipts(url.searchParams.get("session_id"), url.searchParams.get("authorizer_id") || instanceId, req.headers);
      } else if (req.method === "GET" && url.pathname === "/v1/alerts") {
        out = await getAlerts(url.searchParams.get("session_id"));
      } else {
        out = { status: 404, body: { error: "invalid_request", code: "do_not_retry", retry: "fix_request", message: "Route not found." }, headers: {} };
      }

      res.writeHead(out.status, { "Content-Type": "application/json", ...out.headers });
      res.end(JSON.stringify(out.body));
    });

    return new Promise((resolve) => {
      server.listen(port, host, () => resolve({ server, address: server.address(), storage, db: storage.db, authorizer_id: instanceId }));
    });
  }

  return {
    storage,
    db: storage.db,
    authorizer_id: instanceId,
    operatorToken,
    init: () => storage.init(),
    close: () => storage.close(),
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
  const databaseUrl = getArg("--database-url", envVar("DATABASE_URL"));
  const authorizerId = getArg("--id", undefined);
  const operatorToken = getArg("--operator-token", envVar("OPERATOR_TOKEN"));
  const policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
  const auth = createAuthorizer({ policy, dbPath, databaseUrl, authorizerId, operatorToken });
  const { address } = await auth.startServer(port);
  console.log(`Purser v0.3 authorizer (${auth.authorizer_id}, storage=${auth.storage.kind}) listening on http://${address.address}:${address.port}`);
  console.log(`Operator token: ${auth.operatorToken}`);
}
