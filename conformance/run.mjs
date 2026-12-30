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

if (spawnMode && !baseUrl) {
  const policy = JSON.parse(fs.readFileSync(path.join(root, "examples/policy.json"), "utf8"));
  const authorizer = createAuthorizer({ policy, dbPath: ":memory:" });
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

async function post(p, body, headers = {}) {
  const res = await fetch(`${baseUrl}${p}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body)
  });
  const json = await res.json();
  return { status: res.status, headers: res.headers, json };
}

async function get(p) {
  const res = await fetch(`${baseUrl}${p}`);
  const json = await res.json();
  return { status: res.status, headers: res.headers, json };
}

const uid = () => crypto.randomUUID().slice(0, 10);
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
    const c1 = await post(`/v1/holds/${a1.json.hold_id}/commit`, {
      actual_minor: 200000,
      settlement_ref: "chatcmpl_1",
      delivery: "delivered"
    });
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

    const rel = await post(`/v1/holds/${a2.json.hold_id}/release`, { reason: "upstream_500" });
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
    assert.equal(granted.length, 5, `expected exactly 5 granted, got ${granted.length}`);
    assert.equal(refused.length, 15, `expected 15 refused, got ${refused.length}`);
    for (const r of refused) {
      assert.ok(validateError(r.json), JSON.stringify(validateError.errors));
      assert.equal(r.json.code, "over_per_session");
    }

    const b = await get(`/v1/sessions/${sid}/budget?agent_id=${aid}&principal_id=${pid}`);
    assert.equal(b.json.scopes.session.held_minor, 5000000);
    assert.equal(b.json.scopes.session.remaining_minor, 0);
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

  await test("05. hold expiry reclaims budget & blocks late commit", async () => {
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

    const late = await post(`/v1/holds/${a1.json.hold_id}/commit`, { actual_minor: 100000 });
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
    const k = await post(`/v1/sessions/${sidKilled}/kill`, { reason: "looping" });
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
    const r = await get("/v1/receipts");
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
    const c = await post(`/v1/holds/${a.json.hold_id}/commit`, { actual_minor: 200000, settlement_ref: "tx_dedup" });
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
      await post(`/v1/sessions/${sid}/kill`, { reason: "test_proxy_kill" });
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
} finally {
  await cleanup();
}

const passed = results.filter((r) => r.ok).length;
const failed = results.filter((r) => !r.ok).length;
console.log(`\nConformance summary: ${passed}/${results.length} passed, ${failed} failed (target: ${baseUrl})`);
if (failed > 0) process.exit(1);
