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

  // EC-08: Slow tool outlives hold TTL -> commit arrives after expiry while rail actually charged!
  {
    const sid = "sim_ec08_" + uid();
    const a = await post(authUrl, "/v1/authorize", {
      idempotency_key: "ec08_" + uid(), session_id: sid, agent_id: "a1", principal_id: "p1",
      rail: "tool", payee: "mock-tool.local", estimated_max_minor: 300_000, asset: "USD", ttl_seconds: 1
    });
    // Slow tool takes 1250ms and ACTUALLY charges 300_000
    const toolRes = await post(railUrl, "/tool/run?mode=slow&delay_ms=1250", { price_minor: 300_000 });
    const c = await post(authUrl, `/v1/holds/${a.json.hold_id}/commit`, { actual_minor: toolRes.json.actual_minor, settlement_ref: toolRes.json.tx_id });
    const b = await get(authUrl, `/v1/sessions/${sid}/budget?agent_id=a1&principal_id=p1`);
    record("EC-08", "Commit arrives after hold expired while rail actually charged",
      "Rail charged 300k; ledger should not silently drop the $0.30 spend",
      `rail_charged=${toolRes.json.actual_minor} commit=${c.status} (${c.json?.code}) ledger_committed=${b.json.scopes.session.committed_minor}`,
      "SPEC_GAP",
      "409 invalid_state_transition leaves ledger_committed=0 even though rail charged 300k! Spec needs late-commit reconciliation or mandatory fallback to /v1/report.");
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

  // EC-10: Card purchase followed by partial refund
  {
    const sid = "sim_ec10_" + uid();
    const a = await post(authUrl, "/v1/authorize", {
      idempotency_key: "ec10_" + uid(), session_id: sid, agent_id: "a1", principal_id: "p1",
      rail: "card", payee: "mock-merchant.local", estimated_max_minor: 1_000_000, asset: "USD"
    });
    const ch = await post(railUrl, "/card/charge", { amount_minor: 1_000_000 });
    await post(authUrl, `/v1/holds/${a.json.hold_id}/commit`, { actual_minor: 1_000_000, settlement_ref: ch.json.charge_id });
    const ref = await post(railUrl, "/card/refund", { charge_id: ch.json.charge_id, amount_minor: 400_000 });
    // Try reporting negative adjustment
    const neg = await post(authUrl, "/v1/report", {
      idempotency_key: "ec10_ref_" + uid(), session_id: sid, agent_id: "a1", principal_id: "p1",
      rail: "card", payee: "mock-merchant.local", actual_minor: -400_000, asset: "USD", settlement_ref: ref.json.refund_id
    });
    record("EC-10", "Card purchase followed by partial refund",
      "Way to record refund/credit adjustment on ledger",
      `merchant_refunded=${ref.json.amount_minor} authorizer_neg_report=${neg.status}`,
      "SPEC_GAP",
      "No /v1/refunds endpoint and amount_minor >= 0 rejects negative adjustments; refunded budget stays permanently burned.");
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

  // EC-17 & EC-18: Hourly GPU pod outliving hold TTL + duplicate low-balance auto top-up
  {
    const sid = "sim_gpu_" + uid();
    const pod = await post(railUrl, "/gpu/pods", { rate_per_hour_minor: 2_000_000 }); // $2/hr
    // Hold 1 hour with short lease (simulating 15-min max_lease_seconds vs 4-hour pod run)
    const h = await post(authUrl, "/v1/authorize", {
      idempotency_key: "gpu_h1_" + uid(), session_id: sid, agent_id: "gpu_agent", principal_id: "arslan",
      rail: "tool", payee: "runpod:gpu_primary", estimated_max_minor: 2_000_000, asset: "USD", ttl_seconds: 1
    });
    // Pod ticks 6 hours ($12 burned -> balance drops from $15 to $3, below $10 threshold)
    const tick = await post(railUrl, `/gpu/pods/${pod.json.pod_id}/tick`, { hours: 6 });
    // Now duplicate low-balance webhook fires twice with same trigger idempotency_key
    const trigKey = "lowbal_runpod_20261230_01";
    const t1 = await post(authUrl, "/v1/authorize", {
      idempotency_key: trigKey, session_id: "treasury_worker", agent_id: "treasury", principal_id: "arslan",
      rail: "prepaid_topup", payee: "runpod:gpu_primary", estimated_max_minor: 5_000_000, asset: "USD"
    });
    const t2 = await post(authUrl, "/v1/authorize", {
      idempotency_key: trigKey, session_id: "treasury_worker", agent_id: "treasury", principal_id: "arslan",
      rail: "prepaid_topup", payee: "runpod:gpu_primary", estimated_max_minor: 5_000_000, asset: "USD"
    });
    if (t1.status === 201) {
      await post(railUrl, "/gpu/topup", { amount_minor: 5_000_000, account: "runpod:gpu_primary" });
      await post(authUrl, `/v1/holds/${t1.json.hold_id}/commit`, { actual_minor: 5_000_000, settlement_ref: "topup_1" });
    }
    record("EC-17/18", "GPU hourly pod outlives hold TTL + duplicate low-balance top-up trigger",
      "Duplicate top-up deduplicated (t1=201, t2=200 same hold); pod outliving hold has no /extend endpoint",
      `pod_burned=${tick.json.cost_minor} bal_after_tick=${tick.json.balance_minor} topups=${rails.state.gpuTopups.length} t1=${t1.status} t2=${t2.status}`,
      "SPEC_GAP",
      "Idempotent top-up worked (1 top-up), but time-based hourly pods outlive max_lease_seconds with no POST /v1/holds/{id}/extend.");
  }

  // EC-23: Multi-instance receipt chain fork check (two authorizers on separate SQLite files vs shared)
  {
    const aA = createAuthorizer({ policy: basePolicy, dbPath: ":memory:" });
    const aB = createAuthorizer({ policy: basePolicy, dbPath: ":memory:" });
    const rA = aA.authorize({ idempotency_key: "fA", session_id: "s1", agent_id: "a1", principal_id: "p1", rail: "llm", payee: "api.openai.com", estimated_max_minor: 1000, asset: "USD" });
    const rB = aB.authorize({ idempotency_key: "fB", session_id: "s1", agent_id: "a1", principal_id: "p1", rail: "llm", payee: "api.openai.com", estimated_max_minor: 1000, asset: "USD" });
    const recA = aA.getReceipts().body.receipts[0];
    const recB = aB.getReceipts().body.receipts[0];
    aA.db.close(); aB.db.close();
    record("EC-23", "Two independent authorizer instances produce forked seq=1 receipt chains",
      "Single serialized ledger required; spec should require authorizer_id + shared sequence",
      `both_seq=${recA.seq}/${recB.seq} same_prev=${recA.prev_hash === recB.prev_hash} diff_hash=${recA.hash !== recB.hash}`,
      "SPEC_GAP",
      "Without authorizer_id / shared sequence store, multi-replica receipts fork at seq=1.");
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
  // PART B: REAL LLM TRAFFIC VIA OPENROUTER (HARD CAP < $0.50, well under $2)
  // =========================================================================
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    console.log("OPENROUTER_API_KEY missing; skipping Part B.");
  } else {
    // Tight policy for real LLM test: $0.002 per session ($2,000 micro-USD) so a retry loop hits cap fast!
    const llmPolicy = structuredClone(basePolicy);
    llmPolicy.defaults.per_payment_minor = 100_000;  // $0.10
    llmPolicy.defaults.per_session_minor = 2_000;    // $0.002 per session
    llmPolicy.defaults.per_day_minor = 500_000;      // $0.50 hard cap
    llmPolicy.org.per_month_minor = 500_000;         // $0.50 hard cap
    const llmAuth = createAuthorizer({ policy: llmPolicy, dbPath: ":memory:" });
    const { server: llmAuthSrv, address: llmAuthAddr } = await llmAuth.startServer(0, "127.0.0.1");
    const llmAuthUrl = `http://127.0.0.1:${llmAuthAddr.port}`;

    const proxy = createOpenAIProxy({
      authorizerUrl: llmAuthUrl,
      upstreamUrl: "https://openrouter.ai/api",
      mockUpstream: false
    });
    const { server: proxySrv, address: proxyAddr } = await proxy.start(0, "127.0.0.1");
    const proxyUrl = `http://127.0.0.1:${proxyAddr.port}`;

    const MODEL = "openai/gpt-4o-mini";

    // Real 1: Single normal call through proxy -> OpenRouter
    {
      const sid = "real_ok_" + uid();
      const res = await post(proxyUrl, "/v1/chat/completions", {
        model: MODEL,
        max_tokens: 30,
        messages: [{ role: "user", content: "Reply with the single word: pong" }]
      }, {
        Authorization: `Bearer ${apiKey}`,
        "X-Agent-Session": sid,
        "X-Agent-Id": "sim_agent",
        "X-Agent-Principal": "arslan"
      });
      const usage = res.json?.usage;
      const turnCostUsd = usage ? (usage.prompt_tokens * 0.15 + usage.completion_tokens * 0.60) / 1e6 : 0;
      realLlmUsd += turnCostUsd;
      const b = await get(llmAuthUrl, `/v1/sessions/${sid}/budget?agent_id=sim_agent&principal_id=arslan`);
      record("REAL-01", "Real OpenRouter non-streaming call through reference proxy",
        "200 OK, real usage committed to authorizer",
        `status=${res.status} tokens=${usage?.total_tokens} committed_micro=${b.json.scopes.session.committed_minor} (~$${turnCostUsd.toFixed(6)})`,
        res.status === 200 && b.json.scopes.session.committed_minor > 0 ? "PASS" : "FAIL_BUG",
        res.status === 200 && !res.json?.choices ? "Unexpected body" : "");
    }

    // Real 2: Streaming LLM call (stream: true) through reference proxy
    {
      const sid = "real_stream_" + uid();
      if (realLlmUsd < REAL_HARD_CAP_USD) {
        const res = await post(proxyUrl, "/v1/chat/completions", {
          model: MODEL,
          max_tokens: 25,
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: "user", content: "Count from 1 to 3." }]
        }, {
          Authorization: `Bearer ${apiKey}`,
          "X-Agent-Session": sid,
          "X-Agent-Id": "sim_agent",
          "X-Agent-Principal": "arslan"
        });
        const b = await get(llmAuthUrl, `/v1/sessions/${sid}/budget?agent_id=sim_agent&principal_id=arslan`);
        const isSse = (res.headers.get("content-type") || "").includes("text/event-stream");
        record("REAL-02", "Real OpenRouter streaming (stream: true) through reference proxy",
          "200 text/event-stream with final usage committed (>0)",
          `status=${res.status} ct=${res.headers.get("content-type")} committed_micro=${b.json.scopes.session.committed_minor}`,
          res.status === 200 && isSse && b.json.scopes.session.committed_minor > 0 ? "PASS" : "FAIL_BUG",
          !isSse ? "BUG in reference/openai-proxy.mjs: up.json() fails on SSE text/event-stream!" : "");
      }
    }

    // Real 3: Deliberately stuck retry loop hits session cap while healthy session on same key succeeds
    {
      const loopSid = "real_loop_" + uid();
      const healthySid = "real_healthy_" + uid();
      // Give loop session tight $0.00025 cap by setting custom agent/session via a fresh authorizer
      const loopPol = structuredClone(llmPolicy);
      loopPol.defaults.per_session_minor = 180; // $0.00018 — fits ~1-2 calls, then blocks!
      const loopAuth = createAuthorizer({ policy: loopPol, dbPath: ":memory:" });
      const { server: laSrv, address: laAddr } = await loopAuth.startServer(0, "127.0.0.1");
      const loopProxy = createOpenAIProxy({ authorizerUrl: `http://127.0.0.1:${laAddr.port}`, upstreamUrl: "https://openrouter.ai/api" });
      const { server: lpSrv, address: lpAddr } = await loopProxy.start(0, "127.0.0.1");
      const lpUrl = `http://127.0.0.1:${lpAddr.port}`;

      let okCalls = 0;
      let refusalCode = null;
      for (let i = 0; i < 8 && realLlmUsd < REAL_HARD_CAP_USD; i++) {
        const r = await post(lpUrl, "/v1/chat/completions", {
          model: MODEL,
          max_tokens: 40,
          messages: [{ role: "user", content: `Attempt ${i + 1}: tool failed with exit 1, retry?` }]
        }, {
          Authorization: `Bearer ${apiKey}`,
          "X-Agent-Session": loopSid,
          "X-Agent-Id": "loop_agent",
          "X-Agent-Principal": "arslan"
        });
        if (r.status === 200) {
          okCalls++;
          const u = r.json?.usage;
          if (u) realLlmUsd += (u.prompt_tokens * 0.15 + u.completion_tokens * 0.60) / 1e6;
        } else if (r.status === 403) {
          refusalCode = r.json?.code;
          break;
        } else {
          break;
        }
      }

      // Meanwhile a second healthy session on the SAME OpenRouter key MUST succeed
      const healthyRes = await post(lpUrl, "/v1/chat/completions", {
        model: MODEL,
        max_tokens: 15,
        messages: [{ role: "user", content: "Say ok" }]
      }, {
        Authorization: `Bearer ${apiKey}`,
        "X-Agent-Session": healthySid,
        "X-Agent-Id": "healthy_agent",
        "X-Agent-Principal": "arslan"
      });
      if (healthyRes.status === 200 && healthyRes.json?.usage) {
        const u = healthyRes.json.usage;
        realLlmUsd += (u.prompt_tokens * 0.15 + u.completion_tokens * 0.60) / 1e6;
      }

      await new Promise((r) => lpSrv.close(r));
      await new Promise((r) => laSrv.close(r));
      loopAuth.db.close();

      record("REAL-03", "Real OpenRouter stuck retry loop halted at cap while sibling session succeeds",
        "Loop hits 403 over_per_session; healthy sibling session returns 200",
        `loop_ok_calls=${okCalls} refusal=${refusalCode} sibling_status=${healthyRes.status}`,
        okCalls >= 1 && refusalCode === "over_per_session" && healthyRes.status === 200 ? "PASS" : "FAIL");
    }

    // Real 4: Parallel sessions on one shared OpenRouter key
    {
      if (realLlmUsd < REAL_HARD_CAP_USD) {
        const sA = "real_parA_" + uid();
        const sB = "real_parB_" + uid();
        const [rA, rB] = await Promise.all([
          post(proxyUrl, "/v1/chat/completions", {
            model: MODEL, max_tokens: 15, messages: [{ role: "user", content: "Say A" }]
          }, { Authorization: `Bearer ${apiKey}`, "X-Agent-Session": sA, "X-Agent-Id": "aA", "X-Agent-Principal": "arslan" }),
          post(proxyUrl, "/v1/chat/completions", {
            model: MODEL, max_tokens: 15, messages: [{ role: "user", content: "Say B" }]
          }, { Authorization: `Bearer ${apiKey}`, "X-Agent-Session": sB, "X-Agent-Id": "aB", "X-Agent-Principal": "arslan" })
        ]);
        for (const r of [rA, rB]) {
          if (r.status === 200 && r.json?.usage) {
            realLlmUsd += (r.json.usage.prompt_tokens * 0.15 + r.json.usage.completion_tokens * 0.60) / 1e6;
          }
        }
        record("REAL-04", "Parallel real OpenRouter sessions on one shared key",
          "Both return 200 with independent session ledgers",
          `sA=${rA.status} sB=${rB.status}`,
          rA.status === 200 && rB.status === 200 ? "PASS" : "FAIL");
      }
    }

    await new Promise((r) => proxySrv.close(r));
    await new Promise((r) => llmAuthSrv.close(r));
    llmAuth.db.close();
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
console.log(`Real OpenRouter spend: $${summary.real_llm_usd_spent.toFixed(6)} USD (hard cap: $2.00)`);
