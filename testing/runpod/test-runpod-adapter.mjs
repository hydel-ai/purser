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
import {
  createRunpodProxy, spendFromUptime, estimateGrantMinor, detectGraphqlOperations,
  withLaunchTag, podMatchesLaunchTag, podsListKnown, isKnownOk, makeLaunchTag, LAUNCH_TAG_PREFIX
} from "../../reference/runpod-proxy.mjs";
import { createMockRunpod, validateRunpodQuery } from "./mock-runpod.mjs";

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

await test("unit: tags, podsListKnown, mock schema rejects env subfields", async () => {
  assert.deepEqual(detectGraphqlOperations(LAUNCH_QUERY), ["podFindAndDeployOnDemand"]);
  const tag = makeLaunchTag();
  const tagged = withLaunchTag({ query: LAUNCH_QUERY, variables: launchVars() }, tag);
  assert.ok(tagged.variables.input.name.includes(`${LAUNCH_TAG_PREFIX}${tag}`));
  assert.equal(podMatchesLaunchTag({ name: tagged.variables.input.name }, tag), true);
  assert.equal(podsListKnown({
    status: 200, body: { data: { myself: { pods: [] } }, errors: [{ message: "x" }] }
  }), false);
  assert.equal(podsListKnown({ status: 500, body: { data: { myself: { pods: [] } } } }), false);
  assert.equal(podsListKnown({ status: 200, body: { data: { myself: { pods: [] } } } }), true);
  assert.equal(spendFromUptime({ uptimeSeconds: 3600, costPerHr: 2.09 }), 2_090_000);
  assert.equal(estimateGrantMinor({
    gpuTypeId: "NVIDIA A100 80GB PCIe", maxDurationSeconds: 3600
  }), 2_090_000);

  const bad = validateRunpodQuery(
    `{ myself { pods { id env { key value } } } }`
  );
  assert.equal(bad.ok, false);
  assert.match(bad.message, /env.*must not have a selection/i);
  const good = validateRunpodQuery(
    `{ myself { clientBalance pods { id name desiredStatus costPerHr runtime { uptimeInSeconds } } } }`
  );
  assert.equal(good.ok, true);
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

await test("pass-through: meter uses remembered key; 401 does not mark stopped", async () => {
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    mockOpts: { validApiKey: "test-runpod-key" }
  });
  try {
    const launch = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "passthru_key_1" }
    );
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    assert.equal(ctx.proxy.hasPodApiKey(podId), true);

    // Background meter with no explicit key must still terminate via remembered pass-through key.
    ctx.mock.setUptime(podId, 3600);
    await ctx.proxy.meterOnce({}); // no runpodKey — previously defaulted to "test-key" → 401
    let tracked = ctx.proxy.store.getPod(podId);
    assert.equal(tracked.hard_stopped, true);
    assert.equal(ctx.mock.getPod(podId).desiredStatus, "EXITED");

    // Fresh pod: failed terminate must leave tracking active
    const launch2 = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "passthru_key_2", session: "sess_benten_2" }
    );
    const podId2 = launch2.json.data.podFindAndDeployOnDemand.id;
    const fail = await ctx.proxy.hardStopPod(
      ctx.proxy.store.getPod(podId2),
      "wrong-key",
      "test",
      "forced_bad_key"
    );
    assert.equal(fail.ok, false);
    tracked = ctx.proxy.store.getPod(podId2);
    assert.equal(tracked.hard_stopped, false);
    assert.equal(ctx.mock.getPod(podId2).desiredStatus, "RUNNING");
    const failedSigs = ctx.proxy.store.listSignals({ sessionId: "sess_benten_2" })
      .filter((s) => s.kind === "hard_stop_failed");
    assert.ok(failedSigs.length >= 1);
  } finally {
    await ctx.cleanup();
  }
});

await test("balance floor set at launch and enforced when balance drops", async () => {
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    proxyOpts: { balanceCapUsd: 8 },
    mockOpts: { initialBalanceUsd: 63.85 }
  });
  try {
    const launch = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "floor_enforce_1" }
    );
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    const floor = ctx.proxy.store.getPod(podId).balance_floor_minor;
    assert.ok(floor != null, "floor from launch-time myself.clientBalance");
    assert.ok(Math.abs(floor - 55_850_000) < 1000);

    ctx.mock.setBalance(1);
    await gql(ctx.proxyUrl, {
      query: `{ myself { clientBalance pods { id desiredStatus costPerHr runtime { uptimeInSeconds } } } }`
    });
    assert.equal(ctx.proxy.store.getPod(podId).hard_stopped, true);
    assert.equal(ctx.mock.getPod(podId).desiredStatus, "EXITED");
  } finally {
    await ctx.cleanup();
  }
});

await test("hourly-rate ceiling refuses; client cannot raise max wall time", async () => {
  const ctx = await setup({
    sessionBudgetMinor: 50_000_000,
    proxyOpts: { maxHourlyRateUsd: 3.0, maxDurationSeconds: 3600 },
    mockOpts: { defaultCostPerHr: 5.0 }
  });
  try {
    // Estimate for unknown GPU uses maxCostPerHrUsd (3.5) > ceiling 3.0 → refuse before upstream
    const over = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars("NVIDIA Mystery GPU") },
      { idem: "hourly_over_1" }
    );
    assert.equal(over.status, 403);
    assert.equal(over.headers.get("x-agent-refusal-code"), "over_hourly_rate");
    assert.equal(ctx.mock.stats().launches, 0);

    // Known A100 estimate 2.09 is under ceiling, but mock returns costPerHr 5 → terminate + refuse
    const ctx2 = await setup({
      sessionBudgetMinor: 50_000_000,
      proxyOpts: { maxHourlyRateUsd: 3.0, maxDurationSeconds: 3600, maxCostPerHrUsd: 2.09 },
      mockOpts: { defaultCostPerHr: 5.0 }
    });
    try {
      const actualOver = await gql(
        ctx2.proxyUrl,
        { query: LAUNCH_QUERY, variables: launchVars() },
        { idem: "hourly_actual_1" }
      );
      assert.equal(actualOver.status, 403);
      assert.equal(actualOver.headers.get("x-agent-refusal-code"), "over_hourly_rate");
      assert.ok(ctx2.mock.stats().terminates >= 1);
    } finally {
      await ctx2.cleanup();
    }

    // Client header cannot raise wall time above policy 3600
    const ctx3 = await setup({
      sessionBudgetMinor: 50_000_000,
      proxyOpts: { maxDurationSeconds: 3600 }
    });
    try {
      const launch = await gql(
        ctx3.proxyUrl,
        { query: LAUNCH_QUERY, variables: launchVars() },
        { idem: "wall_clamp_1", extra: { "X-Agent-Max-Duration-Seconds": "18000" } }
      );
      const podId = launch.json.data.podFindAndDeployOnDemand.id;
      const tracked = ctx3.proxy.store.getPod(podId);
      assert.equal(tracked.max_duration_seconds, 3600);
    } finally {
      await ctx3.cleanup();
    }
  } finally {
    await ctx.cleanup();
  }
});

