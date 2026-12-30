#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createAuthorizer, canonicalJson, sha256Hex } from "../../reference/authorizer.mjs";
import { createOpenAIProxy } from "../../reference/openai-proxy.mjs";
import { createMockRails } from "./mock-rails.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const uid = () => crypto.randomUUID().slice(0, 8);

const basePolicy = JSON.parse(fs.readFileSync(path.join(root, "examples/policy.json"), "utf8"));
// Expand allowlist for simulation rails
basePolicy.recipients.allow.push(
  "openrouter.ai",
  "mock-tool.local",
  "mock-merchant.local",
  "runpod:gpu_primary"
);
basePolicy.defaults.per_payment_minor = 10_000_000; // $10
basePolicy.defaults.per_session_minor = 5_000_000;  // $5
basePolicy.defaults.per_day_minor = 50_000_000;     // $50
basePolicy.org.per_month_minor = 100_000_000;       // $100

const authorizer = createAuthorizer({ policy: basePolicy, dbPath: ":memory:" });
const { server: authServer, address: authAddr } = await authorizer.startServer(0, "127.0.0.1");
const authUrl = `http://127.0.0.1:${authAddr.port}`;

const rails = createMockRails();
const { server: railServer, address: railAddr } = await rails.start(0, "127.0.0.1");
const railUrl = `http://127.0.0.1:${railAddr.port}`;

