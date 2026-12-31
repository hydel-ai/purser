#!/usr/bin/env node
/**
 * RunPod adapter tests against a mocked GraphQL server.
 * Covers: over-budget refuse, metering commits, warn→soft_stop→hard_stop terminate,
 * restart recovery, concurrent launch overspend guard. No real RunPod calls.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createAuthorizer } from "../../reference/authorizer.mjs";
import { createRunpodProxy, spendFromUptime, estimateGrantMinor, detectGraphqlOperations } from "../../reference/runpod-proxy.mjs";
import { createMockRunpod } from "./mock-runpod.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const results = [];

function policyFixture(overrides = {}) {
  const base = JSON.parse(fs.readFileSync(path.join(root, "examples/policy.json"), "utf8"));
  base.recipients.allow = [...new Set([...(base.recipients.allow || []), "api.runpod.io"])];
  base.reservations = { ...base.reservations, default_lease_seconds: 300, max_lease_seconds: 3600 };
  base.defaults = {
    ...base.defaults,
    per_payment_minor: 20_000_000,
    per_session_minor: 10_000_000, // $10 session
    per_day_minor: 50_000_000,
    shutdown_reserve_minor: 500_000, // $0.50
    low_budget_threshold_pct: 20,
    low_runway_seconds: 600
  };
  base.agents = {
    ...(base.agents || {}),
    benten: { per_day_minor: 50_000_000, period_window: "rolling" }
  };
  return { ...base, ...overrides, defaults: { ...base.defaults, ...(overrides.defaults || {}) } };
}

async function setup({ policyOverrides = {}, proxyOpts = {}, mockOpts = {}, sessionBudgetMinor } = {}) {
  const policy = policyFixture(policyOverrides);
  if (sessionBudgetMinor != null) policy.defaults.per_session_minor = sessionBudgetMinor;
  const auth = createAuthorizer({ policy, dbPath: ":memory:" });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const authorizerUrl = `http://127.0.0.1:${authAddr.port}`;

  const mock = createMockRunpod(mockOpts);
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  const upstreamUrl = `http://127.0.0.1:${mockAddr.port}/graphql`;

  const storePath = path.join(os.tmpdir(), `purser-runpod-test-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`);
  const proxy = createRunpodProxy({
    authorizerUrl,
    upstreamUrl,
    storePath,
    operatorToken: auth.operatorToken,
    autoMeter: false,
    meterIntervalMs: 50,
    warnRunwayMinutes: 10,
    softStopRunwayMinutes: 5,
    maxConcurrentPods: 1,
    maxDurationSeconds: 3600,
    hardStopAction: "terminate",
    maxCostPerHrUsd: 3.5,
    ...proxyOpts
  });
  const { address: proxyAddr } = await proxy.start(0, "127.0.0.1");
  const proxyUrl = `http://127.0.0.1:${proxyAddr.port}`;

  return {
    auth,
    authServer,
    mock,
    proxy,
    proxyUrl,
    authorizerUrl,
    storePath,
    async cleanup() {
      await proxy.close();
      await mock.close();
      await new Promise((r) => authServer.close(r));
      auth.close();
      try { fs.unlinkSync(storePath); } catch {}
      try { fs.unlinkSync(storePath + "-wal"); } catch {}
      try { fs.unlinkSync(storePath + "-shm"); } catch {}
    }
  };
}

const LAUNCH_QUERY = `mutation($input: PodFindAndDeployOnDemandInput!) {
  podFindAndDeployOnDemand(input: $input) {
    id name desiredStatus costPerHr imageName machine { gpuDisplayName }
  }
}`;

function launchVars(gpuTypeId = "NVIDIA A100 80GB PCIe", extra = {}) {
  return {
    input: {
      cloudType: "SECURE",
      gpuCount: 1,
      gpuTypeId,
      volumeInGb: 20,
      containerDiskInGb: 20,
      minVcpuCount: 4,
      minMemoryInGb: 16,
      name: "benten-eval",
      imageName: "runpod/pytorch",
      ports: "22/tcp",
      volumeMountPath: "/workspace",
      startSsh: true,
      env: [{ key: "FOO", value: "bar" }],
      ...extra
    }
  };
}

async function gql(proxyUrl, body, headers = {}) {
  const res = await fetch(`${proxyUrl}/graphql`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer test-runpod-key",
      "User-Agent": "benten-test/1.0",
      "X-Agent-Session": headers.session || "sess_benten_1",
      "X-Agent-Id": headers.agent || "benten",
      "X-Agent-Principal": headers.principal || "user_alice",
      ...(headers.idem ? { "Idempotency-Key": headers.idem } : {}),
      ...headers.extra
    },
    body: JSON.stringify(body)
  });
  const json = await res.json();
  return { status: res.status, headers: res.headers, json };
}

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`PASS  ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - t0, error: err.message });
    console.error(`FAIL  ${name}: ${err.stack || err.message}`);
  }
}

await test("unit: detectGraphqlOperations + spend math", async () => {
  assert.deepEqual(
    detectGraphqlOperations(LAUNCH_QUERY),
    ["podFindAndDeployOnDemand"]
  );
  assert.equal(spendFromUptime({ uptimeSeconds: 3600, costPerHr: 2.09 }), 2_090_000);
  const grant = estimateGrantMinor({
    gpuTypeId: "NVIDIA A100 80GB PCIe",
    maxDurationSeconds: 3600
  });
  assert.equal(grant, 2_090_000);
});

await test("launch refused when over budget", async () => {
  const ctx = await setup({ sessionBudgetMinor: 100_000 }); // $0.10 — too small for 1h A100
  try {
    const out = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "launch_overbudget_1" });
    assert.equal(out.status, 403);
    assert.ok(out.json.errors?.[0]);
    assert.equal(out.headers.get("x-agent-decision"), "refused");
    assert.equal(ctx.mock.stats().launches, 0, "must not call RunPod when refused");
  } finally {
    await ctx.cleanup();
  }
});

await test("failed launch releases hold so fallback retry can authorize", async () => {
  const unavailable = new Set(["NVIDIA A100 80GB PCIe"]);
  const ctx = await setup({
    sessionBudgetMinor: 15_000_000,
    mockOpts: { unavailableGpuTypes: unavailable, defaultCostPerHr: 2.99 }
  });
  try {
    const fail = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars("NVIDIA A100 80GB PCIe") },
      { idem: "launch_fail_a100" }
    );
    assert.equal(fail.status, 200);
    assert.ok(fail.json.errors?.length);
    assert.equal(fail.headers.get("x-purser-launch"), "failed_hold_released");
    assert.equal(ctx.mock.stats().launches, 0);

    // Fallback H100 should succeed on a fresh authorize
    unavailable.delete("NVIDIA H100 NVL");
    const ok = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars("NVIDIA H100 NVL") },
      { idem: "launch_fallback_h100" }
    );
    assert.equal(ok.status, 200);
    assert.ok(ok.json.data?.podFindAndDeployOnDemand?.id);
    assert.equal(ok.headers.get("x-agent-decision"), "allowed");
    assert.equal(ctx.mock.stats().launches, 1);
  } finally {
    await ctx.cleanup();
  }
});

await test("metering commits incremental spend from uptime × costPerHr", async () => {
  const ctx = await setup({ sessionBudgetMinor: 20_000_000 });
  try {
    const launch = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "meter_launch_1" }
    );
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    assert.ok(podId);
    assert.equal(Number(launch.headers.get("x-purser-cost-per-hr")), 2.09);

    // Simulate 30 minutes runtime
    ctx.mock.setUptime(podId, 1800);
    await gql(ctx.proxyUrl, {
      query: `query($id: String!) { pod(input: { podId: $id }) { id desiredStatus costPerHr runtime { uptimeInSeconds } } }`,
      variables: { id: podId }
    });

    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    const tracked = ctx.proxy.store.getPod(podId);
    assert.ok(tracked.checkpointed_minor > 0);
    const expected = spendFromUptime({ uptimeSeconds: 1800, costPerHr: 2.09 });
    assert.equal(tracked.checkpointed_minor, expected);

    const status = await fetch(`${ctx.proxyUrl}/v1/runpod/status?session_id=sess_benten_1`);
    const st = await status.json();
    assert.equal(st.pods.length, 1);
    assert.equal(st.pods[0].checkpointed_minor, expected);
  } finally {
    await ctx.cleanup();
  }
});

await test("warn → soft_stop → hard_stop terminates pod (not stop)", async () => {
  // A100 @ $2.09/hr. Session $3.00 with $0.20 reserve → normal room for full 1h grant.
  // Drive uptime so remaining runway crosses warn (10m) → soft (5m) → hard_stop.
  const ctx = await setup({
    sessionBudgetMinor: 3_000_000,
    policyOverrides: {
      defaults: {
        per_session_minor: 3_000_000,
        shutdown_reserve_minor: 200_000,
        low_budget_threshold_pct: 15,
        low_runway_seconds: 600
      }
    },
    proxyOpts: {
      warnRunwayMinutes: 10,
      softStopRunwayMinutes: 5,
      maxDurationSeconds: 3600,
      hardStopAction: "terminate"
    }
  });
  try {
    const launch = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "lifecycle_launch" }
    );
    assert.equal(launch.headers.get("x-agent-decision"), "allowed", JSON.stringify(launch.json));
    const podId = launch.json.data?.podFindAndDeployOnDemand?.id;
    assert.ok(podId);

    // Burn most of the grant: ~50 min → spent ≈ 2.09*(50/60) ≈ $1.74; remaining ≈ $0.76 ≈ 22 min → still normal/warn edge
    // Push to ~55 min: remaining ≈ $0.348 ≈ 10 min → warn
    ctx.mock.setUptime(podId, 55 * 60);
    await gql(ctx.proxyUrl, {
      query: `query($id: String!) { pod(input: { podId: $id }) { id costPerHr runtime { uptimeInSeconds } } }`,
      variables: { id: podId }
    });
    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    let tracked = ctx.proxy.store.getPod(podId);
    // May be warn depending on grant true-up; force via more uptime
    ctx.mock.setUptime(podId, 57 * 60);
    await gql(ctx.proxyUrl, {
      query: `query($id: String!) { pod(input: { podId: $id }) { id runtime { uptimeInSeconds } } }`,
      variables: { id: podId }
    });
    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    tracked = ctx.proxy.store.getPod(podId);

    // Drive into soft_stop (~58.5 min → ~1.5 min left on $2.09 grant — under 5 min soft)
    ctx.mock.setUptime(podId, Math.floor(58.5 * 60));
    await gql(ctx.proxyUrl, {
      query: `query($id: String!) { pod(input: { podId: $id }) { id runtime { uptimeInSeconds } } }`,
      variables: { id: podId }
    });
    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });

    const signals = ctx.proxy.store.listSignals({ sessionId: "sess_benten_1" });
    const kinds = new Set(signals.map((s) => s.kind));
    assert.ok(kinds.has("warn") || kinds.has("soft_stop") || tracked.budget_state !== "normal",
      `expected warn/soft signals, got kinds=${[...kinds]} state=${tracked.budget_state}`);

    // Exhaust grant → hard_stop + terminate
    ctx.mock.setUptime(podId, 3600);
    await gql(ctx.proxyUrl, {
      query: `query($id: String!) { pod(input: { podId: $id }) { id runtime { uptimeInSeconds } } }`,
      variables: { id: podId }
    });
    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    tracked = ctx.proxy.store.getPod(podId);
    assert.equal(tracked.hard_stopped, true);
    assert.ok(ctx.mock.stats().terminates >= 1, "hard_stop must podTerminate");
    assert.equal(ctx.mock.getPod(podId).desiredStatus, "EXITED");

    const hardSignals = ctx.proxy.store.listSignals({ sessionId: "sess_benten_1" }).filter((s) => s.kind === "hard_stop");
    assert.ok(hardSignals.length >= 1);
  } finally {
    await ctx.cleanup();
  }
});

await test("restart recovery: running pod still tracked and metered", async () => {
  const storePath = path.join(os.tmpdir(), `purser-runpod-recover-${Date.now()}.sqlite`);
  const policy = policyFixture({ defaults: { per_session_minor: 20_000_000 } });
  policy.recipients.allow.push("api.runpod.io");

  const auth = createAuthorizer({ policy, dbPath: ":memory:" });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const authorizerUrl = `http://127.0.0.1:${authAddr.port}`;
  const mock = createMockRunpod({ defaultCostPerHr: 2.09 });
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  const upstreamUrl = `http://127.0.0.1:${mockAddr.port}/graphql`;

  const proxy1 = createRunpodProxy({
    authorizerUrl, upstreamUrl, storePath, operatorToken: auth.operatorToken,
    autoMeter: false, maxDurationSeconds: 7200
  });
  const { address: a1 } = await proxy1.start(0, "127.0.0.1");
  const url1 = `http://127.0.0.1:${a1.port}`;

  const launch = await gql(url1, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "recover_1" });
  const podId = launch.json.data.podFindAndDeployOnDemand.id;
  ctxMockSet: {
    mock.setUptime(podId, 600);
  }
  await proxy1.close(); // "crash" — leave store + mock pod running

  const proxy2 = createRunpodProxy({
    authorizerUrl, upstreamUrl, storePath, operatorToken: auth.operatorToken,
    autoMeter: false, maxDurationSeconds: 7200
  });
  await proxy2.start(0, "127.0.0.1");
  const n = await proxy2.recover("test-runpod-key");
  assert.equal(n, 1);
  const tracked = proxy2.store.getPod(podId);
  assert.ok(tracked);
  assert.equal(tracked.hard_stopped, false);
  assert.ok(tracked.last_uptime_seconds >= 600);

  await proxy2.close();
  await mock.close();
  await new Promise((r) => authServer.close(r));
  auth.close();
  try { fs.unlinkSync(storePath); } catch {}
});

await test("concurrent launches do not overspend session budget", async () => {
  // Session budget fits exactly one 1h A100 ($2.09), not two.
  const ctx = await setup({
    sessionBudgetMinor: 2_500_000,
    proxyOpts: { maxConcurrentPods: 2, maxDurationSeconds: 3600 }
  });
  try {
    const jobs = Array.from({ length: 8 }, (_, i) =>
      gql(
        ctx.proxyUrl,
        { query: LAUNCH_QUERY, variables: launchVars() },
        { idem: `concurrent_${i}`, session: "sess_concurrent", agent: "benten" }
      )
    );
    const outs = await Promise.all(jobs);
    const allowed = outs.filter((o) => o.headers.get("x-agent-decision") === "allowed");
    const refused = outs.filter((o) => o.headers.get("x-agent-decision") === "refused" || o.json.errors);
    assert.ok(allowed.length <= 1, `expected ≤1 launch, got ${allowed.length}`);
    assert.ok(refused.length >= 7);
    assert.ok(ctx.mock.stats().launches <= 1);

    // Also verify authorizer budget not overspent
    const bud = await fetch(`${ctx.authorizerUrl}/v1/sessions/sess_concurrent/budget`);
    const bj = await bud.json();
    const session = bj.scopes?.session;
    if (session) {
      assert.ok(
        session.committed_minor + session.held_minor <= session.limit_minor + (session.shutdown_reserve_minor || 0) + 1,
        `overspent: ${JSON.stringify(session)}`
      );
    }
  } finally {
    await ctx.cleanup();
  }
});

await test("pass-through myself query + balance floor registration", async () => {
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    proxyOpts: { balanceCapUsd: 8 }
  });
  try {
    const launch = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "balance_floor_1", extra: { "X-Agent-Balance-Cap-Usd": "8" } }
    );
    const podId = launch.json.data.podFindAndDeployOnDemand.id;

    const me = await gql(ctx.proxyUrl, {
      query: `{ myself { clientBalance currentSpendPerHr pods { id name desiredStatus costPerHr machine { gpuDisplayName } runtime { uptimeInSeconds ports { ip isIpPublic privatePort publicPort type } } } } }`
    });
    assert.equal(me.status, 200);
    assert.ok(typeof me.json.data.myself.clientBalance === "number");
    assert.ok(me.json.data.myself.pods.some((p) => p.id === podId));

    const tracked = ctx.proxy.store.getPod(podId);
    // Floor = 63.85 - 8 = 55.85 → minor
    assert.ok(tracked.balance_floor_minor != null);
    assert.equal(tracked.balance_floor_minor, Math.ceil(55.85 * 1_000_000));
  } finally {
    await ctx.cleanup();
  }
});

await test("agent terminate finalizes hold commit", async () => {
  const ctx = await setup({ sessionBudgetMinor: 20_000_000 });
  try {
    const launch = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "term_1" }
    );
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podId, 900);
    await gql(ctx.proxyUrl, {
      query: `query($id: String!) { pod(input: { podId: $id }) { id runtime { uptimeInSeconds } } }`,
      variables: { id: podId }
    });
    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });

    const term = await gql(ctx.proxyUrl, {
      query: `mutation($id: String!) { podTerminate(input: { podId: $id }) }`,
      variables: { id: podId }
    });
    assert.equal(term.status, 200);
    const tracked = ctx.proxy.store.getPod(podId);
    assert.equal(tracked.hard_stopped, true);
  } finally {
    await ctx.cleanup();
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`\nRunPod adapter: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