await test("reconcile: external pod blocks launch; external kill releases hold", async () => {
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    proxyOpts: { maxConcurrentPods: 1 }
  });
  try {
    ctx.mock.seedPod({ id: "pod_external_alive" });
    const blocked = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "recon_block_1" }
    );
    assert.equal(blocked.status, 403);
    assert.equal(blocked.headers.get("x-agent-decision"), "refused");
    assert.equal(ctx.mock.stats().launches, 0);

    ctx.mock.removePod("pod_external_alive");
    const launch = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "recon_launch_1" }
    );
    assert.equal(launch.headers.get("x-agent-decision"), "allowed");
    const podId = launch.json.data.podFindAndDeployOnDemand.id;

    // External termination frees the hold so the next launch works
    ctx.mock.removePod(podId);
    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(ctx.proxy.store.getPod(podId).hard_stopped, true);

    const again = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "recon_launch_2", session: "sess_benten_recon2" }
    );
    assert.equal(again.headers.get("x-agent-decision"), "allowed", JSON.stringify(again.json));
  } finally {
    await ctx.cleanup();
  }
});

await test("concurrency is per principal across sessions", async () => {
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    proxyOpts: { maxConcurrentPods: 1 }
  });
  try {
    const a = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "prin_a", session: "sess_a", principal: "user_alice" }
    );
    assert.equal(a.headers.get("x-agent-decision"), "allowed");
    const b = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "prin_b", session: "sess_b", principal: "user_alice" }
    );
    assert.equal(b.status, 403);
    assert.equal(b.headers.get("x-agent-decision"), "refused");
  } finally {
    await ctx.cleanup();
  }
});

await test("metering uses fresh uptime on timer (not stale watermark)", async () => {
  const ctx = await setup({ sessionBudgetMinor: 20_000_000 });
  try {
    const launch = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "fresh_meter_1" }
    );
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podId, 600);
    await gql(ctx.proxyUrl, {
      query: `query($id: String!) { pod(input: { podId: $id }) { id runtime { uptimeInSeconds } } }`,
      variables: { id: podId }
    });
    assert.equal(ctx.proxy.store.getPod(podId).last_uptime_seconds, 600);

    // Advance remote uptime without another client poll; meterOnce must re-fetch.
    ctx.mock.setUptime(podId, 1800);
    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    const tracked = ctx.proxy.store.getPod(podId);
    assert.equal(tracked.last_uptime_seconds, 1800);
    assert.equal(
      tracked.checkpointed_minor,
      spendFromUptime({ uptimeSeconds: 1800, costPerHr: 2.09 })
    );
  } finally {
    await ctx.cleanup();
  }
});

await test("early checkpoint does not false-trigger budget_low with most budget left", async () => {
  const ctx = await setup({
    sessionBudgetMinor: 25_000_000,
    policyOverrides: {
      defaults: {
        per_session_minor: 25_000_000,
        low_budget_threshold_pct: 15,
        low_runway_seconds: 600,
        shutdown_reserve_minor: 500_000
      }
    },
    proxyOpts: { maxDurationSeconds: 3600 }
  });
  try {
    const launch = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars("NVIDIA H100 NVL") },
      { idem: "budget_low_noise_1" }
    );
    assert.equal(launch.headers.get("x-agent-decision"), "allowed");
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    // Tiny early uptime → previously inflated session-age burn → false warn with ~$22 left
    ctx.mock.setUptime(podId, 30);
    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    const bud = await fetch(`${ctx.authorizerUrl}/v1/sessions/sess_benten_1/budget?agent_id=benten`);
    const bj = await bud.json();
    assert.ok(bj.scopes?.session?.remaining_minor > 20_000_000, JSON.stringify(bj.scopes?.session));
    assert.notEqual(bj.budget_state, "warn");
    assert.equal(bj.budget_low, false);
  } finally {
    await ctx.cleanup();
  }
});

await test("parallel launches: at most one succeeds with maxConcurrentPods=1", async () => {
  const ctx = await setup({
    sessionBudgetMinor: 50_000_000,
    proxyOpts: { maxConcurrentPods: 1, maxDurationSeconds: 3600 }
  });
  try {
    const outs = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
          idem: `race_${i}`, session: "sess_race", principal: "user_race"
        })
      )
    );
    const allowed = outs.filter((o) => o.headers.get("x-agent-decision") === "allowed");
    assert.equal(allowed.length, 1, `expected exactly 1 launch, got ${allowed.length}`);
    assert.equal(ctx.mock.stats().launches, 1);
    assert.equal(ctx.proxy.store.countActivePods({ principalId: "user_race" }), 1);
  } finally {
    await ctx.cleanup();
  }
});

await test("restart: degraded status, refuse launch until key rehydrated via status", async () => {
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    mockOpts: { validApiKey: "test-runpod-key" }
  });
  try {
    const launch = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "restart_1", principal: "user_restart" }
    );
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    ctx.proxy.clearPassThroughKeys(); // simulate process restart
    await ctx.proxy.recover(""); // no held key
    const enf = ctx.proxy.enforcementStatus();
    assert.equal(enf.enforcement_degraded, true);
    assert.ok(enf.pods_missing_api_key.includes(podId));
    assert.ok(
      ctx.proxy.store.listSignals({ kind: "enforcement_degraded", unackedOnly: true }).length >= 1
    );

    const status = await fetch(`${ctx.proxyUrl}/v1/runpod/status?session_id=sess_benten_1`);
    const st = await status.json();
    assert.equal(st.enforcement_degraded, true);

    const blocked = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "restart_block", session: "sess_restart_2", principal: "user_restart" }
    );
    assert.equal(blocked.status, 403);
    assert.equal(blocked.headers.get("x-agent-refusal-code"), "enforcement_degraded");

    // Rehydrate via status with Bearer (not a launch)
    await fetch(`${ctx.proxyUrl}/v1/runpod/status?session_id=sess_benten_1`, {
      headers: { Authorization: "Bearer test-runpod-key" }
    });
    assert.equal(ctx.proxy.enforcementStatus().enforcement_degraded, false);
    assert.equal(
      ctx.proxy.store.listSignals({ kind: "enforcement_degraded", unackedOnly: true }).length,
      0,
      "enforcement_degraded signals must be acked once keys return"
    );

    // Rehydrated key can still meter the surviving pod
    ctx.mock.setUptime(podId, 90);
    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.ok(ctx.proxy.store.getPod(podId).checkpointed_minor > 0);

    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podId), "test-runpod-key", "test", "cleanup");
    const ok = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "restart_ok", session: "sess_restart_3", principal: "user_restart" }
    );
    assert.equal(ok.headers.get("x-agent-decision"), "allowed");
  } finally {
    await ctx.cleanup();
  }
});