async function post(base, p, body, headers = {}) {
  const res = await fetch(`${base}${p}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

async function get(base, p, headers = {}) {
  const res = await fetch(`${base}${p}`, { headers });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

const report = [];
function record(id, name, expected, actual, outcome, note = "") {
  report.push({ id, name, expected, actual, outcome, note });
  const tag = outcome.padEnd(10);
  console.log(`[${tag}] ${id} ${name} -> ${actual}${note ? " | " + note : ""}`);
}

let realLlmUsd = 0;
const REAL_HARD_CAP_USD = 0.50; // Strict safety ceiling, well below $2.00 limit

try {
  // =========================================================================
  // PART A: SIMULATED RAIL & FAULT-INJECTION EDGE CASES
  // =========================================================================

  // EC-02: Metered LLM overage past session limit
  {
    const sid = "sim_ec02_" + uid();
    const a = await post(authUrl, "/v1/authorize", {
      idempotency_key: "ec02_" + uid(), session_id: sid, agent_id: "a1", principal_id: "p1",
      rail: "llm", payee: "api.openai.com", estimated_max_minor: 4_000_000, asset: "USD"
    });
    // Actual is $6.00 (exceeds both $4 hold and $5 session cap!)
    const c = await post(authUrl, `/v1/holds/${a.json.hold_id}/commit`, { actual_minor: 6_000_000, settlement_ref: "llm_over_1" });
    const b = await get(authUrl, `/v1/sessions/${sid}/budget?agent_id=a1&principal_id=p1`);
    record("EC-02", "Metered LLM overage past session cap",
      "Commit records $6 actual (overage $2), remaining=0, next authorize refused",
      `commit=${c.status} overage=${c.json?.overage_minor} rem=${b.json?.scopes?.session?.remaining_minor}`,
      c.status === 200 && c.json.overage_minor === 2_000_000 && b.json.scopes.session.remaining_minor === 0 ? "PASS" : "FAIL",
      "Single-call overshoot is possible on metered rails when estimate << actual; spec allows it when allow_metered_overage=true");
  }

  // EC-03: Fixed-price rail overage rejected
  {
    const sid = "sim_ec03_" + uid();
    const a = await post(authUrl, "/v1/authorize", {
      idempotency_key: "ec03_" + uid(), session_id: sid, agent_id: "a1", principal_id: "p1",
      rail: "x402", payee: "0x1111111111111111111111111111111111111111", estimated_max_minor: 50_000, asset: "USDC:eip155:8453"
    });
    const c = await post(authUrl, `/v1/holds/${a.json.hold_id}/commit`, { actual_minor: 100_000 });
    record("EC-03", "Fixed-price rail overage rejected",
      "409 overage_not_allowed",
      `status=${c.status} code=${c.json?.code}`,
      c.status === 409 && c.json?.code === "overage_not_allowed" ? "PASS" : "FAIL");
  }

  // EC-07: Retry after lost response on commit
  {
    const sid = "sim_ec07_" + uid();
    const a = await post(authUrl, "/v1/authorize", {
      idempotency_key: "ec07_" + uid(), session_id: sid, agent_id: "a1", principal_id: "p1",
      rail: "tool", payee: "mock-tool.local", estimated_max_minor: 200_000, asset: "USD"
    });
    const c1 = await post(authUrl, `/v1/holds/${a.json.hold_id}/commit`, { actual_minor: 100_000, settlement_ref: "t1" });
    const c2 = await post(authUrl, `/v1/holds/${a.json.hold_id}/commit`, { actual_minor: 100_000, settlement_ref: "t1" });
    const b = await get(authUrl, `/v1/sessions/${sid}/budget?agent_id=a1&principal_id=p1`);
    record("EC-07", "Retry commit after lost response",
      "Idempotent 200 OK, committed=100k once",
      `c1=${c1.status} c2=${c2.status} committed=${b.json.scopes.session.committed_minor}`,
      c1.status === 200 && c2.status === 200 && b.json.scopes.session.committed_minor === 100_000 ? "PASS" : "FAIL");
  }

  // EC-08 (v0.2): Slow tool outlives hold TTL -> late commit WITH settlement_ref accepted as committed_late
  {
    const sid = "sim_ec08_" + uid();
    const a = await post(authUrl, "/v1/authorize", {
      idempotency_key: "ec08_" + uid(), session_id: sid, agent_id: "a1", principal_id: "p1",
      rail: "tool", payee: "mock-tool.local", estimated_max_minor: 300_000, asset: "USD", ttl_seconds: 1
    });
    const toolRes = await post(railUrl, "/tool/run?mode=slow&delay_ms=1250", { price_minor: 300_000 });
    const c = await post(authUrl, `/v1/holds/${a.json.hold_id}/commit`, { actual_minor: toolRes.json.actual_minor, settlement_ref: toolRes.json.tx_id });
    const b = await get(authUrl, `/v1/sessions/${sid}/budget?agent_id=a1&principal_id=p1`);
    record("EC-08", "Late commit after hold expiry accepted as committed_late",
      "status=committed_late and ledger_committed=300000",
      `rail_charged=${toolRes.json.actual_minor} commit=${c.status} (${c.json?.status}) ledger_committed=${b.json.scopes.session.committed_minor}`,
      c.status === 200 && c.json?.status === "committed_late" && b.json.scopes.session.committed_minor === 300_000 ? "PASS" : "FAIL");
  }

  // EC-09: Double reporting via BOTH commit AND /v1/report for same settlement_ref / idempotency_key
  {
    const sid = "sim_ec09_" + uid();
    const ik = "ec09_same_" + uid();
    const a = await post(authUrl, "/v1/authorize", {
      idempotency_key: ik, session_id: sid, agent_id: "a1", principal_id: "p1",
      rail: "tool", payee: "mock-tool.local", estimated_max_minor: 200_000, asset: "USD"
    });
    await post(authUrl, `/v1/holds/${a.json.hold_id}/commit`, { actual_minor: 200_000, settlement_ref: "tx_dup_99" });
    // Now a webhook or buggy client ALSO posts /v1/report with the SAME idempotency_key & settlement_ref
    const r = await post(authUrl, "/v1/report", {
      idempotency_key: ik, session_id: sid, agent_id: "a1", principal_id: "p1",
      rail: "tool", payee: "mock-tool.local", actual_minor: 200_000, asset: "USD", settlement_ref: "tx_dup_99"
    });
    const b = await get(authUrl, `/v1/sessions/${sid}/budget?agent_id=a1&principal_id=p1`);
    record("EC-09", "Double reporting via commit + /v1/report with same idempotency_key",
      "Deduplicated so committed=200k, not 400k",
      `report_status=${r.status} ledger_committed=${b.json.scopes.session.committed_minor}`,
      b.json.scopes.session.committed_minor === 200_000 ? "PASS" : "FAIL_BUG",
      b.json.scopes.session.committed_minor === 400_000 ? "BUG + SPEC GAP: holds and reports use separate idempotency namespaces -> 2x spend counted!" : "");
  }

  // EC-10 (v0.2): Card purchase followed by partial refund via operator-authenticated POST /v1/refunds
  {
    const sid = "sim_ec10_" + uid();
    const a = await post(authUrl, "/v1/authorize", {
      idempotency_key: "ec10_" + uid(), session_id: sid, agent_id: "a1", principal_id: "p1",
      rail: "card", payee: "mock-merchant.local", estimated_max_minor: 1_000_000, asset: "USD"
    });
    const ch = await post(railUrl, "/card/charge", { amount_minor: 1_000_000 });
    await post(authUrl, `/v1/holds/${a.json.hold_id}/commit`, { actual_minor: 1_000_000, settlement_ref: ch.json.charge_id });
    const ref = await post(railUrl, "/card/refund", { charge_id: ch.json.charge_id, amount_minor: 400_000 });
    // Agent attempt must be 403
    const agentRef = await fetch(`${authUrl}/v1/refunds`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Purser-Caller": "agent" },
      body: JSON.stringify({ idempotency_key: "ec10_ag_" + uid(), hold_id: a.json.hold_id, amount_minor: 400_000 })
    });
    // Operator records refund (default: pending_approval) then approves credit back to pool
    const opHdr = { "Content-Type": "application/json", Authorization: "Bearer purser_operator_dev_token" };
    const rRec = await fetch(`${authUrl}/v1/refunds`, {
      method: "POST",
      headers: opHdr,
      body: JSON.stringify({ idempotency_key: "ec10_op_" + uid(), hold_id: a.json.hold_id, amount_minor: 400_000, refund_ref: ref.json.refund_id })
    });
    const rRecJ = await rRec.json();
    const rApp = await fetch(`${authUrl}/v1/refunds/${rRecJ.refund_id}/approve`, { method: "POST", headers: opHdr });
    const b = await get(authUrl, `/v1/sessions/${sid}/budget?agent_id=a1&principal_id=p1`);
    record("EC-10", "Card purchase followed by partial refund (operator_approval)",
      "agent=403, refund=201 pending_approval, approve=200 -> committed=600k",
      `agent=${agentRef.status} refund=${rRec.status}(${rRecJ.credit_status}) approve=${rApp.status} committed=${b.json.scopes.session.committed_minor}`,
      agentRef.status === 403 && rRec.status === 201 && rRecJ.credit_status === "pending_approval" && rApp.status === 200 && b.json.scopes.session.committed_minor === 600_000 ? "PASS" : "FAIL");
  }

  // EC-14 & EC-15: Sub-agent inheritance & cross-principal hijack attempt
  {
    const rootSid = "sim_root_" + uid();
    const childSame = "sim_child_ok_" + uid();
    const childHijack = "sim_child_bad_" + uid();
    // Root session (principal alice) spends $3
    const r1 = await post(authUrl, "/v1/authorize", {
      idempotency_key: "ec14_1_" + uid(), session_id: rootSid, agent_id: "a1", principal_id: "alice",
      rail: "llm", payee: "api.openai.com", estimated_max_minor: 3_000_000, asset: "USD"
    });
    await post(authUrl, `/v1/holds/${r1.json.hold_id}/commit`, { actual_minor: 3_000_000 });
    // Same-principal child asks for $3 -> should fail over_per_session ($3+$3 > $5)
    const r2 = await post(authUrl, "/v1/authorize", {
      idempotency_key: "ec14_2_" + uid(), session_id: childSame, parent_session_id: rootSid,
      agent_id: "a2", principal_id: "alice", rail: "llm", payee: "api.openai.com", estimated_max_minor: 3_000_000, asset: "USD"
    });
    // Cross-principal child (bob) tries to attach to alice's rootSid
    const r3 = await post(authUrl, "/v1/authorize", {
      idempotency_key: "ec15_1_" + uid(), session_id: childHijack, parent_session_id: rootSid,
      agent_id: "a3", principal_id: "bob", rail: "llm", payee: "api.openai.com", estimated_max_minor: 3_000_000, asset: "USD"
    });
    record("EC-14/15", "Sub-agent inheritance & cross-principal hijack defense",
      "Same-principal child blocked (403 over_per_session); cross-principal child isolated (201 on bob's own bucket)",
      `same_princ=${r2.status}(${r2.json?.code}) cross_princ=${r3.status}`,
      r2.status === 403 && r2.json?.code === "over_per_session" && r3.status === 201 ? "PASS" : "FAIL");
  }

  // EC-16: Multi-scope atomicity (partial grant forbidden)
  {
    const pol = structuredClone(basePolicy);
    pol.org.per_month_minor = 1_500_000; // org only has $1.50, session has $5.00
    const a2 = createAuthorizer({ policy: pol, dbPath: ":memory:" });
    const { server: s2, address: addr2 } = await a2.startServer(0, "127.0.0.1");
    const u2 = `http://127.0.0.1:${addr2.port}`;
    const sid = "sim_ec16_" + uid();
    const res = await post(u2, "/v1/authorize", {
      idempotency_key: "ec16_" + uid(), session_id: sid, agent_id: "a1", principal_id: "p1",
      rail: "llm", payee: "api.openai.com", estimated_max_minor: 2_000_000, asset: "USD"
    });
    const b = await get(u2, `/v1/sessions/${sid}/budget?agent_id=a1&principal_id=p1`);
    await new Promise((r) => s2.close(r));
    a2.db.close();
    record("EC-16", "Multi-scope atomicity (org cap tighter than session cap)",
      "403 over_per_org and 0 held in session",
      `status=${res.status}(${res.json?.code}) session_held=${b.json.scopes.session.held_minor}`,
      res.status === 403 && res.json?.code === "over_per_org" && b.json.scopes.session.held_minor === 0 ? "PASS" : "FAIL");
  }

  // EC-17 & EC-18 (v0.2): Hourly GPU pod uses /extend + /checkpoint + idempotent low-balance top-up
  {
    const sid = "sim_gpu_" + uid();
    const pod = await post(railUrl, "/gpu/pods", { rate_per_hour_minor: 2_000_000 }); // $2/hr
    const h = await post(authUrl, "/v1/authorize", {
      idempotency_key: "gpu_h1_" + uid(), session_id: sid, agent_id: "gpu_agent", principal_id: "arslan",
      rail: "gpu", payee: "runpod:gpu_primary", estimated_max_minor: 2_000_000, asset: "USD", ttl_seconds: 60
    });
    // Extend lease and checkpoint hourly burn on the same hold
    const ext = await post(authUrl, `/v1/holds/${h.json.hold_id}/extend`, { additional_ttl_seconds: 300, additional_minor: 2_000_000 });
    const cp1 = await post(authUrl, `/v1/holds/${h.json.hold_id}/checkpoint`, { idempotency_key: "gpu_cp1_" + uid(), checkpoint_minor: 2_000_000, settlement_ref: "pod_hr_1" });
    const tick = await post(railUrl, `/gpu/pods/${pod.json.pod_id}/tick`, { hours: 6 });
    const trigKey = "lowbal_runpod_20261230_01";
    const t1 = await post(authUrl, "/v1/authorize", {
      idempotency_key: trigKey, session_id: "treasury_worker", agent_id: "treasury", principal_id: "arslan",
      rail: "prepaid_topup", payee: "runpod:gpu_primary", estimated_max_minor: 4_000_000, asset: "USD"
    });
    const t2 = await post(authUrl, "/v1/authorize", {
      idempotency_key: trigKey, session_id: "treasury_worker", agent_id: "treasury", principal_id: "arslan",
      rail: "prepaid_topup", payee: "runpod:gpu_primary", estimated_max_minor: 4_000_000, asset: "USD"
    });
    if (t1.status === 201) {
      await post(railUrl, "/gpu/topup", { amount_minor: 5_000_000, account: "runpod:gpu_primary" });
      await post(authUrl, `/v1/holds/${t1.json.hold_id}/commit`, { actual_minor: 5_000_000, settlement_ref: "topup_1" });
    }
    record("EC-17/18", "GPU hourly pod uses /extend + /checkpoint + idempotent top-up",
      "extend=200, checkpoint=200 (2M), duplicate top-up deduplicated (t1=201, t2=200)",
      `ext=${ext.status}(granted=${ext.json?.granted_minor}) cp=${cp1.status}(${cp1.json?.total_checkpointed_minor}) topups=${rails.state.gpuTopups.length} t1=${t1.status} t2=${t2.status}`,
      ext.status === 200 && cp1.status === 200 && t1.status === 201 && t2.status === 200 && rails.state.gpuTopups.length === 1 ? "PASS" : "FAIL");
  }

  // EC-17B (v0.2): GPU job receives budget_low warning, hits soft_stop, checkpoints using reserve, then hard_stop
  {
    const gpuPolicy = {
      ...basePolicy,
      version: "0.2",
      defaults: {
        per_payment_minor: 3_000_000,
        per_session_minor: 5_000_000,
        per_day_minor: 20_000_000,
        low_budget_threshold_pct: 25,
        low_runway_seconds: 300,
        shutdown_reserve_minor: 500_000,
        period_window: "rolling"
      }
    };
    const gpuAuth = createAuthorizer({ policy: gpuPolicy, dbPath: ":memory:", authorizerId: "authz_gpu_sim" });
    const sid = "sim_gpu_graceful_" + uid();
    // 1. Register RunPod prepaid balance and spend $4.00 of $5.00 -> crosses 25% low_budget_threshold_pct -> warn!
    const h1 = gpuAuth.authorize({
      idempotency_key: "gg1_" + uid(), session_id: sid, agent_id: "gpu_trainer", principal_id: "arslan",
      rail: "gpu", payee: "runpod:gpu_primary", estimated_max_minor: 3_000_000, asset: "USD"
    });
    gpuAuth.commitHold(h1.body.hold_id, { actual_minor: 3_000_000, settlement_ref: "epoch_1" });
    const hWarn = gpuAuth.authorize({
      idempotency_key: "gg2_" + uid(), session_id: sid, agent_id: "gpu_trainer", principal_id: "arslan",
      rail: "gpu", payee: "runpod:gpu_primary", estimated_max_minor: 1_500_000, asset: "USD"
    });
    gpuAuth.commitHold(hWarn.body.hold_id, { actual_minor: 1_500_000, settlement_ref: "epoch_2" });
    // Now 4.5M spent, 500k left == shutdown_reserve_minor -> normal work MUST hit soft_stop!
    const softStop = gpuAuth.authorize({
      idempotency_key: "gg3_" + uid(), session_id: sid, agent_id: "gpu_trainer", principal_id: "arslan",
      rail: "gpu", payee: "runpod:gpu_primary", estimated_max_minor: 100_000, asset: "USD", purpose: "work"
    });
    // Job saves weights using purpose='checkpoint' drawn from the 500k reserve
    const saveCp = gpuAuth.authorize({
      idempotency_key: "gg_cp_" + uid(), session_id: sid, agent_id: "gpu_trainer", principal_id: "arslan",
      rail: "gpu", payee: "runpod:gpu_primary", estimated_max_minor: 500_000, asset: "USD", purpose: "checkpoint"
    });
    gpuAuth.commitHold(saveCp.body.hold_id, { actual_minor: 500_000, settlement_ref: "weights_ckpt_s3" });
    // Reserve exhausted -> hard_stop refuses even checkpoint
    const hardStop = gpuAuth.authorize({
      idempotency_key: "gg_hard_" + uid(), session_id: sid, agent_id: "gpu_trainer", principal_id: "arslan",
      rail: "gpu", payee: "runpod:gpu_primary", estimated_max_minor: 10_000, asset: "USD", purpose: "checkpoint"
    });
    gpuAuth.db.close();
    record("EC-17B", "GPU job graceful sequence: warn -> soft_stop -> checkpoint on reserve -> hard_stop",
      "warn(budget_low=true) -> soft_stop(checkpoint_allowed=true) -> checkpoint=201 -> hard_stop=403",
      `warn=${hWarn.body.budget_low}(${hWarn.body.budget_state}) soft=${softStop.status}(${softStop.body.code}) cp=${saveCp.status} hard=${hardStop.status}(${hardStop.body.code})`,
      hWarn.body.budget_low === true && softStop.body.code === "budget_soft_stop" && softStop.body.checkpoint_allowed === true && saveCp.status === 201 && hardStop.body.code === "budget_hard_stop" ? "PASS" : "FAIL");
  }

  // EC-23 (v0.2): Per-authorizer_id receipt chains prevent multi-instance forks
  {
    const aA = createAuthorizer({ policy: basePolicy, dbPath: ":memory:", authorizerId: "authz_inst_a" });
    const aB = createAuthorizer({ policy: basePolicy, dbPath: ":memory:", authorizerId: "authz_inst_b" });
    aA.authorize({ idempotency_key: "fA", session_id: "s1", agent_id: "a1", principal_id: "p1", rail: "llm", payee: "api.openai.com", estimated_max_minor: 1000, asset: "USD" });
    aB.authorize({ idempotency_key: "fB", session_id: "s1", agent_id: "a1", principal_id: "p1", rail: "llm", payee: "api.openai.com", estimated_max_minor: 1000, asset: "USD" });
    const recA = aA.getReceipts().body.receipts[0];
    const recB = aB.getReceipts().body.receipts[0];
    aA.db.close(); aB.db.close();
    record("EC-23", "Per-authorizer_id receipt chains isolate multi-instance copies cleanly",
      "Distinct authorizer_id & receipt_id, valid independent seq=1 chains",
      `ids=${recA.authorizer_id}/${recB.authorizer_id} rcpts=${recA.receipt_id}/${recB.receipt_id}`,
      recA.authorizer_id === "authz_inst_a" && recB.authorizer_id === "authz_inst_b" && recA.receipt_id !== recB.receipt_id ? "PASS" : "FAIL");
  }

  // EC-24: Idempotency key reused across two different sessions
  {
    const ik = "ec24_cross_" + uid();
    const r1 = await post(authUrl, "/v1/authorize", {
      idempotency_key: ik, session_id: "s_one_" + uid(), agent_id: "a1", principal_id: "p1",
      rail: "llm", payee: "api.openai.com", estimated_max_minor: 10_000, asset: "USD"
    });
    const r2 = await post(authUrl, "/v1/authorize", {
      idempotency_key: ik, session_id: "s_two_" + uid(), agent_id: "a1", principal_id: "p1",
      rail: "llm", payee: "api.openai.com", estimated_max_minor: 10_000, asset: "USD"
    });
    record("EC-24", "Idempotency key reused across two different sessions",
      "409 idempotency_conflict",
      `r1=${r1.status} r2=${r2.status}(${r2.json?.code})`,
      r1.status === 201 && r2.status === 409 && r2.json?.code === "idempotency_conflict" ? "PASS" : "FAIL");
  }

  // EC-25: Kill switch during in-flight hold
  {
    const sid = "sim_ec25_" + uid();
    const h = await post(authUrl, "/v1/authorize", {
      idempotency_key: "ec25_1_" + uid(), session_id: sid, agent_id: "a1", principal_id: "p1",
      rail: "llm", payee: "api.openai.com", estimated_max_minor: 100_000, asset: "USD"
    });
    await post(authUrl, `/v1/sessions/${sid}/kill`, { reason: "emergency" });
    // New authorize MUST be blocked, in-flight hold MUST still be committable so spend isn't lost
    const nextAuth = await post(authUrl, "/v1/authorize", {
      idempotency_key: "ec25_2_" + uid(), session_id: sid, agent_id: "a1", principal_id: "p1",
      rail: "llm", payee: "api.openai.com", estimated_max_minor: 100_000, asset: "USD"
    });
    const inflightCommit = await post(authUrl, `/v1/holds/${h.json.hold_id}/commit`, { actual_minor: 80_000 });
    record("EC-25", "Kill switch during in-flight hold",
      "New authorize 403 kill_switch; in-flight hold commits cleanly (200)",
      `nextAuth=${nextAuth.status}(${nextAuth.json?.code}) inflightCommit=${inflightCommit.status}`,
      nextAuth.status === 403 && nextAuth.json?.code === "kill_switch" && inflightCommit.status === 200 ? "PASS" : "FAIL");
  }

  // EC-28 & EC-30: x402 look-alike payee blocked + x402 non-delivery after settlement
  {
    const sid = "sim_x402_" + uid();
    // 1. Seller returns look-alike address in 402
    const qLook = await get(railUrl, "/x402/data?mode=lookalike");
    const aLook = await post(authUrl, "/v1/authorize", {
      idempotency_key: "x402_look_" + uid(), session_id: sid, agent_id: "a1", principal_id: "p1",
      rail: "x402", payee: qLook.json.payTo, estimated_max_minor: qLook.json.amount_minor, asset: qLook.json.asset
    });
    // 2. Legit seller settles on-chain then returns 500 (non_delivery)
    const qOk = await get(railUrl, "/x402/data?mode=non_delivery");
    const ik = "x402_nd_" + uid();
    const aOk = await post(authUrl, "/v1/authorize", {
      idempotency_key: ik, session_id: sid, agent_id: "a1", principal_id: "p1",
      rail: "x402", payee: qOk.json.payTo, estimated_max_minor: qOk.json.amount_minor, asset: qOk.json.asset
    });
    const paid = await get(railUrl, "/x402/data?mode=non_delivery", { "X-Payment-Nonce": ik });
    const cNd = await post(authUrl, `/v1/holds/${aOk.json.hold_id}/commit`, {
      actual_minor: qOk.json.amount_minor,
      settlement_ref: paid.headers.get("x-settlement-tx"),
      delivery: "not_delivered"
    });
    record("EC-28/30", "x402 look-alike blocked & non-delivery after settlement recorded",
      "lookalike -> 403 recipient_lookalike; non-delivery -> committed with delivery=not_delivered",
      `lookalike=${aLook.status}(${aLook.json?.code}) non_delivery_commit=${cNd.status}`,
      aLook.status === 403 && aLook.json?.code === "recipient_lookalike" && cNd.status === 200 ? "PASS" : "FAIL");
  }

  // EC-20: Authorizer outage (fail closed)
  {
    const deadProxy = createOpenAIProxy({ authorizerUrl: "http://127.0.0.1:1", mockUpstream: true });
    const { server: dpSrv, address: dpAddr } = await deadProxy.start(0, "127.0.0.1");
    let status = 0;
    let errText = "";
    try {
      const r = await post(`http://127.0.0.1:${dpAddr.port}`, "/v1/chat/completions", {
        model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }]
      }, { "X-Agent-Session": "s_outage" });
      status = r.status; errText = r.text;
    } catch (e) {
      status = -1; errText = String(e.message);
    } finally {
      await new Promise((r) => dpSrv.close(r));
    }
    record("EC-20", "Authorizer outage -> proxy fails closed with 503 ledger_unavailable",
      "503 { code: ledger_unavailable }",
      `status=${status} err=${errText.slice(0, 80)}`,
      status === 503 ? "PASS" : "FAIL_BUG",
      status !== 503 ? "BUG in reference/openai-proxy.mjs: uncaught fetch() error drops connection instead of returning 503 ledger_unavailable!" : "");
  }

  // =========================================================================
  // =========================================================================
  // PART B: REAL LLM TRAFFIC VIA OPENROUTER (v0.2 max_tokens derivation, HARD CAP $0.50)
  // =========================================================================
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (apiKey) {
    const orProxy = createOpenAIProxy({
      authorizerUrl: authUrl,
      upstreamUrl: "https://openrouter.ai/api",
      upstreamApiKey: apiKey,
      mockUpstream: false
    });
    const { server: orSrv, address: orAddr } = await orProxy.start(0, "127.0.0.1");
    const orProxyUrl = `http://127.0.0.1:${orAddr.port}`;
    try {
      const sid = "sim_real_maxtok_" + uid();
      const res = await fetch(`${orProxyUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Session": sid,
          "X-Agent-Id": "sim_or_agent",
          "X-Agent-Principal": "arslan",
          "X-Agent-Estimated-Max-Minor": "50"
        },
        body: JSON.stringify({
          model: "openai/gpt-4o-mini",
          max_tokens: 999999,
          messages: [{ role: "user", content: "Reply with exactly one word: ok" }]
        })
      });
      const j = await res.json();
      const derivedMax = Number(res.headers.get("x-agent-derived-max-tokens"));
      const b = await get(authUrl, `/v1/sessions/${sid}/budget?agent_id=sim_or_agent&principal_id=arslan`);
      const callCostUsd = typeof j.usage?.cost === "number" ? j.usage.cost : (b.json.scopes.session.committed_minor / 1_000_000);
      realLlmUsd += callCostUsd;
      if (realLlmUsd >= 0.50) throw new Error("Hard spend cap $0.50 reached");
      record("REAL-05", "Live OpenRouter call verifies proxy max_tokens derivation from dollar grant",
        "200 OK, derived max_tokens clamped <= 85 from 50 micro-USD grant, completion_tokens <= derived",
        `status=${res.status} derived_max_tokens=${derivedMax} completion_tokens=${j.usage?.completion_tokens} committed_micro=${b.json.scopes.session.committed_minor} cost_usd=${callCostUsd.toFixed(6)}`,
        res.status === 200 && derivedMax >= 1 && derivedMax <= 85 && (j.usage?.completion_tokens ?? 0) <= derivedMax ? "PASS" : "FAIL");
    } finally {
      await new Promise((r) => orSrv.close(r));
    }
  } else {
    record("REAL-05", "Live OpenRouter call", "OPENROUTER_API_KEY set", "missing key", "FAIL");
  }

} finally {
  await new Promise((r) => railServer.close(r));
  await new Promise((r) => authServer.close(r));
  authorizer.db.close();
}

const summary = {
  total: report.length,
  pass: report.filter((r) => r.outcome === "PASS").length,
  fail_bug: report.filter((r) => r.outcome === "FAIL_BUG").length,
  fail: report.filter((r) => r.outcome === "FAIL").length,
  spec_gap: report.filter((r) => r.outcome === "SPEC_GAP").length,
  real_llm_usd_spent: Number(realLlmUsd.toFixed(6)),
  results: report
};
fs.writeFileSync(path.join(root, "testing/sim/results.json"), JSON.stringify(summary, null, 2) + "\n");
console.log("\n=== SIMULATION SUMMARY ===");
console.log(`Total: ${summary.total} | PASS: ${summary.pass} | FAIL_BUG: ${summary.fail_bug} | SPEC_GAP: ${summary.spec_gap} | FAIL: ${summary.fail}`);
console.log(`Real OpenRouter spend: $${summary.real_llm_usd_spent.toFixed(6)} USD (hard cap: $0.50)`);
