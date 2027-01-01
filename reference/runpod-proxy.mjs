#!/usr/bin/env node
/**
 * Purser RunPod GraphQL proxy.
 *
 * Opt in: point GQL_URL here + send X-Agent-Session.
 * Launch: estimate → authorize → forward → true-up from compute costPerHr + disk.
 * Meter: uptime × (costPerHr + storage) via /checkpoint. hard_stop → podTerminate by default.
 * After pods end: wait settlement lag, reconcile provider charge → billing_true_up receipt.
 */
import http from "node:http";
import crypto from "node:crypto";
import { resolveOperatorToken } from "./env.mjs";
import { createRunpodStore } from "./runpod-store.mjs";
import {
  createRunpodBillingAdapter,
  diskStorageHourlyUsd,
  totalHourlyUsd,
  isImplausibleTrueUp,
  validateBillingRecords
} from "./provider-billing.mjs";

export const DEFAULT_GPU_PRICE_TABLE_USD = {
  "NVIDIA A100 80GB PCIe": 2.09,
  "NVIDIA A100-SXM4-80GB": 2.17,
  "NVIDIA H100 NVL": 2.99,
  "NVIDIA H100 PCIe": 2.69,
  "NVIDIA H100 80GB HBM3": 3.49,
  default: 3.5
};

const LAUNCH = new Set(["podFindAndDeployOnDemand", "podRentInterruptable"]);
const STOP = new Set(["podTerminate", "podStop"]);
/** Read-only / status GraphQL roots allowed without a spend authorize. */
const READ_ALLOW = new Set([
  "myself", "pod", "pods", "gpuTypes", "cpuTypes", "dataCenter", "dataCenters",
  "countryCodes", "lowestPrice", "savingsPlans"
]);

export function detectGraphqlOperations(query = "") {
  const cleaned = String(query).replace(/#[^\n]*/g, "").replace(/"(?:\\.|[^"\\])*"/g, '""');
  const found = [];
  const re = /\b(podFindAndDeployOnDemand|podRentInterruptable|podTerminate|podStop|pod|myself|gpuTypes)\b/g;
  let m;
  while ((m = re.exec(cleaned))) found.push(m[1]);
  return [...new Set(found)];
}

export function extractLaunchInput(body) {
  if (body?.variables?.input && typeof body.variables.input === "object") return body.variables.input;
  const q = body?.query || "";
  const out = {};
  for (const name of ["cloudType", "gpuTypeId", "name", "imageName"]) {
    const m = q.match(new RegExp(`${name}\\s*:\\s*"([^"]+)"`));
    if (m) out[name] = m[1];
  }
  for (const name of ["gpuCount", "volumeInGb", "containerDiskInGb"]) {
    const n = q.match(new RegExp(`${name}\\s*:\\s*(\\d+)`));
    if (n) out[name] = Number(n[1]);
  }
  return out;
}

export function extractPodIdFromStop(body) {
  return body?.variables?.id
    || body?.variables?.input?.podId
    || body?.variables?.podId
    || (body?.query || "").match(/podId\s*:\s*"([^"]+)"/)?.[1]
    || null;
}

export function usdToMinor(usd) {
  return Math.max(0, Math.ceil(Number(usd) * 1_000_000));
}

export function estimateHourlyUsd(gpuTypeId, priceTable = DEFAULT_GPU_PRICE_TABLE_USD, maxCostPerHr) {
  if (gpuTypeId && Object.prototype.hasOwnProperty.call(priceTable, gpuTypeId)) return priceTable[gpuTypeId];
  if (typeof maxCostPerHr === "number" && maxCostPerHr > 0) return maxCostPerHr;
  return priceTable.default ?? 3.5;
}

export function estimateGrantMinor({
  gpuTypeId, gpuCount = 1, maxDurationSeconds, priceTable, maxCostPerHrUsd,
  volumeInGb = 0, containerDiskInGb = 0, storageHourlyOverride = null
}) {
  const compute = estimateHourlyUsd(gpuTypeId, priceTable, maxCostPerHrUsd) * (gpuCount || 1);
  const hourly = totalHourlyUsd({
    costPerHr: compute, volumeInGb, containerDiskInGb, storageHourlyOverride
  });
  return usdToMinor(hourly * Math.max(maxDurationSeconds / 3600, 1 / 60));
}

/** Metered spend from uptime × effective $/hr (compute + storage). */
export function spendFromUptime({ uptimeSeconds, costPerHr }) {
  if (!(uptimeSeconds >= 0) || !(costPerHr > 0)) return 0;
  return usdToMinor((uptimeSeconds / 3600) * costPerHr);
}

export { diskStorageHourlyUsd, totalHourlyUsd };

export const LAUNCH_TAG_PREFIX = "__purser_";

export function makeLaunchTag() {
  return crypto.randomBytes(8).toString("hex");
}

/** Tag launch via pod name only (RunPod Pod.env is [String] — never select subfields). */
export function withLaunchTag(body, tag) {
  const out = JSON.parse(JSON.stringify(body || {}));
  if (!out.variables || typeof out.variables !== "object") out.variables = {};
  if (!out.variables.input || typeof out.variables.input !== "object") out.variables.input = {};
  const input = out.variables.input;
  const base = typeof input.name === "string" && input.name ? input.name : "pod";
  input.name = `${base}${LAUNCH_TAG_PREFIX}${tag}`;
  return out;
}

export function podMatchesLaunchTag(remote, tag) {
  if (!tag || !remote || typeof remote.name !== "string") return false;
  return remote.name.includes(`${LAUNCH_TAG_PREFIX}${tag}`);
}

/** HTTP 2xx, no network error, no GraphQL errors. 3xx/4xx/5xx = UNKNOWN. */
export function isKnownOk(up) {
  if (!up || up.networkError) return false;
  if (!(up.status >= 200 && up.status < 300)) return false;
  if (up.body?.errors?.length) return false;
  return true;
}