await test("over-hourly terminate failure keeps pod tracked with hard_stop_failed retry", async () => {
  let now = Date.now();
  const auth = createAuthorizer({
    policy: policyFixture({ defaults: { per_session_minor: 50_000_000 } }),
    dbPath: ":memory:"
  });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod({ defaultCostPerHr: 5.0 });
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  let rejectTerminate = true;
  const fetchImpl = async (url, opts) => {
    if (String(url).includes("/graphql") && opts?.body && rejectTerminate) {
      const body = JSON.parse(opts.body);
      if (/podTerminate|podStop/.test(body.query || "")) {
        return new Response(JSON.stringify({ errors: [{ message: "unauthorized" }] }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
    }
    return globalThis.fetch(url, opts);
  };
  const storePath = path.join(os.tmpdir(), `purser-overprice-${Date.now()}.sqlite`);
  const proxy = createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath,
    operatorToken: auth.operatorToken,
    autoMeter: false,
    maxHourlyRateUsd: 3.0,
    maxCostPerHrUsd: 2.09,
    maxDurationSeconds: 3600,
    fetchImpl,
    nowFn: () => now
  });
  const { address } = await proxy.start(0, "127.0.0.1");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  try {
    const out = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "overprice_fail" });
    assert.equal(out.status, 403);
    assert.equal(out.headers.get("x-agent-refusal-code"), "over_hourly_rate");
    assert.equal(out.headers.get("x-purser-launch"), "hourly_rate_exceeded_stop_pending");
    const podId = out.headers.get("x-purser-pod-id");
    assert.ok(podId);
    assert.equal(proxy.store.getPod(podId).hard_stopped, false);
    assert.ok(proxy.pendingStops.has(podId));
    assert.ok(proxy.store.listSignals({ sessionId: "sess_benten_1" }).some((s) => s.kind === "hard_stop_failed"));

    // Restart drops in-memory map; durable pending_stops must resume after recover.
    await proxy.close();
    rejectTerminate = false;
    now += 60_000;
    const proxy2 = createRunpodProxy({
      authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
      upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
      storePath,
      operatorToken: auth.operatorToken,
      autoMeter: false,
      maxHourlyRateUsd: 3.0,
      maxCostPerHrUsd: 2.09,
      fetchImpl,
      nowFn: () => now
    });
    await proxy2.start(0, "127.0.0.1");
    assert.ok(proxy2.pendingStops.has(podId), "pending stop reloaded from sqlite");
    await proxy2.recover("test-runpod-key");
    assert.equal(proxy2.store.getPod(podId).hard_stopped, true);
    await proxy2.close();
  } finally {
    await mock.close();
    await new Promise((r) => authServer.close(r));
    auth.close();
    try { fs.unlinkSync(storePath); } catch {}
  }
});

await test("hosted service uses ephemeral port (port 0 not coerced to 8790)", async () => {
  const { createHostedService } = await import("../../hosted/server.mjs");
  const mock = createMockRunpod({ validApiKey: "test-runpod-key" });
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  const dataDir = path.join(os.tmpdir(), `purser-hosted-port-${Date.now()}`);
  fs.mkdirSync(dataDir, { recursive: true });
  const svc = await createHostedService({
    port: 0,
    policyPath: path.join(root, "examples/policy-default.json"),
    dataDir,
    autoMeter: false,
    runpodUpstream: `http://127.0.0.1:${mockAddr.port}/graphql`,
    runpodProxyOpts: { autoMeter: false, storePath: path.join(dataDir, "pods.sqlite") },
    mockOpenai: true,
    operatorToken: "op_test_hosted"
  });
  try {
    assert.notEqual(svc.port, 0);
    assert.notEqual(svc.port, 8790); // must not fall back when 0 was requested
    const res = await fetch(`http://127.0.0.1:${svc.port}/health`);
    assert.equal(res.status, 200);
  } finally {
    await svc.close();
    await mock.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }
});

await test("upstream timeout fails closed (503) and keeps holds", async () => {
  const auth = createAuthorizer({
    policy: policyFixture({ defaults: { per_session_minor: 20_000_000 } }),
    dbPath: ":memory:"
  });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod();
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  let hangMyself = false;
  const fetchImpl = async (url, opts) => {
    if (hangMyself && String(url).includes("/graphql") && opts?.body) {
      const body = JSON.parse(opts.body);
      if (/\bmyself\b/.test(body.query || "") && !/podFindAndDeployOnDemand/.test(body.query || "")) {
        await new Promise(() => {}); // never resolves — aborted by timeout
      }
    }
    return globalThis.fetch(url, opts);
  };
  const storePath = path.join(os.tmpdir(), `purser-timeout-${Date.now()}.sqlite`);
  const proxy = createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath,
    operatorToken: auth.operatorToken,
    autoMeter: false,
    upstreamTimeoutMs: 50,
    fetchImpl
  });
  const { address } = await proxy.start(0, "127.0.0.1");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  try {
    const launch = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "timeout_1" });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    hangMyself = true;
    const blocked = await gql(
      proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars() },
      { idem: "timeout_2", session: "sess_timeout_2" }
    );
    assert.equal(blocked.status, 503);
    assert.equal(blocked.headers.get("x-agent-refusal-code"), "reconcile_unavailable");
    assert.equal(proxy.store.getPod(podId).hard_stopped, false);
  } finally {
    hangMyself = false;
    await proxy.close();
    await mock.close();
    await new Promise((r) => authServer.close(r));
    auth.close();
    try { fs.unlinkSync(storePath); } catch {}
  }
});

await test("stale myself cannot finalize a replacement pod (epoch + lock)", async () => {
  const auth = createAuthorizer({
    policy: policyFixture({ defaults: { per_session_minor: 50_000_000 } }),
    dbPath: ":memory:"
  });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod();
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  const waiters = [];
  const releaseAll = () => { while (waiters.length) waiters.shift()(); };
  let delayMyself = false;
  let stalePodsPayload = null;
  const fetchImpl = async (url, opts) => {
    const q = opts?.body ? JSON.parse(opts.body).query || "" : "";
    if (delayMyself && String(url).includes("graphql") && /\bmyself\b/.test(q) && /pods/.test(q)) {
      await new Promise((r) => waiters.push(r));
      if (stalePodsPayload) {
        return new Response(JSON.stringify({
          data: { myself: { id: "u", clientBalance: 50, currentSpendPerHr: 0, pods: stalePodsPayload } }
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
    }
    return globalThis.fetch(url, opts);
  };
  const storePath = path.join(os.tmpdir(), `purser-stale-${Date.now()}.sqlite`);
  const proxy = createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath, operatorToken: auth.operatorToken, autoMeter: false, maxConcurrentPods: 1, fetchImpl
  });
  const { address } = await proxy.start(0, "127.0.0.1");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  try {
    const a = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "stale_a" });
    const podA = a.json.data.podFindAndDeployOnDemand.id;
    delayMyself = true;
    stalePodsPayload = [];
    const myselfP = gql(proxyUrl, { query: `{ myself { clientBalance pods { id desiredStatus } } }` });
    await new Promise((r) => setTimeout(r, 30));
    await proxy.hardStopPod(proxy.store.getPod(podA), "test-runpod-key", "t", "replace");
    mock.removePod(podA);
    const launchP = gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "stale_b" });
    await new Promise((r) => setTimeout(r, 30));
    delayMyself = false;
    releaseAll();
    const b = await launchP;
    const podB = b.json.data.podFindAndDeployOnDemand.id;
    await myselfP;
    assert.equal(proxy.store.getPod(podB).hard_stopped, false);
    const staleRec = await proxy.reconcile("test-runpod-key", "t", { gen: 0 });
    assert.equal(staleRec.error, "stale_snapshot");
    assert.equal(proxy.store.getPod(podB).hard_stopped, false);
  } finally {
    delayMyself = false;
    releaseAll();
    await proxy.close();
    await mock.close();
    await new Promise((r) => authServer.close(r));
    auth.close();
    try { fs.unlinkSync(storePath); } catch {}
  }
});

