#!/usr/bin/env node
/**
 * Purser RunPod GraphQL proxy.
 *
 * Opt in: point GQL_URL here + send X-Agent-Session.
 * Launch: estimate → authorize → forward → release on failure → true-up from costPerHr.
 * Meter: uptimeInSeconds × costPerHr via /checkpoint. hard_stop → podTerminate by default.
 */
import http from "node:http";
import crypto from "node:crypto";
import { resolveOperatorToken } from "./env.mjs";
import { createRunpodStore } from "./runpod-store.mjs";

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
  const n = q.match(/gpuCount\s*:\s*(\d+)/);
  if (n) out.gpuCount = Number(n[1]);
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

export function estimateGrantMinor({ gpuTypeId, gpuCount = 1, maxDurationSeconds, priceTable, maxCostPerHrUsd }) {
  const hourly = estimateHourlyUsd(gpuTypeId, priceTable, maxCostPerHrUsd) * (gpuCount || 1);
  return usdToMinor(hourly * Math.max(maxDurationSeconds / 3600, 1 / 60));
}

export function spendFromUptime({ uptimeSeconds, costPerHr }) {
  if (!(uptimeSeconds >= 0) || !(costPerHr > 0)) return 0;
  return usdToMinor((uptimeSeconds / 3600) * costPerHr);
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

function identityFrom(req) {
  return {
    sessionId: req.headers["x-agent-session"] || req.headers["x-bf-session-id"] || "",
    agentId: req.headers["x-agent-id"] || "runpod-agent",
    principalId: req.headers["x-agent-principal"] || "default-principal",
    purpose: req.headers["x-agent-purpose"] || "work",
    idemKey: req.headers["idempotency-key"] || req.headers["x-agent-intent"] || "",
    maxDurationHeader: req.headers["x-agent-max-duration-seconds"]
      ? Number(req.headers["x-agent-max-duration-seconds"]) : null,
    estimatedMaxHeader: req.headers["x-agent-estimated-max-minor"]
      ? Number(req.headers["x-agent-estimated-max-minor"]) : null,
    balanceCapHeader: req.headers["x-agent-balance-cap-usd"]
      ? Number(req.headers["x-agent-balance-cap-usd"]) : null
  };
}

export function createRunpodProxy({
  authorizerUrl = "http://127.0.0.1:8787",
  upstreamUrl = "https://api.runpod.io/graphql",
  heldApiKey = "",
  storePath = ":memory:",
  priceTable = DEFAULT_GPU_PRICE_TABLE_USD,
  maxCostPerHrUsd = 3.5,
  maxDurationSeconds = 3 * 3600,
  warnRunwayMinutes = 10,
  softStopRunwayMinutes = null,
  maxConcurrentPods = 1,
  hardStopAction = "terminate",
  balanceCapUsd = null,
  meterIntervalMs = 5_000,
  webhookUrl = "",
  operatorToken,
  fetchImpl = globalThis.fetch,
  nowFn = () => Date.now(),
  autoMeter = true
} = {}) {
  operatorToken = resolveOperatorToken(operatorToken);
  const store = createRunpodStore({ dbPath: storePath });
  const softMinutes = softStopRunwayMinutes ?? Math.max(1, Math.floor(warnRunwayMinutes / 2));
  let meterTimer = null;

  const resolveKey = (req) => {
    const auth = req.headers["authorization"] || "";
    if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
    return heldApiKey || "";
  };

  async function authz(path, { method = "GET", body, headers = {} } = {}) {
    const res = await fetchImpl(`${authorizerUrl}${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    return { res, json: await res.json().catch(() => ({})) };
  }

  async function upstream(key, body, userAgent) {
    const res = await fetchImpl(upstreamUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
        ...(userAgent ? { "User-Agent": userAgent } : {})
      },
      body: JSON.stringify(body)
    });
    const text = await res.text();
    let parsed;
    try { parsed = JSON.parse(text); }
    catch { parsed = { errors: [{ message: "invalid_upstream_json" }] }; }
    return { status: res.status, body: parsed };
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
    if (pod.hard_stopped) return;
    const action = pod.hard_stop_action || hardStopAction;
    if (action === "stop") await stopPod(key, pod.pod_id, userAgent);
    else await terminatePod(key, pod.pod_id, userAgent);
    const spent = Math.max(pod.checkpointed_minor, spendFromUptime({
      uptimeSeconds: pod.last_uptime_seconds, costPerHr: pod.cost_per_hr
    }));
    await authz(`/v1/holds/${pod.hold_id}/commit`, {
      method: "POST",
      body: {
        actual_minor: spent,
        settlement_ref: `runpod:${pod.pod_id}`,
        delivery: "unknown",
        hold_token: pod.hold_token
      }
    });
    store.markHardStopped(pod.pod_id);
    await emitSignal(pod, "hard_stop", "hard_stop", 0, { reason, action });
  }

  async function finalizeStop(pod, upBody) {
    const nested = findPod(upBody, pod.pod_id);
    const uptime = nested?.runtime?.uptimeInSeconds ?? nested?.uptimeSeconds ?? pod.last_uptime_seconds;
    const spent = spendFromUptime({ uptimeSeconds: uptime, costPerHr: pod.cost_per_hr });
    await authz(`/v1/holds/${pod.hold_id}/commit`, {
      method: "POST",
      body: {
        actual_minor: Math.max(spent, pod.checkpointed_minor),
        settlement_ref: `runpod:${pod.pod_id}`,
        delivery: "delivered",
        hold_token: pod.hold_token
      }
    });
    store.markHardStopped(pod.pod_id);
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
    if (!id.sessionId) {
      return {
        status: 400,
        body: { errors: [{ message: "X-Agent-Session required", extensions: { code: "session_required" } }] },
        headers: { "X-Agent-Decision": "refused", "X-Agent-Refusal-Code": "session_required" }
      };
    }

    if (store.countActivePods({ sessionId: id.sessionId, agentId: id.agentId }) >= maxConcurrentPods) {
      return {
        status: 403,
        body: { errors: [{ message: `Max concurrent pods (${maxConcurrentPods}) reached`, extensions: { code: "over_per_session" } }] },
        headers: { "X-Agent-Decision": "refused", "X-Agent-Refusal-Code": "over_per_session" }
      };
    }

    const input = extractLaunchInput(gqlBody);
    const gpuTypeId = input.gpuTypeId || "default";
    const gpuCount = input.gpuCount || 1;
    const duration = id.maxDurationHeader || maxDurationSeconds;
    const estimatedHourly = estimateHourlyUsd(gpuTypeId, priceTable, maxCostPerHrUsd) * gpuCount;
    const estimated = id.estimatedMaxHeader || estimateGrantMinor({
      gpuTypeId, gpuCount, maxDurationSeconds: duration, priceTable, maxCostPerHrUsd
    });
    // Fresh authorize key per attempt — client Idempotency-Key must not re-fire paid launches.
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
      return {
        status: 503,
        body: { errors: [{ message: "Authorizer unreachable", extensions: { code: "ledger_unavailable" } }] },
        headers: { "X-Agent-Decision": "refused", "X-Agent-Refusal-Code": "ledger_unavailable" }
      };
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
      return {
        status: 409,
        body: { errors: [{ message: "Duplicate launch authorize; refusing to re-call RunPod", extensions: { code: "idempotent_replay" } }] },
        headers: { "X-Agent-Decision": "refused", "X-Agent-Refusal-Code": "idempotent_replay" }
      };
    }

    const holdId = auth.json.hold_id;
    const holdToken = auth.json.hold_token;
    const key = resolveKey(req);
    if (!key) {
      await authz(`/v1/holds/${holdId}/release`, { method: "POST", body: { reason: "missing_runpod_api_key", hold_token: holdToken } });
      return {
        status: 401,
        body: { errors: [{ message: "RunPod API key required (Authorization: Bearer) or PURSER_RUNPOD_API_KEY" }] },
        headers: { "X-Agent-Decision": "refused" }
      };
    }

    const up = await upstream(key, gqlBody, req.headers["user-agent"]);
    const field = detectGraphqlOperations(gqlBody.query).find((o) => LAUNCH.has(o));
    const podData = up.body?.data?.[field];

    if (!podData || up.body?.errors?.length) {
      await authz(`/v1/holds/${holdId}/release`, { method: "POST", body: { reason: "runpod_launch_failed", hold_token: holdToken } });
      return {
        status: up.status >= 400 ? up.status : 200,
        body: up.body,
        headers: { "X-Agent-Decision": "released", "X-Agent-Hold-Id": holdId, "X-Purser-Launch": "failed_hold_released" }
      };
    }

    const actualHourly = Number(podData.costPerHr) > 0 ? Number(podData.costPerHr) : estimatedHourly;
    const trueUp = usdToMinor(actualHourly * (duration / 3600));
    let granted = auth.json.granted_minor;
    if (trueUp > granted) {
      const ext = await authz(`/v1/holds/${holdId}/extend`, {
        method: "POST",
        body: { additional_ttl_seconds: 60, additional_minor: trueUp - granted, hold_token: holdToken }
      });
      if (!ext.res.ok) {
        await terminatePod(key, podData.id, req.headers["user-agent"]);
        await authz(`/v1/holds/${holdId}/release`, { method: "POST", body: { reason: "true_up_refused", hold_token: holdToken } });
        return {
          status: 403,
          body: { errors: [{ message: `costPerHr $${actualHourly}/hr exceeds grant; pod terminated`, extensions: { code: ext.json.code } }], data: { [field]: null } },
          headers: { "X-Agent-Decision": "refused", "X-Purser-Launch": "true_up_failed" }
        };
      }
      granted = ext.json.granted_minor ?? trueUp;
    }

    const balCap = id.balanceCapHeader ?? balanceCapUsd;
    store.upsertPod({
      pod_id: podData.id,
      hold_id: holdId,
      hold_token: holdToken,
      session_id: id.sessionId,
      agent_id: id.agentId,
      principal_id: id.principalId,
      cost_per_hr: actualHourly,
      estimated_cost_per_hr: estimatedHourly,
      granted_minor: Math.max(granted, trueUp),
      max_duration_seconds: duration,
      started_at_ms: nowFn(),
      desired_status: podData.desiredStatus || "RUNNING",
      gpu_type_id: gpuTypeId,
      hard_stop_action: hardStopAction,
      budget_state: auth.json.budget_state || "normal",
      metadata: { balance_cap_usd: balCap, cloud_type: input.cloudType, image_name: podData.imageName || input.imageName }
    });

    const headers = {
      "X-Agent-Decision": "allowed",
      "X-Agent-Hold-Id": holdId,
      "X-Purser-Pod-Id": podData.id,
      "X-Purser-Cost-Per-Hr": String(actualHourly),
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
    return { status: up.status, body: up.body, headers };
  }

  async function meterPod(pod, key, userAgent) {
    if (!pod || pod.hard_stopped) return;
    const now = nowFn();
    const wallSeconds = Math.floor((now - pod.started_at_ms) / 1000);
    const uptime = pod.last_uptime_seconds > 0 ? pod.last_uptime_seconds : wallSeconds;
    const spent = spendFromUptime({ uptimeSeconds: uptime, costPerHr: pod.cost_per_hr });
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
        await hardStopPod(pod, key, userAgent, "checkpoint_hard_stop");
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
    const remaining = Math.max(0, latest.granted_minor - latest.checkpointed_minor);
    const burnPerSec = (latest.cost_per_hr * 1_000_000) / 3600;
    const runway = burnPerSec > 0 ? Math.floor(remaining / burnPerSec) : null;
    const warnSec = warnRunwayMinutes * 60;
    const softSec = softMinutes * 60;

    if (wallSeconds >= latest.max_duration_seconds) {
      await hardStopPod(latest, key, userAgent, "max_wall_time");
      return;
    }

    let budgetState = latest.budget_state || "normal";
    try {
      const bud = await authz(`/v1/sessions/${encodeURIComponent(latest.session_id)}/budget?agent_id=${encodeURIComponent(latest.agent_id)}`);
      if (bud.res.ok && bud.json.budget_state) budgetState = bud.json.budget_state;
    } catch { /* ignore */ }

    if (budgetState === "hard_stop" || (runway != null && runway <= 0)) {
      store.updateMetering(latest.pod_id, { budget_state: "hard_stop" });
      await hardStopPod(latest, key, userAgent, "budget_hard_stop");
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

  async function observeStatus(id, upBody, key, userAgent) {
    const myself = upBody?.data?.myself;
    if (myself && typeof myself.clientBalance === "number") {
      const balMinor = usdToMinor(myself.clientBalance);
      for (const pod of store.listActivePods({ sessionId: id.sessionId || undefined })) {
        const capUsd = pod.metadata?.balance_cap_usd ?? balanceCapUsd;
        if (typeof capUsd === "number" && capUsd > 0 && pod.balance_floor_minor == null) {
          store.updateMetering(pod.pod_id, { balance_floor_minor: Math.max(0, balMinor - usdToMinor(capUsd)) });
        }
        const match = myself.pods?.find((p) => p.id === pod.pod_id);
        if (match) await applyObservation(pod, match, key, userAgent);
      }
      if (id.sessionId) {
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
    const single = upBody?.data?.pod;
    if (single?.id) {
      const tracked = store.getPod(single.id);
      if (tracked && !tracked.hard_stopped) await applyObservation(tracked, single, key, userAgent);
    }
  }

  async function applyObservation(pod, remote, key, userAgent) {
    const uptime = remote.runtime?.uptimeInSeconds ?? remote.uptimeSeconds ?? pod.last_uptime_seconds;
    const cost = Number(remote.costPerHr) > 0 ? Number(remote.costPerHr) : pod.cost_per_hr;
    store.updateMetering(pod.pod_id, {
      last_uptime_seconds: uptime,
      cost_per_hr: cost,
      desired_status: remote.desiredStatus || pod.desired_status,
      last_metered_at_ms: nowFn()
    });
    await meterPod(store.getPod(pod.pod_id), key, userAgent);
  }

  async function meterOnce({ runpodKey = heldApiKey || "test-key", userAgent = "purser-meter/0.5" } = {}) {
    for (const pod of store.listActivePods()) await meterPod(pod, runpodKey, userAgent);
  }

  async function recover(runpodKey) {
    const active = store.listActivePods();
    for (const pod of active) {
      if (!runpodKey) continue;
      const up = await upstream(runpodKey, {
        query: `query($id: String!) { pod(input: { podId: $id }) { id desiredStatus costPerHr runtime { uptimeInSeconds } } }`,
        variables: { id: pod.pod_id }
      });
      const remote = up.body?.data?.pod;
      if (!remote || remote.desiredStatus === "EXITED") {
        await finalizeStop(pod, up.body);
        continue;
      }
      await applyObservation(pod, remote, runpodKey, "purser-recover/0.5");
    }
    return active.length;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

      if (req.method === "GET" && url.pathname === "/health") {
        return json(res, 200, {
          status: "ok", service: "purser-runpod-proxy", version: "0.5.0",
          authorizer: authorizerUrl, active_pods: store.countActivePods(),
          hard_stop_action: hardStopAction, warn_runway_minutes: warnRunwayMinutes
        });
      }

      if (req.method === "GET" && (url.pathname === "/v1/runpod/status" || url.pathname === "/status")) {
        const sessionId = url.searchParams.get("session_id") || req.headers["x-agent-session"] || "";
        return json(res, 200, {
          session_id: sessionId || null,
          warn_runway_minutes: warnRunwayMinutes,
          hard_stop_action: hardStopAction,
          pods: store.listActivePods(sessionId ? { sessionId } : {}).map((p) => ({
            pod_id: p.pod_id, hold_id: p.hold_id, session_id: p.session_id, agent_id: p.agent_id,
            cost_per_hr: p.cost_per_hr, granted_minor: p.granted_minor, checkpointed_minor: p.checkpointed_minor,
            last_uptime_seconds: p.last_uptime_seconds, budget_state: p.budget_state,
            hard_stopped: p.hard_stopped, gpu_type_id: p.gpu_type_id,
            balance_floor_minor: p.balance_floor_minor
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
        const key = heldApiKey || resolveKey(req);
        if (action === "kill") {
          await hardStopPod(pod, key || "missing", req.headers["user-agent"], "operator_kill");
          return json(res, 200, { ok: true, pod_id: podId, action: "kill" });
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

        if (stopOp) {
          const podId = extractPodIdFromStop(gqlBody) || gqlBody.variables?.id;
          const up = await upstream(key, gqlBody, req.headers["user-agent"]);
          if (podId) {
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

        const up = await upstream(key, gqlBody, req.headers["user-agent"]);
        await observeStatus(id, up.body, key, req.headers["user-agent"]).catch(() => {});
        return json(res, up.status, up.body, { "X-Agent-Decision": "passthrough" });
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
    server, store, start, close, meterOnce, recover, hardStopPod, operatorToken,
    estimateGrantMinor: (args) => estimateGrantMinor({ priceTable, maxCostPerHrUsd, maxDurationSeconds, ...args }),
    config: {
      authorizerUrl, upstreamUrl, maxDurationSeconds, warnRunwayMinutes,
      softStopRunwayMinutes: softMinutes, maxConcurrentPods, hardStopAction, balanceCapUsd, priceTable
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
  console.log(`Operator token: ${proxy.operatorToken}`);
}