/** Clean myself.pods array (requires isKnownOk). */
export function podsListKnown(up) {
  return isKnownOk(up) && Array.isArray(up.body?.data?.myself?.pods);
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function finiteNum(v) {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Map GraphQL upstream to REST v2 base (https://api.runpod.io/graphql → …/v2). */
export function deriveRestBase(graphqlUrl = "") {
  try {
    const u = new URL(graphqlUrl);
    if (u.hostname === "api.runpod.io") return `${u.origin}/v2`;
    // Local mock: same origin; mock serves /v2/billing/pods alongside GraphQL.
    return u.origin;
  } catch {
    return "https://api.runpod.io/v2";
  }
}

function diskFromPodOrInput(podData, input = {}) {
  const volumeInGb = finiteNum(podData?.volumeInGb)
    ?? finiteNum(input.volumeInGb)
    ?? finiteNum(input.volume_in_gb)
    ?? 0;
  const containerDiskInGb = finiteNum(podData?.containerDiskInGb)
    ?? finiteNum(input.containerDiskInGb)
    ?? finiteNum(input.container_disk_in_gb)
    ?? 0;
  return { volumeInGb, containerDiskInGb };
}

function identityFrom(req) {
  return {
    sessionId: req.headers["x-agent-session"] || req.headers["x-bf-session-id"] || "",
    agentId: req.headers["x-agent-id"] || "runpod-agent",
    principalId: req.headers["x-agent-principal"] || "default-principal",
    purpose: req.headers["x-agent-purpose"] || "work",
    idemKey: req.headers["idempotency-key"] || req.headers["x-agent-intent"] || "",
    maxDurationHeader: finiteNum(req.headers["x-agent-max-duration-seconds"]),
    estimatedMaxHeader: finiteNum(req.headers["x-agent-estimated-max-minor"]),
    balanceCapHeader: finiteNum(req.headers["x-agent-balance-cap-usd"])
  };
}

function refuse(status, code, message, extra = {}) {
  return {
    status,
    body: { errors: [{ message, extensions: { code, ...extra } }] },
    headers: { "X-Agent-Decision": "refused", "X-Agent-Refusal-Code": code }
  };
}

export function createRunpodProxy({
  authorizerUrl = "http://127.0.0.1:8787",
  upstreamUrl = "https://api.runpod.io/graphql",
  /** REST base for /v2/billing/pods (defaults derived from GraphQL host). */
  restBaseUrl = "",
  heldApiKey = "",
  storePath = ":memory:",
  priceTable = DEFAULT_GPU_PRICE_TABLE_USD,
  maxCostPerHrUsd = 3.5,
  /** Hard ceiling on $/hr (estimate + actual, including disk). Null = no ceiling beyond estimates. */
  maxHourlyRateUsd = null,
  maxDurationSeconds = 3 * 3600,
  warnRunwayMinutes = 10,
  softStopRunwayMinutes = null,
  maxConcurrentPods = 1,
  hardStopAction = "terminate",
  balanceCapUsd = null,
  meterIntervalMs = 5_000,
  /** Wait after a pod stops before balance/billing true-up (default 5 min). */
  settlementLagMs = Number(process.env.PURSER_RUNPOD_SETTLEMENT_LAG_MS) || 5 * 60_000,
  /** After restart, how long to wait for a rehydrated pass-through key before unreconciled. */
  settlementKeyDeadlineMs = Number(process.env.PURSER_RUNPOD_SETTLEMENT_KEY_DEADLINE_MS) || 30 * 60_000,
  /** Max age after stop for incomplete/timeout billing retries before unreconciled (default 24h). */
  settlementMaxAgeMs = Number(process.env.PURSER_RUNPOD_SETTLEMENT_MAX_AGE_MS) || 24 * 60 * 60_000,
  /** Reject true-ups larger than this multiple of max(granted, metered). Default 2×. */
  trueUpMaxDeltaRatio = Number(process.env.PURSER_RUNPOD_TRUEUP_MAX_RATIO) || 2,
  trueUpMaxDeltaMinor = process.env.PURSER_RUNPOD_TRUEUP_MAX_MINOR
    ? Number(process.env.PURSER_RUNPOD_TRUEUP_MAX_MINOR) : null,
  /** Emit spend_rate_divergence when |provider−metered| exceeds both thresholds. */
  spendRateDivergeAbsUsd = Number(process.env.PURSER_RUNPOD_DIVERGE_ABS_USD) || 0.02,
  spendRateDivergePct = Number(process.env.PURSER_RUNPOD_DIVERGE_PCT) || 0.05,
  billingAdapter = null,
  /** Per-call timeout for RunPod upstream (ms), including billing body reads. */
  upstreamTimeoutMs = Number(process.env.PURSER_RUNPOD_TIMEOUT_MS) || 10_000,
  /** Consecutive successful reconciles with no tagged pod before releasing a lost-launch hold. */
  pendingLaunchMisses = 2,
  /** Minimum wall time across those misses before release (ms). */
  pendingLaunchGraceMs = 30_000,
  webhookUrl = "",
  operatorToken,
  fetchImpl = globalThis.fetch,
  nowFn = () => Date.now(),
  autoMeter = true
} = {}) {
  operatorToken = resolveOperatorToken(operatorToken);
  const store = createRunpodStore({ dbPath: storePath });
  const softMinutes = softStopRunwayMinutes ?? Math.max(1, Math.floor(warnRunwayMinutes / 2));
  const hourlyCeiling = finiteNum(maxHourlyRateUsd) > 0 ? maxHourlyRateUsd : null;
  const resolvedRestBase = restBaseUrl
    || process.env.PURSER_RUNPOD_REST_URL
    || deriveRestBase(upstreamUrl);
  const billing = billingAdapter || createRunpodBillingAdapter({
    restBaseUrl: resolvedRestBase,
    fetchImpl,
    divergeAbsUsd: spendRateDivergeAbsUsd,
    divergePct: spendRateDivergePct,
    timeoutMs: upstreamTimeoutMs
  });
  let meterTimer = null;
  let epoch = 0; // bumps on track; stale myself snapshots bail out
  let runpodChain = Promise.resolve(); // serialize launch + reconcile

  /** Pass-through keys (memory) + durable pending_stops/launches mirrors (keys never stored). */
  const st = {
    keys: new Map(),
    pendingStops: new Map(store.listPendingStops().map((r) => [r.podId, r])),
    pendingLaunches: new Map(store.listPendingLaunches().map((r) => [r.tag, { ...r, key: "" }])),
    inFlightStops: new Map(),
    verified: new Map(),
    keyFor(podId, fallback = "") {
      return st.keys.get(podId) || heldApiKey || fallback || "";
    },
    anyKey() {
      // Include keys retained for stopped pods awaiting billing settlement.
      for (const k of st.keys.values()) if (k) return k;
      for (const p of st.pendingLaunches.values()) if (p.key) return p.key;
      return heldApiKey || "";
    },
    remember(podId, key) {
      if (podId && key) st.keys.set(podId, key);
    },
    forget(podId) {
      st.keys.delete(podId);
      st.pendingStops.delete(podId);
      store.deletePendingStop(podId);
      st.inFlightStops.delete(podId);
    },
    applyKey(key) {
      for (const p of store.listActivePods()) st.remember(p.pod_id, key);
      for (const s of store.listOpenSettlements()) {
        if (s.podId) st.remember(s.podId, key);
      }
      for (const p of st.pendingLaunches.values()) p.key = key;
    },
    missingPods() {
      if (heldApiKey) return [];
      return store.listActivePods().filter((p) => !st.keys.has(p.pod_id)).map((p) => p.pod_id);
    },
    missingPending() {
      if (heldApiKey) return [];
      return [...st.pendingLaunches.values()].filter((p) => !p.key).map((p) => p.tag);
    },
    status() {
      const missing = st.missingPods();
      const pendingMissing = st.missingPending();
      return {
        enforcement_degraded: missing.length > 0 || pendingMissing.length > 0,
        pods_missing_api_key: missing,
        pending_launches_missing_api_key: pendingMissing,
        held_key_configured: Boolean(heldApiKey),
        pending_hard_stops: [...st.pendingStops.entries()].map(([pod_id, s]) => ({
          pod_id, reason: s.reason, attempts: s.attempts, next_at_ms: s.nextAtMs
        })),
        pending_launches: [...st.pendingLaunches.keys()]
      };
    },
    savePending(pend) {
      st.pendingLaunches.set(pend.tag, pend);
      store.upsertPendingLaunch(pend);
    },
    dropPending(tag) {
      st.pendingLaunches.delete(tag);
      store.deletePendingLaunch(tag);
    },
    scheduleStop(podId, reason) {
      const prev = st.pendingStops.get(podId) || { attempts: 0 };
      const attempts = prev.attempts + 1;
      const nextAtMs = nowFn() + Math.min(60_000, 2_000 * (2 ** Math.min(attempts - 1, 5)));
      const row = { reason, attempts, nextAtMs };
      st.pendingStops.set(podId, row);
      store.upsertPendingStop({ podId, reason, attempts, nextAtMs });
    },
    reloadDurable() {
      for (const row of store.listPendingLaunches()) {
        if (!st.pendingLaunches.has(row.tag)) st.pendingLaunches.set(row.tag, { ...row, key: "" });
      }
      for (const row of store.listPendingStops()) {
        if (!st.pendingStops.has(row.podId)) st.pendingStops.set(row.podId, row);
      }
    },
    clearKeys() { st.keys.clear(); }
  };
  const { pendingStops, pendingLaunches, inFlightStops } = st;

  const resolveKey = (req) => {
    const auth = req.headers["authorization"] || "";
    if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
    return heldApiKey || "";
  };
  const keyForPod = (podId, fallback = "") => st.keyFor(podId, fallback);
  const rememberPodKey = (podId, key) => st.remember(podId, key);
  const forgetPodKey = (podId) => st.forget(podId);
  const enforcementStatus = () => st.status();

  async function flagMissingKeys() {
    for (const pod of store.listActivePods()) {
      if (st.keyFor(pod.pod_id)) continue;
      const already = store.listSignals({ sessionId: pod.session_id, kind: "enforcement_degraded", unackedOnly: true })
        .some((s) => s.pod_id === pod.pod_id);
      if (already) continue;
      await emitSignal(pod, "enforcement_degraded", pod.budget_state || "warn", null, {
        message: "Pass-through RunPod key lost (process restart). Set PURSER_RUNPOD_API_KEY or send Bearer on myself/status before new launches.",
        held_key_configured: Boolean(heldApiKey)
      });
    }
    for (const pend of st.pendingLaunches.values()) {
      if (pend.key || heldApiKey) continue;
      const already = store.listSignals({ sessionId: pend.sessionId, kind: "enforcement_degraded", unackedOnly: true })
        .some((s) => s.payload?.launch_tag === pend.tag);
      if (already) continue;
      store.recordSignal({
        podId: `pending:${pend.tag}`,
        sessionId: pend.sessionId,
        kind: "enforcement_degraded",
        budgetState: "warn",
        runwaySeconds: null,
        payload: {
          launch_tag: pend.tag,
          hold_id: pend.holdId,
          message: "Pending lost-launch adopt needs a RunPod key after restart."
        }
      });
    }
  }

  function clearResolvedEnforcementDegraded() {
    if (st.missingPods().length || st.missingPending().length) return 0;
    return store.ackSignals({ kind: "enforcement_degraded" });
  }

  function withRunpodLock(fn) {
    const run = runpodChain.then(fn, fn);
    runpodChain = run.then(() => {}, () => {});
    return run;
  }

  async function authz(path, { method = "GET", body, headers = {} } = {}) {
    const res = await fetchImpl(`${authorizerUrl}${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    return { res, json: await res.json().catch(() => ({})) };
  }

  async function upstream(key, body, userAgent) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), upstreamTimeoutMs);
    const timeoutPromise = new Promise((_, reject) => {
      const fail = () => reject(Object.assign(new Error("upstream_timeout"), { name: "AbortError" }));
      if (ctrl.signal.aborted) fail();
      else ctrl.signal.addEventListener("abort", fail, { once: true });
    });
    try {
      // Race so a fetchImpl that ignores `signal` still fails closed on timeout.
      const res = await Promise.race([
        fetchImpl(upstreamUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${key}`,
            ...(userAgent ? { "User-Agent": userAgent } : {})
          },
          body: JSON.stringify(body),
          signal: ctrl.signal
        }),
        timeoutPromise
      ]);
      const text = await res.text();
      let parsed;
      try { parsed = JSON.parse(text); }
      catch { parsed = { errors: [{ message: "invalid_upstream_json" }] }; }
      return { status: res.status, body: parsed };
    } catch (err) {
      const timedOut = err?.name === "AbortError";
      return {
        status: 0,
        networkError: true,
        timedOut,
        body: { errors: [{ message: timedOut ? "upstream_timeout" : "upstream_network_error" }] }
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function adoptKey(key, userAgent = "purser-adopt/0.5") {
    if (!key) return false;
    const h = crypto.createHash("sha256").update(key).digest("hex");
    if (!st.verified.get(h)) {
      const up = await upstream(key, { query: "{ myself { id } }" }, userAgent);
      if (!isKnownOk(up) || !up.body?.data?.myself) return false;
      st.verified.set(h, true);
    }
    st.applyKey(key);
    clearResolvedEnforcementDegraded();
    return true;
  }

  async function emitSignal(pod, kind, budgetState, runwaySeconds, extra = {}) {
    const signal = store.recordSignal({
      podId: pod.pod_id, sessionId: pod.session_id, kind, budgetState, runwaySeconds,
      payload: { hold_id: pod.hold_id, cost_per_hr: pod.cost_per_hr, ...extra }
    });
    if (webhookUrl) {
      try {
        await fetchImpl(webhookUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(signal) });
      } catch { /* best-effort */ }
    }
    return signal;
  }

  async function terminatePod(key, podId, userAgent) {
    return upstream(key, {
      query: "mutation($id: String!) { podTerminate(input: { podId: $id }) }",
      variables: { id: podId }
    }, userAgent);
  }

  async function stopPod(key, podId, userAgent) {
    return upstream(key, {
      query: "mutation($id: String!) { podStop(input: { podId: $id }) { id desiredStatus } }",
      variables: { id: podId }
    }, userAgent);
  }

  async function hardStopPod(pod, key, userAgent, reason) {
    if (pod.hard_stopped) {
      pendingStops.delete(pod.pod_id);
      store.deletePendingStop(pod.pod_id);
      return { ok: false, reason: "already_stopped" };
    }
    const existing = inFlightStops.get(pod.pod_id);
    if (existing) return existing;

    const action = pod.hard_stop_action || hardStopAction;
    const stopKey = key || keyForPod(pod.pod_id);
    if (!stopKey) {
      st.scheduleStop(pod.pod_id, reason);
      await emitSignal(pod, "hard_stop_failed", pod.budget_state || "hard_stop", 0, {
        reason, error: "missing_runpod_api_key", action,
        attempts: pendingStops.get(pod.pod_id)?.attempts
      });
      return { ok: false, reason: "missing_runpod_api_key" };
    }

    const run = (async () => {
      const up = action === "stop"
        ? await stopPod(stopKey, pod.pod_id, userAgent)
        : await terminatePod(stopKey, pod.pod_id, userAgent);
      if (!isKnownOk(up)) {
        st.scheduleStop(pod.pod_id, reason);
        await emitSignal(pod, "hard_stop_failed", pod.budget_state || "hard_stop", 0, {
          reason, action, status: up.status, network_error: Boolean(up.networkError),
          timed_out: Boolean(up.timedOut), errors: up.body?.errors || [],
          attempts: pendingStops.get(pod.pod_id)?.attempts,
          next_at_ms: pendingStops.get(pod.pod_id)?.nextAtMs
        });
        return { ok: false, reason: up.networkError ? "upstream_network_error" : "upstream_rejected", status: up.status };
      }
      const latest = store.getPod(pod.pod_id) || pod;
      const stopMs = nowFn();
      const wallSeconds = Math.max(0, Math.floor((stopMs - latest.started_at_ms) / 1000));
      // Close the final uptime gap: meter through confirmed stop, not last poll watermark.
      const uptimeSeconds = Math.max(latest.last_uptime_seconds || 0, wallSeconds);
      const spent = Math.max(latest.checkpointed_minor, spendFromUptime({
        uptimeSeconds, costPerHr: latest.cost_per_hr
      }));
      await authz(`/v1/holds/${latest.hold_id}/commit`, {
        method: "POST",
        body: {
          actual_minor: spent,
          settlement_ref: `runpod:${latest.pod_id}`,
          delivery: "unknown",
          hold_token: latest.hold_token
        }
      });
      store.updateMetering(latest.pod_id, {
        last_uptime_seconds: uptimeSeconds,
        checkpointed_minor: spent,
        last_metered_at_ms: stopMs
      });
      store.markHardStopped(latest.pod_id);
      // Keep pass-through key until settlement finishes (pilot path has no held key).
      st.pendingStops.delete(latest.pod_id);
      store.deletePendingStop(latest.pod_id);
      await emitSignal(latest, "hard_stop", "hard_stop", 0, { reason, action, uptime_seconds: uptimeSeconds });
      await enqueueBillingSettlement(store.getPod(latest.pod_id) || { ...latest, checkpointed_minor: spent });
      return { ok: true };
    })();

    inFlightStops.set(pod.pod_id, run);
    try {
      return await run;
    } finally {
      if (inFlightStops.get(pod.pod_id) === run) inFlightStops.delete(pod.pod_id);
    }
  }

  async function finalizeStop(pod, upBody) {
    if (pod.hard_stopped) return;
    const nested = findPod(upBody, pod.pod_id);
    const stopMs = nowFn();
    const wallSeconds = Math.max(0, Math.floor((stopMs - pod.started_at_ms) / 1000));
    const observed = nested?.runtime?.uptimeInSeconds ?? nested?.uptimeSeconds ?? pod.last_uptime_seconds;
    const uptime = Math.max(observed || 0, wallSeconds);
    const spent = spendFromUptime({ uptimeSeconds: uptime, costPerHr: pod.cost_per_hr });
    const actual = Math.max(spent, pod.checkpointed_minor);
    await authz(`/v1/holds/${pod.hold_id}/commit`, {
      method: "POST",
      body: {
        actual_minor: actual,
        settlement_ref: `runpod:${pod.pod_id}`,
        delivery: "delivered",
        hold_token: pod.hold_token
      }
    });
    store.updateMetering(pod.pod_id, {
      last_uptime_seconds: uptime,
      checkpointed_minor: actual,
      last_metered_at_ms: stopMs
    });
    store.markHardStopped(pod.pod_id);
    st.pendingStops.delete(pod.pod_id);
    store.deletePendingStop(pod.pod_id);
    await enqueueBillingSettlement(store.getPod(pod.pod_id) || { ...pod, checkpointed_minor: actual });
  }

  function rangesOverlap(a0, a1, b0, b1) {
    return a0 < b1 && b0 < a1;
  }

  /**
   * Other Purser-tracked pods (any session) overlapping the balance window are foreign.
   * Window end is settlement time (not pod stop): charge posts after terminate, and another
   * pod can start/stop during lag with no poll in between.
   */
  function overlappingTrackedForeignIds(podId, _sessionId, startedAtMs, windowEndMs) {
    const foreign = [];
    const end = windowEndMs ?? nowFn();
    for (const p of store.listPods()) {
      if (p.pod_id === podId) continue;
      const pEnd = p.hard_stopped
        ? (p.last_metered_at_ms || p.updated_at_ms || end)
        : nowFn();
      if (!rangesOverlap(startedAtMs, end, p.started_at_ms, pEnd)) continue;
      foreign.push(p.pod_id);
    }
    return foreign;
  }

  function mergeForeignIds(existing, extras) {
    return [...new Set([...(existing || []), ...(extras || [])].filter(Boolean))];
  }

  /** Pods with open settlements whose balance window is still open. */
  function openSettlementPodIds(exceptPodId = null) {
    return store.listOpenSettlements()
      .map((s) => s.podId)
      .filter((id) => id && id !== exceptPodId);
  }

  /**
   * New launch ↔ pending settlements: shared account balance cannot be attributed.
   * Mark existing pending rows foreign, and return those pod ids for the new pod's metadata.
   */
  function markPendingSettlementsAmbiguous(newPodId) {
    const prior = openSettlementPodIds(newPodId);
    if (!newPodId) return prior;
    for (const s of store.listOpenSettlements()) {
      if (s.status !== "pending" && s.status !== "settling") continue;
      if (s.podId === newPodId) continue;
      store.updateBillingSettlement(s.settlementId, {
        foreignPodIds: mergeForeignIds(s.foreignPodIds, [newPodId])
      });
    }
    return prior;
  }

  function noteObservedRemotePods(remotePods, { forPodId = null } = {}) {
    const running = (remotePods || []).filter((p) => p && p.desiredStatus !== "EXITED");
    const runningIds = running.map((p) => p.id);
    for (const pod of store.listActivePods()) {
      const mine = new Set([pod.pod_id]);
      const foreign = runningIds.filter((id) => !mine.has(id));
      if (!foreign.length) continue;
      const meta = { ...(pod.metadata || {}) };
      meta.foreign_pod_ids = mergeForeignIds(meta.foreign_pod_ids, foreign);
      store.updateMetering(pod.pod_id, { metadata_json: JSON.stringify(meta) });
    }
    for (const s of store.listOpenSettlements()) {
      const mine = new Set([s.podId, ...(s.podIds || [])].filter(Boolean));
      const foreign = runningIds.filter((id) => !mine.has(id));
      if (!foreign.length) continue;
      store.updateBillingSettlement(s.settlementId, {
        foreignPodIds: mergeForeignIds(s.foreignPodIds, foreign)
      });
    }
    if (forPodId) {
      const pod = store.getPod(forPodId);
      if (pod) {
        const meta = { ...(pod.metadata || {}) };
        meta.foreign_pod_ids = mergeForeignIds(
          meta.foreign_pod_ids,
          runningIds.filter((id) => id !== forPodId)
        );
        store.updateMetering(forPodId, { metadata_json: JSON.stringify(meta) });
      }
    }
  }

  async function enqueueBillingSettlement(pod) {
    if (!pod?.pod_id || !pod.session_id) return;
    if (store.getSettlementByPodId(pod.pod_id)) return; // settle each pod once
    const stoppedAtMs = nowFn();
    const meta = pod.metadata || {};
    const foreign = mergeForeignIds(
      meta.foreign_pod_ids,
      overlappingTrackedForeignIds(pod.pod_id, pod.session_id, pod.started_at_ms, stoppedAtMs)
    );
    store.upsertBillingSettlement({
      sessionId: pod.session_id,
      agentId: pod.agent_id,
      principalId: pod.principal_id,
      podId: pod.pod_id,
      podIds: [pod.pod_id],
      meteredMinor: pod.checkpointed_minor || 0,
      grantedMinor: pod.granted_minor ?? null,
      balanceBeforeUsd: meta.balance_before_usd ?? null,
      startedAtMs: pod.started_at_ms,
      stoppedAtMs,
      settleAfterMs: stoppedAtMs + Math.max(0, settlementLagMs),
      keyDeadlineMs: stoppedAtMs + Math.max(settlementLagMs, settlementKeyDeadlineMs),
      status: "pending",
      foreignPodIds: foreign,
      launchRemoteIds: meta.launch_remote_ids || []
    });
  }

  /** Settlements use only the pod's own retained key (or held key) — never another pod's. */
  async function processBillingSettlements(userAgent = "purser-settle/0.5") {
    const due = store.listOpenSettlements({ dueBeforeMs: nowFn() });
    for (const row of due) {
      const k = keyForPod(row.podId || row.podIds?.[0] || "") || heldApiKey;
      await settleOne(row, k, userAgent);
    }
  }

  async function releaseClaimToPending(settlementId, extra = {}) {
    store.updateBillingSettlement(settlementId, { status: "pending", ...extra });
  }

  async function settleOne(row, key, userAgent) {
    const claimed = store.claimBillingSettlement(row.settlementId);
    if (!claimed) return;
    const priorStatus = claimed.priorStatus;
    row = { ...row, ...claimed, status: priorStatus, priorStatus };

    try {
      const finishUnreconciled = async (reason, extra = {}) => {
        const attr = {
          status: "unreconciled",
          providerMinor: extra.providerMinor ?? null,
          meteredMinor: row.meteredMinor,
          deltaMinor: extra.deltaMinor ?? null,
          reason,
          source: null
        };
        store.updateBillingSettlement(row.settlementId, {
          status: "report_pending",
          reason: attr.reason,
          receiptDecision: "billing_unreconciled",
          providerMinor: attr.providerMinor,
          deltaMinor: attr.deltaMinor,
          source: null,
          ...extra.fields
        });
        const posted = await emitSettlementReceipt(row, attr);
        if (!posted) return;
        await finalizeSettlement(row, attr);
      };

      // Durable outbox: retry computed report forever with the same payload (no max-age rewrite).
      if (priorStatus === "report_pending") {
        const attr = {
          status: row.receiptDecision === "billing_unreconciled" ? "unreconciled" : "reconciled",
          providerMinor: row.providerMinor,
          meteredMinor: row.meteredMinor,
          deltaMinor: row.deltaMinor,
          reason: row.reason,
          source: row.source
        };
        const posted = await emitSettlementReceipt(row, attr);
        if (!posted) {
          store.updateBillingSettlement(row.settlementId, { status: "report_pending" });
          return;
        }
        await finalizeSettlement(row, attr);
        return;
      }

      // Max age only for still-pending (uncomputed) settlements.
      if (settlementMaxAgeMs > 0 && nowFn() - row.stoppedAtMs >= settlementMaxAgeMs) {
        await finishUnreconciled("settlement_max_age");
        return;
      }

      if (!key) {
        if (row.keyDeadlineMs != null && nowFn() >= row.keyDeadlineMs) {
          await finishUnreconciled("missing_runpod_api_key");
        } else {
          await releaseClaimToPending(row.settlementId);
        }
        return;
      }

      let billingTotalUsd = null;
      let billingApiOk = false;
      if (key) {
        const billed = await billing.fetchPodCharges({
          apiKey: key,
          podIds: [row.podId || row.podIds?.[0]].filter(Boolean),
          startTime: row.startedAtMs - 60_000,
          endTime: nowFn() + 60_000,
          bucketSize: "hour",
          timeoutMs: upstreamTimeoutMs
        });
        if (billed.ok) {
          const v = (billing.validateBillingRecords || validateBillingRecords)({
            records: billed.records || [],
            podIds: [row.podId || row.podIds?.[0]].filter(Boolean),
            startedAtMs: row.startedAtMs,
            stoppedAtMs: row.stoppedAtMs
          });
          if (v.ok) {
            billingApiOk = true;
            billingTotalUsd = v.totalUsd;
          } else if (v.retry) {
            await releaseClaimToPending(row.settlementId);
            return;
          } else {
            await finishUnreconciled(v.reason);
            return;
          }
        } else if (billed.timedOut) {
          await releaseClaimToPending(row.settlementId);
          return;
        }
        // http_403 / other failures fall through to balance delta.
      }

      let balanceAfterUsd = null;
      const up = await fetchMyselfPods(key, userAgent);
      if (podsListKnown(up)) {
        const myself = up.body.data.myself;
        if (typeof myself.clientBalance === "number") balanceAfterUsd = myself.clientBalance;
        noteObservedRemotePods(myself.pods, { forPodId: row.podId });
        row = { ...row, ...(store.getBillingSettlement(row.settlementId) || {}), priorStatus };
      } else if (!billingApiOk) {
        await releaseClaimToPending(row.settlementId);
        return;
      }

      // Balance window = baseline → settlement now (not merely pod run interval).
      const settleNow = nowFn();
      const overlapForeign = overlappingTrackedForeignIds(
        row.podId, row.sessionId, row.startedAtMs, settleNow
      );
      const foreignPodsObserved = mergeForeignIds(row.foreignPodIds, overlapForeign).length > 0
        || (row.launchRemoteIds || []).some((id) => id && id !== row.podId);

      if (foreignPodsObserved && !billingApiOk) {
        store.updateBillingSettlement(row.settlementId, {
          foreignPodIds: mergeForeignIds(row.foreignPodIds, overlapForeign)
        });
      }

      // Settlement lag: charge not visible yet and balance unchanged → retry later.
      if (
        !billingApiOk
        && !foreignPodsObserved
        && typeof row.balanceBeforeUsd === "number"
        && typeof balanceAfterUsd === "number"
        && Math.abs(row.balanceBeforeUsd - balanceAfterUsd) < 1e-9
        && row.meteredMinor > 0
      ) {
        await releaseClaimToPending(row.settlementId);
        return;
      }

      let attr = billing.attributeCharge({
        meteredMinor: row.meteredMinor,
        billingTotalUsd,
        billingApiOk,
        balanceBeforeUsd: row.balanceBeforeUsd,
        balanceAfterUsd,
        foreignPodsObserved
      });

      if (attr.status === "reconciled") {
        const check = isImplausibleTrueUp({
          deltaMinor: attr.deltaMinor,
          meteredMinor: row.meteredMinor,
          grantedMinor: row.grantedMinor,
          maxDeltaRatio: trueUpMaxDeltaRatio,
          maxDeltaMinor: trueUpMaxDeltaMinor
        });
        if (check.implausible) {
          attr = {
            status: "unreconciled",
            providerMinor: attr.providerMinor,
            meteredMinor: row.meteredMinor,
            deltaMinor: attr.deltaMinor,
            reason: check.reason,
            source: null
          };
        }
      }

      const decision = attr.status === "reconciled" ? "billing_true_up" : "billing_unreconciled";
      store.updateBillingSettlement(row.settlementId, {
        status: "report_pending",
        reason: attr.reason,
        providerMinor: attr.providerMinor,
        deltaMinor: attr.deltaMinor,
        source: attr.source,
        receiptDecision: decision,
        foreignPodIds: mergeForeignIds(row.foreignPodIds, overlapForeign)
      });
      const posted = await emitSettlementReceipt(row, attr);
      if (!posted) return;
      await finalizeSettlement(row, attr);
    } finally {
      // Unexpected throw (or forgotten release) must not leave the row stuck in settling.
      const cur = store.getBillingSettlement(row.settlementId);
      if (cur?.status === "settling") {
        store.updateBillingSettlement(row.settlementId, {
          status: priorStatus === "report_pending" ? "report_pending" : "pending"
        });
      }
    }
  }

  async function finalizeSettlement(row, attr) {
    const decision = attr.status === "reconciled" ? "billing_true_up" : "billing_unreconciled";
    store.updateBillingSettlement(row.settlementId, {
      status: attr.status,
      reason: attr.reason,
      providerMinor: attr.providerMinor,
      deltaMinor: attr.deltaMinor,
      source: attr.source,
      receiptDecision: decision
    });
    if (row.podId) forgetPodKey(row.podId);
    if (attr.status === "reconciled" && (attr.deltaMinor || 0) > 0) {
      await enforceAfterTrueUp(row);
    }
  }

  async function enforceAfterTrueUp(row) {
    // Immediate budget check so siblings stop without waiting for the next meter tick.
    try {
      const bud = await authz(
        `/v1/sessions/${encodeURIComponent(row.sessionId)}/budget?agent_id=${encodeURIComponent(row.agentId)}`
      );
      if (!bud.res.ok) return;
      if (bud.json.budget_state === "hard_stop" || bud.json.budget_exceeded) {
        for (const p of store.listActivePods({ principalId: row.principalId })) {
          store.updateMetering(p.pod_id, { budget_state: "hard_stop" });
          await hardStopPod(p, keyForPod(p.pod_id), "purser-trueup/0.5", "budget_hard_stop_after_true_up");
        }
      }
    } catch { /* fail closed next tick */ }
  }

  async function emitSettlementReceipt(row, attr) {
    const decision = attr.status === "reconciled" ? "billing_true_up" : "billing_unreconciled";
    const delta = attr.status === "reconciled" ? Math.max(0, attr.deltaMinor || 0) : 0;
    const idem = `billing_settle_${row.settlementId}`;
    const attempts = (row.reportAttempts || 0) + 1;
    store.updateBillingSettlement(row.settlementId, { reportAttempts: attempts });
    let out;
    try {
      out = await authz("/v1/report", {
        method: "POST",
        headers: { "Idempotency-Key": idem },
        body: {
          idempotency_key: idem,
          session_id: row.sessionId,
          agent_id: row.agentId,
          principal_id: row.principalId,
          rail: "gpu",
          payee: "api.runpod.io",
          actual_minor: delta,
          asset: "USD",
          scale: 6,
          decision,
          code: attr.reason,
          settlement_ref: `runpod:billing_true_up:${row.podId || row.podIds?.[0] || ""}`,
          delivery: attr.status === "reconciled" ? "delivered" : "unknown",
          metadata: {
            provider_minor: attr.providerMinor,
            metered_minor: attr.meteredMinor,
            delta_minor: attr.deltaMinor,
            source: attr.source,
            reason: attr.reason,
            pod_id: row.podId,
            // Balance attribution cannot see network volumes or serverless.
            balance_blind_spots: ["network_volumes", "serverless"]
          }
        }
      });
    } catch {
      return false;
    }
    if (!out.res.ok) return false;
    await emitSignal({
      pod_id: row.podId || row.podIds?.[0] || "none",
      session_id: row.sessionId,
      hold_id: null,
      cost_per_hr: 0
    }, decision, attr.status === "reconciled" ? "normal" : "warn", null, {
      provider_minor: attr.providerMinor,
      metered_minor: attr.meteredMinor,
      delta_minor: attr.deltaMinor,
      reason: attr.reason,
      source: attr.source,
      pod_ids: row.podIds
    });
    return true;
  }

  async function fetchMyselfPods(key, userAgent) {
    // Pod.env is [String] on real RunPod — never select subfields. Tag lives in name.
    // volumeInGb / containerDiskInGb are Int on Pod; spendDetails is account-level storage burn.
    return upstream(key, {
      query: `{ myself { clientBalance currentSpendPerHr spendDetails { localStoragePerHour networkStoragePerHour gpuComputePerHour } pods { id name desiredStatus costPerHr volumeInGb containerDiskInGb runtime { uptimeInSeconds } } } }`
    }, userAgent);
  }

  function matchTaggedPod(remotePods, tag) {
    const tracked = new Set(store.listActivePods().map((p) => p.pod_id));
    return (remotePods || []).find((p) =>
      p && p.desiredStatus !== "EXITED" && !tracked.has(p.id) && podMatchesLaunchTag(p, tag)
    ) || null;
  }

  async function findTaggedLaunchPod(key, tag, userAgent) {
    if (!key || !tag) return null;
    const up = await fetchMyselfPods(key, userAgent);
    if (!podsListKnown(up)) return null;
    return matchTaggedPod(up.body.data.myself.pods, tag);
  }

  async function trackAdoptedLaunch(pend, podData, key, clientBalanceMinor = null) {
    const disks = diskFromPodOrInput(podData, {
      volumeInGb: pend.volumeInGb, containerDiskInGb: pend.containerDiskInGb
    });
    const computeHourly = Number(podData.costPerHr) > 0 ? Number(podData.costPerHr) : pend.estimatedComputeHourly ?? pend.estimatedHourly;
    const actualHourly = billing.estimateTotalHourlyUsd({
      costPerHr: computeHourly, ...disks
    });
    const stopKey = key || pend.key || heldApiKey || "";
    let budgetState = pend.budgetState || "normal";
    let granted = pend.grantedMinor;

    if (hourlyCeiling != null && actualHourly > hourlyCeiling) budgetState = "hard_stop";
    store.upsertPod({
      pod_id: podData.id,
      hold_id: pend.holdId,
      hold_token: pend.holdToken,
      session_id: pend.sessionId,
      agent_id: pend.agentId,
      principal_id: pend.principalId,
      cost_per_hr: actualHourly,
      estimated_cost_per_hr: pend.estimatedHourly,
      granted_minor: granted,
      max_duration_seconds: pend.duration,
      started_at_ms: pend.createdAtMs || nowFn(),
      desired_status: podData.desiredStatus || "RUNNING",
      gpu_type_id: pend.gpuTypeId,
      hard_stop_action: hardStopAction,
      budget_state: budgetState,
      balance_floor_minor: pend.balanceFloor,
      metadata: {
        balance_cap_usd: pend.balCap,
        launch_tag: pend.tag,
        gpu_count: pend.gpuCount || 1,
        adopted_from_lost_response: true,
        compute_cost_per_hr: computeHourly,
        storage_cost_per_hr: actualHourly - computeHourly,
        volume_in_gb: disks.volumeInGb,
        container_disk_in_gb: disks.containerDiskInGb,
        balance_before_usd: clientBalanceMinor != null ? clientBalanceMinor / 1_000_000 : pend.balanceBeforeUsd ?? null,
        launch_remote_ids: pend.launchRemoteIds || [],
        foreign_pod_ids: (pend.launchRemoteIds || []).filter((id) => id !== podData.id)
      }
    });
    rememberPodKey(podData.id, stopKey);
    const priorSettlePods = markPendingSettlementsAmbiguous(podData.id);
    if (priorSettlePods.length) {
      const meta = { ...(store.getPod(podData.id)?.metadata || {}) };
      meta.foreign_pod_ids = mergeForeignIds(meta.foreign_pod_ids, priorSettlePods);
      store.updateMetering(podData.id, { metadata_json: JSON.stringify(meta) });
    }
    epoch += 1;
    st.dropPending(pend.tag);

    const stopped = await enforceHourlyAndTrueUp({
      podId: podData.id, holdId: pend.holdId, holdToken: pend.holdToken,
      actualHourly, duration: pend.duration, granted, key: stopKey,
      userAgent: "purser-adopt/0.5"
    });
    if (stopped) return;
    await meterPod(store.getPod(podData.id), stopKey, "purser-adopt/0.5", {
      fresh: true, clientBalanceMinor
    });
  }

  /** Shared post-create / post-adopt policy: hourly ceiling then grant true-up. */
  async function enforceHourlyAndTrueUp({
    podId, holdId, holdToken, actualHourly, duration, granted, key, userAgent
  }) {
    if (hourlyCeiling != null && actualHourly > hourlyCeiling) {
      await hardStopPod(store.getPod(podId), key, userAgent, "over_hourly_rate");
      return "over_hourly_rate";
    }
    const trueUp = usdToMinor(actualHourly * (Math.max(duration, 0) / 3600));
    if (trueUp <= granted) return null;
    const ext = await authz(`/v1/holds/${holdId}/extend`, {
      method: "POST",
      body: { additional_ttl_seconds: 60, additional_minor: trueUp - granted, hold_token: holdToken }
    });
    if (!ext.res.ok) {
      store.updateMetering(podId, { budget_state: "hard_stop" });
      await hardStopPod(store.getPod(podId), key, userAgent, "true_up_refused");
      return "true_up_refused";
    }
    store.updateMetering(podId, { granted_minor: Math.max(ext.json.granted_minor ?? trueUp, trueUp) });
    return null;
  }

  /** On each clean pods list: adopt pending tags or release after N misses over grace window. */
  async function resolvePendingLaunches(key, remotePods, clientBalanceMinor = null) {
    const now = nowFn();
    for (const [tag, pend] of [...pendingLaunches.entries()]) {
      const found = matchTaggedPod(remotePods, tag);
      if (found) {
        await trackAdoptedLaunch(pend, found, key || pend.key, clientBalanceMinor);
        continue;
      }
      pend.cleanMisses = (pend.cleanMisses || 0) + 1;
      if (pend.firstCleanMissAtMs == null) pend.firstCleanMissAtMs = now;
      st.savePending(pend);
      if (
        pend.cleanMisses >= pendingLaunchMisses
        && (now - pend.firstCleanMissAtMs) >= pendingLaunchGraceMs
      ) {
        await authz(`/v1/holds/${pend.holdId}/release`, {
          method: "POST",
          body: { reason: "launch_response_lost_no_pod", hold_token: pend.holdToken }
        }).catch(() => {});
        st.dropPending(tag);
      }
    }
  }

  /** UNKNOWN → ok:false (keep holds). Only a clean 2xx pods[] may finalize. */
  async function reconcile(key, userAgent = "purser-reconcile/0.5", { gen = epoch } = {}) {
    if (!key) return { ok: false, error: "missing_key", runningIds: new Set(), clientBalance: null };
    const activeAtStart = new Set(store.listActivePods().map((p) => p.pod_id));
    const up = await fetchMyselfPods(key, userAgent);
    if (!podsListKnown(up)) {
      return {
        ok: false,
        error: up.timedOut ? "upstream_timeout"
          : (up.status >= 200 && up.status < 300 ? (up.body?.errors?.length ? "graphql_errors" : "pods_unknown") : "http_error"),
        runningIds: new Set(), clientBalance: null, up
      };
    }
    if (gen !== epoch) {
      return { ok: false, error: "stale_snapshot", runningIds: new Set(), clientBalance: null, up };
    }
    const myself = up.body.data.myself;
    const balMinor = typeof myself.clientBalance === "number" ? usdToMinor(myself.clientBalance) : null;
    await resolvePendingLaunches(key, myself.pods, balMinor);
    const runningIds = new Set(
      myself.pods.filter((p) => p && p.desiredStatus !== "EXITED").map((p) => p.id)
    );
    // Persist any non-owned running pods as foreign for balance attribution.
    // Other sessions' Purser pods count as foreign even if we tracked them.
    noteObservedRemotePods(myself.pods);
    for (const pod of store.listActivePods()) {
      if (runningIds.has(pod.pod_id)) continue;
      if (!activeAtStart.has(pod.pod_id)) continue;
      await finalizeStop(pod, up.body);
    }
    return {
      ok: true,
      runningIds,
      clientBalance: typeof myself.clientBalance === "number" ? myself.clientBalance : null,
      currentSpendPerHr: typeof myself.currentSpendPerHr === "number" ? myself.currentSpendPerHr : 0,
      spendDetails: myself.spendDetails || null,
      myself,
      remote: myself.pods,
      up
    };
  }

  async function retryPendingStops(userAgent) {
    const now = nowFn();
    for (const [podId, st] of [...pendingStops.entries()]) {
      if (now < st.nextAtMs) continue;
      const pod = store.getPod(podId);
      if (!pod || pod.hard_stopped) {
        pendingStops.delete(podId);
        store.deletePendingStop(podId);
        continue;
      }
      if (!keyForPod(podId)) continue; // wait until a key is available
      await hardStopPod(pod, keyForPod(podId), userAgent, st.reason);
    }
  }

  function findPod(body, podId) {
    const data = body?.data;
    if (!data) return null;
    if (data.pod?.id === podId) return data.pod;
    if (data.myself?.pods) return data.myself.pods.find((p) => p.id === podId) || null;
    for (const k of Object.keys(data)) if (data[k]?.id === podId) return data[k];
    return null;
  }

  async function handleLaunch(req, gqlBody, id) {
    return withRunpodLock(() => handleLaunchLocked(req, gqlBody, id));
  }

  async function handleLaunchLocked(req, gqlBody, id) {
    if (!id.sessionId) return refuse(400, "session_required", "X-Agent-Session required");

    const key = resolveKey(req);
    if (!key) {
      return refuse(401, "missing_runpod_api_key",
        "RunPod API key required (Authorization: Bearer) or PURSER_RUNPOD_API_KEY");
    }

    // After restart, refuse launches for a principal until a non-launch request rehydrates keys.
    const unkeyedForPrincipal = store.listActivePods({ principalId: id.principalId })
      .filter((p) => !keyForPod(p.pod_id));
    if (unkeyedForPrincipal.length) {
      return refuse(403, "enforcement_degraded",
        "Pass-through API key missing after restart for tracked pod(s); call myself/status with Bearer to rehydrate, or set PURSER_RUNPOD_API_KEY",
        { pods_missing_api_key: unkeyedForPrincipal.map((p) => p.pod_id) });
    }

    const rec = await reconcile(key, req.headers["user-agent"], { gen: epoch });
    if (!rec.ok) {
      return refuse(503, "reconcile_unavailable",
        "RunPod pod list unavailable; refusing launch (fail closed)", { detail: rec.error });
    }

    const trackedForPrincipal = store.countActivePods({ principalId: id.principalId });
    const runningRemote = rec.runningIds.size;
    if (trackedForPrincipal >= maxConcurrentPods || runningRemote >= maxConcurrentPods) {
      return refuse(403, "over_per_session", `Max concurrent pods (${maxConcurrentPods}) reached`);
    }

    const input = extractLaunchInput(gqlBody);
    const gpuTypeId = input.gpuTypeId || "default";
    const gpuCount = input.gpuCount || 1;
    const launchDisks = diskFromPodOrInput({}, input);
    // Client may only shorten wall time — never raise policy max. Non-finite headers ignored.
    const duration = id.maxDurationHeader > 0
      ? Math.min(id.maxDurationHeader, maxDurationSeconds)
      : maxDurationSeconds;
    // Price table is per-GPU; Pod.costPerHr is whole-pod compute (disk billed separately).
    const estimatedComputeHourly = estimateHourlyUsd(gpuTypeId, priceTable, maxCostPerHrUsd) * gpuCount;
    const estimatedHourly = billing.estimateTotalHourlyUsd({
      costPerHr: estimatedComputeHourly, ...launchDisks
    });
    if (hourlyCeiling != null && estimatedHourly > hourlyCeiling) {
      return refuse(403, "over_hourly_rate",
        `Estimated $${estimatedHourly}/hr exceeds maxHourlyRateUsd $${hourlyCeiling}`);
    }
    const policyEstimate = estimateGrantMinor({
      gpuTypeId, gpuCount, maxDurationSeconds: duration, priceTable, maxCostPerHrUsd,
      ...launchDisks
    });
    const estimated = id.estimatedMaxHeader > 0
      ? Math.min(id.estimatedMaxHeader, policyEstimate)
      : policyEstimate;
    const launchBalanceUsd = typeof rec.clientBalance === "number" ? rec.clientBalance : null;
    const launchRemoteIds = (rec.remote || [])
      .filter((p) => p && p.desiredStatus !== "EXITED")
      .map((p) => p.id);
    const idemKey = `runpod_launch_${crypto.randomBytes(10).toString("hex")}`;

    let auth;
    try {
      auth = await authz("/v1/authorize", {
        method: "POST",
        headers: { "Idempotency-Key": idemKey },
        body: {
          idempotency_key: idemKey,
          session_id: id.sessionId,
          agent_id: id.agentId,
          principal_id: id.principalId,
          rail: "gpu",
          payee: "api.runpod.io",
          estimated_max_minor: estimated,
          asset: "USD",
          scale: 6,
          ttl_seconds: Math.min(duration, 86400),
          purpose: id.purpose,
          metadata: { provider: "runpod", gpu_type_id: gpuTypeId, estimated_cost_per_hr: estimatedHourly }
        }
      });
    } catch {
      return refuse(503, "ledger_unavailable", "Authorizer unreachable");
    }

    if (!auth.res.ok) {
      return {
        status: auth.res.status,
        body: { errors: [{ message: auth.json.message || "Refused", extensions: { code: auth.json.code, purser: auth.json } }] },
        headers: {
          "X-Agent-Decision": "refused",
          "X-Agent-Refusal-Code": auth.json.code || "do_not_retry",
          ...(auth.json.receipt_id ? { "X-Agent-Receipt": auth.json.receipt_id } : {})
        }
      };
    }
    if (auth.res.headers.get("x-idempotent-replay") === "true") {
      return refuse(409, "idempotent_replay", "Duplicate launch authorize; refusing to re-call RunPod");
    }

    // Re-check concurrency under the lock after authorize (parallel clients + remote churn).
    if (store.countActivePods({ principalId: id.principalId }) >= maxConcurrentPods) {
      await authz(`/v1/holds/${auth.json.hold_id}/release`, {
        method: "POST", body: { reason: "over_per_session_race", hold_token: auth.json.hold_token }
      });
      return refuse(403, "over_per_session", `Max concurrent pods (${maxConcurrentPods}) reached`);
    }

    const holdId = auth.json.hold_id;
    const holdToken = auth.json.hold_token;
    const headerCap = id.balanceCapHeader > 0 ? id.balanceCapHeader : null;
    const balCap = balanceCapUsd != null && headerCap != null
      ? Math.min(balanceCapUsd, headerCap)
      : (balanceCapUsd ?? headerCap);
    const balanceFloor = (typeof balCap === "number" && balCap > 0 && typeof rec.clientBalance === "number")
      ? Math.max(0, usdToMinor(rec.clientBalance) - usdToMinor(balCap))
      : null;
    const launchTag = makeLaunchTag();
    const taggedBody = withLaunchTag(gqlBody, launchTag);
    const field = detectGraphqlOperations(gqlBody.query).find((o) => LAUNCH.has(o));

    const up = await upstream(key, taggedBody, req.headers["user-agent"]);
    let podData = up.body?.data?.[field];
    let adopted = false;

    if (!podData || up.networkError || up.body?.errors?.length) {
      const found = await findTaggedLaunchPod(key, launchTag, req.headers["user-agent"]);
      if (found) {
        podData = found;
        adopted = true;
      } else if (up.networkError || up.timedOut) {
        st.savePending({
          tag: launchTag, holdId, holdToken, key,
          sessionId: id.sessionId, agentId: id.agentId, principalId: id.principalId,
          estimatedHourly, estimatedComputeHourly, gpuTypeId, gpuCount, duration, balCap, balanceFloor,
          volumeInGb: launchDisks.volumeInGb, containerDiskInGb: launchDisks.containerDiskInGb,
          balanceBeforeUsd: launchBalanceUsd,
          launchRemoteIds,
          grantedMinor: auth.json.granted_minor,
          budgetState: auth.json.budget_state || "normal",
          cleanMisses: 0, firstCleanMissAtMs: null, createdAtMs: nowFn()
        });
        return {
          status: 503,
          body: {
            errors: [{
              message: "Launch response lost; hold kept until tagged pod appears or hold released",
              extensions: { code: "launch_response_lost", hold_id: holdId, launch_tag: launchTag }
            }]
          },
          headers: {
            "X-Agent-Decision": "pending",
            "X-Agent-Hold-Id": holdId,
            "X-Agent-Refusal-Code": "launch_response_lost",
            "X-Purser-Launch": "response_lost_hold_kept"
          }
        };
      } else {
        await authz(`/v1/holds/${holdId}/release`, {
          method: "POST", body: { reason: "runpod_launch_failed", hold_token: holdToken }
        });
        return {
          status: up.status >= 400 ? up.status : 200,
          body: up.body,
          headers: {
            "X-Agent-Decision": "released",
            "X-Agent-Hold-Id": holdId,
            "X-Purser-Launch": "failed_hold_released"
          }
        };
      }
    }

    // RunPod costPerHr is whole-pod compute (not per-GPU, not including disk).
    const disks = diskFromPodOrInput(podData, input);
    const computeHourly = Number(podData.costPerHr) > 0 ? Number(podData.costPerHr) : estimatedComputeHourly;
    const actualHourly = billing.estimateTotalHourlyUsd({ costPerHr: computeHourly, ...disks });

    const trackPod = (grantedMinor, budgetState = auth.json.budget_state || "normal") => {
      store.upsertPod({
        pod_id: podData.id,
        hold_id: holdId,
        hold_token: holdToken,
        session_id: id.sessionId,
        agent_id: id.agentId,
        principal_id: id.principalId,
        cost_per_hr: actualHourly,
        estimated_cost_per_hr: estimatedHourly,
        granted_minor: grantedMinor,
        max_duration_seconds: duration,
        started_at_ms: nowFn(),
        desired_status: podData.desiredStatus || "RUNNING",
        gpu_type_id: gpuTypeId,
        hard_stop_action: hardStopAction,
        budget_state: budgetState,
        balance_floor_minor: balanceFloor,
        metadata: {
          balance_cap_usd: balCap,
          cloud_type: input.cloudType,
          image_name: podData.imageName || input.imageName,
          launch_tag: launchTag,
          gpu_count: gpuCount,
          adopted_from_lost_response: adopted,
          compute_cost_per_hr: computeHourly,
          storage_cost_per_hr: actualHourly - computeHourly,
          volume_in_gb: disks.volumeInGb,
          container_disk_in_gb: disks.containerDiskInGb,
          balance_before_usd: launchBalanceUsd,
          launch_remote_ids: launchRemoteIds,
          foreign_pod_ids: mergeForeignIds(
            launchRemoteIds.filter((rid) => rid !== podData.id),
            openSettlementPodIds(podData.id)
          )
        }
      });
      rememberPodKey(podData.id, key);
      markPendingSettlementsAmbiguous(podData.id);
      epoch += 1;
    };

    const needCeiling = hourlyCeiling != null && actualHourly > hourlyCeiling;
    trackPod(auth.json.granted_minor, needCeiling ? "hard_stop" : (auth.json.budget_state || "normal"));
    if (needCeiling) {
      const stop = await hardStopPod(store.getPod(podData.id), key, req.headers["user-agent"], "over_hourly_rate");
      return {
        status: 403,
        body: {
          errors: [{ message: `costPerHr $${actualHourly}/hr exceeds maxHourlyRateUsd $${hourlyCeiling}`, extensions: { code: "over_hourly_rate" } }],
          data: { [field]: null }
        },
        headers: {
          "X-Agent-Decision": "refused",
          "X-Agent-Refusal-Code": "over_hourly_rate",
          "X-Purser-Launch": stop.ok ? "hourly_rate_exceeded" : "hourly_rate_exceeded_stop_pending",
          "X-Purser-Pod-Id": podData.id
        }
      };
    }
    const trueUp = usdToMinor(actualHourly * (duration / 3600));
    let granted = auth.json.granted_minor;
    if (trueUp > granted) {
      const ext = await authz(`/v1/holds/${holdId}/extend`, {
        method: "POST",
        body: { additional_ttl_seconds: 60, additional_minor: trueUp - granted, hold_token: holdToken }
      });
      if (!ext.res.ok) {
        store.updateMetering(podData.id, { budget_state: "hard_stop" });
        const stop = await hardStopPod(store.getPod(podData.id), key, req.headers["user-agent"], "true_up_refused");
        return {
          status: 403,
          body: { errors: [{ message: `costPerHr $${actualHourly}/hr exceeds grant; pod terminated`, extensions: { code: ext.json.code } }], data: { [field]: null } },
          headers: {
            "X-Agent-Decision": "refused",
            "X-Purser-Launch": stop.ok ? "true_up_failed" : "true_up_failed_stop_pending",
            "X-Purser-Pod-Id": podData.id
          }
        };
      }
      granted = ext.json.granted_minor ?? trueUp;
      store.updateMetering(podData.id, { granted_minor: Math.max(granted, trueUp) });
    } else {
      store.updateMetering(podData.id, { granted_minor: Math.max(granted, trueUp) });
    }

    const responseBody = adopted
      ? { data: { [field]: {
          id: podData.id,
          name: podData.name,
          desiredStatus: podData.desiredStatus || "RUNNING",
          costPerHr: actualHourly,
          imageName: podData.imageName || input.imageName,
          machine: podData.machine || { gpuDisplayName: gpuTypeId }
        } } }
      : up.body;

    const headers = {
      "X-Agent-Decision": "allowed",
      "X-Agent-Hold-Id": holdId,
      "X-Purser-Pod-Id": podData.id,
      "X-Purser-Cost-Per-Hr": String(actualHourly),
      ...(adopted ? { "X-Purser-Launch": "adopted_after_lost_response" } : {}),
      ...(auth.json.receipt_id ? { "X-Agent-Receipt": auth.json.receipt_id } : {})
    };
    for (const [hk, out] of [
      ["x-agent-budget-remaining", "X-Agent-Budget-Remaining"],
      ["x-agent-budget-state", "X-Agent-Budget-State"],
      ["x-agent-budget-low", "X-Agent-Budget-Low"],
      ["x-agent-runway-seconds", "X-Agent-Runway-Seconds"]
    ]) {
      const v = auth.res.headers.get?.(hk);
      if (v) headers[out] = v;
    }
    return { status: adopted ? 200 : up.status, body: responseBody, headers };
  }

  async function meterPod(pod, key, userAgent, { fresh = false, clientBalanceMinor = null } = {}) {
    if (!pod || pod.hard_stopped) return;
    const stopKey = key || keyForPod(pod.pod_id);
    const now = nowFn();
    const wallSeconds = Math.floor((now - pod.started_at_ms) / 1000);

    let uptime = pod.last_uptime_seconds;
    let cost = pod.cost_per_hr;
    if (fresh && stopKey) {
      const up = await upstream(stopKey, {
        query: `query($id: String!) { pod(input: { podId: $id }) { id desiredStatus costPerHr volumeInGb containerDiskInGb runtime { uptimeInSeconds } } }`,
        variables: { id: pod.pod_id }
      }, userAgent);
      // Non-2xx (incl. 3xx), errors, timeout = UNKNOWN — never finalize.
      if (!isKnownOk(up)) {
        if (!(uptime > 0)) uptime = wallSeconds;
      } else if (up.body?.data && Object.prototype.hasOwnProperty.call(up.body.data, "pod")) {
        const remote = up.body.data.pod;
        if (remote == null || remote.desiredStatus === "EXITED") {
          await finalizeStop(pod, up.body);
          return;
        }
        uptime = remote.runtime?.uptimeInSeconds ?? remote.uptimeSeconds ?? wallSeconds;
        const disks = diskFromPodOrInput(remote, pod.metadata || {});
        const compute = Number(remote.costPerHr) > 0
          ? Number(remote.costPerHr)
          : (pod.metadata?.compute_cost_per_hr ?? cost);
        cost = billing.estimateTotalHourlyUsd({ costPerHr: compute, ...disks });
        store.updateMetering(pod.pod_id, {
          last_uptime_seconds: uptime,
          cost_per_hr: cost,
          desired_status: remote.desiredStatus || pod.desired_status,
          last_metered_at_ms: now,
          metadata_json: JSON.stringify({
            ...(pod.metadata || {}),
            compute_cost_per_hr: compute,
            storage_cost_per_hr: cost - compute,
            volume_in_gb: disks.volumeInGb,
            container_disk_in_gb: disks.containerDiskInGb
          })
        });
        pod = store.getPod(pod.pod_id);
      } else if (!(uptime > 0)) {
        uptime = wallSeconds;
      }
    } else if (!(uptime > 0)) {
      uptime = wallSeconds;
    }

    if (clientBalanceMinor != null && pod.balance_floor_minor != null && clientBalanceMinor <= pod.balance_floor_minor) {
      await hardStopPod(pod, stopKey, userAgent, "balance_floor");
      return;
    }

    const spent = spendFromUptime({ uptimeSeconds: uptime, costPerHr: cost });
    const delta = spent - pod.checkpointed_minor;

    if (delta > 0) {
      const cp = await authz(`/v1/holds/${pod.hold_id}/checkpoint`, {
        method: "POST",
        headers: { "Idempotency-Key": `cp_${pod.pod_id}_${spent}` },
        body: {
          checkpoint_minor: delta,
          idempotency_key: `cp_${pod.pod_id}_${spent}`,
          settlement_ref: `runpod:${pod.pod_id}:uptime:${uptime}`,
          delivery: "delivered",
          hold_token: pod.hold_token
        }
      });
      if (cp.res.ok) {
        store.updateMetering(pod.pod_id, {
          checkpointed_minor: cp.json.total_checkpointed_minor ?? spent,
          granted_minor: cp.json.granted_minor ?? pod.granted_minor,
          budget_state: cp.json.budget_state || pod.budget_state,
          last_metered_at_ms: now
        });
      } else if (cp.json.code === "budget_hard_stop" || cp.json.budget_state === "hard_stop") {
        await hardStopPod(pod, stopKey, userAgent, "checkpoint_hard_stop");
        return;
      }
    }

    await authz(`/v1/holds/${pod.hold_id}/extend`, {
      method: "POST",
      body: {
        additional_ttl_seconds: Math.min(600, Math.max(120, meterIntervalMs / 1000 * 12)),
        additional_minor: 0,
        hold_token: pod.hold_token
      }
    }).catch(() => {});

    const latest = store.getPod(pod.pod_id);
    if (!latest || latest.hard_stopped) return;
    const remaining = Math.max(0, latest.granted_minor - latest.checkpointed_minor);
    const burnPerSec = (latest.cost_per_hr * 1_000_000) / 3600;
    const runway = burnPerSec > 0 ? Math.floor(remaining / burnPerSec) : null;
    const warnSec = warnRunwayMinutes * 60;
    const softSec = softMinutes * 60;

    if (wallSeconds >= latest.max_duration_seconds) {
      await hardStopPod(latest, stopKey, userAgent, "max_wall_time");
      return;
    }

    let budgetState = latest.budget_state || "normal";
    try {
      const bud = await authz(`/v1/sessions/${encodeURIComponent(latest.session_id)}/budget?agent_id=${encodeURIComponent(latest.agent_id)}`);
      if (bud.res.ok && bud.json.budget_state) budgetState = bud.json.budget_state;
    } catch { /* ignore */ }

    if (budgetState === "hard_stop" || (runway != null && runway <= 0)) {
      store.updateMetering(latest.pod_id, { budget_state: "hard_stop" });
      await hardStopPod(latest, stopKey, userAgent, "budget_hard_stop");
      return;
    }

    if (budgetState === "soft_stop" || (runway != null && runway <= softSec)) {
      store.updateMetering(latest.pod_id, { budget_state: "soft_stop", soft_stop_emitted: 1 });
      if (!latest.soft_stop_emitted) {
        await emitSignal(latest, "soft_stop", "soft_stop", runway, { message: "Pull partial results; hard_stop imminent." });
      }
      return;
    }

    if (budgetState === "warn" || (runway != null && runway <= warnSec)) {
      store.updateMetering(latest.pod_id, { budget_state: "warn", warn_emitted: 1 });
      if (!latest.warn_emitted) {
        await emitSignal(latest, "warn", "warn", runway, {
          warn_runway_minutes: warnRunwayMinutes,
          message: `About ${warnRunwayMinutes} minutes of runway left.`
        });
      }
    }
  }

  async function observeStatus(id, upBody, key, userAgent, {
    gen = epoch, activeAtStart = null, status = 200
  } = {}) {
    if (gen !== epoch) return;
    // Non-2xx (incl. 3xx) or GraphQL errors ⇒ UNKNOWN (never finalize from this body).
    if (!isKnownOk({ status, body: upBody })) return;
    const myself = upBody?.data?.myself;
    if (myself) {
      const balMinor = typeof myself.clientBalance === "number" ? usdToMinor(myself.clientBalance) : null;
      const hasPodsList = Array.isArray(myself.pods);
      const remoteIds = hasPodsList
        ? new Set(myself.pods.filter((p) => p && p.desiredStatus !== "EXITED").map((p) => p.id))
        : null;
      if (hasPodsList) noteObservedRemotePods(myself.pods);
      for (const pod of store.listActivePods({ sessionId: id.sessionId || undefined })) {
        if (hasPodsList && remoteIds && !remoteIds.has(pod.pod_id)) {
          if (activeAtStart && !activeAtStart.has(pod.pod_id)) continue;
          await finalizeStop(pod, upBody);
          continue;
        }
        if (balMinor != null) {
          const capUsd = pod.metadata?.balance_cap_usd ?? balanceCapUsd;
          if (typeof capUsd === "number" && capUsd > 0 && pod.balance_floor_minor == null) {
            store.updateMetering(pod.pod_id, { balance_floor_minor: Math.max(0, balMinor - usdToMinor(capUsd)) });
          }
          const refreshed = store.getPod(pod.pod_id);
          if (refreshed?.balance_floor_minor != null && balMinor <= refreshed.balance_floor_minor) {
            await hardStopPod(refreshed, key || keyForPod(pod.pod_id), userAgent, "balance_floor");
            continue;
          }
        }
        const match = hasPodsList ? myself.pods.find((p) => p.id === pod.pod_id) : null;
        if (match) await applyObservation(pod, match, key, userAgent, balMinor);
      }
      if (id.sessionId && balMinor != null) {
        const burn = typeof myself.currentSpendPerHr === "number" ? myself.currentSpendPerHr : 0;
        await authz(`/v1/balances/runpod:${id.sessionId}`, {
          method: "POST",
          headers: { "X-Operator-Token": operatorToken },
          body: {
            session_id: id.sessionId, rail: "gpu", balance_minor: balMinor,
            burn_rate_minor_per_sec: usdToMinor(burn) / 3600,
            low_runway_seconds: warnRunwayMinutes * 60
          }
        }).catch(() => {});
      }
    }
    // Explicit pod field only — missing data.pod is UNKNOWN.
    if (upBody?.data && Object.prototype.hasOwnProperty.call(upBody.data, "pod")) {
      const single = upBody.data.pod;
      const tracked = single?.id ? store.getPod(single.id) : null;
      if (single == null) {
        /* client asked for a specific id via variables; handled in meterPod fresh path */
      } else if (tracked && !tracked.hard_stopped) {
        if (single.desiredStatus === "EXITED") await finalizeStop(tracked, upBody);
        else await applyObservation(tracked, single, key, userAgent);
      }
    }
  }

  async function applyObservation(pod, remote, key, userAgent, clientBalanceMinor = null) {
    const uptime = remote.runtime?.uptimeInSeconds ?? remote.uptimeSeconds ?? pod.last_uptime_seconds;
    const disks = diskFromPodOrInput(remote, pod.metadata || {});
    const compute = Number(remote.costPerHr) > 0
      ? Number(remote.costPerHr)
      : (pod.metadata?.compute_cost_per_hr ?? pod.cost_per_hr);
    const cost = billing.estimateTotalHourlyUsd({ costPerHr: compute, ...disks });
    store.updateMetering(pod.pod_id, {
      last_uptime_seconds: uptime,
      cost_per_hr: cost,
      desired_status: remote.desiredStatus || pod.desired_status,
      last_metered_at_ms: nowFn(),
      metadata_json: JSON.stringify({
        ...(pod.metadata || {}),
        compute_cost_per_hr: compute,
        storage_cost_per_hr: cost - compute,
        volume_in_gb: disks.volumeInGb,
        container_disk_in_gb: disks.containerDiskInGb
      })
    });
    await meterPod(store.getPod(pod.pod_id), key, userAgent, { clientBalanceMinor });
  }

  async function maybeEmitSpendRateDivergence(myself) {
    const active = store.listActivePods();
    if (!active.length || !myself) return;
    const meteredHourly = active.reduce((n, p) => n + (Number(p.cost_per_hr) || 0), 0);
    const cmp = billing.compareLiveRates(myself, meteredHourly, {
      absUsd: spendRateDivergeAbsUsd,
      pct: spendRateDivergePct
    });
    if (!cmp.diverge) return;
    const sample = active[0];
    const already = store.listSignals({
      sessionId: sample.session_id, unackedOnly: true, kind: "spend_rate_divergence"
    });
    if (already.length) return;
    await emitSignal(sample, "spend_rate_divergence", sample.budget_state || "warn", null, {
      metered_hourly: cmp.meteredHourly,
      provider_hourly: cmp.providerHourly,
      delta_hourly: cmp.delta,
      ratio: cmp.ratio,
      message: "Metered $/hr diverges from provider currentSpendPerHr"
    });
  }

  async function meterOnce({ runpodKey = "", userAgent = "purser-meter/0.5" } = {}) {
    await withRunpodLock(async () => {
      const reconcileKey = runpodKey || st.anyKey();
      let clientBalanceMinor = null;
      let myself = null;
      if (reconcileKey) {
        const rec = await reconcile(reconcileKey, userAgent, { gen: epoch });
        if (rec.ok && typeof rec.clientBalance === "number") clientBalanceMinor = usdToMinor(rec.clientBalance);
        if (rec.ok) myself = rec.myself || null;
      }
      await retryPendingStops(userAgent);
      for (const pod of store.listActivePods()) {
        await meterPod(pod, keyForPod(pod.pod_id, reconcileKey), userAgent, {
          fresh: true, clientBalanceMinor
        });
      }
      if (myself) await maybeEmitSpendRateDivergence(myself);
    });
    // Settlement (incl. billing HTTP) runs outside the enforcement lock so a hung
    // /v2/billing/pods cannot block wall-time hard stops for other pods.
    // Keys are bound per pod — never pass a shared anyKey into settlement.
    await processBillingSettlements(userAgent);
  }

  async function recover(runpodKey) {
    const key = runpodKey || heldApiKey || "";
    st.reloadDurable();
    if (key) {
      const ok = await adoptKey(key, "purser-recover/0.5");
      if (ok) await withRunpodLock(() => reconcile(key, "purser-recover/0.5", { gen: epoch }));
    }
    await flagMissingKeys();
    clearResolvedEnforcementDegraded();
    await withRunpodLock(async () => {
      await retryPendingStops("purser-recover/0.5");
      for (const pod of store.listActivePods()) {
        const podKey = keyForPod(pod.pod_id, key);
        if (!podKey) continue;
        await meterPod(pod, podKey, "purser-recover/0.5", { fresh: true });
      }
    });
    return store.listActivePods().length;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

      if (req.method === "GET" && url.pathname === "/health") {
        const enf = enforcementStatus();
        return json(res, 200, {
          status: enf.enforcement_degraded ? "degraded" : "ok",
          service: "purser-runpod-proxy", version: "0.5.0",
          authorizer: authorizerUrl, active_pods: store.countActivePods(),
          hard_stop_action: hardStopAction, warn_runway_minutes: warnRunwayMinutes,
          ...enf
        });
      }

      if (req.method === "GET" && (url.pathname === "/v1/runpod/status" || url.pathname === "/status")) {
        const sessionId = url.searchParams.get("session_id") || req.headers["x-agent-session"] || "";
        // Status may carry a Bearer key — verify with RunPod before replacing remembered keys.
        const statusKey = resolveKey(req);
        if (statusKey) await adoptKey(statusKey, req.headers["user-agent"] || "purser-status/0.5");
        await flagMissingKeys();
        clearResolvedEnforcementDegraded();
        return json(res, 200, {
          session_id: sessionId || null,
          warn_runway_minutes: warnRunwayMinutes,
          hard_stop_action: hardStopAction,
          ...enforcementStatus(),
          pods: store.listActivePods(sessionId ? { sessionId } : {}).map((p) => ({
            pod_id: p.pod_id, hold_id: p.hold_id, session_id: p.session_id, agent_id: p.agent_id,
            principal_id: p.principal_id,
            cost_per_hr: p.cost_per_hr, granted_minor: p.granted_minor, checkpointed_minor: p.checkpointed_minor,
            last_uptime_seconds: p.last_uptime_seconds, budget_state: p.budget_state,
            hard_stopped: p.hard_stopped, gpu_type_id: p.gpu_type_id,
            balance_floor_minor: p.balance_floor_minor,
            has_api_key: Boolean(keyForPod(p.pod_id))
          })),
          signals: store.listSignals({ sessionId: sessionId || undefined, unackedOnly: url.searchParams.get("unacked") === "1" })
        }, { "Cache-Control": "no-store" });
      }

      if (req.method === "POST" && /^\/v1\/runpod\/pods\/[^/]+\/(kill|extend)$/.test(url.pathname)) {
        if ((req.headers["x-operator-token"] || "") !== operatorToken) {
          return json(res, 403, { error: "unauthorized_caller" });
        }
        const parts = url.pathname.split("/");
        const podId = decodeURIComponent(parts[4]);
        const action = parts[5];
        const pod = store.getPod(podId);
        if (!pod) return json(res, 404, { error: "not_found" });
        const key = keyForPod(podId, heldApiKey || resolveKey(req));
        if (action === "kill") {
          const result = await hardStopPod(pod, key, req.headers["user-agent"], "operator_kill");
          if (result.ok || store.getPod(podId)?.hard_stopped) {
            return json(res, 200, { ok: true, pod_id: podId, action: "kill" });
          }
          return json(res, result.reason === "missing_runpod_api_key" ? 409 : 502, {
            error: result.reason || "hard_stop_failed",
            pod_id: podId,
            still_running: true
          });
        }
        const body = JSON.parse((await readBody(req)) || "{}");
        const addSeconds = Number(body.additional_seconds) || 3600;
        const addMinor = Number.isInteger(body.additional_minor) ? body.additional_minor : estimateGrantMinor({
          gpuTypeId: pod.gpu_type_id, maxDurationSeconds: addSeconds, priceTable, maxCostPerHrUsd: pod.cost_per_hr
        });
        const ext = await authz(`/v1/holds/${pod.hold_id}/extend`, {
          method: "POST",
          body: {
            additional_ttl_seconds: Math.min(addSeconds, 86400),
            additional_minor: addMinor,
            hold_token: pod.hold_token
          }
        });
        if (ext.res.ok) {
          store.updateMetering(podId, {
            granted_minor: ext.json.granted_minor,
            max_duration_seconds: pod.max_duration_seconds + addSeconds
          });
        }
        return json(res, ext.res.status, ext.json);
      }

      if (req.method === "POST" && (url.pathname === "/" || url.pathname.startsWith("/graphql"))) {
        const gqlBody = JSON.parse((await readBody(req)) || "{}");
        const id = identityFrom(req);
        const ops = detectGraphqlOperations(gqlBody.query || "");
        const launchOp = ops.find((o) => LAUNCH.has(o));
        const stopOp = ops.find((o) => STOP.has(o));
        const isMutation = /\bmutation\b/i.test(gqlBody.query || "");

        if (launchOp) {
          const out = await handleLaunch(req, gqlBody, id);
          return json(res, out.status, out.body, out.headers);
        }

        const key = resolveKey(req);
        if (!key) return json(res, 401, { errors: [{ message: "RunPod API key required" }] });
        await adoptKey(key, req.headers["user-agent"]);

        if (stopOp) {
          const podId = extractPodIdFromStop(gqlBody) || gqlBody.variables?.id;
          const up = await upstream(key, gqlBody, req.headers["user-agent"]);
          if (podId && isKnownOk(up)) {
            const tracked = store.getPod(podId);
            if (tracked && !tracked.hard_stopped) await finalizeStop(tracked, up.body);
          }
          return json(res, up.status, up.body, { "X-Agent-Decision": "allowed", "X-Purser-Stop": stopOp });
        }

        if (isMutation) {
          const banned = ops.filter((o) => !LAUNCH.has(o) && !STOP.has(o));
          if (banned.length) {
            return json(res, 403, {
              errors: [{
                message: `GraphQL mutation not allowed through Purser: ${banned.join(", ")}`,
                extensions: { code: "operation_not_allowed" }
              }]
            }, { "X-Agent-Decision": "refused", "X-Agent-Refusal-Code": "operation_not_allowed" });
          }
        }

        if (ops.length > 0 && !ops.every((o) => READ_ALLOW.has(o))) {
          const unknown = ops.filter((o) => !READ_ALLOW.has(o));
          return json(res, 403, {
            errors: [{
              message: `GraphQL operation not allowlisted: ${unknown.join(", ")}`,
              extensions: { code: "operation_not_allowed" }
            }]
          }, { "X-Agent-Decision": "refused", "X-Agent-Refusal-Code": "operation_not_allowed" });
        }

        const snapGen = epoch;
        const snapActive = new Set(store.listActivePods().map((p) => p.pod_id));
        const up = await upstream(key, gqlBody, req.headers["user-agent"]);
        await withRunpodLock(() =>
          observeStatus(id, up.body, key, req.headers["user-agent"], {
            gen: snapGen, activeAtStart: snapActive, status: up.status
          })
        ).catch(() => {});
        return json(res, up.status || 503, up.body, { "X-Agent-Decision": "passthrough" });
      }

      return json(res, 404, { error: "not_found" });
    } catch (err) {
      return json(res, 500, { errors: [{ message: err.message || "internal_error" }] });
    }
  });

  async function start(port = 8789, host = "127.0.0.1") {
    if (autoMeter && !meterTimer) {
      meterTimer = setInterval(() => { meterOnce().catch(() => {}); }, meterIntervalMs);
      meterTimer.unref?.();
    }
    return new Promise((resolve) => {
      server.listen(port, host, () => resolve({ server, address: server.address(), store }));
    });
  }

  async function close() {
    if (meterTimer) clearInterval(meterTimer);
    meterTimer = null;
    store.close();
    await new Promise((r) => server.close(r));
  }

  return {
    server, store, start, close, meterOnce, recover, reconcile, hardStopPod, operatorToken,
    hasPodApiKey: (podId) => st.keys.has(podId),
    /** Test helper: simulate process restart (in-memory keys wiped; store intact). */
    clearPassThroughKeys: () => st.clearKeys(),
    /** Test helper: bind or clear a pass-through key for one pod only. */
    setPodApiKey: (podId, key) => {
      if (!podId) return;
      if (key) st.remember(podId, key);
      else st.keys.delete(podId);
    },
    adoptKey,
    enforcementStatus,
    pendingStops,
    pendingLaunches,
    processBillingSettlements,
    billing,
    estimateGrantMinor: (args) => estimateGrantMinor({ priceTable, maxCostPerHrUsd, maxDurationSeconds, ...args }),
    config: {
      authorizerUrl, upstreamUrl, restBaseUrl: resolvedRestBase, maxDurationSeconds, warnRunwayMinutes,
      softStopRunwayMinutes: softMinutes, maxConcurrentPods, hardStopAction, balanceCapUsd,
      maxHourlyRateUsd: hourlyCeiling, priceTable, settlementLagMs,
      settlementKeyDeadlineMs, settlementMaxAgeMs, trueUpMaxDeltaRatio, trueUpMaxDeltaMinor,
      spendRateDivergeAbsUsd, spendRateDivergePct, upstreamTimeoutMs
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const getArg = (flag, def) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1] : def;
  };
  const proxy = createRunpodProxy({
    authorizerUrl: getArg("--authorizer", process.env.PURSER_AUTHORIZER_URL || "http://127.0.0.1:8787"),
    upstreamUrl: getArg("--upstream", process.env.PURSER_RUNPOD_UPSTREAM || "https://api.runpod.io/graphql"),
    heldApiKey: process.env.PURSER_RUNPOD_API_KEY || "",
    storePath: getArg("--store", process.env.PURSER_RUNPOD_STORE || "./runpod-pods.sqlite"),
    maxDurationSeconds: Number(getArg("--max-duration", process.env.PURSER_RUNPOD_MAX_DURATION_SECONDS || String(3 * 3600))),
    warnRunwayMinutes: Number(getArg("--warn-minutes", process.env.PURSER_RUNPOD_WARN_MINUTES || "10")),
    maxConcurrentPods: Number(getArg("--max-concurrent", process.env.PURSER_RUNPOD_MAX_CONCURRENT || "1")),
    hardStopAction: getArg("--hard-stop", process.env.PURSER_RUNPOD_HARD_STOP || "terminate"),
    balanceCapUsd: process.env.PURSER_RUNPOD_BALANCE_CAP_USD ? Number(process.env.PURSER_RUNPOD_BALANCE_CAP_USD) : null,
    webhookUrl: process.env.PURSER_CHECKPOINT_WEBHOOK || "",
    operatorToken: process.env.PURSER_OPERATOR_TOKEN || process.env.AMF_OPERATOR_TOKEN
  });
  const { address } = await proxy.start(Number(getArg("--port", "8789")));
  console.log(`Purser RunPod proxy on http://${address.address}:${address.port}`);
}