await test("read failures are UNKNOWN: 401, missing/null pods, errors+empty list", async () => {
  const auth = createAuthorizer({
    policy: policyFixture({ defaults: { per_session_minor: 20_000_000 } }),
    dbPath: ":memory:"
  });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod();
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  let mode = "ok"; // ok | pod401 | nullPods | errorsEmpty
  const fetchImpl = async (url, opts) => {
    if (String(url).includes("/graphql") && opts?.body) {
      const q = JSON.parse(opts.body).query || "";
      if (mode === "pod401" && /\bpod\s*\(/.test(q) && !/podFindAndDeploy|podTerminate/.test(q)) {
        return new Response(JSON.stringify({ errors: [{ message: "unauthorized" }] }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      if ((mode === "nullPods" || mode === "errorsEmpty") && /\bmyself\b/.test(q) && /pods/.test(q)) {
        const pods = mode === "nullPods" ? null : [];
        const body = {
          data: { myself: { id: "u", clientBalance: 10, currentSpendPerHr: 0, pods } },
          ...(mode === "errorsEmpty" ? { errors: [{ message: "partial failure" }] } : {})
        };
        return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      }
    }
    return globalThis.fetch(url, opts);
  };
  const storePath = path.join(os.tmpdir(), `purser-unk-${Date.now()}.sqlite`);
  const proxy = createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath,
    operatorToken: auth.operatorToken,
    autoMeter: false,
    fetchImpl
  });
  const { address } = await proxy.start(0, "127.0.0.1");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  try {
    const launch = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "unk_1" });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;

    await gql(proxyUrl, { query: `{ myself { clientBalance } }` });
    assert.equal(proxy.store.getPod(podId).hard_stopped, false);

    mode = "pod401";
    await proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(proxy.store.getPod(podId).hard_stopped, false);

    mode = "errorsEmpty";
    await gql(proxyUrl, { query: `{ myself { clientBalance pods { id desiredStatus } } }` });
    await proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(proxy.store.getPod(podId).hard_stopped, false);

    mode = "nullPods";
    const blocked = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "unk_null", session: "sess_null_pods"
    });
    assert.equal(blocked.status, 503);
    assert.equal(proxy.store.getPod(podId).hard_stopped, false);
  } finally {
    await proxy.close();
    await mock.close();
    await new Promise((r) => authServer.close(r));
    auth.close();
    try { fs.unlinkSync(storePath); } catch {}
  }
});

await test("lost launch: immediate adopt; retry pending; release after clean misses", async () => {
  const auth = createAuthorizer({
    policy: policyFixture({ defaults: { per_session_minor: 50_000_000 } }),
    dbPath: ":memory:"
  });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod();
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  let mode = "adopt"; // adopt | pending | none
  let now = Date.now();
  const fetchImpl = async (url, opts) => {
    if (String(url).includes("/graphql") && opts?.body) {
      const q = JSON.parse(opts.body).query || "";
      if (/podFindAndDeployOnDemand/.test(q)) {
        if (mode === "adopt") await globalThis.fetch(url, opts); // create then drop response
        throw Object.assign(new Error("upstream_timeout"), { name: "AbortError" });
      }
    }
    return globalThis.fetch(url, opts);
  };
  const storePath = path.join(os.tmpdir(), `purser-lost-${Date.now()}.sqlite`);
  const mk = (extra = {}) => createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath, operatorToken: auth.operatorToken, autoMeter: false, fetchImpl, nowFn: () => now,
    maxConcurrentPods: 4, pendingLaunchMisses: 2, pendingLaunchGraceMs: 30_000, ...extra
  });
  const proxy = mk();
  const { address } = await proxy.start(0, "127.0.0.1");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  try {
    // 1) Pod created but response lost → adopt via myself name tag
    mode = "adopt";
    const out = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "lost_adopt" });
    assert.equal(out.headers.get("x-agent-decision"), "allowed", JSON.stringify(out.json));
    assert.equal(out.headers.get("x-purser-launch"), "adopted_after_lost_response");
    const podId = out.json.data?.podFindAndDeployOnDemand?.id || out.headers.get("x-purser-pod-id");
    assert.ok(podId);
    mock.setUptime(podId, 120);
    await proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.ok(proxy.store.getPod(podId).checkpointed_minor > 0);

    // 2) Response lost and myself not yet ready → pending; later reconcile adopts
    mode = "pending";
    const lost = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "lost_pend", session: "sess_pend", principal: "user_pend"
    });
    assert.equal(lost.status, 503);
    assert.equal(lost.headers.get("x-purser-launch"), "response_lost_hold_kept");
    const tag = lost.json.errors?.[0]?.extensions?.launch_tag;
    assert.ok(tag);
    assert.ok(proxy.pendingLaunches.has(tag));
    mock.seedPod({ name: `benten-eval${LAUNCH_TAG_PREFIX}${tag}`, costPerHr: 2.09 });
    mode = "none";
    await proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(proxy.pendingLaunches.has(tag), false);
    const adopted = proxy.store.listActivePods().find((p) => p.metadata?.launch_tag === tag);
    assert.ok(adopted);

    // 3) No pod ever appears → release after 2 clean misses spanning ≥30s
    mode = "pending";
    const gone = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "lost_gone", session: "sess_gone", principal: "user_gone"
    });
    const tag2 = gone.json.errors?.[0]?.extensions?.launch_tag;
    const hold2 = gone.headers.get("x-agent-hold-id");
    assert.ok(proxy.pendingLaunches.has(tag2));
    mode = "none";
    await proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(proxy.pendingLaunches.get(tag2)?.cleanMisses, 1);
    now += 31_000;
    await proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(proxy.pendingLaunches.has(tag2), false);
    assert.equal(proxy.store.listActivePods().some((p) => p.hold_id === hold2), false);
  } finally {
    await proxy.close();
    await mock.close();
    await new Promise((r) => authServer.close(r));
    auth.close();
    try { fs.unlinkSync(storePath); } catch {}
  }
});

