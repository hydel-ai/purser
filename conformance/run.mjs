#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { createAuthorizer, canonicalJson, sha256Hex } from "../reference/authorizer.mjs";
import { createOpenAIProxy } from "../reference/openai-proxy.mjs";

const root = path.resolve(import.meta.dirname, "..");
const ajv = new Ajv2020({ strict: true, allErrors: true });
addFormats(ajv);

const validateAuthRes = ajv.compile(JSON.parse(fs.readFileSync(path.join(root, "schemas/authorize-response.schema.json"), "utf8")));
const validateError = ajv.compile(JSON.parse(fs.readFileSync(path.join(root, "schemas/error.schema.json"), "utf8")));
const validateReceipt = ajv.compile(JSON.parse(fs.readFileSync(path.join(root, "schemas/receipt.schema.json"), "utf8")));

const args = process.argv.slice(2);
const spawnMode = args.includes("--spawn") || args.length === 0;
let baseUrl = args.find((a) => /^https?:\/\//.test(a));

let cleanup = async () => {};
let proxyUrl = null;
let operatorBearer = process.env.PURSER_OPERATOR_TOKEN || process.env.AMF_OPERATOR_TOKEN || "";

if (spawnMode && !baseUrl) {
  const policy = JSON.parse(fs.readFileSync(path.join(root, "examples/policy.json"), "utf8"));
  const authorizer = createAuthorizer({ policy, dbPath: ":memory:" });
  operatorBearer = authorizer.operatorToken;
  const { server, address } = await authorizer.startServer(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${address.port}`;

  const proxy = createOpenAIProxy({ authorizerUrl: baseUrl, mockUpstream: true });
  const { server: proxyServer, address: proxyAddr } = await proxy.start(0, "127.0.0.1");
  proxyUrl = `http://127.0.0.1:${proxyAddr.port}`;

  cleanup = async () => {
    await new Promise((r) => proxyServer.close(r));
    await new Promise((r) => server.close(r));
    authorizer.db.close();
  };
}

if (!operatorBearer) {
  console.error("Set PURSER_OPERATOR_TOKEN when pointing conformance at an external authorizer.");
  process.exit(1);
}

async function post(p, body, headers = {}) {
  const res = await fetch(`${baseUrl}${p}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body)
  });
  const json = await res.json();
  return { status: res.status, headers: res.headers, json };
}

async function get(p, headers = {}) {
  const res = await fetch(`${baseUrl}${p}`, { headers });
  const json = await res.json();
  return { status: res.status, headers: res.headers, json };
}

const uid = () => crypto.randomUUID().slice(0, 10);
const withHold = (authJson, body = {}) => ({ ...body, hold_token: authJson.hold_token });

const results = [];

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`PASS  ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - t0, err });
    console.error(`FAIL  ${name}: ${err.message}`);
  }
}

