#!/usr/bin/env node
import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const GENESIS_HASH = "0".repeat(64);
const VALID_RAILS = new Set(["llm", "tool", "x402", "mpp", "card", "prepaid_topup", "allowance", "treasury"]);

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
  if (!payee || typeof payee !== "string") return false;
  const p = payee.toLowerCase();
  if (!/^0x[a-f0-9]{40}$/.test(p)) return false;
  for (const entry of allowlist) {
    const a = String(entry).toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(a)) continue;
    if (a === p) return false;
    if (p.slice(0, 6) === a.slice(0, 6) && p.slice(-4) === a.slice(-4)) {
      return true;
    }
  }
  return false;
}

function windowStartMs(nowMs, periodKind, windowType) {
  const d = new Date(nowMs);
  if (periodKind === "day") {
    if (windowType === "calendar") {
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    }
    return nowMs - 86400 * 1000;
  }
  if (periodKind === "month") {
    if (windowType === "calendar") {
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    }
    return nowMs - 30 * 86400 * 1000;
  }
  return 0;
}

export function createAuthorizer({ policy, dbPath = ":memory:" }) {
  if (!policy || !policy.version || !policy.unit_of_account || policy.scale === undefined || !policy.defaults) {
    throw new Error("Invalid policy: missing required fields");
  }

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
      granted_minor INTEGER NOT NULL,
      actual_minor INTEGER,
      overage_minor INTEGER DEFAULT 0,
      asset TEXT NOT NULL,
      scale INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      settlement_ref TEXT,
      delivery TEXT,
      response_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_holds_status_exp ON holds(status, expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_holds_session ON holds(root_session_id, status);
    CREATE INDEX IF NOT EXISTS idx_holds_agent ON holds(agent_id, created_at_ms);
    CREATE INDEX IF NOT EXISTS idx_holds_principal ON holds(principal_id, created_at_ms);

    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      root_session_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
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

    CREATE TABLE IF NOT EXISTS receipts (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id TEXT UNIQUE NOT NULL,
      session_id TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      hash TEXT NOT NULL,
      body_json TEXT NOT NULL
    );
  `);

  const stmtLastReceipt = db.prepare("SELECT seq, hash FROM receipts ORDER BY seq DESC LIMIT 1");
  const stmtInsertReceipt = db.prepare(
    "INSERT INTO receipts (receipt_id, session_id, prev_hash, hash, body_json) VALUES (?, ?, ?, ?, ?)"
  );

  function appendReceipt(fields) {
    const last = stmtLastReceipt.get();
    const seq = last ? last.seq + 1 : 1;
    const prev_hash = last ? last.hash : GENESIS_HASH;
    const receipt_id = `rcpt_${String(seq).padStart(6, "0")}`;
    const bodyWithoutHash = {
      receipt_id,
      seq,
      ts: new Date().toISOString(),
      policy_version: policy.version,
      mandate_id: policy.policy_id || "default",
      prev_hash,
      ...fields
    };
    const hash = sha256Hex(canonicalJson(bodyWithoutHash));
    const receipt = { ...bodyWithoutHash, hash };
    stmtInsertReceipt.run(receipt_id, receipt.session_id, prev_hash, hash, JSON.stringify(receipt));
    return receipt;
  }

  function expireStaleHolds(nowMs) {
    const stale = db
      .prepare("SELECT * FROM holds WHERE status IN ('held', 'pending') AND expires_at_ms <= ?")
      .all(nowMs);
    for (const h of stale) {
      db.prepare("UPDATE holds SET status = 'expired', updated_at_ms = ? WHERE hold_id = ?").run(nowMs, h.hold_id);
      appendReceipt({
        decision: "expired",
        hold_id: h.hold_id,
        idempotency_key: h.idempotency_key,
        action_hash: h.action_hash,
        session_id: h.session_id,
        agent_id: h.agent_id,
        principal_id: h.principal_id,
        rail: h.rail,
        payee: h.payee || undefined,
        amount_minor: h.granted_minor,
        asset: h.asset,
        scale: h.scale,
        mandate_check: "holds",
        delivery: "not_applicable"
      });
    }
    return stale.length;
  }

  function convertToUnit(amountMinor, asset, scale) {
    if (asset === policy.unit_of_account && (scale === undefined || scale === policy.scale)) {
      return { ok: true, minor: amountMinor };
    }
    const assetCfg = policy.assets?.[asset];
    if (!assetCfg) {
      return { ok: false, code: "unsupported_asset" };
    }
    const effectiveScale = scale ?? assetCfg.scale;
    const scaleDiff = policy.scale - effectiveScale;
    let num = BigInt(amountMinor) * BigInt(assetCfg.rate_to_unit_numerator);
    let den = BigInt(assetCfg.rate_to_unit_denominator);
    if (scaleDiff > 0) num *= 10n ** BigInt(scaleDiff);
    else if (scaleDiff < 0) den *= 10n ** BigInt(-scaleDiff);
    // Ceiling integer division so conversion never undercounts spend
    const converted = (num + den - 1n) / den;
    if (converted > BigInt(Number.MAX_SAFE_INTEGER)) {
      return { ok: false, code: "cost_unknown" };
    }
    return { ok: true, minor: Number(converted) };
  }

  function sumScope(whereSql, params) {
    const hRow = db
      .prepare(
        `SELECT
          COALESCE(SUM(CASE WHEN status = 'held' THEN granted_minor ELSE 0 END), 0) AS held,
          COALESCE(SUM(CASE WHEN status = 'committed' THEN actual_minor ELSE 0 END), 0) AS committed
        FROM holds WHERE ${whereSql}`
      )
      .get(...params);
    const rRow = db
      .prepare(`SELECT COALESCE(SUM(actual_minor), 0) AS reported FROM reports WHERE ${whereSql}`)
      .get(...params);
    return {
      held: Number(hRow.held),
      committed: Number(hRow.committed) + Number(rRow.reported)
    };
  }

  function computeScopes({ rootSessionId, agentId, principalId, rail, nowMs }) {
    const scopes = {};
    const defs = policy.defaults || {};
    const agentCfg = policy.agents?.[agentId] || {};
    const princCfg = policy.principals?.[principalId] || {};
    const orgCfg = policy.org || {};
    const railCfg = policy.rails?.[rail] || {};

    // Session scope
    const sessionLimit = [defs.per_session_minor, agentCfg.per_session_minor, princCfg.per_session_minor]
      .filter((v) => typeof v === "number")
      .reduce((a, b) => Math.min(a, b), Infinity);
    if (Number.isFinite(sessionLimit)) {
      const s = sumScope("root_session_id = ?", [rootSessionId]);
      scopes.session = {
        limit_minor: sessionLimit,
        held_minor: s.held,
        committed_minor: s.committed,
        remaining_minor: Math.max(0, sessionLimit - s.held - s.committed),
        refusal_code: "over_per_session",
        scope_label: "session"
      };
    }

    // Agent day scope
    const agentDayLimit = agentCfg.per_day_minor;
    if (typeof agentDayLimit === "number") {
      const wStart = windowStartMs(nowMs, "day", agentCfg.period_window || defs.period_window || "rolling");
      const s = sumScope("agent_id = ? AND created_at_ms >= ?", [agentId, wStart]);
      scopes.agent_day = {
        limit_minor: agentDayLimit,
        held_minor: s.held,
        committed_minor: s.committed,
        remaining_minor: Math.max(0, agentDayLimit - s.held - s.committed),
        refusal_code: "over_per_agent",
        scope_label: "agent"
      };
    }

    // Principal day scope
    const princDayLimit = [defs.per_day_minor, princCfg.per_day_minor]
      .filter((v) => typeof v === "number")
      .reduce((a, b) => Math.min(a, b), Infinity);
    if (Number.isFinite(princDayLimit)) {
      const wStart = windowStartMs(nowMs, "day", princCfg.period_window || defs.period_window || "rolling");
      const s = sumScope("principal_id = ? AND created_at_ms >= ?", [principalId, wStart]);
      scopes.principal_day = {
        limit_minor: princDayLimit,
        held_minor: s.held,
        committed_minor: s.committed,
        remaining_minor: Math.max(0, princDayLimit - s.held - s.committed),
        refusal_code: "over_per_day",
        scope_label: "day"
      };
    }

    // Principal month scope
    if (typeof princCfg.per_month_minor === "number") {
      const wStart = windowStartMs(nowMs, "month", princCfg.period_window || "calendar");
      const s = sumScope("principal_id = ? AND created_at_ms >= ?", [principalId, wStart]);
      scopes.principal_month = {
        limit_minor: princCfg.per_month_minor,
        held_minor: s.held,
        committed_minor: s.committed,
        remaining_minor: Math.max(0, princCfg.per_month_minor - s.held - s.committed),
        refusal_code: "over_per_month",
        scope_label: "month"
      };
    }

    // Org month scope
    if (typeof orgCfg.per_month_minor === "number") {
      const wStart = windowStartMs(nowMs, "month", orgCfg.period_window || "calendar");
      const s = sumScope("created_at_ms >= ?", [wStart]);
      scopes.org_month = {
        limit_minor: orgCfg.per_month_minor,
        held_minor: s.held,
        committed_minor: s.committed,
        remaining_minor: Math.max(0, orgCfg.per_month_minor - s.held - s.committed),
        refusal_code: "over_per_org",
        scope_label: "org"
      };
    }

    // Rail day scope
    if (rail && typeof railCfg.per_day_minor === "number") {
      const wStart = windowStartMs(nowMs, "day", railCfg.period_window || "rolling");
      const s = sumScope("rail = ? AND created_at_ms >= ?", [rail, wStart]);
      scopes.rail_day = {
        limit_minor: railCfg.per_day_minor,
        held_minor: s.held,
        committed_minor: s.committed,
        remaining_minor: Math.max(0, railCfg.per_day_minor - s.held - s.committed),
        refusal_code: "over_per_rail",
        scope_label: "rail"
      };
    }

    return scopes;
  }

  function remainingMap(scopes) {
    const out = {};
    for (const [k, v] of Object.entries(scopes)) out[k] = v.remaining_minor;
    return out;
  }

  function tightestRemaining(scopes) {
    let bestScope = "session";
    let bestVal = Infinity;
    for (const [k, v] of Object.entries(scopes)) {
      if (v.remaining_minor < bestVal) {
        bestVal = v.remaining_minor;
        bestScope = v.scope_label;
      }
    }
    return Number.isFinite(bestVal) ? { scope: bestScope, remaining: bestVal } : null;
  }

  function makeRefusal({ status, error, code, retry, scope, sessionId, limitMinor, remainingMinor, message, receiptFields }) {
    let receipt_id;
    if (receiptFields) {
      const r = appendReceipt({
        decision: "refused",
        code,
        mandate_check: "fails",
        delivery: "not_applicable",
        ...receiptFields
      });
      receipt_id = r.receipt_id;
    }
    const body = {
      error,
      code,
      retry,
      ...(scope ? { scope } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(limitMinor !== undefined ? { limit_minor: limitMinor } : {}),
      ...(remainingMinor !== undefined ? { remaining_minor: remainingMinor } : {}),
      asset: policy.unit_of_account,
      scale: policy.scale,
      ...(receipt_id ? { receipt_id } : {}),
      message
    };
    const headers = {
      "X-Agent-Decision": "refused",
      "X-Agent-Refusal-Code": code,
      "X-Agent-Retry": retry,
      ...(receipt_id ? { "X-Agent-Receipt": receipt_id } : {})
    };
    return { status, body, headers };
  }

  function authorize(reqBody, headerIdemKey) {
    const nowMs = Date.now();
    const idempotency_key = reqBody?.idempotency_key || headerIdemKey;

    if (!reqBody || typeof reqBody !== "object") {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "do_not_retry",
        retry: "fix_request",
        scope: "system",
        message: "Request body must be a JSON object."
      });
    }
    if (!reqBody.session_id || typeof reqBody.session_id !== "string") {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "session_required",
        retry: "fix_request",
        scope: "session",
        message: "session_id is required when session-scoped policy is active."
      });
    }
    if (!idempotency_key || typeof idempotency_key !== "string") {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "do_not_retry",
        retry: "fix_request",
        scope: "system",
        sessionId: reqBody.session_id,
        message: "idempotency_key (body or Idempotency-Key header) is required."
      });
    }
    if (!reqBody.agent_id || !reqBody.principal_id || !VALID_RAILS.has(reqBody.rail)) {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "do_not_retry",
        retry: "fix_request",
        scope: "system",
        sessionId: reqBody.session_id,
        message: "agent_id, principal_id, and a valid rail are required."
      });
    }
    if (
      typeof reqBody.estimated_max_minor !== "number" ||
      !Number.isInteger(reqBody.estimated_max_minor) ||
      reqBody.estimated_max_minor < 0
    ) {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "cost_unknown",
        retry: "fix_request",
        scope: "payment",
        sessionId: reqBody.session_id,
        message: "estimated_max_minor must be a non-negative integer; failing closed."
      });
    }
    if (!reqBody.asset || typeof reqBody.asset !== "string") {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "unsupported_asset",
        retry: "fix_request",
        scope: "payment",
        sessionId: reqBody.session_id,
        message: "asset is required."
      });
    }

    const actionPayload = {
      session_id: reqBody.session_id,
      parent_session_id: reqBody.parent_session_id || null,
      agent_id: reqBody.agent_id,
      principal_id: reqBody.principal_id,
      rail: reqBody.rail,
      payee: reqBody.payee || null,
      estimated_max_minor: reqBody.estimated_max_minor,
      asset: reqBody.asset,
      scale: reqBody.scale ?? policy.scale,
      action_kind: reqBody.action_kind || "spend"
    };
    const action_hash = sha256Hex(canonicalJson(actionPayload));

    db.exec("BEGIN IMMEDIATE");
    try {
      expireStaleHolds(nowMs);

      // Idempotency check
      const existing = db.prepare("SELECT * FROM holds WHERE idempotency_key = ?").get(idempotency_key);
      if (existing) {
        if (existing.action_hash !== action_hash) {
          db.exec("COMMIT");
          return makeRefusal({
            status: 409,
            error: "conflict",
            code: "idempotency_conflict",
            retry: "fix_request",
            scope: "payment",
            sessionId: reqBody.session_id,
            message: "idempotency_key was already used with different request parameters."
          });
        }
        db.exec("COMMIT");
        const body = JSON.parse(existing.response_json);
        return {
          status: 200,
          body,
          headers: {
            "X-Agent-Decision": "reserved",
            "X-Agent-Receipt": body.receipt_id
          }
        };
      }

      // Convert asset to unit of account
      const conv = convertToUnit(reqBody.estimated_max_minor, reqBody.asset, reqBody.scale);
      if (!conv.ok) {
        const res = makeRefusal({
          status: 403,
          error: "budget_refused",
          code: conv.code,
          retry: "do_not_retry",
          scope: "payment",
          sessionId: reqBody.session_id,
          message: `Asset ${reqBody.asset} is not supported by policy; failing closed.`,
          receiptFields: {
            idempotency_key,
            action_hash,
            session_id: reqBody.session_id,
            agent_id: reqBody.agent_id,
            principal_id: reqBody.principal_id,
            rail: reqBody.rail,
            payee: reqBody.payee,
            amount_minor: reqBody.estimated_max_minor,
            asset: reqBody.asset,
            scale: reqBody.scale ?? policy.scale
          }
        });
        db.exec("COMMIT");
        return res;
      }
      const amountUnit = conv.minor;

      // Resolve session and root session
      let rootSessionId = reqBody.session_id;
      if (reqBody.parent_session_id) {
        const parent = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(reqBody.parent_session_id);
        if (parent && parent.principal_id === reqBody.principal_id) {
          rootSessionId = parent.root_session_id;
        }
      }
      db.prepare(
        "INSERT OR IGNORE INTO sessions (session_id, root_session_id, principal_id, agent_id) VALUES (?, ?, ?, ?)"
      ).run(reqBody.session_id, rootSessionId, reqBody.principal_id, reqBody.agent_id);

      const sessRow = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(reqBody.session_id);
      const rootRow = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(rootSessionId);

      // Kill switch checks
      const ks = policy.kill_switch || {};
      const isKilled =
        ks.all ||
        sessRow?.killed ||
        rootRow?.killed ||
        (ks.paused_sessions || []).includes(reqBody.session_id) ||
        (ks.paused_sessions || []).includes(rootSessionId) ||
        (ks.paused_agents || []).includes(reqBody.agent_id) ||
        (ks.paused_principals || []).includes(reqBody.principal_id);

      if (isKilled) {
        const code = sessRow?.killed || rootRow?.killed || ks.all ? "kill_switch" : "owner_paused";
        const res = makeRefusal({
          status: 403,
          error: "budget_refused",
          code,
          retry: "do_not_retry",
          scope: "session",
          sessionId: reqBody.session_id,
          message: "Spending is paused or killed by the operator. Do not retry.",
          receiptFields: {
            idempotency_key,
            action_hash,
            session_id: reqBody.session_id,
            agent_id: reqBody.agent_id,
            principal_id: reqBody.principal_id,
            rail: reqBody.rail,
            payee: reqBody.payee,
            amount_minor: amountUnit,
            asset: policy.unit_of_account,
            scale: policy.scale
          }
        });
        db.exec("COMMIT");
        return res;
      }

      // Recipient checks
      let payeeCheck = "not_applicable";
      const recCfg = policy.recipients;
      if (recCfg && reqBody.payee) {
        const deny = recCfg.deny || [];
        const allow = recCfg.allow || [];
        if (deny.includes(reqBody.payee)) {
          const res = makeRefusal({
            status: 403,
            error: "budget_refused",
            code: "recipient_not_allowed",
            retry: "do_not_retry",
            scope: "recipient",
            sessionId: reqBody.session_id,
            message: `Recipient ${reqBody.payee} is denied by policy. Do not retry.`,
            receiptFields: {
              idempotency_key,
              action_hash,
              session_id: reqBody.session_id,
              agent_id: reqBody.agent_id,
              principal_id: reqBody.principal_id,
              rail: reqBody.rail,
              payee: reqBody.payee,
              payee_check: "denied",
              amount_minor: amountUnit,
              asset: policy.unit_of_account,
              scale: policy.scale
            }
          });
          db.exec("COMMIT");
          return res;
        }
        if (recCfg.lookalike_check !== false && isLookalikeAddress(reqBody.payee, allow)) {
          const res = makeRefusal({
            status: 403,
            error: "budget_refused",
            code: "recipient_lookalike",
            retry: "do_not_retry",
            scope: "recipient",
            sessionId: reqBody.session_id,
            message: `Recipient ${reqBody.payee} resembles an allowlisted address but does not match (possible address poisoning). Do not retry.`,
            receiptFields: {
              idempotency_key,
              action_hash,
              session_id: reqBody.session_id,
              agent_id: reqBody.agent_id,
              principal_id: reqBody.principal_id,
              rail: reqBody.rail,
              payee: reqBody.payee,
              payee_check: "lookalike",
              amount_minor: amountUnit,
              asset: policy.unit_of_account,
              scale: policy.scale
            }
          });
          db.exec("COMMIT");
          return res;
        }
        if (allow.includes(reqBody.payee)) {
          payeeCheck = "allowlisted";
        } else if (recCfg.mode === "allowlist") {
          const res = makeRefusal({
            status: 403,
            error: "budget_refused",
            code: "recipient_not_allowed",
            retry: "do_not_retry",
            scope: "recipient",
            sessionId: reqBody.session_id,
            message: `Recipient ${reqBody.payee} is not on the operator allowlist. Do not retry.`,
            receiptFields: {
              idempotency_key,
              action_hash,
              session_id: reqBody.session_id,
              agent_id: reqBody.agent_id,
              principal_id: reqBody.principal_id,
              rail: reqBody.rail,
              payee: reqBody.payee,
              payee_check: "unknown",
              amount_minor: amountUnit,
              asset: policy.unit_of_account,
              scale: policy.scale
            }
          });
          db.exec("COMMIT");
          return res;
        } else {
          payeeCheck = "unknown";
        }
      }

      // Per-payment limit: agent_cap_minor can ONLY lower operator cap
      const opPerPayment = [
        policy.defaults?.per_payment_minor,
        policy.agents?.[reqBody.agent_id]?.per_payment_minor,
        policy.principals?.[reqBody.principal_id]?.per_payment_minor,
        policy.rails?.[reqBody.rail]?.per_payment_minor
      ]
        .filter((v) => typeof v === "number")
        .reduce((a, b) => Math.min(a, b), Infinity);

      let effectivePerPayment = opPerPayment;
      if (typeof reqBody.agent_cap_minor === "number" && Number.isInteger(reqBody.agent_cap_minor) && reqBody.agent_cap_minor >= 0) {
        effectivePerPayment = Math.min(effectivePerPayment, reqBody.agent_cap_minor);
      }

      if (Number.isFinite(effectivePerPayment) && amountUnit > effectivePerPayment) {
        const res = makeRefusal({
          status: 403,
          error: "budget_refused",
          code: "over_per_payment",
          retry: "do_not_retry",
          scope: "payment",
          sessionId: reqBody.session_id,
          limitMinor: effectivePerPayment,
          remainingMinor: effectivePerPayment,
          message: `Requested amount ${amountUnit} exceeds per-payment limit ${effectivePerPayment}. Do not retry or split this payment.`,
          receiptFields: {
            idempotency_key,
            action_hash,
            session_id: reqBody.session_id,
            agent_id: reqBody.agent_id,
            principal_id: reqBody.principal_id,
            rail: reqBody.rail,
            payee: reqBody.payee,
            payee_check: payeeCheck,
            amount_minor: amountUnit,
            asset: policy.unit_of_account,
            scale: policy.scale
          }
        });
        db.exec("COMMIT");
        return res;
      }

      // Multi-scope atomic budget check
      const scopes = computeScopes({
        rootSessionId,
        agentId: reqBody.agent_id,
        principalId: reqBody.principal_id,
        rail: reqBody.rail,
        nowMs
      });

      for (const s of Object.values(scopes)) {
        if (s.committed_minor + s.held_minor + amountUnit > s.limit_minor) {
          const res = makeRefusal({
            status: 403,
            error: "budget_refused",
            code: s.refusal_code,
            retry: s.scope_label === "day" || s.scope_label === "month" ? "retry_after" : "do_not_retry",
            scope: s.scope_label,
            sessionId: reqBody.session_id,
            limitMinor: s.limit_minor,
            remainingMinor: s.remaining_minor,
            message: `Budget exceeded for scope ${s.scope_label} (remaining ${s.remaining_minor} of ${s.limit_minor}). Do not retry.`,
            receiptFields: {
              idempotency_key,
              action_hash,
              session_id: reqBody.session_id,
              agent_id: reqBody.agent_id,
              principal_id: reqBody.principal_id,
              rail: reqBody.rail,
              payee: reqBody.payee,
              payee_check: payeeCheck,
              amount_minor: amountUnit,
              asset: policy.unit_of_account,
              scale: policy.scale
            }
          });
          db.exec("COMMIT");
          return res;
        }
      }

      // Grant hold
      const resCfg = policy.reservations || {};
      const defaultTtl = resCfg.default_lease_seconds || 300;
      const maxTtl = resCfg.max_lease_seconds || 900;
      const ttl = Math.min(maxTtl, Math.max(1, Number.isInteger(reqBody.ttl_seconds) ? reqBody.ttl_seconds : defaultTtl));
      const expiresAtMs = nowMs + ttl * 1000;
      const hold_id = "hold_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);

      // Remaining after this hold
      const remainingAfter = {};
      for (const [k, s] of Object.entries(scopes)) {
        remainingAfter[k] = Math.max(0, s.remaining_minor - amountUnit);
      }

      const receipt = appendReceipt({
        decision: "held",
        hold_id,
        idempotency_key,
        action_hash,
        session_id: reqBody.session_id,
        parent_session_id: reqBody.parent_session_id,
        agent_id: reqBody.agent_id,
        principal_id: reqBody.principal_id,
        rail: reqBody.rail,
        payee: reqBody.payee,
        payee_check: payeeCheck,
        amount_minor: amountUnit,
        asset: policy.unit_of_account,
        scale: policy.scale,
        mandate_check: "holds",
        delivery: "not_applicable",
        remaining_after: remainingAfter
      });

      const responseBody = {
        hold_id,
        status: "held",
        idempotency_key,
        session_id: reqBody.session_id,
        granted_minor: amountUnit,
        asset: policy.unit_of_account,
        scale: policy.scale,
        expires_at: new Date(expiresAtMs).toISOString(),
        remaining: remainingAfter,
        receipt_id: receipt.receipt_id,
        action_hash
      };

      db.prepare(
        `INSERT INTO holds (
          hold_id, idempotency_key, action_hash, session_id, root_session_id,
          agent_id, principal_id, rail, payee, action_kind, granted_minor,
          asset, scale, status, created_at_ms, expires_at_ms, updated_at_ms, response_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'held', ?, ?, ?, ?)`
      ).run(
        hold_id,
        idempotency_key,
        action_hash,
        reqBody.session_id,
        rootSessionId,
        reqBody.agent_id,
        reqBody.principal_id,
        reqBody.rail,
        reqBody.payee || null,
        reqBody.action_kind || "spend",
        amountUnit,
        policy.unit_of_account,
        policy.scale,
        nowMs,
        expiresAtMs,
        nowMs,
        JSON.stringify(responseBody)
      );

      db.exec("COMMIT");

      const tight = tightestRemaining(
        Object.fromEntries(Object.entries(scopes).map(([k, s]) => [k, { ...s, remaining_minor: remainingAfter[k] }]))
      );
      return {
        status: 201,
        body: responseBody,
        headers: {
          "X-Agent-Decision": "reserved",
          "X-Agent-Receipt": receipt.receipt_id,
          ...(tight ? { "X-Agent-Budget-Remaining": String(tight.remaining), "X-Agent-Budget-Scope": tight.scope } : {})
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
        sessionId: reqBody.session_id,
        message: "Authorizer failed closed due to an internal ledger error."
      });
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
        return makeRefusal({
          status: 404,
          error: "invalid_request",
          code: "invalid_state_transition",
          retry: "fix_request",
          scope: "payment",
          message: `Hold ${holdId} not found.`
        });
      }
      if (hold.status === "committed") {
        db.exec("COMMIT");
        if (hold.actual_minor === reqBody.actual_minor) {
          return {
            status: 200,
            body: {
              hold_id: hold.hold_id,
              status: "committed",
              granted_minor: hold.granted_minor,
              actual_minor: hold.actual_minor,
              overage_minor: hold.overage_minor,
              asset: hold.asset,
              scale: hold.scale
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
      if (hold.status !== "held") {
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

      const overage = Math.max(0, reqBody.actual_minor - hold.granted_minor);
      if (overage > 0 && !(hold.rail === "llm" && policy.allow_metered_overage !== false)) {
        db.exec("COMMIT");
        return makeRefusal({
          status: 409,
          error: "conflict",
          code: "overage_not_allowed",
          retry: "do_not_retry",
          scope: "payment",
          sessionId: hold.session_id,
          limitMinor: hold.granted_minor,
          message: `Actual spend ${reqBody.actual_minor} exceeds granted hold ${hold.granted_minor} on non-metered rail '${hold.rail}'.`
        });
      }

      const delivery = reqBody.delivery || "delivered";
      db.prepare(
        "UPDATE holds SET status = 'committed', actual_minor = ?, overage_minor = ?, settlement_ref = ?, delivery = ?, updated_at_ms = ? WHERE hold_id = ?"
      ).run(reqBody.actual_minor, overage, reqBody.settlement_ref || null, delivery, nowMs, holdId);

      const scopes = computeScopes({
        rootSessionId: hold.root_session_id,
        agentId: hold.agent_id,
        principalId: hold.principal_id,
        rail: hold.rail,
        nowMs
      });
      const rem = remainingMap(scopes);

      const receipt = appendReceipt({
        decision: "committed",
        hold_id: hold.hold_id,
        idempotency_key: hold.idempotency_key,
        action_hash: hold.action_hash,
        session_id: hold.session_id,
        agent_id: hold.agent_id,
        principal_id: hold.principal_id,
        rail: hold.rail,
        payee: hold.payee || undefined,
        amount_minor: reqBody.actual_minor,
        ...(overage > 0 ? { overage_minor: overage } : {}),
        asset: hold.asset,
        scale: hold.scale,
        mandate_check: "holds",
        settlement_ref: reqBody.settlement_ref,
        delivery,
        remaining_after: rem
      });

      db.exec("COMMIT");
      const tight = tightestRemaining(scopes);
      return {
        status: 200,
        body: {
          hold_id: hold.hold_id,
          status: "committed",
          granted_minor: hold.granted_minor,
          actual_minor: reqBody.actual_minor,
          released_minor: Math.max(0, hold.granted_minor - reqBody.actual_minor),
          overage_minor: overage,
          asset: hold.asset,
          scale: hold.scale,
          remaining: rem,
          receipt_id: receipt.receipt_id
        },
        headers: {
          "X-Agent-Decision": "allowed",
          "X-Agent-Receipt": receipt.receipt_id,
          ...(tight ? { "X-Agent-Budget-Remaining": String(tight.remaining), "X-Agent-Budget-Scope": tight.scope } : {})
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
        message: "Ledger error during commit."
      });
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
        return makeRefusal({
          status: 404,
          error: "invalid_request",
          code: "invalid_state_transition",
          retry: "fix_request",
          scope: "payment",
          message: `Hold ${holdId} not found.`
        });
      }
      if (hold.status === "released") {
        db.exec("COMMIT");
        return { status: 200, body: { hold_id: hold.hold_id, status: "released", released_minor: hold.granted_minor }, headers: {} };
      }
      if (hold.status !== "held") {
        db.exec("COMMIT");
        return makeRefusal({
          status: 409,
          error: "conflict",
          code: "invalid_state_transition",
          retry: "do_not_retry",
          scope: "payment",
          sessionId: hold.session_id,
          message: `Cannot release hold in state '${hold.status}'.`
        });
      }

      db.prepare("UPDATE holds SET status = 'released', updated_at_ms = ? WHERE hold_id = ?").run(nowMs, holdId);
      const scopes = computeScopes({
        rootSessionId: hold.root_session_id,
        agentId: hold.agent_id,
        principalId: hold.principal_id,
        rail: hold.rail,
        nowMs
      });
      const rem = remainingMap(scopes);

      const receipt = appendReceipt({
        decision: "released",
        hold_id: hold.hold_id,
        idempotency_key: hold.idempotency_key,
        action_hash: hold.action_hash,
        session_id: hold.session_id,
        agent_id: hold.agent_id,
        principal_id: hold.principal_id,
        rail: hold.rail,
        payee: hold.payee || undefined,
        amount_minor: hold.granted_minor,
        asset: hold.asset,
        scale: hold.scale,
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
          released_minor: hold.granted_minor,
          reason: reqBody?.reason || null,
          remaining: rem,
          receipt_id: receipt.receipt_id
        },
        headers: { "X-Agent-Receipt": receipt.receipt_id }
      };
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
      return makeRefusal({
        status: 503,
        error: "service_unavailable",
        code: "ledger_unavailable",
        retry: "do_not_retry",
        scope: "system",
        message: "Ledger error during release."
      });
    }
  }

  function reportSpend(reqBody, headerIdemKey) {
    const nowMs = Date.now();
    const idempotency_key = reqBody?.idempotency_key || headerIdemKey;
    if (
      !reqBody ||
      !idempotency_key ||
      !reqBody.session_id ||
      !reqBody.agent_id ||
      !reqBody.principal_id ||
      !VALID_RAILS.has(reqBody.rail) ||
      !Number.isInteger(reqBody.actual_minor) ||
      reqBody.actual_minor < 0 ||
      !reqBody.asset
    ) {
      return makeRefusal({
        status: 400,
        error: "invalid_request",
        code: "do_not_retry",
        retry: "fix_request",
        scope: "system",
        message: "report requires idempotency_key, session_id, agent_id, principal_id, rail, actual_minor, asset."
      });
    }

    const payload_hash = sha256Hex(canonicalJson({
      session_id: reqBody.session_id,
      agent_id: reqBody.agent_id,
      principal_id: reqBody.principal_id,
      rail: reqBody.rail,
      actual_minor: reqBody.actual_minor,
      asset: reqBody.asset
    }));

    db.exec("BEGIN IMMEDIATE");
    try {
      expireStaleHolds(nowMs);
      // Deduplicate against holds table too so commit + /v1/report with same idempotency_key never double-counts (EC-09)
      const existingHold = db.prepare("SELECT * FROM holds WHERE idempotency_key = ?").get(idempotency_key);
      if (existingHold) {
        db.exec("COMMIT");
        return {
          status: 200,
          body: {
            report_id: existingHold.hold_id,
            status: "recorded",
            deduplicated: true,
            budget_exceeded: false,
            breached_scopes: [],
            remaining: remainingMap(computeScopes({
              rootSessionId: existingHold.root_session_id,
              agentId: existingHold.agent_id,
              principalId: existingHold.principal_id,
              rail: existingHold.rail,
              nowMs
            }))
          },
          headers: {}
        };
      }
      const existing = db.prepare("SELECT * FROM reports WHERE idempotency_key = ?").get(idempotency_key);
      if (existing) {
        db.exec("COMMIT");
        if (existing.payload_hash !== payload_hash) {
          return makeRefusal({
            status: 409,
            error: "conflict",
            code: "idempotency_conflict",
            retry: "fix_request",
            scope: "payment",
            sessionId: reqBody.session_id,
            message: "idempotency_key already used for a different report."
          });
        }
        return { status: 200, body: JSON.parse(existing.response_json), headers: {} };
      }

      const conv = convertToUnit(reqBody.actual_minor, reqBody.asset, reqBody.scale);
      if (!conv.ok) {
        db.exec("COMMIT");
        return makeRefusal({
          status: 403,
          error: "budget_refused",
          code: conv.code,
          retry: "do_not_retry",
          scope: "payment",
          sessionId: reqBody.session_id,
          message: `Unsupported asset ${reqBody.asset}.`
        });
      }

      db.prepare(
        "INSERT OR IGNORE INTO sessions (session_id, root_session_id, principal_id, agent_id) VALUES (?, ?, ?, ?)"
      ).run(reqBody.session_id, reqBody.session_id, reqBody.principal_id, reqBody.agent_id);
      const sessRow = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(reqBody.session_id);
      const rootSessionId = sessRow.root_session_id;

      const report_id = "rpt_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
      const responsePlaceholder = "{}";
      db.prepare(
        `INSERT INTO reports (
          report_id, idempotency_key, payload_hash, session_id, root_session_id,
          agent_id, principal_id, rail, payee, actual_minor, asset, scale,
          created_at_ms, settlement_ref, delivery, response_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        report_id,
        idempotency_key,
        payload_hash,
        reqBody.session_id,
        rootSessionId,
        reqBody.agent_id,
        reqBody.principal_id,
        reqBody.rail,
        reqBody.payee || null,
        conv.minor,
        policy.unit_of_account,
        policy.scale,
        nowMs,
        reqBody.settlement_ref || null,
        reqBody.delivery || "delivered",
        responsePlaceholder
      );

      const scopes = computeScopes({
        rootSessionId,
        agentId: reqBody.agent_id,
        principalId: reqBody.principal_id,
        rail: reqBody.rail,
        nowMs
      });
      const breached_scopes = Object.entries(scopes)
        .filter(([, s]) => s.committed_minor + s.held_minor > s.limit_minor)
        .map(([k]) => k);
      const rem = remainingMap(scopes);

      const receipt = appendReceipt({
        decision: "reported",
        idempotency_key,
        session_id: reqBody.session_id,
        agent_id: reqBody.agent_id,
        principal_id: reqBody.principal_id,
        rail: reqBody.rail,
        payee: reqBody.payee,
        amount_minor: conv.minor,
        asset: policy.unit_of_account,
        scale: policy.scale,
        mandate_check: breached_scopes.length > 0 ? "fails" : "holds",
        settlement_ref: reqBody.settlement_ref,
        delivery: reqBody.delivery || "delivered",
        remaining_after: rem
      });

      const body = {
        report_id,
        status: "recorded",
        budget_exceeded: breached_scopes.length > 0,
        breached_scopes,
        remaining: rem,
        receipt_id: receipt.receipt_id
      };
      db.prepare("UPDATE reports SET response_json = ? WHERE report_id = ?").run(JSON.stringify(body), report_id);
      db.exec("COMMIT");
      return { status: 201, body, headers: { "X-Agent-Receipt": receipt.receipt_id } };
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
      return makeRefusal({
        status: 503,
        error: "service_unavailable",
        code: "ledger_unavailable",
        retry: "do_not_retry",
        scope: "system",
        message: "Ledger error during report."
      });
    }
  }

  function killSession(sessionId, reqBody) {
    const nowMs = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      expireStaleHolds(nowMs);
      db.prepare(
        "INSERT OR IGNORE INTO sessions (session_id, root_session_id, principal_id, agent_id, killed, killed_at_ms, kill_reason) VALUES (?, ?, 'unknown', 'unknown', 1, ?, ?)"
      ).run(sessionId, sessionId, nowMs, reqBody?.reason || "operator_kill");
      db.prepare("UPDATE sessions SET killed = 1, killed_at_ms = ?, kill_reason = ? WHERE session_id = ? OR root_session_id = ?").run(
        nowMs,
        reqBody?.reason || "operator_kill",
        sessionId,
        sessionId
      );

      let voided_holds = 0;
      const toVoid = reqBody?.void_active_holds
        ? db.prepare("SELECT * FROM holds WHERE (session_id = ? OR root_session_id = ?) AND status IN ('pending', 'held')").all(sessionId, sessionId)
        : db.prepare("SELECT * FROM holds WHERE (session_id = ? OR root_session_id = ?) AND status = 'pending'").all(sessionId, sessionId);

      for (const h of toVoid) {
        db.prepare("UPDATE holds SET status = 'voided', updated_at_ms = ? WHERE hold_id = ?").run(nowMs, h.hold_id);
        voided_holds++;
        appendReceipt({
          decision: "voided",
          hold_id: h.hold_id,
          session_id: h.session_id,
          agent_id: h.agent_id,
          principal_id: h.principal_id,
          rail: h.rail,
          amount_minor: h.granted_minor,
          asset: h.asset,
          scale: h.scale,
          mandate_check: "holds",
          delivery: "not_applicable"
        });
      }

      const sess = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId);
      const receipt = appendReceipt({
        decision: "killed",
        session_id: sessionId,
        agent_id: sess?.agent_id || "unknown",
        principal_id: sess?.principal_id || "unknown",
        rail: "llm",
        amount_minor: 0,
        asset: policy.unit_of_account,
        scale: policy.scale,
        mandate_check: "holds",
        delivery: "not_applicable"
      });

      db.exec("COMMIT");
      return {
        status: 200,
        body: {
          session_id: sessionId,
          status: "killed",
          voided_holds,
          receipt_id: receipt.receipt_id
        },
        headers: { "X-Agent-Receipt": receipt.receipt_id }
      };
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
      return makeRefusal({
        status: 503,
        error: "service_unavailable",
        code: "ledger_unavailable",
        retry: "do_not_retry",
        scope: "system",
        message: "Ledger error during kill."
      });
    }
  }

  function getSessionBudget(sessionId, query) {
    const nowMs = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      expireStaleHolds(nowMs);
      const sess = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId);
      const rootSessionId = sess?.root_session_id || sessionId;
      const agentId = query.get("agent_id") || sess?.agent_id || "unknown";
      const principalId = query.get("principal_id") || sess?.principal_id || "unknown";
      const scopes = computeScopes({ rootSessionId, agentId, principalId, rail: query.get("rail") || undefined, nowMs });
      db.exec("COMMIT");
      return {
        status: 200,
        body: {
          session_id: sessionId,
          root_session_id: rootSessionId,
          killed: Boolean(sess?.killed || policy.kill_switch?.all),
          asset: policy.unit_of_account,
          scale: policy.scale,
          scopes: Object.fromEntries(
            Object.entries(scopes).map(([k, v]) => [
              k,
              {
                limit_minor: v.limit_minor,
                committed_minor: v.committed_minor,
                held_minor: v.held_minor,
                remaining_minor: v.remaining_minor
              }
            ])
          ),
          updated_at: new Date(nowMs).toISOString()
        },
        headers: {}
      };
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
      return makeRefusal({
        status: 503,
        error: "service_unavailable",
        code: "ledger_unavailable",
        retry: "do_not_retry",
        scope: "system",
        message: "Ledger error reading budget."
      });
    }
  }

  function getReceipts(sessionId) {
    const rows = sessionId
      ? db.prepare("SELECT body_json FROM receipts WHERE session_id = ? ORDER BY seq ASC").all(sessionId)
      : db.prepare("SELECT body_json FROM receipts ORDER BY seq ASC").all();
    return {
      status: 200,
      body: { receipts: rows.map((r) => JSON.parse(r.body_json)) },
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
          const out = makeRefusal({
            status: 400,
            error: "invalid_request",
            code: "do_not_retry",
            retry: "fix_request",
            scope: "system",
            message: "Malformed JSON body."
          });
          res.writeHead(out.status, { "Content-Type": "application/json", ...out.headers });
          return res.end(JSON.stringify(out.body));
        }
      }

      let out;
      if (req.method === "GET" && url.pathname === "/health") {
        out = { status: 200, body: { status: "ok", policy_version: policy.version }, headers: {} };
      } else if (req.method === "POST" && url.pathname === "/v1/authorize") {
        out = authorize(jsonBody, req.headers["idempotency-key"]);
      } else if (req.method === "POST" && /^\/v1\/holds\/[^/]+\/commit$/.test(url.pathname)) {
        const holdId = decodeURIComponent(url.pathname.split("/")[3]);
        out = commitHold(holdId, jsonBody);
      } else if (req.method === "POST" && /^\/v1\/holds\/[^/]+\/release$/.test(url.pathname)) {
        const holdId = decodeURIComponent(url.pathname.split("/")[3]);
        out = releaseHold(holdId, jsonBody);
      } else if (req.method === "POST" && url.pathname === "/v1/report") {
        out = reportSpend(jsonBody, req.headers["idempotency-key"]);
      } else if (req.method === "POST" && /^\/v1\/sessions\/[^/]+\/kill$/.test(url.pathname)) {
        const sessionId = decodeURIComponent(url.pathname.split("/")[3]);
        out = killSession(sessionId, jsonBody);
      } else if (req.method === "GET" && /^\/v1\/sessions\/[^/]+\/budget$/.test(url.pathname)) {
        const sessionId = decodeURIComponent(url.pathname.split("/")[3]);
        out = getSessionBudget(sessionId, url.searchParams);
      } else if (req.method === "GET" && url.pathname === "/v1/receipts") {
        out = getReceipts(url.searchParams.get("session_id"));
      } else {
        out = { status: 404, body: { error: "invalid_request", code: "do_not_retry", retry: "fix_request", message: "Route not found." }, headers: {} };
      }

      res.writeHead(out.status, { "Content-Type": "application/json", ...out.headers });
      res.end(JSON.stringify(out.body));
    });

    return new Promise((resolve) => {
      server.listen(port, host, () => resolve({ server, address: server.address(), db }));
    });
  }

  return { db, startServer, authorize, commitHold, releaseHold, reportSpend, killSession, getSessionBudget, getReceipts };
}

// CLI entrypoint
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const getArg = (flag, def) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1] : def;
  };
  const policyPath = getArg("--policy", "examples/policy.json");
  const port = Number(getArg("--port", "8787"));
  const dbPath = getArg("--db", ":memory:");
  const policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
  const auth = createAuthorizer({ policy, dbPath });
  const { address } = await auth.startServer(port);
  console.log(`AMF Core authorizer listening on http://${address.address}:${address.port} (policy=${policyPath}, db=${dbPath})`);
}