await test("adoptKey caches verification; kill joins in-flight terminate", async () => {
  const auth = createAuthorizer({
    policy: policyFixture({ defaults: { per_session_minor: 20_000_000 } }),
    dbPath: ":memory:"
  });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod({ validApiKey: "test-runpod-key" });
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  let myselfIdQueries = 0;
  const terminateWaiters = [];
  const fetchImpl = async (url, opts) => {
    if (String(url).includes("/graphql") && opts?.body) {
      const q = JSON.parse(opts.body).query || "";
      if (/myself\s*\{\s*id\s*\}/.test(q.replace(/\s+/g, " ")) || /\{\s*myself\s*\{\s*id\s*\}\s*\}/.test(q)) {
        myselfIdQueries += 1;
      }
      if (/podTerminate|podStop/.test(q)) {
        await new Promise((r) => terminateWaiters.push(r));
        return globalThis.fetch(url, opts);
      }
    }
    return globalThis.fetch(url, opts);
  };
  const storePath = path.join(os.tmpdir(), `purser-cachekill-${Date.now()}.sqlite`);
  const proxy = createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath,
    operatorToken: auth.operatorToken,
    autoMeter: false,
    fetchImpl
  });
  const { address } = await proxy.start(0, "127.0.0.1");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  try {
    const launch = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "cache_1" });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    await gql(proxyUrl, { query: `{ myself { clientBalance } }` });
    const afterFirstAdopt = myselfIdQueries;
    assert.ok(afterFirstAdopt >= 1, "first adopt verifies key");
    await gql(proxyUrl, { query: `{ myself { clientBalance } }` });
    await fetch(`${proxyUrl}/v1/runpod/status`, { headers: { Authorization: "Bearer test-runpod-key" } });
    assert.equal(myselfIdQueries, afterFirstAdopt, "verified key must not re-query myself { id }");

    const p = proxy.store.getPod(podId);
    const stopP = proxy.hardStopPod(p, "test-runpod-key", "t", "test");
    await new Promise((r) => setTimeout(r, 20));
    const killP = fetch(`${proxyUrl}/v1/runpod/pods/${encodeURIComponent(podId)}/kill`, {
      method: "POST",
      headers: { "X-Operator-Token": auth.operatorToken }
    });
    await new Promise((r) => setTimeout(r, 20));
    while (terminateWaiters.length) terminateWaiters.shift()();
    const [stopResult, killRes] = await Promise.all([stopP, killP]);
    const kj = await killRes.json();
    assert.equal(stopResult.ok, true);
    assert.equal(killRes.status, 200, JSON.stringify(kj));
    assert.equal(kj.ok, true);
    assert.equal(proxy.store.getPod(podId).hard_stopped, true);
  } finally {
    while (terminateWaiters.length) terminateWaiters.shift()();
    await proxy.close();
    await mock.close();
    await new Promise((r) => authServer.close(r));
    auth.close();
    try { fs.unlinkSync(storePath); } catch {}
  }
});

await test("reconcile failure refuses launch and does not release holds", async () => {
  const auth = createAuthorizer({
    policy: policyFixture({ defaults: { per_session_minor: 20_000_000 } }),
    dbPath: ":memory:"
  });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod();
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  let breakMyself = false;
  const fetchImpl = async (url, opts) => {
    if (breakMyself && String(url).includes("/graphql") && opts?.body) {
      const q = JSON.parse(opts.body).query || "";
      if (/\bmyself\b/.test(q) && /pods/.test(q)) {
        return new Response("upstream down", { status: 502 });
      }
    }
    return globalThis.fetch(url, opts);
  };
  const storePath = path.join(os.tmpdir(), `purser-reconfail-${Date.now()}.sqlite`);
  const proxy = createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath, operatorToken: auth.operatorToken, autoMeter: false, fetchImpl
  });
  const { address } = await proxy.start(0, "127.0.0.1");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  try {
    const ok = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "rf_ok" });
    const id = ok.json.data.podFindAndDeployOnDemand.id;
    breakMyself = true;
    const blocked = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "rf_block", session: "sess_rf"
    });
    assert.equal(blocked.status, 503);
    assert.equal(blocked.headers.get("x-agent-refusal-code"), "reconcile_unavailable");
    assert.equal(proxy.store.getPod(id).hard_stopped, false);
  } finally {
    await proxy.close();
    await mock.close();
    await new Promise((r) => authServer.close(r));
    auth.close();
    try { fs.unlinkSync(storePath); } catch {}
  }
});

await test("pending stops persist across restart and resume when key returns", async () => {
  let now = Date.now();
  const auth = createAuthorizer({
    policy: policyFixture({ defaults: { per_session_minor: 50_000_000 } }),
    dbPath: ":memory:"
  });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod({ defaultCostPerHr: 5.0 });
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  let rejectTerminate = true;
  const fetchImpl = async (url, opts) => {
    if (String(url).includes("/graphql") && opts?.body && rejectTerminate) {
      const body = JSON.parse(opts.body);
      if (/podTerminate|podStop/.test(body.query || "")) {
        return new Response(JSON.stringify({ errors: [{ message: "unauthorized" }] }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
    }
    return globalThis.fetch(url, opts);
  };
  const storePath = path.join(os.tmpdir(), `purser-pendstop-${Date.now()}.sqlite`);
  const mk = (extra = {}) => createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath, operatorToken: auth.operatorToken, autoMeter: false,
    maxHourlyRateUsd: 3.0, maxCostPerHrUsd: 2.09, fetchImpl, nowFn: () => now, ...extra
  });
  const proxy1 = mk();
  const { address: a1 } = await proxy1.start(0, "127.0.0.1");
  const out = await gql(`http://127.0.0.1:${a1.port}`, { query: LAUNCH_QUERY, variables: launchVars() }, {
    idem: "pend_stop_1"
  });
  const podId = out.headers.get("x-purser-pod-id");
  assert.ok(proxy1.pendingStops.has(podId));
  await proxy1.close();
  rejectTerminate = false;
  now += 60_000;
  const proxy2 = mk();
  await proxy2.start(0, "127.0.0.1");
  assert.ok(proxy2.pendingStops.has(podId));
  await proxy2.recover("test-runpod-key");
  assert.equal(proxy2.store.getPod(podId).hard_stopped, true);
  await proxy2.close();
  await mock.close();
  await new Promise((r) => authServer.close(r));
  auth.close();
  try { fs.unlinkSync(storePath); } catch {}
});

await test("terminate network error emits hard_stop_failed; overlapping stops dedupe", async () => {
  const auth = createAuthorizer({
    policy: policyFixture({ defaults: { per_session_minor: 20_000_000 } }),
    dbPath: ":memory:"
  });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod();
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  let terminateCalls = 0;
  const waiters = [];
  const fetchImpl = async (url, opts) => {
    if (String(url).includes("/graphql") && opts?.body && /podTerminate|podStop/.test(JSON.parse(opts.body).query || "")) {
      terminateCalls += 1;
      await new Promise((r) => waiters.push(r));
      throw new TypeError("network down");
    }
    return globalThis.fetch(url, opts);
  };
  const storePath = path.join(os.tmpdir(), `purser-netterm-${Date.now()}.sqlite`);
  const proxy = createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath, operatorToken: auth.operatorToken, autoMeter: false, fetchImpl
  });
  const { address } = await proxy.start(0, "127.0.0.1");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  try {
    const out = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "netterm_1" });
    const id = out.json.data.podFindAndDeployOnDemand.id;
    const p = proxy.store.getPod(id);
    const a = proxy.hardStopPod(p, "test-runpod-key", "t", "test_net");
    const b = proxy.hardStopPod(p, "test-runpod-key", "t", "test_net");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(terminateCalls, 1);
    while (waiters.length) waiters.shift()();
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.ok, false);
    assert.equal(rb.ok, false);
    assert.equal(ra.reason, rb.reason);
    assert.equal(proxy.store.getPod(id).hard_stopped, false);
    assert.ok(proxy.store.listSignals({ sessionId: "sess_benten_1" }).some((s) =>
      s.kind === "hard_stop_failed" && s.payload?.network_error
    ));
  } finally {
    while (waiters.length) waiters.shift()();
    await proxy.close();
    await mock.close();
    await new Promise((r) => authServer.close(r));
    auth.close();
    try { fs.unlinkSync(storePath); } catch {}
  }
});