try {
  await test("01. health & initial session budget", async () => {
    const h = await get("/health");
    assert.equal(h.status, 200);
    assert.equal(h.json.status, "ok");

    const sid = "sess_init_" + uid();
    const b = await get(`/v1/sessions/${sid}/budget?agent_id=coding_agent_1&principal_id=user_alice`);
    assert.equal(b.status, 200);
    assert.equal(b.json.killed, false);
    assert.equal(b.json.scopes.session.limit_minor, 5000000);
    assert.equal(b.json.scopes.session.remaining_minor, 5000000);
  });

  await test("02. authorize -> commit -> release lifecycle & budget math", async () => {
    const sid = "sess_life_" + uid();
    const a1 = await post("/v1/authorize", {
      idempotency_key: "ik_" + uid(),
      session_id: sid,
      agent_id: "agent_" + uid(),
      principal_id: "princ_" + uid(),
      rail: "llm",
      payee: "api.openai.com",
      estimated_max_minor: 500000,
      asset: "USD"
    });
    assert.equal(a1.status, 201);
    assert.ok(validateAuthRes(a1.json), JSON.stringify(validateAuthRes.errors));
    assert.equal(a1.json.remaining.session, 4500000);

    // Commit for less than granted (200k of 500k) -> 300k released back
    const c1 = await post(`/v1/holds/${a1.json.hold_id}/commit`, withHold(a1.json, {
      actual_minor: 200000,
      settlement_ref: "chatcmpl_1",
      delivery: "delivered"
    }));
    assert.equal(c1.status, 200);
    assert.equal(c1.json.status, "committed");
    assert.equal(c1.json.released_minor, 300000);
    assert.equal(c1.json.remaining.session, 4800000);

    // Authorize another 400k, then release in full
    const a2 = await post("/v1/authorize", {
      idempotency_key: "ik_" + uid(),
      session_id: sid,
      agent_id: "agent_" + uid(),
      principal_id: "princ_" + uid(),
      rail: "llm",
      payee: "api.openai.com",
      estimated_max_minor: 400000,
      asset: "USD"
    });
    assert.equal(a2.status, 201);
    assert.equal(a2.json.remaining.session, 4400000);

    const rel = await post(`/v1/holds/${a2.json.hold_id}/release`, withHold(a2.json, { reason: "upstream_500" }));
    assert.equal(rel.status, 200);
    assert.equal(rel.json.status, "released");
    assert.equal(rel.json.remaining.session, 4800000);
  });

  await test("03. concurrency overspend invariant (20 parallel requests vs 5M session cap)", async () => {
    const sid = "sess_conc_" + uid();
    const aid = "agent_" + uid();
    const pid = "princ_" + uid();
    const reqs = Array.from({ length: 20 }, (_, i) =>
      post("/v1/authorize", {
        idempotency_key: `conc_${sid}_${i}`,
        session_id: sid,
        agent_id: aid,
        principal_id: pid,
        rail: "llm",
        payee: "api.openai.com",
        estimated_max_minor: 1000000,
        asset: "USD"
      })
    );
    const outs = await Promise.all(reqs);
    const granted = outs.filter((o) => o.status === 201);
    const refused = outs.filter((o) => o.status === 403);
    assert.equal(granted.length, 4, `expected 4 granted (leaving 250k shutdown_reserve_minor out of 5M), got ${granted.length}`);
    assert.equal(refused.length, 16, `expected 16 refused, got ${refused.length}`);
    for (const r of refused) {
      assert.ok(validateError(r.json), JSON.stringify(validateError.errors));
      assert.equal(r.json.code, "budget_soft_stop");
    }

    const b = await get(`/v1/sessions/${sid}/budget?agent_id=${aid}&principal_id=${pid}`);
    assert.equal(b.json.scopes.session.held_minor, 4000000);
    assert.equal(b.json.scopes.session.remaining_minor, 1000000);
  });

  await test("04. idempotency replay & payload conflict (409)", async () => {
    const sid = "sess_idem_" + uid();
    const ik = "idem_" + uid();
    const payload = {
      idempotency_key: ik,
      session_id: sid,
      agent_id: "agent_" + uid(),
      principal_id: "princ_" + uid(),
      rail: "llm",
      payee: "api.openai.com",
      estimated_max_minor: 300000,
      asset: "USD"
    };
    const r1 = await post("/v1/authorize", payload);
    assert.equal(r1.status, 201);
    const r2 = await post("/v1/authorize", payload);
    assert.equal(r2.status, 200);
    assert.equal(r2.json.hold_id, r1.json.hold_id);
    // Budget must only be held once
    assert.equal(r2.json.remaining.session, 4700000);

    // Different amount with same idempotency_key -> 409 conflict
    const r3 = await post("/v1/authorize", { ...payload, estimated_max_minor: 400000 });
    assert.equal(r3.status, 409);
    assert.ok(validateError(r3.json), JSON.stringify(validateError.errors));
    assert.equal(r3.json.code, "idempotency_conflict");
  });

  await test("05. hold expiry reclaims budget & blocks late commit without settlement_ref", async () => {
    const sid = "sess_exp_" + uid();
    const aid = "agent_" + uid();
    const pid = "princ_" + uid();
    // Hold 1M with 1s TTL (x5 would fill 5M; here we test 1M and check budget before/after)
    const a1 = await post("/v1/authorize", {
      idempotency_key: "exp_" + uid(),
      session_id: sid,
      agent_id: aid,
      principal_id: pid,
      rail: "llm",
      payee: "api.openai.com",
      estimated_max_minor: 1000000,
      asset: "USD",
      ttl_seconds: 1
    });
    assert.equal(a1.status, 201);
    assert.equal(a1.json.remaining.session, 4000000);

    await new Promise((r) => setTimeout(r, 1150));

    const b = await get(`/v1/sessions/${sid}/budget?agent_id=${aid}&principal_id=${pid}`);
    assert.equal(b.json.scopes.session.held_minor, 0);
    assert.equal(b.json.scopes.session.remaining_minor, 5000000);

    const late = await post(`/v1/holds/${a1.json.hold_id}/commit`, withHold(a1.json, { actual_minor: 100000 }));
    assert.equal(late.status, 409);
    assert.equal(late.json.code, "invalid_state_transition");
  });

  await test("06. fail-closed on missing session_id, unsupported asset, invalid cost", async () => {
    const r1 = await post("/v1/authorize", {
      idempotency_key: "fc1_" + uid(),
      agent_id: "a1",
      principal_id: "p1",
      rail: "llm",
      estimated_max_minor: 1000,
      asset: "USD"
    });
    assert.equal(r1.status, 400);
    assert.ok(validateError(r1.json), JSON.stringify(validateError.errors));
    assert.equal(r1.json.code, "session_required");

    const r2 = await post("/v1/authorize", {
      idempotency_key: "fc2_" + uid(),
      session_id: "sess_fc_" + uid(),
      agent_id: "a1",
      principal_id: "p1",
      rail: "x402",
      payee: "0x1111111111111111111111111111111111111111",
      estimated_max_minor: 1000,
      asset: "DOGE:unknown:0"
    });
    assert.equal(r2.status, 403);
    assert.ok(validateError(r2.json), JSON.stringify(validateError.errors));
    assert.equal(r2.json.code, "unsupported_asset");

    const r3 = await post("/v1/authorize", {
      idempotency_key: "fc3_" + uid(),
      session_id: "sess_fc_" + uid(),
      agent_id: "a1",
      principal_id: "p1",
      rail: "llm",
      estimated_max_minor: -50,
      asset: "USD"
    });
    assert.equal(r3.status, 400);
    assert.equal(r3.json.code, "cost_unknown");
  });

  await test("07. agent cannot raise operator limit, but can lower it", async () => {
    const sid = "sess_cap_" + uid();
    // Operator per_payment_minor is 1,000,000. Agent asks for 1,500,000 with agent_cap_minor=9,999,999 -> MUST refuse
    const rHigh = await post("/v1/authorize", {
      idempotency_key: "cap_hi_" + uid(),
      session_id: sid,
      agent_id: "agent_" + uid(),
      principal_id: "princ_" + uid(),
      rail: "llm",
      payee: "api.openai.com",
      estimated_max_minor: 1500000,
      agent_cap_minor: 9999999,
      asset: "USD"
    });
    assert.equal(rHigh.status, 403);
    assert.ok(validateError(rHigh.json), JSON.stringify(validateError.errors));
    assert.equal(rHigh.json.code, "over_per_payment");

    // Agent lowers its own cap to 50,000 and requests 100,000 -> MUST refuse at 50,000
    const rLow = await post("/v1/authorize", {
      idempotency_key: "cap_lo_" + uid(),
      session_id: sid,
      agent_id: "agent_" + uid(),
      principal_id: "princ_" + uid(),
      rail: "llm",
      payee: "api.openai.com",
      estimated_max_minor: 100000,
      agent_cap_minor: 50000,
      asset: "USD"
    });
    assert.equal(rLow.status, 403);
    assert.equal(rLow.json.code, "over_per_payment");
    assert.equal(rLow.json.limit_minor, 50000);
  });

  await test("08. recipient allowlist & address-poisoning lookalike check", async () => {
    const sid = "sess_rec_" + uid();
    const rUnk = await post("/v1/authorize", {
      idempotency_key: "rec_unk_" + uid(),
      session_id: sid,
      agent_id: "agent_" + uid(),
      principal_id: "princ_" + uid(),
      rail: "x402",
      payee: "0x9999999999999999999999999999999999999999",
      estimated_max_minor: 10000,
      asset: "USDC:eip155:8453"
    });
    assert.equal(rUnk.status, 403);
    assert.equal(rUnk.json.code, "recipient_not_allowed");

    // Lookalike of allowlisted 0x1111111111111111111111111111111111111111 (same first 4 & last 4 hex chars)
    const rLook = await post("/v1/authorize", {
      idempotency_key: "rec_look_" + uid(),
      session_id: sid,
      agent_id: "agent_" + uid(),
      principal_id: "princ_" + uid(),
      rail: "x402",
      payee: "0x1111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1111",
      estimated_max_minor: 10000,
      asset: "USDC:eip155:8453"
    });
    assert.equal(rLook.status, 403);
    assert.equal(rLook.json.code, "recipient_lookalike");
  });

  await test("09. kill switch isolates killed session without breaking other sessions", async () => {
    const sidKilled = "sess_kill_" + uid();
    const sidOther = "sess_alive_" + uid();
    const k = await post(`/v1/sessions/${sidKilled}/kill`, { reason: "looping" }, { Authorization: `Bearer ${operatorBearer}` });
    assert.equal(k.status, 200);
    assert.equal(k.json.status, "killed");

    const blocked = await post("/v1/authorize", {
      idempotency_key: "kill_blk_" + uid(),
      session_id: sidKilled,
      agent_id: "agent_" + uid(),
      principal_id: "princ_" + uid(),
      rail: "llm",
      payee: "api.openai.com",
      estimated_max_minor: 10000,
      asset: "USD"
    });
    assert.equal(blocked.status, 403);
    assert.ok(validateError(blocked.json), JSON.stringify(validateError.errors));
    assert.equal(blocked.json.code, "kill_switch");
    assert.equal(blocked.headers.get("x-agent-decision"), "refused");
    assert.equal(blocked.headers.get("x-agent-refusal-code"), "kill_switch");
    assert.equal(blocked.headers.get("x-agent-retry"), "do_not_retry");

    const allowed = await post("/v1/authorize", {
      idempotency_key: "kill_ok_" + uid(),
      session_id: sidOther,
      agent_id: "agent_" + uid(),
      principal_id: "princ_" + uid(),
      rail: "llm",
      payee: "api.openai.com",
      estimated_max_minor: 10000,
      asset: "USD"
    });
    assert.equal(allowed.status, 201);
  });

  await test("10. post-hoc /v1/report records spend & detects breaches", async () => {
    const sid = "sess_rpt_" + uid();
    const r = await post("/v1/report", {
      idempotency_key: "rpt_" + uid(),
      session_id: sid,
      agent_id: "agent_" + uid(),
      principal_id: "princ_" + uid(),
      rail: "tool",
      payee: "api.openai.com",
      actual_minor: 250000,
      asset: "USD",
      settlement_ref: "tool_tx_1"
    });
    assert.equal(r.status, 201);
    assert.equal(r.json.status, "recorded");
    assert.equal(r.json.budget_exceeded, false);
    assert.equal(r.json.remaining.session, 4750000);
  });

  await test("11. append-only receipt hash chain & schema validation", async () => {
    // Full-ledger listing is operator-authenticated (agents must pass session_id).
    const r = await get("/v1/receipts", { Authorization: `Bearer ${operatorBearer}` });
    assert.equal(r.status, 200);
    const list = r.json.receipts;
    assert.ok(list.length >= 10, "expected receipts to be recorded");
    let prev = "0".repeat(64);
    for (let i = 0; i < list.length; i++) {
      const rcpt = list[i];
      assert.ok(validateReceipt(rcpt), `receipt ${rcpt.receipt_id} invalid: ` + JSON.stringify(validateReceipt.errors));
      assert.equal(rcpt.seq, i + 1);
      assert.equal(rcpt.prev_hash, prev);
      const { hash, ...withoutHash } = rcpt;
      const expectedHash = sha256Hex(canonicalJson(withoutHash));
      assert.equal(hash, expectedHash, `hash mismatch on ${rcpt.receipt_id}`);
      prev = hash;
    }
  });

  await test("13. cross-endpoint idempotency (commit + /v1/report never double-counts)", async () => {
    const sid = "sess_dedup_" + uid();
    const ik = "dedup_" + uid();
    const a = await post("/v1/authorize", {
      idempotency_key: ik,
      session_id: sid,
      agent_id: "agent_" + uid(),
      principal_id: "princ_" + uid(),
      rail: "tool",
      payee: "api.openai.com",
      estimated_max_minor: 200000,
      asset: "USD"
    });
    assert.equal(a.status, 201);
    const c = await post(`/v1/holds/${a.json.hold_id}/commit`, withHold(a.json, { actual_minor: 200000, settlement_ref: "tx_dedup" }));
    assert.equal(c.status, 200);
    const r = await post("/v1/report", {
      idempotency_key: ik,
      session_id: sid,
      agent_id: "agent_" + uid(),
      principal_id: "princ_" + uid(),
      rail: "tool",
      payee: "api.openai.com",
      actual_minor: 200000,
      asset: "USD",
      settlement_ref: "tx_dedup"
    });
    assert.equal(r.status, 200);
    const b = await get(`/v1/sessions/${sid}/budget`);
    assert.equal(b.json.scopes.session.committed_minor, 200000);
  });

  if (proxyUrl) {
    await test("12. thin OpenAI proxy authorize/commit & Bifrost header mapping", async () => {
      const sid = "sess_proxy_" + uid();
      const res = await fetch(`${proxyUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-bf-session-id": sid,
          "X-Agent-Id": "agent_" + uid(),
          "X-Agent-Principal": "princ_" + uid()
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          max_tokens: 256,
          messages: [{ role: "user", content: "Hello" }]
        })
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-agent-decision"), "allowed");
      assert.ok(res.headers.get("x-agent-budget-remaining"));
      const json = await res.json();
      assert.equal(json.choices[0].message.content, "mock ok");

      // Kill the session and verify proxy refuses before upstream
      await post(`/v1/sessions/${sid}/kill`, { reason: "test_proxy_kill" }, { Authorization: `Bearer ${operatorBearer}` });
      const res2 = await fetch(`${proxyUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agent-Session": sid },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "Hi again" }] })
      });
      assert.equal(res2.status, 403);
      const errJson = await res2.json();
      assert.equal(errJson.code, "kill_switch");
    });

    await test("14. proxy fails closed with 503 ledger_unavailable on authorizer outage", async () => {
      const deadProxy = createOpenAIProxy({ authorizerUrl: "http://127.0.0.1:1", mockUpstream: true });
      const { server: dpSrv, address: dpAddr } = await deadProxy.start(0, "127.0.0.1");
      try {
        const res = await fetch(`http://127.0.0.1:${dpAddr.port}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Agent-Session": "s_outage_" + uid() },
          body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] })
        });
        assert.equal(res.status, 503);
        const body = await res.json();
        assert.ok(validateError(body), JSON.stringify(validateError.errors));
        assert.equal(body.code, "ledger_unavailable");
        assert.equal(res.headers.get("x-agent-decision"), "refused");
    
  } finally {
        await new Promise((r) => dpSrv.close(r));
      }
    });
  }

  await test("15. late commit with settlement_ref accepted as committed_late, trips scope over cap & alerts", async () => {
    const sid = "sess_late_" + uid();
    const aid = "agent_" + uid();
    const pid = "princ_" + uid();
    // Fill 4.5M of 5M session cap (normal available is 4.75M with 250k reserve)
    for (let i = 0; i < 4; i++) {
      const h = await post("/v1/authorize", {
        idempotency_key: "lf_" + i + "_" + uid(),
        session_id: sid, agent_id: aid, principal_id: pid,
        rail: "tool", payee: "api.openai.com", estimated_max_minor: 1000000, asset: "USD"
      });
      assert.equal(h.status, 201);
      await post(`/v1/holds/${h.json.hold_id}/commit`, withHold(h.json, { actual_minor: 1000000, settlement_ref: "tx_fill_" + i }));
    }
    // Create a 700k hold with 1s TTL that expires, then rail charges 1.2M late -> pushes session to 5.2M (> 5M cap)
    const hLate = await post("/v1/authorize", {
      idempotency_key: "late_exp_" + uid(),
      session_id: sid, agent_id: aid, principal_id: pid,
      rail: "tool", payee: "api.openai.com", estimated_max_minor: 700000, asset: "USD", ttl_seconds: 1
    });
    assert.equal(hLate.status, 201);
    await new Promise((r) => setTimeout(r, 1150));

    const cLate = await post(`/v1/holds/${hLate.json.hold_id}/commit`, withHold(hLate.json, {
      actual_minor: 1200000,
      settlement_ref: "tx_late_settled_999",
      delivery: "delivered"
    }));
    assert.equal(cLate.status, 200);
    assert.equal(cLate.json.status, "committed_late");
    assert.equal(cLate.json.over_limit, true);
    assert.ok(cLate.json.breached_scopes.includes("session"));
    assert.ok(cLate.json.alert_id);

    // Scope is now tripped: subsequent authorize MUST be refused
    const nextAuth = await post("/v1/authorize", {
      idempotency_key: "after_trip_" + uid(),
      session_id: sid, agent_id: aid, principal_id: pid,
      rail: "tool", payee: "api.openai.com", estimated_max_minor: 1000, asset: "USD"
    });
    assert.equal(nextAuth.status, 403);
    assert.equal(nextAuth.json.code, "over_per_session");
    assert.equal(nextAuth.json.budget_state, "hard_stop");

    // Verify operator alert was recorded
    const alerts = await get(`/v1/alerts?session_id=${sid}`);
    assert.ok(alerts.json.alerts.some((a) => a.kind === "over_limit_late_commit"));
  });

  await test("16. refunds: agent forbidden (403), operator_approval vs auto crediting, & cap check", async () => {
    const sid = "sess_rfnd_" + uid();
    const aid = "agent_" + uid();
    const pid = "princ_" + uid();
    const a = await post("/v1/authorize", {
      idempotency_key: "rf_auth_" + uid(),
      session_id: sid, agent_id: aid, principal_id: pid,
      rail: "card", payee: "api.openai.com", estimated_max_minor: 1000000, asset: "USD"
    });
    assert.equal(a.status, 201);
    const c = await post(`/v1/holds/${a.json.hold_id}/commit`, withHold(a.json, { actual_minor: 1000000, settlement_ref: "ch_card_01" }));
    assert.equal(c.status, 200);

    // Agent caller MUST be rejected with 403 unauthorized_caller
    const agentAttempt = await fetch(`${baseUrl}/v1/refunds`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Purser-Caller": "agent" },
      body: JSON.stringify({ idempotency_key: "rf_ag_" + uid(), hold_id: a.json.hold_id, amount_minor: 400000 })
    });
    assert.equal(agentAttempt.status, 403);
    assert.equal((await agentAttempt.json()).code, "unauthorized_caller");

    // Operator refund in default operator_approval mode -> pending_approval (budget NOT credited yet)
    const opHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${operatorBearer}` };
    const r1 = await fetch(`${baseUrl}/v1/refunds`, {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({ idempotency_key: "rf_op_" + uid(), hold_id: a.json.hold_id, amount_minor: 400000, reason: "partial_return" })
    });
    assert.equal(r1.status, 201);
    const r1j = await r1.json();
    assert.equal(r1j.credit_status, "pending_approval");
    assert.equal(r1j.remaining.session, 4000000); // still 1M committed

    // Operator approves -> credited back to budget pool
    const app = await fetch(`${baseUrl}/v1/refunds/${r1j.refund_id}/approve`, { method: "POST", headers: opHeaders });
    assert.equal(app.status, 200);
    const appJ = await app.json();
    assert.equal(appJ.credit_status, "credited");
    assert.equal(appJ.remaining.session, 4400000);

    // Refund exceeding original committed (400k + 700k > 1M) -> 409 refund_exceeds_committed
    const overRef = await fetch(`${baseUrl}/v1/refunds`, {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({ idempotency_key: "rf_over_" + uid(), hold_id: a.json.hold_id, amount_minor: 700000 })
    });
    assert.equal(overRef.status, 409);
    assert.equal((await overRef.json()).code, "refund_exceeds_committed");

    // Auto-crediting mode test on an isolated authorizer instance
    const autoPolicy = { ...JSON.parse(fs.readFileSync(path.join(root, "examples/policy.json"), "utf8")), refund_crediting: "auto" };
    const autoAuth = createAuthorizer({ policy: autoPolicy, authorizerId: "authz_auto_ref" });
    const ah = await autoAuth.authorize({
      idempotency_key: "auto_h_" + uid(), session_id: "s_auto", agent_id: "a", principal_id: "p",
      rail: "card", payee: "api.openai.com", estimated_max_minor: 500000, asset: "USD"
    });
    await autoAuth.commitHold(ah.body.hold_id, {
      actual_minor: 500000,
      settlement_ref: "ch_auto",
      hold_token: ah.body.hold_token
    });
    const ar = await autoAuth.recordRefund(
      { idempotency_key: "auto_r_" + uid(), hold_id: ah.body.hold_id, amount_minor: 200000 },
      { authorization: `Bearer ${autoAuth.operatorToken}` }
    );
    assert.equal(ar.status, 201);
    assert.equal(ar.body.credit_status, "credited");
    assert.equal(ar.body.remaining.session, 4700000);
  });

  await test("17. long-job hold extend + periodic checkpoint commits on one lease", async () => {
    const sid = "sess_gpu_" + uid();
    const aid = "agent_" + uid();
    const pid = "princ_" + uid();
    const a = await post("/v1/authorize", {
      idempotency_key: "gpu_lease_" + uid(),
      session_id: sid, agent_id: aid, principal_id: pid,
      rail: "gpu", payee: "api.openai.com", estimated_max_minor: 1000000, asset: "USD", ttl_seconds: 60
    });
    assert.equal(a.status, 201);

    // Extend lease TTL and add 500k
    const ext = await post(`/v1/holds/${a.json.hold_id}/extend`, withHold(a.json, { additional_ttl_seconds: 300, additional_minor: 500000 }));
    assert.equal(ext.status, 200);
    assert.equal(ext.json.granted_minor, 1500000);

    // Checkpoint #1 (400k) and Checkpoint #2 (500k) on the same lease
    const cp1 = await post(`/v1/holds/${a.json.hold_id}/checkpoint`, withHold(a.json, { idempotency_key: "cp1_" + uid(), checkpoint_minor: 400000, settlement_ref: "gpu_hr_1" }));
    assert.equal(cp1.status, 200);
    assert.equal(cp1.json.total_checkpointed_minor, 400000);

    const cp2 = await post(`/v1/holds/${a.json.hold_id}/checkpoint`, withHold(a.json, { idempotency_key: "cp2_" + uid(), checkpoint_minor: 500000, settlement_ref: "gpu_hr_2" }));
    assert.equal(cp2.status, 200);
    assert.equal(cp2.json.total_checkpointed_minor, 900000);

    const b = await get(`/v1/sessions/${sid}/budget?agent_id=${aid}&principal_id=${pid}`);
    assert.equal(b.json.scopes.session.committed_minor, 900000);
    assert.equal(b.json.scopes.session.held_minor, 600000); // 1.5M - 900k checkpointed
  });

  await test("18. universal budget_low warning (percent threshold + prepaid balance runway)", async () => {
    const sid = "sess_low_" + uid();
    const aid = "agent_" + uid();
    const pid = "princ_" + uid();
    // Spend 4.1M of 5M (remaining 900k = 18% <= 20% threshold) -> budget_low: true, budget_state: warn
    for (let i = 0; i < 4; i++) {
      const h = await post("/v1/authorize", {
        idempotency_key: "lw_" + i + "_" + uid(), session_id: sid, agent_id: aid, principal_id: pid,
        rail: "llm", payee: "api.openai.com", estimated_max_minor: 1000000, asset: "USD"
      });
      await post(`/v1/holds/${h.json.hold_id}/commit`, withHold(h.json, { actual_minor: 1000000, settlement_ref: "lw_" + i }));
    }
    const hWarn = await post("/v1/authorize", {
      idempotency_key: "lw_warn_" + uid(), session_id: sid, agent_id: aid, principal_id: pid,
      rail: "llm", payee: "api.openai.com", estimated_max_minor: 100000, asset: "USD"
    });
    assert.equal(hWarn.status, 201);
    assert.equal(hWarn.json.budget_low, true);
    assert.equal(hWarn.json.budget_state, "warn");
    assert.equal(hWarn.headers.get("x-agent-budget-low"), "true");
    assert.equal(hWarn.headers.get("x-agent-budget-state"), "warn");

    // Prepaid balance runway warning (RunPod-style balance)
    const bal = await post(`/v1/balances/runpod_${sid}`, {
      session_id: sid, rail: "gpu", balance_minor: 500000, burn_rate_minor_per_sec: 2000, low_threshold_minor: 1000000, low_runway_seconds: 300
    }, { Authorization: `Bearer ${operatorBearer}` });
    assert.equal(bal.status, 200);
    assert.equal(bal.json.budget_low, true);
    assert.equal(bal.json.runway_seconds, 250);
  });

  await test("19. save-progress shutdown_reserve: soft_stop allows only checkpoint, then hard_stop", async () => {
    const sid = "sess_res_" + uid();
    const aid = "agent_" + uid();
    const pid = "princ_" + uid();
    // Policy: per_session_minor = 5,000,000, shutdown_reserve_minor = 250,000 -> normal_available = 4,750,000
    for (let i = 0; i < 4; i++) {
      const h = await post("/v1/authorize", {
        idempotency_key: "rs_" + i + "_" + uid(), session_id: sid, agent_id: aid, principal_id: pid,
        rail: "llm", payee: "api.openai.com", estimated_max_minor: 1000000, asset: "USD"
      });
      await post(`/v1/holds/${h.json.hold_id}/commit`, withHold(h.json, { actual_minor: 1000000, settlement_ref: "rs_" + i }));
    }
    const h5 = await post("/v1/authorize", {
      idempotency_key: "rs_5_" + uid(), session_id: sid, agent_id: aid, principal_id: pid,
      rail: "llm", payee: "api.openai.com", estimated_max_minor: 750000, asset: "USD"
    });
    assert.equal(h5.status, 201);
    await post(`/v1/holds/${h5.json.hold_id}/commit`, withHold(h5.json, { actual_minor: 750000, settlement_ref: "rs_5" }));

    // Normal work MUST now be refused with budget_soft_stop (checkpoint_allowed: true)
    const normalBlocked = await post("/v1/authorize", {
      idempotency_key: "rs_norm_" + uid(), session_id: sid, agent_id: aid, principal_id: pid,
      rail: "llm", payee: "api.openai.com", estimated_max_minor: 50000, asset: "USD", purpose: "work"
    });
    assert.equal(normalBlocked.status, 403);
    assert.equal(normalBlocked.json.code, "budget_soft_stop");
    assert.equal(normalBlocked.json.budget_state, "soft_stop");
    assert.equal(normalBlocked.json.checkpoint_allowed, true);
    assert.equal(normalBlocked.json.reserve_remaining_minor, 250000);

    // Checkpoint-tagged spend using the reserve MUST succeed
    const cp = await post("/v1/authorize", {
      idempotency_key: "rs_cp_" + uid(), session_id: sid, agent_id: aid, principal_id: pid,
      rail: "llm", payee: "api.openai.com", estimated_max_minor: 250000, asset: "USD", purpose: "checkpoint"
    });
    assert.equal(cp.status, 201);
    await post(`/v1/holds/${cp.json.hold_id}/commit`, withHold(cp.json, { actual_minor: 250000, settlement_ref: "rs_cp" }));

    // Reserve exhausted -> hard_stop refuses even purpose='checkpoint'
    const hardStop = await post("/v1/authorize", {
      idempotency_key: "rs_hard_" + uid(), session_id: sid, agent_id: aid, principal_id: pid,
      rail: "llm", payee: "api.openai.com", estimated_max_minor: 1000, asset: "USD", purpose: "checkpoint"
    });
    assert.equal(hardStop.status, 403);
    assert.equal(hardStop.json.code, "budget_hard_stop");
    assert.equal(hardStop.json.budget_state, "hard_stop");
    assert.equal(hardStop.json.checkpoint_allowed, false);
  });

  await test("20. per-authorizer_id receipt chains (two instances never collide or fork)", async () => {
    const pol = JSON.parse(fs.readFileSync(path.join(root, "examples/policy.json"), "utf8"));
    const a1 = createAuthorizer({ policy: pol, authorizerId: "authz_replica_a" });
    const a2 = createAuthorizer({ policy: pol, authorizerId: "authz_replica_b" });
    await a1.authorize({ idempotency_key: "m1", session_id: "s1", agent_id: "ag", principal_id: "pr", rail: "llm", payee: "api.openai.com", estimated_max_minor: 1000, asset: "USD" });
    await a2.authorize({ idempotency_key: "m2", session_id: "s1", agent_id: "ag", principal_id: "pr", rail: "llm", payee: "api.openai.com", estimated_max_minor: 1000, asset: "USD" });
    const r1 = (await a1.getReceipts("s1")).body.receipts[0];
    const r2 = (await a2.getReceipts("s1")).body.receipts[0];
    assert.equal(r1.authorizer_id, "authz_replica_a");
    assert.equal(r2.authorizer_id, "authz_replica_b");
    assert.equal(r1.seq, 1);
    assert.equal(r2.seq, 1);
    assert.notEqual(r1.receipt_id, r2.receipt_id);
    assert.ok(validateReceipt(r1), JSON.stringify(validateReceipt.errors));
    assert.ok(validateReceipt(r2), JSON.stringify(validateReceipt.errors));
  });

  await test("21. FX rate locked at authorize time + allowance_revoked release", async () => {
    const pol = JSON.parse(fs.readFileSync(path.join(root, "examples/policy.json"), "utf8"));
    pol.assets.EUR = { scale: 6, rate_to_unit_numerator: 11, rate_to_unit_denominator: 10 };
    const fxAuth = createAuthorizer({ policy: pol, authorizerId: "authz_fx" });
    const h = await fxAuth.authorize({
      idempotency_key: "fx1", session_id: "s_fx", agent_id: "ag", principal_id: "pr",
      rail: "card", payee: "api.openai.com", estimated_max_minor: 100000, asset: "EUR"
    });
    assert.equal(h.status, 201);
    assert.equal(h.body.granted_minor, 110000);
    assert.equal(h.body.locked_fx_rate.numerator, 11);
    // Mutate policy FX rate mid-flight -> commit MUST still use locked 11/10 rate
    pol.assets.EUR.rate_to_unit_numerator = 20;
    const c = await fxAuth.commitHold(h.body.hold_id, {
      actual_minor: 100000,
      settlement_ref: "eur_tx",
      hold_token: h.body.hold_token
    });
    assert.equal(c.status, 200);
    assert.equal(c.body.actual_minor, 110000);

    // Allowance revocation release
    const al = await fxAuth.authorize({
      idempotency_key: "al1", session_id: "s_al", agent_id: "ag", principal_id: "pr",
      rail: "x402", payee: "0x1111111111111111111111111111111111111111", estimated_max_minor: 50000, asset: "USDC:eip155:8453",
      action_kind: "allowance"
    });
    const rel = await fxAuth.releaseHold(al.body.hold_id, {
      reason: "allowance_revoked",
      hold_token: al.body.hold_token
    });
    assert.equal(rel.status, 200);
    const alRecs = (await fxAuth.getReceipts("s_al")).body.receipts;
    assert.ok(alRecs.some((r) => r.decision === "allowance_released"));
  });

  if (proxyUrl) {
    await test("22. proxy derives max_tokens from dollar grant & refuses when grant_too_small", async () => {
      const sid = "sess_maxtok_" + uid();
      // Caller asks for huge max_tokens: 999999 but header constrains estimated_max_minor to 100 micro-USD on gpt-4o-mini
      const res = await fetch(`${proxyUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Session": sid,
          "X-Agent-Estimated-Max-Minor": "100"
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          max_tokens: 999999,
          messages: [{ role: "user", content: "Hi" }]
        })
      });
      assert.equal(res.status, 200);
      const derivedHdr = Number(res.headers.get("x-agent-derived-max-tokens"));
      assert.ok(derivedHdr >= 1 && derivedHdr <= 165, `expected derived max_tokens <= 165, got ${derivedHdr}`);
      const body = await res.json();
      assert.equal(body.purser_derived_max_tokens, derivedHdr);

      // Tiny grant (1 micro-USD) for large prompt -> 403 grant_too_small
      const resSmall = await fetch(`${proxyUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Session": sid,
          "X-Agent-Estimated-Max-Minor": "1"
        },
        body: JSON.stringify({
          model: "gpt-4o",
          messages: [{ role: "user", content: "x".repeat(4000) }]
        })
      });
      assert.equal(resSmall.status, 403);
      assert.equal((await resSmall.json()).code, "grant_too_small");
    });
  }




} finally {
  await cleanup();
}

const passed = results.filter((r) => r.ok).length;
const failed = results.filter((r) => !r.ok).length;


console.log(`\nConformance summary: ${passed}/${results.length} passed, ${failed} failed (target: ${baseUrl})`);
if (failed > 0) process.exit(1);
