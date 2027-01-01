#!/usr/bin/env node
/** RunPod adapter tests — mocked GraphQL only; one case per Benten behavior. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createAuthorizer } from "../../reference/authorizer.mjs";
import {
  createRunpodProxy, spendFromUptime, estimateGrantMinor, detectGraphqlOperations,
  withLaunchTag, podMatchesLaunchTag, podsListKnown, isKnownOk, makeLaunchTag, LAUNCH_TAG_PREFIX,
  totalHourlyUsd, diskStorageHourlyUsd
} from "../../reference/runpod-proxy.mjs";
import {
  attributeProviderCharge, validateBillingRecords, isImplausibleTrueUp
} from "../../reference/provider-billing.mjs";
import { createRunpodStore } from "../../reference/runpod-store.mjs";
import { DatabaseSync } from "node:sqlite";
import { createMockRunpod, validateRunpodQuery, mockStorageHourly } from "./mock-runpod.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const results = [];

function policyFixture(overrides = {}) {
  const base = JSON.parse(fs.readFileSync(path.join(root, "examples/policy.json"), "utf8"));
  base.recipients.allow = [...new Set([...(base.recipients.allow || []), "api.runpod.io"])];
  base.reservations = { ...base.reservations, default_lease_seconds: 300, max_lease_seconds: 3600 };
  base.defaults = {
    ...base.defaults,
    per_payment_minor: 20_000_000,
    per_session_minor: 10_000_000,
    per_day_minor: 50_000_000,
    shutdown_reserve_minor: 500_000,
    low_budget_threshold_pct: 20,
    low_runway_seconds: 600
  };
  base.agents = { ...(base.agents || {}), benten: { per_day_minor: 50_000_000, period_window: "rolling" } };
  return { ...base, ...overrides, defaults: { ...base.defaults, ...(overrides.defaults || {}) } };
}

const LAUNCH_QUERY = `mutation($input: PodFindAndDeployOnDemandInput!) {
  podFindAndDeployOnDemand(input: $input) {
    id name desiredStatus costPerHr imageName machine { gpuDisplayName }
  }
}`;

function launchVars(gpuTypeId = "NVIDIA A100 80GB PCIe", extra = {}) {
  return {
    input: {
      cloudType: "SECURE", gpuCount: 1, gpuTypeId, volumeInGb: 20, containerDiskInGb: 20,
      minVcpuCount: 4, minMemoryInGb: 16, name: "benten-eval", imageName: "runpod/pytorch",
      ports: "22/tcp", volumeMountPath: "/workspace", startSsh: true,
      env: [{ key: "FOO", value: "bar" }], ...extra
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
  return { status: res.status, headers: res.headers, json: await res.json() };
}

async function setup({
  sessionBudgetMinor, policyOverrides = {}, proxyOpts = {}, mockOpts = {}, fetchImpl, nowFn
} = {}) {
  const policy = policyFixture(policyOverrides);
  if (sessionBudgetMinor != null) policy.defaults.per_session_minor = sessionBudgetMinor;
  const auth = createAuthorizer({ policy, dbPath: ":memory:" });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod(mockOpts);
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  const storePath = path.join(os.tmpdir(), `purser-rp-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`);
  const proxy = createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath, operatorToken: auth.operatorToken, autoMeter: false,
    meterIntervalMs: 50, warnRunwayMinutes: 10, softStopRunwayMinutes: 5,
    maxConcurrentPods: 1, maxDurationSeconds: 3600, hardStopAction: "terminate",
    maxCostPerHrUsd: 3.5, fetchImpl, nowFn, ...proxyOpts
  });
  const { address: proxyAddr } = await proxy.start(0, "127.0.0.1");
  return {
    auth, mock, proxy, storePath,
    proxyUrl: `http://127.0.0.1:${proxyAddr.port}`,
    async cleanup() {
      await proxy.close();
      await mock.close();
      await new Promise((r) => authServer.close(r));
      auth.close();
      for (const p of [storePath, storePath + "-wal", storePath + "-shm"]) {
        try { fs.unlinkSync(p); } catch {}
      }
    }
  };
}

function timeoutOnLaunch(modeRef) {
  return async (url, opts) => {
    if (String(url).includes("/graphql") && opts?.body) {
      const q = JSON.parse(opts.body).query || "";
      if (/podFindAndDeployOnDemand/.test(q)) {
        if (modeRef.mode === "adopt") await globalThis.fetch(url, opts);
        if (modeRef.mode !== "none") {
          throw Object.assign(new Error("upstream_timeout"), { name: "AbortError" });
        }
      }
    }
    return globalThis.fetch(url, opts);
  };
}

function podByTag(store, tag) {
  return store.db.prepare("SELECT * FROM tracked_pods").all()
    .find((r) => JSON.parse(r.metadata_json || "{}").launch_tag === tag);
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

await test("unit: tags, isKnownOk, schema mock", () => {
  assert.deepEqual(detectGraphqlOperations(LAUNCH_QUERY), ["podFindAndDeployOnDemand"]);
  const tag = makeLaunchTag();
  const tagged = withLaunchTag({ query: LAUNCH_QUERY, variables: launchVars() }, tag);
  assert.ok(podMatchesLaunchTag({ name: tagged.variables.input.name }, tag));
  assert.equal(isKnownOk({ status: 200, body: {} }), true);
  assert.equal(isKnownOk({ status: 302, body: { data: { pod: null } } }), false);
  assert.equal(isKnownOk({ status: 200, body: { errors: [{ message: "x" }] } }), false);
  assert.equal(podsListKnown({ status: 500, body: { data: { myself: { pods: [] } } } }), false);
  assert.equal(podsListKnown({ status: 200, body: { data: { myself: { pods: [] } } } }), true);
  assert.equal(spendFromUptime({ uptimeSeconds: 3600, costPerHr: 2.09 }), 2_090_000);
  assert.equal(estimateGrantMinor({ gpuTypeId: "NVIDIA A100 80GB PCIe", maxDurationSeconds: 3600 }), 2_090_000);
  assert.ok(diskStorageHourlyUsd({ volumeInGb: 20, containerDiskInGb: 20 }) > 0);
  assert.equal(
    totalHourlyUsd({ costPerHr: 2.09, volumeInGb: 80, containerDiskInGb: 80 }).toFixed(6),
    (2.09 + mockStorageHourly(80, 80)).toFixed(6)
  );
  assert.equal(validateRunpodQuery(`{ myself { pods { id env { key value } } } }`).ok, false);
  assert.equal(validateRunpodQuery(
    `{ myself { clientBalance currentSpendPerHr spendDetails { localStoragePerHour } pods { id name desiredStatus costPerHr volumeInGb containerDiskInGb runtime { uptimeInSeconds } } } }`
  ).ok, true);
  const attr = attributeProviderCharge({
    meteredMinor: 100, billingApiOk: true, billingTotalUsd: 0.0002
  });
  assert.equal(attr.status, "reconciled");
  assert.equal(attr.source, "billing_api");
});

await test("launch policy: budget, fail-release, hourly, wall header, gpuCount pod-total", async () => {
  const poor = await setup({ sessionBudgetMinor: 100_000 });
  try {
    const out = await gql(poor.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "ob" });
    assert.equal(out.status, 403);
    assert.equal(poor.mock.stats().launches, 0);
  } finally { await poor.cleanup(); }

  const unavailable = new Set(["NVIDIA A100 80GB PCIe"]);
  const fail = await setup({ sessionBudgetMinor: 15_000_000, mockOpts: { unavailableGpuTypes: unavailable } });
  try {
    const a = await gql(fail.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "fail_a" });
    assert.equal(a.headers.get("x-purser-launch"), "failed_hold_released");
    unavailable.delete("NVIDIA H100 NVL");
    const b = await gql(fail.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars("NVIDIA H100 NVL") }, { idem: "fail_b" });
    assert.equal(b.headers.get("x-agent-decision"), "allowed");
  } finally { await fail.cleanup(); }

  const rate = await setup({
    sessionBudgetMinor: 50_000_000,
    proxyOpts: { maxHourlyRateUsd: 3.0, maxCostPerHrUsd: 2.09 },
    mockOpts: { defaultCostPerHr: 5.0 }
  });
  try {
    const est = await gql(rate.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars("NVIDIA Mystery GPU") }, { idem: "rate_est" });
    assert.equal(est.headers.get("x-agent-refusal-code"), "over_hourly_rate");
    const act = await gql(rate.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "rate_act" });
    assert.equal(act.headers.get("x-agent-refusal-code"), "over_hourly_rate");
    assert.ok(rate.mock.stats().terminates >= 1);
  } finally { await rate.cleanup(); }

  const wall = await setup({ sessionBudgetMinor: 50_000_000, proxyOpts: { maxDurationSeconds: 3600 } });
  try {
    const out = await gql(wall.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "wall", extra: { "X-Agent-Max-Duration-Seconds": "99999" }
    });
    const id = out.json.data.podFindAndDeployOnDemand.id;
    assert.equal(wall.proxy.store.getPod(id).max_duration_seconds, 3600);
  } finally { await wall.cleanup(); }

  const gpu = await setup({
    sessionBudgetMinor: 50_000_000,
    proxyOpts: { maxHourlyRateUsd: 5.0, maxCostPerHrUsd: 2.09, maxConcurrentPods: 2 },
    mockOpts: { defaultCostPerHr: 2.09 }
  });
  try {
    const out = await gql(gpu.proxyUrl, {
      query: LAUNCH_QUERY, variables: launchVars("NVIDIA A100 80GB PCIe", { gpuCount: 2 })
    }, { idem: "gpu2" });
    assert.equal(out.headers.get("x-agent-decision"), "allowed");
    assert.equal(out.json.data.podFindAndDeployOnDemand.costPerHr, 4.18);
    assert.equal(gpu.proxy.store.getPod(out.json.data.podFindAndDeployOnDemand.id).hard_stopped, false);
  } finally { await gpu.cleanup(); }
});

await test("metering: spend, warn→soft→hard, floor, fresh uptime, budget_low", async () => {
  const ctx = await setup({ sessionBudgetMinor: 20_000_000 });
  try {
    const launch = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "m1" });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    const eff = totalHourlyUsd({ costPerHr: 2.09, volumeInGb: 20, containerDiskInGb: 20 });
    assert.ok(Math.abs(ctx.proxy.store.getPod(podId).cost_per_hr - eff) < 1e-9);
    ctx.mock.setUptime(podId, 1800);
    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(ctx.proxy.store.getPod(podId).checkpointed_minor,
      spendFromUptime({ uptimeSeconds: 1800, costPerHr: eff }));
    ctx.mock.setUptime(podId, 1900);
    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.ok(ctx.proxy.store.getPod(podId).last_uptime_seconds >= 1900);
  } finally { await ctx.cleanup(); }

  const life = await setup({
    sessionBudgetMinor: 3_000_000,
    policyOverrides: {
      defaults: {
        per_session_minor: 3_000_000, shutdown_reserve_minor: 200_000,
        low_budget_threshold_pct: 15, low_runway_seconds: 600
      }
    },
    proxyOpts: { warnRunwayMinutes: 10, softStopRunwayMinutes: 5, maxDurationSeconds: 3600 }
  });
  try {
    const launch = await gql(life.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "life" });
    assert.equal(launch.headers.get("x-agent-decision"), "allowed", JSON.stringify(launch.json));
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    for (const sec of [55 * 60, Math.floor(58.5 * 60), 3600]) {
      life.mock.setUptime(podId, sec);
      await life.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    }
    assert.equal(life.proxy.store.getPod(podId).hard_stopped, true);
    assert.equal(life.mock.getPod(podId).desiredStatus, "EXITED");
    assert.ok(life.mock.stats().terminates >= 1);
  } finally { await life.cleanup(); }

  const floor = await setup({
    sessionBudgetMinor: 20_000_000,
    proxyOpts: { balanceCapUsd: 5 },
    mockOpts: { initialBalanceUsd: 10 }
  });
  try {
    const launch = await gql(floor.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "floor" });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    assert.equal(floor.proxy.store.getPod(podId).balance_floor_minor, 5_000_000);
    floor.mock.setBalance(4);
    await gql(floor.proxyUrl, {
      query: `{ myself { clientBalance pods { id desiredStatus costPerHr runtime { uptimeInSeconds } } } }`
    });
    assert.equal(floor.proxy.store.getPod(podId).hard_stopped, true);
  } finally { await floor.cleanup(); }

  const low = await setup({ sessionBudgetMinor: 20_000_000 });
  try {
    const launch = await gql(low.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "low" });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    low.mock.setUptime(podId, 60);
    await low.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(low.proxy.store.getPod(podId).budget_state, "normal");
  } finally { await low.cleanup(); }
});

await test("concurrency: per-principal + parallel race", async () => {
  const ctx = await setup({ sessionBudgetMinor: 50_000_000, proxyOpts: { maxConcurrentPods: 1 } });
  try {
    const a = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "c1", session: "sess_a", principal: "user_same"
    });
    assert.equal(a.headers.get("x-agent-decision"), "allowed");
    const b = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "c2", session: "sess_b", principal: "user_same"
    });
    assert.equal(b.headers.get("x-agent-refusal-code"), "over_per_session");
  } finally { await ctx.cleanup(); }

  const race = await setup({
    sessionBudgetMinor: 50_000_000,
    proxyOpts: { maxConcurrentPods: 1 },
    mockOpts: {}
  });
  try {
    const [p1, p2] = await Promise.all([
      gql(race.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
        idem: "r1", session: "sess_r1", principal: "user_race"
      }),
      gql(race.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
        idem: "r2", session: "sess_r2", principal: "user_race"
      })
    ]);
    const allowed = [p1, p2].filter((x) => x.headers.get("x-agent-decision") === "allowed");
    assert.equal(allowed.length, 1);
    assert.equal(race.proxy.store.countActivePods({ principalId: "user_race" }), 1);
  } finally { await race.cleanup(); }
});

await test("reconcile: external pod/kill, timeout/errors/3xx/500 UNKNOWN, stale epoch", async () => {
  const ctx = await setup({ sessionBudgetMinor: 20_000_000, proxyOpts: { maxConcurrentPods: 1 } });
  try {
    ctx.mock.seedPod({ name: "external", costPerHr: 2.09 });
    const blocked = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "ext" });
    assert.equal(blocked.headers.get("x-agent-refusal-code"), "over_per_session");
    const extId = [...ctx.mock.stats().launches ? [] : []];
    void extId;
    const pods = (await gql(ctx.proxyUrl, {
      query: `{ myself { pods { id desiredStatus } } }`
    })).json.data.myself.pods;
    const external = pods.find((p) => p.id);
    ctx.mock.removePod(external.id);
    // After external gone, launch should work
    const ok = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "ext2", session: "sess_ext2"
    });
    assert.equal(ok.headers.get("x-agent-decision"), "allowed");
    const podId = ok.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.removePod(podId);
    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(ctx.proxy.store.getPod(podId).hard_stopped, true);
  } finally { await ctx.cleanup(); }

  let mode = "ok";
  const unk = await setup({
    sessionBudgetMinor: 20_000_000,
    fetchImpl: async (url, opts) => {
      if (String(url).includes("/graphql") && opts?.body) {
        const q = JSON.parse(opts.body).query || "";
        if (mode === "pod401" && /\bpod\s*\(/.test(q) && !/podFindAndDeploy|podTerminate/.test(q)) {
          return new Response(JSON.stringify({ errors: [{ message: "unauthorized" }] }), { status: 401 });
        }
        if ((mode === "nullPods" || mode === "errorsEmpty" || mode === "http500" || mode === "http3xx")
          && /\bmyself\b/.test(q) && /pods/.test(q)) {
          if (mode === "http500") {
            return new Response(JSON.stringify({ data: { myself: { id: "u", clientBalance: 10, pods: [] } } }), { status: 500 });
          }
          if (mode === "http3xx") {
            return new Response(JSON.stringify({ data: { myself: { id: "u", clientBalance: 10, pods: [] } } }), { status: 300 });
          }
          const pods = mode === "nullPods" ? null : [];
          return new Response(JSON.stringify({
            data: { myself: { id: "u", clientBalance: 10, currentSpendPerHr: 0, pods } },
            ...(mode === "errorsEmpty" ? { errors: [{ message: "partial" }] } : {})
          }), { status: 200 });
        }
        if (mode === "http3xx" && /\bpod\s*\(/.test(q) && !/podFindAndDeploy|podTerminate/.test(q)) {
          return new Response(JSON.stringify({ data: { pod: null } }), { status: 302 });
        }
      }
      return globalThis.fetch(url, opts);
    }
  });
  try {
    const launch = await gql(unk.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "unk" });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    for (const m of ["pod401", "errorsEmpty", "http500", "http3xx"]) {
      mode = m;
      await unk.proxy.meterOnce({ runpodKey: "test-runpod-key" });
      assert.equal(unk.proxy.store.getPod(podId).hard_stopped, false, m);
    }
    mode = "nullPods";
    const blocked = await gql(unk.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "unk_null", session: "sess_null"
    });
    assert.equal(blocked.status, 503);
  } finally { await unk.cleanup(); }

  // Reconcile failure keeps holds; timeout on launch keeps hold.
  let poison = false;
  const rf = await setup({
    sessionBudgetMinor: 20_000_000,
    fetchImpl: async (url, opts) => {
      if (poison && String(url).includes("/graphql") && opts?.body
        && /\bmyself\b/.test(JSON.parse(opts.body).query || "")) {
        return new Response(JSON.stringify({ errors: [{ message: "boom" }] }), { status: 200 });
      }
      return globalThis.fetch(url, opts);
    }
  });
  try {
    const ok = await gql(rf.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "rf_ok" });
    assert.ok(ok.json.data.podFindAndDeployOnDemand.id);
    poison = true;
    const blocked = await gql(rf.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "rf_block", session: "sess_rf"
    });
    assert.equal(blocked.status, 503);
    assert.equal(rf.proxy.store.countActivePods(), 1);
  } finally { await rf.cleanup(); }

  let delayMyself = false;
  const waiters = [];
  const stale = await setup({
    sessionBudgetMinor: 50_000_000,
    proxyOpts: { maxConcurrentPods: 2 },
    fetchImpl: async (url, opts) => {
      if (delayMyself && String(url).includes("/graphql") && opts?.body
        && /\bmyself\b/.test(JSON.parse(opts.body).query || "")
        && /pods/.test(JSON.parse(opts.body).query || "")) {
        await new Promise((r) => waiters.push(r));
      }
      return globalThis.fetch(url, opts);
    }
  });
  try {
    const a = await gql(stale.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "stale_a" });
    const podA = a.json.data.podFindAndDeployOnDemand.id;
    await stale.proxy.hardStopPod(stale.proxy.store.getPod(podA), "test-runpod-key", "t", "cleanup");
    delayMyself = true;
    const launchP = gql(stale.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "stale_b" });
    await new Promise((r) => setTimeout(r, 30));
    const myselfP = gql(stale.proxyUrl, { query: `{ myself { clientBalance pods { id desiredStatus } } }` });
    await new Promise((r) => setTimeout(r, 30));
    while (waiters.length) waiters.shift()();
    delayMyself = false;
    const b = await launchP;
    await myselfP;
    assert.equal(stale.proxy.store.getPod(b.json.data.podFindAndDeployOnDemand.id).hard_stopped, false);
    const staleRec = await stale.proxy.reconcile("test-runpod-key", "t", { gen: 0 });
    assert.equal(staleRec.error, "stale_snapshot");
  } finally {
    while (waiters.length) waiters.shift()();
    await stale.cleanup();
  }
});

await test("restart: degraded+ack, durable stops, wrong key rejected", async () => {
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    mockOpts: { validApiKey: "test-runpod-key" }
  });
  try {
    const launch = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "rst", principal: "user_restart"
    });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    ctx.proxy.clearPassThroughKeys();
    await ctx.proxy.recover("");
    assert.equal(ctx.proxy.enforcementStatus().enforcement_degraded, true);
    assert.ok(ctx.proxy.store.listSignals({ kind: "enforcement_degraded", unackedOnly: true }).length >= 1);
    const blocked = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "rst_block", session: "sess_rst2", principal: "user_restart"
    });
    assert.equal(blocked.headers.get("x-agent-refusal-code"), "enforcement_degraded");

    await fetch(`${ctx.proxyUrl}/v1/runpod/status?session_id=sess_benten_1`, {
      headers: { Authorization: "Bearer wrong-key" }
    });
    assert.equal(ctx.proxy.enforcementStatus().enforcement_degraded, true);

    await fetch(`${ctx.proxyUrl}/v1/runpod/status?session_id=sess_benten_1`, {
      headers: { Authorization: "Bearer test-runpod-key" }
    });
    assert.equal(ctx.proxy.enforcementStatus().enforcement_degraded, false);
    assert.equal(ctx.proxy.store.listSignals({ kind: "enforcement_degraded", unackedOnly: true }).length, 0);
    ctx.mock.setUptime(podId, 90);
    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.ok(ctx.proxy.store.getPod(podId).checkpointed_minor > 0);
  } finally { await ctx.cleanup(); }

  // Durable pending_stops: over-rate terminate fails → reopen → recover resumes stop.
  let now = Date.now();
  let rejectTerminate = true;
  const storePath = path.join(os.tmpdir(), `purser-pendstop-${Date.now()}.sqlite`);
  const auth = createAuthorizer({
    policy: policyFixture({ defaults: { per_session_minor: 50_000_000 } }), dbPath: ":memory:"
  });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod({ defaultCostPerHr: 5.0 });
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  const fetchImpl = async (url, opts) => {
    if (rejectTerminate && String(url).includes("/graphql") && opts?.body
      && /podTerminate|podStop/.test(JSON.parse(opts.body).query || "")) {
      return new Response(JSON.stringify({ errors: [{ message: "unauthorized" }] }), { status: 401 });
    }
    return globalThis.fetch(url, opts);
  };
  const mk = () => createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath, operatorToken: auth.operatorToken, autoMeter: false,
    maxHourlyRateUsd: 3.0, maxCostPerHrUsd: 2.09, fetchImpl, nowFn: () => now
  });
  const proxy1 = mk();
  const { address: a1 } = await proxy1.start(0, "127.0.0.1");
  const out = await gql(`http://127.0.0.1:${a1.port}`, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "ps1" });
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

await test("lost launch: adopt, pending-only key, late wall, over-rate, orphan release, persist", async () => {
  let now = Date.now();
  const mode = { mode: "adopt" };
  const ctx = await setup({
    sessionBudgetMinor: 50_000_000,
    proxyOpts: {
      maxConcurrentPods: 4, pendingLaunchMisses: 2, pendingLaunchGraceMs: 30_000,
      maxDurationSeconds: 600, maxHourlyRateUsd: 3, nowFn: () => now
    },
    fetchImpl: timeoutOnLaunch(mode)
  });
  try {
    // Immediate adopt after dropped response
    mode.mode = "adopt";
    const adopted = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "lost_adopt" });
    assert.equal(adopted.headers.get("x-purser-launch"), "adopted_after_lost_response");

    // Pending-only: no tracked pods; meterOnce uses in-memory pending key
    mode.mode = "pending";
    const lost = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "lost_pend", session: "sess_pend", principal: "user_pend"
    });
    assert.equal(lost.status, 503);
    const tag = lost.json.errors?.[0]?.extensions?.launch_tag;
    assert.ok(ctx.proxy.pendingLaunches.get(tag)?.key);
    const createdAt = ctx.proxy.pendingLaunches.get(tag).createdAtMs;

    // Late wall: 650s after 600s max → hard-stop on adopt
    now += 650_000;
    mode.mode = "none";
    ctx.mock.seedPod({ name: `job${LAUNCH_TAG_PREFIX}${tag}`, costPerHr: 2.09 });
    await ctx.proxy.meterOnce({});
    const wallRow = podByTag(ctx.proxy.store, tag);
    assert.equal(wallRow.started_at_ms, createdAt);
    assert.equal(wallRow.hard_stopped, 1);

    // Over-rate on adoption
    mode.mode = "pending";
    now = Date.now();
    const rateLost = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "lost_rate", session: "sess_rate", principal: "user_rate"
    });
    const rateTag = rateLost.json.errors?.[0]?.extensions?.launch_tag;
    mode.mode = "none";
    ctx.mock.seedPod({ name: `job${LAUNCH_TAG_PREFIX}${rateTag}`, costPerHr: 5 });
    await ctx.proxy.meterOnce({});
    assert.equal(podByTag(ctx.proxy.store, rateTag).hard_stopped, 1);

    // Orphan release after misses + grace
    mode.mode = "pending";
    const gone = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "lost_gone", session: "sess_gone", principal: "user_gone"
    });
    const tag2 = gone.json.errors?.[0]?.extensions?.launch_tag;
    mode.mode = "none";
    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(ctx.proxy.pendingLaunches.get(tag2)?.cleanMisses, 1);
    now += 31_000;
    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(ctx.proxy.pendingLaunches.has(tag2), false);
  } finally { await ctx.cleanup(); }

  // Persist pending across restart → degraded → recover with key adopts
  const mode2 = { mode: "pending" };
  const p1 = await setup({
    sessionBudgetMinor: 50_000_000,
    proxyOpts: { maxConcurrentPods: 4 },
    fetchImpl: timeoutOnLaunch(mode2)
  });
  const storePath = p1.storePath;
  let tag;
  try {
    const lost = await gql(p1.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "persist", session: "sess_persist", principal: "user_persist"
    });
    tag = lost.json.errors?.[0]?.extensions?.launch_tag;
    assert.ok(p1.proxy.store.listPendingLaunches().some((p) => p.tag === tag));
    await p1.proxy.close();
  } finally {
    await p1.mock.close();
  }
  const auth = createAuthorizer({ policy: policyFixture({ defaults: { per_session_minor: 50_000_000 } }), dbPath: ":memory:" });
  const { server: authServer, address: authAddr } = await auth.startServer(0, "127.0.0.1");
  const mock = createMockRunpod();
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  const proxy = createRunpodProxy({
    authorizerUrl: `http://127.0.0.1:${authAddr.port}`,
    upstreamUrl: `http://127.0.0.1:${mockAddr.port}/graphql`,
    storePath, operatorToken: auth.operatorToken, autoMeter: false, maxConcurrentPods: 4
  });
  await proxy.start(0, "127.0.0.1");
  try {
    assert.ok(proxy.pendingLaunches.has(tag));
    assert.equal(proxy.pendingLaunches.get(tag).key, "");
    await proxy.recover("");
    assert.equal(proxy.enforcementStatus().enforcement_degraded, true);
    mock.seedPod({ name: `job${LAUNCH_TAG_PREFIX}${tag}`, costPerHr: 2.09 });
    await proxy.recover("test-runpod-key");
    assert.equal(proxy.pendingLaunches.has(tag), false);
    assert.ok(proxy.store.listActivePods().some((p) => p.metadata?.launch_tag === tag));
    assert.equal(proxy.store.listSignals({ kind: "enforcement_degraded", unackedOnly: true }).length, 0);
  } finally {
    await proxy.close();
    await mock.close();
    await new Promise((r) => authServer.close(r));
    auth.close();
    try { fs.unlinkSync(storePath); } catch {}
  }
});

await test("terminate: network fail+dedupe, adoptKey cache, join in-flight, over-rate retry", async () => {
  let myselfIdQueries = 0;
  const joinWaiters = [];
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    mockOpts: { validApiKey: "test-runpod-key" },
    fetchImpl: async (url, opts) => {
      if (String(url).includes("/graphql") && opts?.body) {
        const q = JSON.parse(opts.body).query || "";
        if (/myself\s*\{\s*id\s*\}/.test(q.replace(/\s+/g, " "))) myselfIdQueries += 1;
        if (/podTerminate|podStop/.test(q)) {
          await new Promise((r) => joinWaiters.push(r));
          return globalThis.fetch(url, opts);
        }
      }
      return globalThis.fetch(url, opts);
    }
  });
  try {
    const launch = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "cache_1" });
    const id = launch.json.data.podFindAndDeployOnDemand.id;
    const before = myselfIdQueries;
    await ctx.proxy.adoptKey("test-runpod-key");
    await ctx.proxy.adoptKey("test-runpod-key");
    assert.ok(myselfIdQueries - before <= 1, "adoptKey caches verification");

    const p1 = ctx.proxy.hardStopPod(ctx.proxy.store.getPod(id), "test-runpod-key", "t", "join");
    const p2 = ctx.proxy.hardStopPod(ctx.proxy.store.getPod(id), "test-runpod-key", "t", "join");
    await new Promise((r) => setTimeout(r, 20));
    while (joinWaiters.length) joinWaiters.shift()();
    const [a, b] = await Promise.all([p1, p2]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
  } finally {
    while (joinWaiters.length) joinWaiters.shift()();
    await ctx.cleanup();
  }

  const netWaiters = [];
  const net = await setup({
    sessionBudgetMinor: 20_000_000,
    fetchImpl: async (url, opts) => {
      if (String(url).includes("/graphql") && opts?.body && /podTerminate|podStop/.test(JSON.parse(opts.body).query || "")) {
        await new Promise((r) => netWaiters.push(r));
        throw Object.assign(new Error("ECONNRESET"), { name: "FetchError" });
      }
      return globalThis.fetch(url, opts);
    }
  });
  try {
    const out = await gql(net.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "netterm" });
    const id = out.json.data.podFindAndDeployOnDemand.id;
    const a = net.proxy.hardStopPod(net.proxy.store.getPod(id), "test-runpod-key", "t", "net");
    const b = net.proxy.hardStopPod(net.proxy.store.getPod(id), "test-runpod-key", "t", "net");
    await new Promise((r) => setTimeout(r, 20));
    while (netWaiters.length) netWaiters.shift()();
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.ok, false);
    assert.equal(rb.ok, false);
    assert.equal(ra.reason, rb.reason);
    assert.equal(net.proxy.store.getPod(id).hard_stopped, false);
    assert.ok(net.proxy.store.listSignals({ sessionId: "sess_benten_1" }).some((s) =>
      s.kind === "hard_stop_failed" && s.payload?.network_error
    ));
  } finally {
    while (netWaiters.length) netWaiters.shift()();
    await net.cleanup();
  }

  const failTerm = await setup({
    sessionBudgetMinor: 50_000_000,
    proxyOpts: { maxHourlyRateUsd: 3.0, maxCostPerHrUsd: 2.09 },
    mockOpts: { defaultCostPerHr: 5.0 },
    fetchImpl: async (url, opts) => {
      if (String(url).includes("/graphql") && opts?.body && /podTerminate/.test(JSON.parse(opts.body).query || "")) {
        throw Object.assign(new Error("down"), { name: "FetchError" });
      }
      return globalThis.fetch(url, opts);
    }
  });
  try {
    const out = await gql(failTerm.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "overprice_fail" });
    assert.equal(out.headers.get("x-agent-refusal-code"), "over_hourly_rate");
    assert.equal(out.headers.get("x-purser-launch"), "hourly_rate_exceeded_stop_pending");
    const podId = out.headers.get("x-purser-pod-id");
    assert.equal(failTerm.proxy.store.getPod(podId).hard_stopped, false);
    assert.ok(failTerm.proxy.pendingStops.has(podId));
  } finally { await failTerm.cleanup(); }
});

await test("agent terminate + pass-through myself", async () => {
  const ctx = await setup({ sessionBudgetMinor: 20_000_000 });
  try {
    const launch = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "term" });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podId, 600);
    const stop = await gql(ctx.proxyUrl, {
      query: `mutation($id: String!) { podTerminate(input: { podId: $id }) }`,
      variables: { id: podId }
    }, { idem: "term_m" });
    assert.equal(stop.status, 200);
    assert.equal(ctx.proxy.store.getPod(podId).hard_stopped, true);

    const launch2 = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "me", session: "sess_me"
    });
    const id2 = launch2.json.data.podFindAndDeployOnDemand.id;
    await gql(ctx.proxyUrl, { query: `{ myself { clientBalance pods { id desiredStatus } } }` });
    assert.equal(ctx.proxy.hasPodApiKey(id2), true);
  } finally { await ctx.cleanup(); }
});

await test("hosted: ephemeral port + e2e launch/meter/terminate/external kill", async () => {
  const { createHostedService } = await import("../../hosted/server.mjs");
  const mock = createMockRunpod({ validApiKey: "test-runpod-key", defaultCostPerHr: 2.09 });
  const { address: mockAddr } = await mock.start(0, "127.0.0.1");
  const dataDir = path.join(os.tmpdir(), `purser-hosted-${Date.now()}`);
  fs.mkdirSync(dataDir, { recursive: true });
  const policy = policyFixture({
    defaults: {
      per_session_minor: 3_000_000, shutdown_reserve_minor: 200_000,
      low_budget_threshold_pct: 15, low_runway_seconds: 600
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
    assert.notEqual(svc.port, 8790);
    assert.ok(svc.port > 0);
    const hdr = (session, principal, idem) => ({
      "Content-Type": "application/json",
      Authorization: "Bearer test-runpod-key",
      "X-Agent-Session": session,
      "X-Agent-Id": "benten",
      "X-Agent-Principal": principal,
      ...(idem ? { "Idempotency-Key": idem } : {})
    });
    const launch = await fetch(`${base}/runpod/graphql`, {
      method: "POST", headers: hdr("sess_e2e", "user_e2e"),
      body: JSON.stringify({ query: LAUNCH_QUERY, variables: launchVars() })
    });
    const lj = await launch.json();
    assert.equal(launch.headers.get("x-agent-decision"), "allowed", JSON.stringify(lj));
    const podId = lj.data.podFindAndDeployOnDemand.id;
    mock.setUptime(podId, 55 * 60);
    await svc.runpod.meterOnce({ runpodKey: "test-runpod-key" });
    mock.setUptime(podId, 3600);
    await svc.runpod.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(svc.runpod.store.getPod(podId).hard_stopped, true);
    assert.equal(mock.getPod(podId).desiredStatus, "EXITED");

    const launch2 = await fetch(`${base}/runpod/graphql`, {
      method: "POST", headers: hdr("sess_e2e2", "user_e2e2"),
      body: JSON.stringify({ query: LAUNCH_QUERY, variables: launchVars() })
    });
    const pod2 = (await launch2.json()).data.podFindAndDeployOnDemand.id;
    mock.removePod(pod2);
    await svc.runpod.meterOnce({ runpodKey: "test-runpod-key" });
    assert.equal(svc.runpod.store.getPod(pod2).hard_stopped, true);
  } finally {
    await svc.close();
    await mock.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }
});

await test("billing: termination meters wall time through stop", async () => {
  let now = 1_000_000;
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    proxyOpts: { nowFn: () => now, settlementLagMs: 60_000 },
    mockOpts: { nowFn: () => now, autoUptime: false }
  });
  try {
    const launch = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, { idem: "wall_gap" });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podId, 1190);
    now += 1201_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podId), "test-runpod-key", "test", "max_wall_time");
    const pod = ctx.proxy.store.getPod(podId);
    assert.equal(pod.hard_stopped, true);
    assert.ok(pod.last_uptime_seconds >= 1201, `expected wall uptime, got ${pod.last_uptime_seconds}`);
    const eff = totalHourlyUsd({ costPerHr: 2.09, volumeInGb: 20, containerDiskInGb: 20 });
    assert.equal(pod.checkpointed_minor, spendFromUptime({ uptimeSeconds: 1201, costPerHr: eff }));
  } finally { await ctx.cleanup(); }
});

await test("billing1: pass-through retains key until settle (no runpodKey)", async () => {
  let now = 2_000_000;
  const lag = 1_000;
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    proxyOpts: { nowFn: () => now, settlementLagMs: lag, settlementKeyDeadlineMs: 60_000 },
    mockOpts: { nowFn: () => now, autoUptime: false, settlementLagMs: 0, initialBalanceUsd: 50 }
  });
  try {
    const launch = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "pt1", session: "sess_pt"
    });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podId, 600);
    now += 600_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podId), "test-runpod-key", "test", "operator_kill");
    assert.equal(ctx.proxy.hasPodApiKey(podId), true, "key must remain after stop");
    now += lag + 1;
    // Pass-through timer path: do NOT pass runpodKey.
    await ctx.proxy.meterOnce();
    const settled = ctx.proxy.store.getSettlementByPodId(podId);
    assert.equal(settled.status, "reconciled", JSON.stringify(settled));
    assert.equal(ctx.proxy.hasPodApiKey(podId), false, "key cleared after settle");

    // Restart: key wiped; settlement without key stays pending until deadline.
    const launch2 = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "pt2", session: "sess_pt2"
    });
    const pod2 = launch2.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(pod2, 300);
    now += 300_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(pod2), "test-runpod-key", "test", "operator_kill");
    const sid = ctx.proxy.store.getSettlementByPodId(pod2).settlementId;
    ctx.proxy.clearPassThroughKeys();
    now += lag + 1;
    await ctx.proxy.meterOnce(); // no key
    assert.equal(ctx.proxy.store.getBillingSettlement(sid).status, "pending");
    now += 60_000;
    await ctx.proxy.meterOnce();
    assert.equal(ctx.proxy.store.getBillingSettlement(sid).status, "unreconciled");
    assert.equal(ctx.proxy.store.getBillingSettlement(sid).reason, "missing_runpod_api_key");
  } finally { await ctx.cleanup(); }
});

await test("billing2: reused session settles each pod once (keyless)", async () => {
  let now = 3_000_000;
  const ctx = await setup({
    sessionBudgetMinor: 50_000_000,
    proxyOpts: { nowFn: () => now, settlementLagMs: 1, maxConcurrentPods: 1 },
    mockOpts: { nowFn: () => now, autoUptime: false, settlementLagMs: 0, initialBalanceUsd: 80 }
  });
  try {
    ctx.proxy.billing.fetchPodCharges = async () => ({ ok: false, totalUsd: null, error: "forced" });
    const a = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "reuse_a", session: "sess_reuse"
    });
    const podA = a.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podA, 600);
    now += 600_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podA), "test-runpod-key", "test", "operator_kill");
    now += 10;
    // Keyless background path — retained pass-through key only.
    await ctx.proxy.meterOnce();
    const sA = ctx.proxy.store.getSettlementByPodId(podA);
    assert.equal(sA.status, "reconciled");
    assert.deepEqual(sA.podIds, [podA]);
    const deltaA = sA.deltaMinor;

    const b = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "reuse_b", session: "sess_reuse"
    });
    const podB = b.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podB, 600);
    now += 600_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podB), "test-runpod-key", "test", "operator_kill");
    now += 10;
    await ctx.proxy.meterOnce();
    const sB = ctx.proxy.store.getSettlementByPodId(podB);
    assert.equal(sB.status, "reconciled");
    assert.deepEqual(sB.podIds, [podB]);
    assert.ok(!sB.podIds.includes(podA));
    assert.equal(ctx.proxy.store.getSettlementByPodId(podA).deltaMinor, deltaA);
  } finally { await ctx.cleanup(); }
});

await test("billing3: foreign poll overlap → unreconciled without billing", async () => {
  let now = 4_000_000;
  const ctx = await setup({
    sessionBudgetMinor: 50_000_000,
    proxyOpts: { nowFn: () => now, settlementLagMs: 1, maxConcurrentPods: 2 },
    mockOpts: { nowFn: () => now, autoUptime: false, settlementLagMs: 0, initialBalanceUsd: 40 }
  });
  try {
    ctx.proxy.billing.fetchPodCharges = async () => ({ ok: false, totalUsd: null, error: "http_403" });
    const launch = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "ambig2", session: "sess_ambig2"
    });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.seedPod({ name: "nodegrade-smoke", costPerHr: 0.5 });
    await gql(ctx.proxyUrl, {
      query: `{ myself { clientBalance pods { id desiredStatus costPerHr runtime { uptimeInSeconds } } } }`
    });
    ctx.mock.setUptime(podId, 600);
    now += 600_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podId), "test-runpod-key", "test", "operator_kill");
    now += 10;
    await ctx.proxy.meterOnce();
    const settled = ctx.proxy.store.getSettlementByPodId(podId);
    assert.equal(settled.status, "unreconciled");
    assert.equal(settled.reason, "foreign_pods_in_window");

    assert.equal(attributeProviderCharge({
      meteredMinor: 1000, foreignPodsObserved: true,
      balanceBeforeUsd: 40, balanceAfterUsd: 39.5
    }).reason, "foreign_pods_in_window");
  } finally { await ctx.cleanup(); }
});

await test("billing3b: pod B in A's settlement lag → both unreconciled (keyless, no billing)", async () => {
  let now = 4_500_000;
  const lag = 60_000;
  const ctx = await setup({
    sessionBudgetMinor: 50_000_000,
    proxyOpts: { nowFn: () => now, settlementLagMs: lag, maxConcurrentPods: 1 },
    mockOpts: { nowFn: () => now, autoUptime: false, settlementLagMs: 0, initialBalanceUsd: 50 }
  });
  try {
    ctx.proxy.billing.fetchPodCharges = async () => ({ ok: false, totalUsd: null, error: "http_403" });
    const a = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "lag_a", session: "sess_lag_a"
    });
    const podA = a.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podA, 60);
    now += 60_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podA), "test-runpod-key", "test", "operator_kill");
    // No poll: B starts+stops inside A's settlement lag window.
    const b = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "lag_b", session: "sess_lag_b", principal: "user_bob"
    });
    const podB = b.json.data.podFindAndDeployOnDemand.id;
    assert.ok(ctx.proxy.store.getSettlementByPodId(podA).foreignPodIds.includes(podB));
    ctx.mock.setUptime(podB, 120);
    now += 120_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podB), "test-runpod-key", "test", "operator_kill");
    now += lag + 1;
    await ctx.proxy.meterOnce();
    const sA = ctx.proxy.store.getSettlementByPodId(podA);
    const sB = ctx.proxy.store.getSettlementByPodId(podB);
    assert.equal(sA.status, "unreconciled", JSON.stringify(sA));
    assert.equal(sA.reason, "foreign_pods_in_window");
    assert.equal(sB.status, "unreconciled", JSON.stringify(sB));
    assert.equal(sB.reason, "foreign_pods_in_window");
  } finally { await ctx.cleanup(); }
});

await test("billing4: billing timeout does not block wall-time stop", async () => {
  let now = 5_000_000;
  let releaseBilling;
  const hang = new Promise((r) => { releaseBilling = r; });
  const ctx = await setup({
    sessionBudgetMinor: 50_000_000,
    proxyOpts: {
      nowFn: () => now, settlementLagMs: 1, upstreamTimeoutMs: 50,
      maxConcurrentPods: 2, maxDurationSeconds: 100
    },
    mockOpts: { nowFn: () => now, autoUptime: false, settlementLagMs: 0, initialBalanceUsd: 90 }
  });
  try {
    const a = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "hang_a", session: "sess_hang_a", principal: "user_hang"
    });
    const podA = a.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podA, 10);
    now += 10_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podA), "test-runpod-key", "test", "operator_kill");

    ctx.proxy.billing.fetchPodCharges = async () => {
      await hang;
      return { ok: false, totalUsd: null, error: "upstream_timeout", timedOut: true };
    };

    const b = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "hang_b", session: "sess_hang_b", principal: "user_hang2"
    });
    const podB = b.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podB, 0);
    now += 150_000; // past maxDurationSeconds=100

    const meterP = ctx.proxy.meterOnce();
    await new Promise((r) => setTimeout(r, 30));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(ctx.proxy.store.getPod(podB).hard_stopped, true);
    releaseBilling();
    await meterP;
  } finally { await ctx.cleanup(); }
});

await test("billing5: failed report stays report_pending and retries (keyless)", async () => {
  let now = 6_000_000;
  let failReport = true;
  let reportCalls = 0;
  const origFetch = globalThis.fetch;
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    proxyOpts: {
      nowFn: () => now,
      settlementLagMs: 1,
      fetchImpl: async (url, opts) => {
        const u = String(url);
        if (u.includes("/v1/report")) {
          reportCalls += 1;
          if (failReport) return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
        }
        return origFetch(url, opts);
      }
    },
    mockOpts: { nowFn: () => now, autoUptime: false, settlementLagMs: 0, initialBalanceUsd: 50 }
  });
  try {
    const launch = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "rep_fail2", session: "sess_rep2"
    });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podId, 600);
    now += 600_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podId), "test-runpod-key", "test", "operator_kill");
    now += 10;
    await ctx.proxy.meterOnce();
    assert.equal(ctx.proxy.store.getSettlementByPodId(podId).status, "report_pending");
    failReport = false;
    await ctx.proxy.meterOnce();
    assert.equal(ctx.proxy.store.getSettlementByPodId(podId).status, "reconciled");
    assert.ok(reportCalls >= 2);
  } finally { await ctx.cleanup(); }
});

await test("billing6: partial/negative/missing-podId billing not finalized", async () => {
  assert.equal(validateBillingRecords({
    records: [{ podId: "p1", totalAmount: 0.35, timeBilledMs: 1_000 }],
    podIds: ["p1"], startedAtMs: 0, stoppedAtMs: 1_800_000
  }).reason, "billing_incomplete_coverage");
  assert.equal(validateBillingRecords({
    records: [{ podId: "other", totalAmount: 1, timeBilledMs: 1_800_000 }],
    podIds: ["p1"], startedAtMs: 0, stoppedAtMs: 1_800_000
  }).reason, "billing_pod_id_mismatch");
  assert.equal(validateBillingRecords({
    records: [{ podId: "p1", totalAmount: -1, timeBilledMs: 1_800_000 }],
    podIds: ["p1"], startedAtMs: 0, stoppedAtMs: 1_800_000
  }).reason, "billing_negative_or_invalid_amount");
  assert.equal(validateBillingRecords({
    records: [{ totalAmount: 1, timeBilledMs: 1_800_000 }],
    podIds: ["p1"], startedAtMs: 0, stoppedAtMs: 1_800_000
  }).reason, "billing_missing_record_pod_id");

  let now = 7_000_000;
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    proxyOpts: { nowFn: () => now, settlementLagMs: 1 },
    mockOpts: { nowFn: () => now, autoUptime: false, settlementLagMs: 0, initialBalanceUsd: 50 }
  });
  try {
    const launch = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "partial", session: "sess_partial"
    });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podId, 1800);
    now += 1800_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podId), "test-runpod-key", "test", "operator_kill");
    ctx.proxy.billing.fetchPodCharges = async () => ({
      ok: true,
      totalUsd: 0.35,
      records: [{ podId, totalAmount: 0.35, timeBilledMs: 1_000 }]
    });
    ctx.mock.setBalance(50);
    now += 10;
    await ctx.proxy.meterOnce();
    assert.equal(ctx.proxy.store.getSettlementByPodId(podId).status, "pending");
  } finally { await ctx.cleanup(); }
});

await test("billing7: implausible true-up unreconciled; enforce after true-up", async () => {
  assert.equal(isImplausibleTrueUp({
    deltaMinor: 1_000_000_000, meteredMinor: 1000, grantedMinor: 3_000_000, maxDeltaRatio: 2
  }).implausible, true);

  let now = 8_000_000;
  const ctx = await setup({
    sessionBudgetMinor: 3_000_000,
    proxyOpts: {
      nowFn: () => now, settlementLagMs: 1, trueUpMaxDeltaRatio: 2, maxConcurrentPods: 2
    },
    mockOpts: { nowFn: () => now, autoUptime: false, settlementLagMs: 0, initialBalanceUsd: 50 }
  });
  try {
    const launch = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "huge", session: "sess_huge"
    });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podId, 60);
    now += 60_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podId), "test-runpod-key", "test", "operator_kill");
    ctx.proxy.billing.fetchPodCharges = async () => ({
      ok: true,
      totalUsd: 1000,
      records: [{ podId, totalAmount: 1000, timeBilledMs: 60_000 }]
    });
    now += 10;
    await ctx.proxy.meterOnce();
    const settled = ctx.proxy.store.getSettlementByPodId(podId);
    assert.equal(settled.status, "unreconciled");
    assert.equal(settled.reason, "true_up_exceeds_hold_tolerance");
  } finally { await ctx.cleanup(); }
});

await test("billing7b: positive true-up immediately hard-stops sibling", async () => {
  let now = 8_500_000;
  const ctx = await setup({
    sessionBudgetMinor: 800_000,
    proxyOpts: {
      nowFn: () => now, settlementLagMs: 1, trueUpMaxDeltaRatio: 50,
      maxConcurrentPods: 2, maxDurationSeconds: 60
    },
    mockOpts: { nowFn: () => now, autoUptime: false, settlementLagMs: 0, initialBalanceUsd: 50 }
  });
  try {
    const a = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "sib_a", session: "sess_sib"
    });
    assert.equal(a.headers.get("x-agent-decision"), "allowed", JSON.stringify(a.json));
    const podA = a.json.data.podFindAndDeployOnDemand.id;
    const b = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "sib_b", session: "sess_sib"
    });
    assert.equal(b.headers.get("x-agent-decision"), "allowed", JSON.stringify(b.json));
    const podB = b.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podA, 1);
    now += 1_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podA), "test-runpod-key", "test", "operator_kill");
    // Plausible true-up that still blows the shared session budget.
    ctx.proxy.billing.fetchPodCharges = async () => ({
      ok: true,
      totalUsd: 1.0,
      records: [{ podId: podA, totalAmount: 1.0, timeBilledMs: 1_000 }]
    });
    now += 10;
    await ctx.proxy.meterOnce();
    assert.equal(ctx.proxy.store.getSettlementByPodId(podA).status, "reconciled",
      JSON.stringify(ctx.proxy.store.getSettlementByPodId(podA)));
    assert.equal(ctx.proxy.store.getPod(podB).hard_stopped, true);
  } finally { await ctx.cleanup(); }
});

await test("billing8a: settlement max age → unreconciled and drops key", async () => {
  let now = 10_000_000;
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    proxyOpts: { nowFn: () => now, settlementLagMs: 1, settlementMaxAgeMs: 5_000 },
    mockOpts: { nowFn: () => now, autoUptime: false, settlementLagMs: 0, initialBalanceUsd: 50 }
  });
  try {
    const launch = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "maxage", session: "sess_maxage"
    });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podId, 60);
    now += 60_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podId), "test-runpod-key", "test", "operator_kill");
    ctx.proxy.billing.fetchPodCharges = async () => ({
      ok: true, totalUsd: 0.01, records: [{ podId, totalAmount: 0.01, timeBilledMs: 1 }],
      timedOut: false
    });
    now += 10;
    await ctx.proxy.meterOnce();
    assert.equal(ctx.proxy.store.getSettlementByPodId(podId).status, "pending");
    assert.equal(ctx.proxy.hasPodApiKey(podId), true);
    now += 5_000;
    await ctx.proxy.meterOnce();
    const row = ctx.proxy.store.getSettlementByPodId(podId);
    assert.equal(row.status, "unreconciled");
    assert.equal(row.reason, "settlement_max_age");
    assert.equal(ctx.proxy.hasPodApiKey(podId), false);
  } finally { await ctx.cleanup(); }
});

await test("billing9: max-age must not rewrite report_pending payload", async () => {
  let now = 10_500_000;
  let failReport = true;
  let lastReportBody = null;
  const origFetch = globalThis.fetch;
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    proxyOpts: {
      nowFn: () => now,
      settlementLagMs: 1,
      settlementMaxAgeMs: 5_000,
      fetchImpl: async (url, opts) => {
        if (String(url).includes("/v1/report")) {
          lastReportBody = JSON.parse(opts.body);
          if (failReport) return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
        }
        return origFetch(url, opts);
      }
    },
    mockOpts: { nowFn: () => now, autoUptime: false, settlementLagMs: 0, initialBalanceUsd: 50 }
  });
  try {
    const launch = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "rp_age", session: "sess_rp_age"
    });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podId, 60);
    now += 60_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podId), "test-runpod-key", "test", "operator_kill");
    ctx.proxy.billing.fetchPodCharges = async () => ({
      ok: true,
      totalUsd: 0.05,
      records: [{ podId, totalAmount: 0.05, timeBilledMs: 60_000 }]
    });
    now += 10;
    await ctx.proxy.meterOnce();
    const pending = ctx.proxy.store.getSettlementByPodId(podId);
    assert.equal(pending.status, "report_pending", JSON.stringify(pending));
    assert.equal(pending.receiptDecision, "billing_true_up");
    const delta = pending.deltaMinor;
    assert.ok(delta > 0, `expected positive computed true-up, got ${delta}`);
    assert.equal(lastReportBody.actual_minor, delta);
    assert.equal(lastReportBody.decision, "billing_true_up");

    now += 5_000; // past max age — must retry same payload, not settlement_max_age/$0
    failReport = false;
    await ctx.proxy.meterOnce();
    const done = ctx.proxy.store.getSettlementByPodId(podId);
    assert.equal(done.status, "reconciled");
    assert.equal(done.deltaMinor, delta);
    assert.equal(done.reason, pending.reason);
    assert.notEqual(done.reason, "settlement_max_age");
    assert.equal(lastReportBody.actual_minor, delta);
    assert.equal(lastReportBody.decision, "billing_true_up");
  } finally { await ctx.cleanup(); }
});

await test("billing10: unexpected throw releases settling claim", async () => {
  let now = 10_800_000;
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    proxyOpts: { nowFn: () => now, settlementLagMs: 1 },
    mockOpts: { nowFn: () => now, autoUptime: false, settlementLagMs: 0, initialBalanceUsd: 50 }
  });
  try {
    const launch = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "throw1", session: "sess_throw"
    });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podId, 60);
    now += 60_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podId), "test-runpod-key", "test", "operator_kill");
    now += 10;
    ctx.proxy.billing.fetchPodCharges = async () => {
      throw new Error("simulated billing crash");
    };
    await assert.rejects(() => ctx.proxy.processBillingSettlements());
    const mid = ctx.proxy.store.getSettlementByPodId(podId);
    assert.equal(mid.status, "pending", "claim must be released without restart");
    assert.notEqual(mid.status, "settling");

    ctx.proxy.billing.fetchPodCharges = async () => ({ ok: false, totalUsd: null, error: "http_403" });
    await ctx.proxy.meterOnce();
    assert.equal(ctx.proxy.store.getSettlementByPodId(podId).status, "reconciled");
  } finally { await ctx.cleanup(); }
});

await test("billing8b: overlapping ticks claim settlement once", async () => {
  let now = 11_000_000;
  let reportCalls = 0;
  let releaseReport;
  const gate = new Promise((r) => { releaseReport = r; });
  const origFetch = globalThis.fetch;
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    proxyOpts: {
      nowFn: () => now,
      settlementLagMs: 1,
      fetchImpl: async (url, opts) => {
        if (String(url).includes("/v1/report")) {
          reportCalls += 1;
          await gate;
        }
        return origFetch(url, opts);
      }
    },
    mockOpts: { nowFn: () => now, autoUptime: false, settlementLagMs: 0, initialBalanceUsd: 50 }
  });
  try {
    const launch = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "claim1", session: "sess_claim"
    });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podId, 60);
    now += 60_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podId), "test-runpod-key", "test", "operator_kill");
    now += 10;
    const p1 = ctx.proxy.processBillingSettlements();
    const p2 = ctx.proxy.processBillingSettlements();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(reportCalls, 1, "second tick must not double-report");
    releaseReport();
    await Promise.all([p1, p2]);
    assert.equal(reportCalls, 1);
    assert.equal(ctx.proxy.store.getSettlementByPodId(podId).status, "reconciled");
  } finally { await ctx.cleanup(); }
});

await test("billing8c: settlement does not use another pod's retained key", async () => {
  let now = 12_000_000;
  const ctx = await setup({
    sessionBudgetMinor: 50_000_000,
    proxyOpts: { nowFn: () => now, settlementLagMs: 1, maxConcurrentPods: 2, settlementKeyDeadlineMs: 60_000 },
    mockOpts: { nowFn: () => now, autoUptime: false, settlementLagMs: 0, initialBalanceUsd: 50 }
  });
  try {
    ctx.proxy.billing.fetchPodCharges = async () => ({ ok: false, totalUsd: null, error: "http_403" });
    const a = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "key_a", session: "sess_key_a"
    });
    const podA = a.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podA, 30);
    now += 30_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podA), "test-runpod-key", "test", "operator_kill");
    // Mark A foreign so it will not reconcile via balance; keep its key.
    ctx.proxy.store.updateBillingSettlement(
      ctx.proxy.store.getSettlementByPodId(podA).settlementId,
      { foreignPodIds: ["foreign"] }
    );

    const b = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "key_b", session: "sess_key_b", principal: "user_bob"
    });
    const podB = b.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podB, 30);
    now += 30_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podB), "test-runpod-key", "test", "operator_kill");
    // Only A retains a key; B's key cleared — must not settle B with A's key.
    ctx.proxy.setPodApiKey(podB, null);
    assert.equal(ctx.proxy.hasPodApiKey(podA), true);
    assert.equal(ctx.proxy.hasPodApiKey(podB), false);
    now += 10;
    await ctx.proxy.meterOnce();
    assert.equal(ctx.proxy.store.getSettlementByPodId(podB).status, "pending");
    now += 60_000;
    await ctx.proxy.meterOnce();
    assert.equal(ctx.proxy.store.getSettlementByPodId(podB).status, "unreconciled");
    assert.equal(ctx.proxy.store.getSettlementByPodId(podB).reason, "missing_runpod_api_key");
  } finally { await ctx.cleanup(); }
});

await test("billing8f: a9faa81 sqlite upgrades when pod_id column missing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purser-upgrade-"));
  const dbPath = path.join(dir, "old.sqlite");
  const old = new DatabaseSync(dbPath);
  old.exec(`
    CREATE TABLE billing_settlements (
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
    CREATE INDEX idx_settlements_pending ON billing_settlements(status, settle_after_ms);
  `);
  old.prepare(`
    INSERT INTO billing_settlements (
      settlement_id, session_id, agent_id, principal_id, pod_ids_json, metered_minor,
      started_at_ms, stopped_at_ms, settle_after_ms, status, updated_at_ms
    ) VALUES ('s1', 'sess', 'agent', 'p', '["pod_old"]', 1, 1, 2, 3, 'pending', 4)
  `).run();
  old.close();

  const store = createRunpodStore({ dbPath });
  try {
    const row = store.getBillingSettlement("s1");
    assert.ok(row);
    assert.equal(row.podId, "pod_old");
    store.claimBillingSettlement("s1");
  } finally {
    store.close();
    for (const p of [dbPath, dbPath + "-wal", dbPath + "-shm"]) {
      try { fs.unlinkSync(p); } catch {}
    }
    try { fs.rmdirSync(dir); } catch {}
  }
});

await test("billing: spend_rate_divergence signal", async () => {
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    proxyOpts: { spendRateDivergeAbsUsd: 0.01, spendRateDivergePct: 0.01 }
  });
  try {
    const launch = await gql(ctx.proxyUrl, {
      query: LAUNCH_QUERY,
      variables: launchVars("NVIDIA A100 80GB PCIe", { volumeInGb: 0, containerDiskInGb: 0 })
    }, { idem: "div" });
    assert.equal(launch.headers.get("x-agent-decision"), "allowed");
    ctx.mock.seedPod({ name: "extra", costPerHr: 1.0, volumeInGb: 0, containerDiskInGb: 0 });
    await ctx.proxy.meterOnce({ runpodKey: "test-runpod-key" });
    const sigs = ctx.proxy.store.listSignals({ kind: "spend_rate_divergence" });
    assert.ok(sigs.length >= 1, "expected spend_rate_divergence signal");
  } finally { await ctx.cleanup(); }
});

await test("billing: settlement lag true-up via pass-through meterOnce", async () => {
  let now = 9_000_000;
  const lag = 300_000;
  const ctx = await setup({
    sessionBudgetMinor: 20_000_000,
    proxyOpts: { nowFn: () => now, settlementLagMs: lag },
    mockOpts: { nowFn: () => now, autoUptime: false, settlementLagMs: lag, initialBalanceUsd: 50 }
  });
  try {
    const launch = await gql(ctx.proxyUrl, { query: LAUNCH_QUERY, variables: launchVars() }, {
      idem: "settle_ok", session: "sess_settle"
    });
    const podId = launch.json.data.podFindAndDeployOnDemand.id;
    ctx.mock.setUptime(podId, 1800);
    now += 1800_000;
    await ctx.proxy.hardStopPod(ctx.proxy.store.getPod(podId), "test-runpod-key", "test", "operator_kill");
    await ctx.proxy.meterOnce();
    assert.equal(ctx.proxy.store.getSettlementByPodId(podId).status, "pending");
    now += lag + 1;
    ctx.mock.flushSettledCharges();
    await ctx.proxy.meterOnce();
    const settled = ctx.proxy.store.getSettlementByPodId(podId);
    assert.equal(settled.status, "reconciled", JSON.stringify(settled));
  } finally { await ctx.cleanup(); }
});

const failed = results.filter((r) => !r.ok);
console.log(`\nRunPod adapter: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