await test("HTTP 500 empty pods list is UNKNOWN (does not finalize)", async () => {
  const auth = createAuthorizer({
    policy: policyFixture({ defaults: { per_session_minor: 20_000_000 } }),
    dbPath: ":memory:"
  });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod();
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  let poison = false;
  const fetchImpl = async (url, opts) => {
    if (poison && String(url).includes("/graphql") && opts?.body && /\bmyself\b/.test(JSON.parse(opts.body).query || "")) {
      return new Response(JSON.stringify({
        data: { myself: { id: "u", clientBalance: 10, pods: [] } }
      }), { status: 500, headers: { "Content-Type": "application/json" } });
    }
    return globalThis.fetch(url, opts);
  };
  const storePath = path.join(os.tmpdir(), `purser-http500-${Date.now()}.sqlite`);
  const proxy = createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath, operatorToken: auth.operatorToken, autoMeter: false, fetchImpl
  });
  const { address } = await proxy.start(0, "127.0.0.1");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  try {
    const launch = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "h500_1" });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    poison = true;
    await gql(proxyUrl, { query: `{ myself { clientBalance pods { id desiredStatus } } }` });
    await proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(proxy.store.getPod(podId).hard_stopped, false);
  } finally {
    await proxy.close();
    await mock.close();
    await new Promise((r) => authServer.close(r));
    auth.close();
    try { fs.unlinkSync(storePath); } catch {}
  }
});

await test("wrong bearer on status does not replace a working pass-through key", async () => {
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    mockOpts: { validApiKey: "test-runpod-key" }
  });
  try {
    const launch = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "keyswap_1" });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    assert.equal(ctx.proxy.hasPodApiKey(podId), true);

    await fetch(`${ctx.proxyUrl}/v1/runpod/status?session_id=sess_benten_1`, {
      headers: { Authorization: "Bearer wrong-key" }
    });
    assert.equal(ctx.proxy.hasPodApiKey(podId), true, "good key must remain after rejected adopt");

    // Meter with remembered key still works
    ctx.mock.setUptime(podId, 100);
    await ctx.proxy.meterOnce({});
    assert.equal(ctx.proxy.store.getPod(podId).hard_stopped, false);
    assert.ok(ctx.proxy.store.getPod(podId).last_uptime_seconds >= 100);
  } finally {
    await ctx.cleanup();
  }
});

await test("adopted pod wall time starts at pend.createdAtMs (not adoption time)", async () => {
  const auth = createAuthorizer({
    policy: policyFixture({ defaults: { per_session_minor: 50_000_000 } }),
    dbPath: ":memory:"
  });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod();
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  let now = Date.now();
  const fetchImpl = async (url, opts) => {
    if (String(url).includes("/graphql") && opts?.body) {
      const q = JSON.parse(opts.body).query || "";
      if (/podFindAndDeployOnDemand/.test(q)) {
        throw Object.assign(new Error("upstream_timeout"), { name: "AbortError" });
      }
    }
    return globalThis.fetch(url, opts);
  };
  const storePath = path.join(os.tmpdir(), `purser-walladopt-${Date.now()}.sqlite`);
  const proxy = createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath, operatorToken: auth.operatorToken, autoMeter: false, fetchImpl,
    nowFn: () => now, maxDurationSeconds: 600, maxConcurrentPods: 4
  });
  const { address } = await proxy.start(0, "127.0.0.1");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  try {
    const lost = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "wall_adopt", session: "sess_wall_adopt", principal: "user_wall_adopt"
    });
    const tag = lost.json.errors?.[0]?.extensions?.launch_tag;
    const createdAt = proxy.pendingLaunches.get(tag).createdAtMs;
    now += 650_000; // 650s after a 600s max wall
    mock.seedPod({ name: `job${LAUNCH_TAG_PREFIX}${tag}`, costPerHr: 2.09 });
    await proxy.meterOnce({});
    const rows = proxy.store.db.prepare(
      "SELECT hard_stopped, started_at_ms, metadata_json FROM tracked_pods"
    ).all();
    const row = rows.find((r) => JSON.parse(r.metadata_json || "{}").launch_tag === tag);
    assert.ok(row);
    assert.equal(row.started_at_ms, createdAt, "started_at must be launch time");
    assert.equal(row.hard_stopped, 1, "wall time past max must hard-stop on adopt");
  } finally {
    await proxy.close();
    await mock.close();
    await new Promise((r) => authServer.close(r));
    auth.close();
    try { fs.unlinkSync(storePath); } catch {}
  }
});

await test("gpuCount: estimate ×N; RunPod costPerHr is pod-total (no double-count)", async () => {
  // A100 unit 2.09 × 2 GPUs = 4.18 estimated; ceiling 5 → allow.
  // If post-create wrongly did costPerHr×gpuCount (4.18×2), it would refuse.
  const ctx = await setup({
    sessionBudgetMinor: 50_000_000,
    proxyOpts: { maxHourlyRateUsd: 5.0, maxCostPerHrUsd: 2.09, maxConcurrentPods: 2 },
    mockOpts: { defaultCostPerHr: 2.09 }
  });
  try {
    const out = await gql(
      ctx.proxyUrl,
      { query: LAUNCH_QUERY, variables: launchVars("NVIDIA A100 80GB PCIe", { gpuCount: 2 }) },
      { idem: "gpu2_ok" }
    );
    assert.equal(out.headers.get("x-agent-decision"), "allowed", JSON.stringify(out.json));
    const podId = out.json.data.podFindAndDeployOnDemand.id;
    assert.equal(out.json.data.podFindAndDeployOnDemand.costPerHr, 4.18);
    assert.equal(ctx.proxy.store.getPod(podId).cost_per_hr, 4.18);
    assert.equal(ctx.proxy.store.getPod(podId).hard_stopped, false);

    // Same pod-total over ceiling on adoption path
    const auth = createAuthorizer({
      policy: policyFixture({ defaults: { per_session_minor: 50_000_000 } }),
      dbPath: ":memory:"
    });
    const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
    const mock = createMockRunpod({ defaultCostPerHr: 2.09 });
    const { address: mockAddr } = await mock.start(0, "127.0.0.1");
    const fetchImpl = async (url, opts) => {
      if (String(url).includes("/graphql") && opts?.body) {
        const q = JSON.parse(opts.body).query || "";
        if (/podFindAndDeployOnDemand/.test(q)) {
          throw Object.assign(new Error("upstream_timeout"), { name: "AbortError" });
        }
      }
      return globalThis.fetch(url, opts);
    };
    const storePath = path.join(os.tmpdir(), `purser-gpuadopt-${Date.now()}.sqlite`);
    const proxy = createRunpodProxy({
      authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
      upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
      storePath, operatorToken: auth.operatorToken, autoMeter: false, fetchImpl,
      maxHourlyRateUsd: 5.0, maxCostPerHrUsd: 2.09, maxConcurrentPods: 4
    });
    const { address } = await proxy.start(0, "127.0.0.1");
    const proxyUrl = `http://127.0.0.1:${address.port}`;
    try {
      const lost = await gql(
        proxyUrl,
        { query: LAUNCH_QUERY, variables: launchVars("NVIDIA A100 80GB PCIe", { gpuCount: 2 }) },
        { idem: "gpu2_adopt", session: "sess_gpu2", principal: "user_gpu2" }
      );
      // Estimate 4.18 < 5 → pending allowed
      assert.equal(lost.status, 503);
      const tag = lost.json.errors?.[0]?.extensions?.launch_tag;
      mock.seedPod({ name: `job${LAUNCH_TAG_PREFIX}${tag}`, costPerHr: 6 }); // pod-total over ceiling
      await proxy.meterOnce({});
      const row = proxy.store.db.prepare(
        "SELECT hard_stopped, cost_per_hr, metadata_json FROM tracked_pods"
      ).all().find((r) => JSON.parse(r.metadata_json || "{}").launch_tag === tag);
      assert.ok(row);
      assert.equal(row.cost_per_hr, 6);
      assert.equal(row.hard_stopped, 1);
    } finally {
      await proxy.close();
      await mock.close();
      await new Promise((r) => authServer.close(r));
      auth.close();
      try { fs.unlinkSync(storePath); } catch {}
    }
  } finally {
    await ctx.cleanup();
  }
});

await test("isKnownOk: only 2xx without network/GraphQL errors", () => {
  assert.equal(isKnownOk({ status: 200, body: { data: {} } }), true);
  assert.equal(isKnownOk({ status: 201, body: {} }), true);
  assert.equal(isKnownOk({ status: 300, body: { data: { pod: null } } }), false);
  assert.equal(isKnownOk({ status: 302, body: { data: { pod: null } } }), false);
  assert.equal(isKnownOk({ status: 401, body: {} }), false);
  assert.equal(isKnownOk({ status: 500, body: { data: { myself: { pods: [] } } } }), false);
  assert.equal(isKnownOk({ status: 200, body: { errors: [{ message: "x" }], data: {} } }), false);
  assert.equal(isKnownOk({ status: 200, networkError: true, body: {} }), false);
  assert.equal(podsListKnown({ status: 302, body: { data: { myself: { pods: [] } } } }), false);
});

await test("pending-only: meterOnce reconciles with in-memory pending key (no tracked pods)", async () => {
  const auth = createAuthorizer({
    policy: policyFixture({ defaults: { per_session_minor: 50_000_000 } }),
    dbPath: ":memory:"
  });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod();
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  const fetchImpl = async (url, opts) => {
    if (String(url).includes("/graphql") && opts?.body) {
      const q = JSON.parse(opts.body).query || "";
      if (/podFindAndDeployOnDemand/.test(q)) {
        throw Object.assign(new Error("upstream_timeout"), { name: "AbortError" });
      }
    }
    return globalThis.fetch(url, opts);
  };
  const storePath = path.join(os.tmpdir(), `purser-pendonly-${Date.now()}.sqlite`);
  const proxy = createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath, operatorToken: auth.operatorToken, autoMeter: false, fetchImpl,
    maxConcurrentPods: 4
  });
  const { address } = await proxy.start(0, "127.0.0.1");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  try {
    const lost = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "pend_only", session: "sess_pend_only", principal: "user_pend_only"
    });
    assert.equal(lost.status, 503);
    const tag = lost.json.errors?.[0]?.extensions?.launch_tag;
    assert.ok(tag);
    assert.equal(proxy.store.listActivePods().length, 0);
    assert.ok(proxy.pendingLaunches.get(tag)?.key, "pending keeps in-memory key");
    mock.seedPod({ name: `job${LAUNCH_TAG_PREFIX}${tag}`, costPerHr: 2.09 });
    // No runpodKey arg — must use pending launch key alone.
    await proxy.meterOnce({});
    assert.equal(proxy.pendingLaunches.has(tag), false);
    assert.ok(proxy.store.listActivePods().some((p) => p.metadata?.launch_tag === tag));
  } finally {
    await proxy.close();
    await mock.close();
    await new Promise((r) => authServer.close(r));
    auth.close();
    try { fs.unlinkSync(storePath); } catch {}
  }
});

await test("adopted pending pod over hourly ceiling is hard-stopped", async () => {
  const auth = createAuthorizer({
    policy: policyFixture({ defaults: { per_session_minor: 50_000_000 } }),
    dbPath: ":memory:"
  });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod({ defaultCostPerHr: 2.09 });
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  const fetchImpl = async (url, opts) => {
    if (String(url).includes("/graphql") && opts?.body) {
      const q = JSON.parse(opts.body).query || "";
      if (/podFindAndDeployOnDemand/.test(q)) {
        throw Object.assign(new Error("upstream_timeout"), { name: "AbortError" });
      }
    }
    return globalThis.fetch(url, opts);
  };
  const storePath = path.join(os.tmpdir(), `purser-adoptrate-${Date.now()}.sqlite`);
  const proxy = createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath, operatorToken: auth.operatorToken, autoMeter: false, fetchImpl,
    maxHourlyRateUsd: 3, maxConcurrentPods: 4
  });
  const { address } = await proxy.start(0, "127.0.0.1");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  try {
    const lost = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "adopt_rate", session: "sess_adopt_rate", principal: "user_adopt_rate"
    });
    const tag = lost.json.errors?.[0]?.extensions?.launch_tag;
    mock.seedPod({ name: `job${LAUNCH_TAG_PREFIX}${tag}`, costPerHr: 5 });
    await proxy.meterOnce({});
    const rows = proxy.store.db.prepare(
      "SELECT pod_id, hard_stopped, cost_per_hr, metadata_json FROM tracked_pods"
    ).all();
    const row = rows.find((r) => JSON.parse(r.metadata_json || "{}").launch_tag === tag);
    assert.ok(row, "pod must be tracked before terminate");
    assert.equal(row.cost_per_hr, 5);
    assert.equal(row.hard_stopped, 1, "over-ceiling adopt must hard-stop");
    assert.equal(proxy.pendingLaunches.has(tag), false);
  } finally {
    await proxy.close();
    await mock.close();
    await new Promise((r) => authServer.close(r));
    auth.close();
    try { fs.unlinkSync(storePath); } catch {}
  }
});

await test("pending launches persist across restart; recover marks enforcement_degraded", async () => {
  const auth = createAuthorizer({
    policy: policyFixture({ defaults: { per_session_minor: 50_000_000 } }),
    dbPath: ":memory:"
  });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod();
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  const fetchImpl = async (url, opts) => {
    if (String(url).includes("/graphql") && opts?.body) {
      const q = JSON.parse(opts.body).query || "";
      if (/podFindAndDeployOnDemand/.test(q)) {
        throw Object.assign(new Error("upstream_timeout"), { name: "AbortError" });
      }
    }
    return globalThis.fetch(url, opts);
  };
  const storePath = path.join(os.tmpdir(), `purser-pendpersist-${Date.now()}.sqlite`);
  const mk = () => createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath, operatorToken: auth.operatorToken, autoMeter: false, fetchImpl,
    maxConcurrentPods: 4
  });
  let proxy = mk();
  const { address } = await proxy.start(0, "127.0.0.1");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  let tag;
  try {
    const lost = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "pend_persist", session: "sess_pend_persist", principal: "user_pend_persist"
    });
    tag = lost.json.errors?.[0]?.extensions?.launch_tag;
    assert.ok(proxy.store.listPendingLaunches().some((p) => p.tag === tag));
    assert.ok(proxy.pendingLaunches.get(tag)?.key);
    await proxy.close();

    proxy = mk();
    await proxy.start(0, "127.0.0.1");
    assert.ok(proxy.pendingLaunches.has(tag), "pending rehydrated from store");
    assert.equal(proxy.pendingLaunches.get(tag).key, "", "key not persisted");
    await proxy.recover("");
    const enf = proxy.enforcementStatus();
    assert.equal(enf.enforcement_degraded, true);
    assert.ok(enf.pending_launches_missing_api_key.includes(tag));
    assert.ok(proxy.store.listSignals({ sessionId: "sess_pend_persist" }).some((s) =>
      s.kind === "enforcement_degraded" && s.payload?.launch_tag === tag
    ));

    mock.seedPod({ name: `job${LAUNCH_TAG_PREFIX}${tag}`, costPerHr: 2.09 });
    await proxy.recover("test-runpod-key");
    assert.equal(proxy.pendingLaunches.has(tag), false);
    assert.ok(proxy.store.listActivePods().some((p) => p.metadata?.launch_tag === tag));
    assert.equal(proxy.enforcementStatus().enforcement_degraded, false);
    assert.equal(
      proxy.store.listSignals({ kind: "enforcement_degraded", unackedOnly: true }).length,
      0
    );
  } finally {
    await proxy.close();
    await mock.close();
    await new Promise((r) => authServer.close(r));
    auth.close();
    try { fs.unlinkSync(storePath); } catch {}
  }
});

await test("HTTP 3xx pod read is UNKNOWN (does not finalize)", async () => {
  const auth = createAuthorizer({
    policy: policyFixture({ defaults: { per_session_minor: 20_000_000 } }),
    dbPath: ":memory:"
  });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod();
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  let poison = false;
  const fetchImpl = async (url, opts) => {
    if (poison && String(url).includes("/graphql") && opts?.body) {
      const q = JSON.parse(opts.body).query || "";
      if (/\bpod\s*\(/.test(q) && !/podFindAndDeploy|podTerminate/.test(q)) {
        return new Response(JSON.stringify({ data: { pod: null } }), {
          status: 302, headers: { "Content-Type": "application/json" }
        });
      }
      if (/\bmyself\b/.test(q) && /pods/.test(q)) {
        return new Response(JSON.stringify({
          data: { myself: { id: "u", clientBalance: 10, pods: [] } }
        }), { status: 300, headers: { "Content-Type": "application/json" } });
      }
    }
    return globalThis.fetch(url, opts);
  };
  const storePath = path.join(os.tmpdir(), `purser-http3xx-${Date.now()}.sqlite`);
  const proxy = createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath, operatorToken: auth.operatorToken, autoMeter: false, fetchImpl
  });
  const { address } = await proxy.start(0, "127.0.0.1");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  try {
    const launch = await gql(proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "h3xx_1" });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    poison = true;
    await proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(proxy.store.getPod(podId).hard_stopped, false);
  } finally {
    await proxy.close();
    await mock.close();
    await new Promise((r) => authServer.close(r));
    auth.close();
    try { fs.unlinkSync(storePath); } catch {}
  }
});

await test("hosted e2e: launch → meter → warn → terminate; external kill releases hold", async () => {
  const { createHostedService } = await import("../../hosted/server.mjs");
  const mock = createMockRunpod({ validApiKey: "test-runpod-key", defaultCostPerHr: 2.09 });
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  const dataDir = path.join(os.tmpdir(), `purser-hosted-e2e-${Date.now()}`);
  fs.mkdirSync(dataDir, { recursive: true });
  const policy = policyFixture({
    defaults: {
      per_session_minor: 3_000_000,
      shutdown_reserve_minor: 200_000,
      low_budget_threshold_pct: 15,
      low_runway_seconds: 600
    }
  });
  const svc = await createHostedService({
    port: 0,
    policy,
    dataDir,
    autoMeter: false,
    runpodUpstream: `http://127.0.0.1:${mockAddr.port}/graphql`,
    runpodProxyOpts: {
      autoMeter: false,
      storePath: path.join(dataDir, "pods.sqlite"),
      warnRunwayMinutes: 10,
      softStopRunwayMinutes: 5,
      maxDurationSeconds: 3600,
      maxConcurrentPods: 1
    },
    mockOpenai: true,
    operatorToken: "op_e2e"
  });
  const base = `http://127.0.0.1:${svc.port}`;
  try {
    const launch = await fetch(`${base}/runpod/graphql`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-runpod-key",
        "X-Agent-Session": "sess_e2e",
        "X-Agent-Id": "benten",
        "X-Agent-Principal": "user_e2e"
      },
      body: JSON.stringify({ query: LAUNCH_QUERY, variables: launchVars() })
    });
    const lj = await launch.json();
    assert.equal(launch.headers.get("x-agent-decision"), "allowed", JSON.stringify(lj));
    const podId = lj.data.podFindAndDeployOnDemand.id;

    mock.setUptime(podId, 55 * 60);
    await fetch(`${base}/runpod/graphql`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-runpod-key",
        "X-Agent-Session": "sess_e2e"
      },
      body: JSON.stringify({
        query: `query($id: String!) { pod(input: { podId: $id }) { id runtime { uptimeInSeconds } } }`,
        variables: { id: podId }
      })
    });
    await svc.runpod.meterOnce({ runpodKey: "test-runpod-key" });

    mock.setUptime(podId, 3600);
    await svc.runpod.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(svc.runpod.store.getPod(podId).hard_stopped, true);
    assert.equal(mock.getPod(podId).desiredStatus, "EXITED");

    // External kill releases hold
    const launch2 = await fetch(`${base}/runpod/graphql`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-runpod-key",
        "X-Agent-Session": "sess_e2e2",
        "X-Agent-Id": "benten",
        "X-Agent-Principal": "user_e2e2"
      },
      body: JSON.stringify({ query: LAUNCH_QUERY, variables: launchVars() })
    });
    const lj2 = await launch2.json();
    const pod2 = lj2.data.podFindAndDeployOnDemand.id;
    mock.removePod(pod2);
    await svc.runpod.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(svc.runpod.store.getPod(pod2).hard_stopped, true);
  } finally {
    await svc.close();
    await mock.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`\nRunPod adapter: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
