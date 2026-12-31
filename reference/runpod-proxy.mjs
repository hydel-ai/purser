#!/usr/bin/env node
/**
 * Purser RunPod GraphQL adapter.
 *
 * Sits in front of https://api.runpod.io/graphql. Agents opt in by pointing
 * their GQL_URL here and sending X-Agent-Session (+ optional identity headers).
 * Authorization: Bearer <runpod_key> is passed through by default; operators may
 * instead hold the key in PURSER_RUNPOD_API_KEY / per-tenant secrets.
 *
 * Launch path (podFindAndDeployOnDemand):
 *   estimate → authorize → forward → on failure release hold → on success
 *   true-up from costPerHr and track the pod for metering.
 *
 * Metering: uptimeInSeconds × costPerHr → incremental /checkpoint.
 * Warn/soft_stop emit checkpoint signals (webhook + pollable status).
 * hard_stop defaults to podTerminate (podStop optional via policy).
 */
import http from "node:http";
import crypto from "node:crypto";
import { createRunpodStore } from "./runpod-store.mjs";

export const DEFAULT_GPU_PRICE_TABLE_USD = {
  "NVIDIA A100 80GB PCIe": 2.09,
  "NVIDIA A100-SXM4-80GB": 2.17,
  "NVIDIA H100 NVL": 2.99,
  "NVIDIA H100 PCIe": 2.69,
  "NVIDIA H100 80GB HBM3": 3.49,
  "NVIDIA GeForce RTX 4090": 0.69,
  "NVIDIA RTX A6000": 0.79,
  "NVIDIA RTX 6000 Ada Generation": 1.19,
  default: 3.5
};

export const LAUNCH_MUTATIONS = new Set([
  "podFindAndDeployOnDemand",
  "podRentInterruptable"
]);

export const STOP_MUTATIONS = new Set(["podTerminate", "podStop"]);

/** Detect top-level GraphQL field names used in a query/mutation document. */
export function detectGraphqlOperations(query) {
  if (typeof query !== "string" || !query.trim()) return [];
  const ops = [];
  // Strip comments/strings lightly then find field calls after mutation/query/{
  const cleaned = query
    .replace(/#[^\n]*/g, "")
    .replace(/"""[\s\S]*?"""/g, '""')
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
  const fieldRe = /\b(podFindAndDeployOnDemand|podRentInterruptable|podTerminate|podStop|podResume|pod|myself|gpuTypes)\s*(?:\(|{|@)/g;
  let m;
  while ((m = fieldRe.exec(cleaned)) !== null) ops.push(m[1]);
  return [...new Set(ops)];
}

export function extractLaunchInput(body) {
  const vars = body?.variables || {};
  if (vars.input && typeof vars.input === "object") return vars.input;
  // Inline mutation: try to pull a JSON-ish object after "input:"
  const q = body?.query || "";
  const idx = q.search(/\binput\s*:\s*\{/);
  if (idx < 0) return {};
  // Best-effort: look for gpuTypeId / known fields via regex
  const out = {};
  const strField = (name) => {
    const re = new RegExp(`${name}\\s*:\\s*"([^"]+)"`);
    const m = q.match(re);
    if (m) out[name] = m[1];
  };
  const numField = (name) => {
    const re = new RegExp(`${name}\\s*:\\s*(\\d+(?:\\.\\d+)?)`);
    const m = q.match(re);
    if (m) out[name] = Number(m[1]);
  };
  const boolField = (name) => {
    const re = new RegExp(`${name}\\s*:\\s*(true|false)`);
    const m = q.match(re);
    if (m) out[name] = m[1] === "true";
  };
  for (const f of ["cloudType", "gpuTypeId", "name", "imageName", "ports", "volumeMountPath"]) strField(f);
  for (const f of ["gpuCount", "volumeInGb", "containerDiskInGb", "minVcpuCount", "minMemoryInGb", "bidPerGpu"]) numField(f);
  boolField("startSsh");
  return out;
}

export function extractPodIdFromStop(body) {
  const vars = body?.variables || {};
  if (typeof vars.id === "string") return vars.id;
  if (vars.input?.podId) return vars.input.podId;
  if (typeof vars.podId === "string") return vars.podId;
  const q = body?.query || "";
  const m = q.match(/podId\s*:\s*"([^"]+)"/) || q.match(/\$id\s*:\s*String/);
  if (m && m[1]) return m[1];
  // variables often pass id separately with query using $id
  return null;
}

export function usdToMinor(usd) {
  return Math.max(0, Math.ceil(Number(usd) * 1_000_000));
}

export function minorToUsd(minor) {
  return Number(minor) / 1_000_000;
}

export function estimateHourlyUsd(gpuTypeId, priceTable = DEFAULT_GPU_PRICE_TABLE_USD, maxCostPerHr) {
  if (gpuTypeId && Object.prototype.hasOwnProperty.call(priceTable, gpuTypeId)) {
    return priceTable[gpuTypeId];
  }
  if (typeof maxCostPerHr === "number" && maxCostPerHr > 0) return maxCostPerHr;
  return priceTable.default ?? 3.5;
}

export function estimateGrantMinor({ gpuTypeId, gpuCount = 1, maxDurationSeconds, priceTable, maxCostPerHrUsd }) {
  const hourly = estimateHourlyUsd(gpuTypeId, priceTable, maxCostPerHrUsd) * (gpuCount || 1);
  const hours = Math.max(maxDurationSeconds / 3600, 1 / 60);
  return usdToMinor(hourly * hours);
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

export function createRunpodProxy({
  authorizerUrl = "http://127.0.0.1:8787",
  upstreamUrl = "https://api.runpod.io/graphql",
  /** When set, used if the request has no Authorization header (held-key mode). */
  heldApiKey = "",
  storePath = ":memory:",
  priceTable = DEFAULT_GPU_PRICE_TABLE_USD,
  /** Max $/hr override used when gpu type is unknown. */
  maxCostPerHrUsd = 3.5,
  /** Default max wall-clock grant / hard kill. Benten jobs: 0.5–3h. */
  maxDurationSeconds = 3 * 3600,
  /** Minutes of runway before hard_stop at which we emit warn (default 10). */
  warnRunwayMinutes = 10,
  /** Soft-stop lead minutes (defaults to warnRunwayMinutes / 2). */
  softStopRunwayMinutes = null,
  /** Max concurrent active pods per session (Benten: 1). */
  maxConcurrentPods = 1,
  /** hard_stop action: "terminate" (Benten default) or "stop". */
  hardStopAction = "terminate",
  /** When set, clientBalance - balanceCapUsd becomes the floor. */
  balanceCapUsd = null,
  meterIntervalMs = 5_000,
  webhookUrl = "",
  operatorToken = "purser_operator_dev_token",
  /** Injected fetch for tests. */
  fetchImpl = globalThis.fetch,
  /** Optional clock for tests. */
  nowFn = () => Date.now(),
  /** Disable background metering timer (tests drive meterOnce). */
  autoMeter = true
} = {}) {
  const store = createRunpodStore({ dbPath: storePath });
  const softMinutes = softStopRunwayMinutes ?? Math.max(1, Math.floor(warnRunwayMinutes / 2));
  let meterTimer = null;
  let closed = false;

  const identityFrom = (req) => ({
    sessionId: req.headers["x-agent-session"] || req.headers["x-bf-session-id"] || "",
    agentId: req.headers["x-agent-id"] || "runpod-agent",
    principalId: req.headers["x-agent-principal"] || "default-principal",
    purpose: req.headers["x-agent-purpose"] || "work",
    idemKey: req.headers["idempotency-key"] || req.headers["x-agent-intent"] || "",
    operatorId: req.headers["x-purser-key"] || req.headers["x-purser-operator"] || null,
    maxDurationHeader: req.headers["x-agent-max-duration-seconds"]
      ? Number(req.headers["x-agent-max-duration-seconds"])
      : null,
    estimatedMaxHeader: req.headers["x-agent-estimated-max-minor"]
      ? Number(req.headers["x-agent-estimated-max-minor"])
      : null,
    balanceCapHeader: req.headers["x-agent-balance-cap-usd"]
      ? Number(req.headers["x-agent-balance-cap-usd"])
      : null
  });

  function resolveRunpodKey(req) {
    const auth = req.headers["authorization"] || "";
    if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
    if (heldApiKey) return heldApiKey;
    return "";
  }

  async function authorizerFetch(path, { method = "GET", body, headers = {} } = {}) {
    const res = await fetchImpl(`${authorizerUrl}${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const jsonBody = await res.json().catch(() => ({}));
    return { res, json: jsonBody };
  }

  async function emitWebhook(signal) {
    if (!webhookUrl) return;
    try {
      await fetchImpl(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(signal)
      });
    } catch {
      // best-effort
    }
  }

  async function emitSignal(pod, kind, budgetState, runwaySeconds, extra = {}) {
    const signal = store.recordSignal({
      podId: pod.pod_id,
      sessionId: pod.session_id,
      kind,
      budgetState,
      runwaySeconds,
      payload: {
        hold_id: pod.hold_id,
        cost_per_hr: pod.cost_per_hr,
        checkpointed_minor: pod.checkpointed_minor,
        granted_minor: pod.granted_minor,
        ...extra
      }
    });
    await emitWebhook(signal);
    return signal;
  }

  async function upstreamGraphql(runpodKey, body, userAgent) {
    const url = upstreamUrl.includes("?") ? upstreamUrl : `${upstreamUrl}`;
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${runpodKey}`,
        ...(userAgent ? { "User-Agent": userAgent } : {})
      },
      body: JSON.stringify(body)
    });
    const text = await res.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { errors: [{ message: "invalid_upstream_json", raw: text.slice(0, 500) }] };
    }
    return { status: res.status, body: parsed, headers: res.headers };
  }

  async function handleLaunch(req, gqlBody, id) {
    if (!id.sessionId) {
      return {
        status: 400,
        body: {
          errors: [{
            message: "X-Agent-Session required for Purser-authorized RunPod launches",
            extensions: { code: "session_required", retry: "fix_request" }
          }]
        },
        headers: { "X-Agent-Decision": "refused", "X-Agent-Refusal-Code": "session_required" }
      };
    }

    const active = store.countActivePods({ sessionId: id.sessionId, agentId: id.agentId });
    if (active >= maxConcurrentPods) {
      return {
        status: 403,
        body: {
          errors: [{
            message: `Max concurrent pods (${maxConcurrentPods}) reached for this session/agent. Stop an existing pod before launching another.`,
            extensions: { code: "over_per_session", retry: "do_not_retry", active_pods: active }
          }]
        },
        headers: { "X-Agent-Decision": "refused", "X-Agent-Refusal-Code": "over_per_session" }
      };
    }

    const input = extractLaunchInput(gqlBody);
    const gpuTypeId = input.gpuTypeId || "default";
    const gpuCount = input.gpuCount || 1;
    const duration = id.maxDurationHeader || maxDurationSeconds;
    const estimated = id.estimatedMaxHeader || estimateGrantMinor({
      gpuTypeId,
      gpuCount,
      maxDurationSeconds: duration,
      priceTable,
      maxCostPerHrUsd
    });
    const estimatedHourly = estimateHourlyUsd(gpuTypeId, priceTable, maxCostPerHrUsd) * gpuCount;
    const idemKey = id.idemKey || `runpod_launch_${crypto.randomBytes(10).toString("hex")}`;

    let auth;
    try {
      auth = await authorizerFetch("/v1/authorize", {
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
          metadata: {
            provider: "runpod",
            gpu_type_id: gpuTypeId,
            gpu_count: gpuCount,
            estimated_cost_per_hr: estimatedHourly,
            max_duration_seconds: duration,
            image_name: input.imageName,
            cloud_type: input.cloudType
          }
        }
      });
    } catch {
      return {
        status: 503,
        body: {
          errors: [{
            message: "Purser authorizer unreachable; failing closed.",
            extensions: { code: "ledger_unavailable", retry: "do_not_retry" }
          }]
        },
        headers: { "X-Agent-Decision": "refused", "X-Agent-Refusal-Code": "ledger_unavailable" }
      };
    }

    if (!auth.res.ok) {
      return {
        status: auth.res.status,
        body: {
          errors: [{
            message: auth.json.message || "Spend authorization refused",
            extensions: {
              code: auth.json.code || "do_not_retry",
              retry: auth.json.retry || "do_not_retry",
              purser: auth.json
            }
          }]
        },
        headers: {
          "X-Agent-Decision": "refused",
          "X-Agent-Refusal-Code": auth.json.code || "do_not_retry",
          ...(auth.json.receipt_id ? { "X-Agent-Receipt": auth.json.receipt_id } : {}),
          ...(auth.res.headers.get?.("x-agent-budget-state")
            ? { "X-Agent-Budget-State": auth.res.headers.get("x-agent-budget-state") }
            : {})
        }
      };
    }

    const holdId = auth.json.hold_id;
    const runpodKey = resolveRunpodKey(req);
    if (!runpodKey) {
      await authorizerFetch(`/v1/holds/${holdId}/release`, {
        method: "POST",
        body: { reason: "missing_runpod_api_key" }
      });
      return {
        status: 401,
        body: {
          errors: [{
            message: "RunPod API key required (Authorization: Bearer) or configure a held key on Purser.",
            extensions: { code: "unauthorized_caller", retry: "fix_request" }
          }]
        },
        headers: { "X-Agent-Decision": "refused" }
      };
    }

    const up = await upstreamGraphql(runpodKey, gqlBody, req.headers["user-agent"]);
    const launchField = detectGraphqlOperations(gqlBody.query).find((o) => LAUNCH_MUTATIONS.has(o));
    const podData = up.body?.data?.[launchField];
    const gqlErrors = up.body?.errors;

    if (!podData || gqlErrors?.length) {
      await authorizerFetch(`/v1/holds/${holdId}/release`, {
        method: "POST",
        body: { reason: "runpod_launch_failed" }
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

    const actualHourly = Number(podData.costPerHr) > 0 ? Number(podData.costPerHr) : estimatedHourly;
    const trueUpGrant = usdToMinor(actualHourly * (duration / 3600));
    if (trueUpGrant > auth.json.granted_minor) {
      const extra = trueUpGrant - auth.json.granted_minor;
      const ext = await authorizerFetch(`/v1/holds/${holdId}/extend`, {
        method: "POST",
        body: { additional_ttl_seconds: 60, additional_minor: extra }
      });
      if (!ext.res.ok) {
        // Cannot cover true cost — terminate immediately and release/commit zero-ish.
        await terminatePod(runpodKey, podData.id, req.headers["user-agent"]);
        await authorizerFetch(`/v1/holds/${holdId}/release`, {
          method: "POST",
          body: { reason: "true_up_refused" }
        });
        return {
          status: 403,
          body: {
            errors: [{
              message: `Actual costPerHr $${actualHourly}/hr exceeds authorized estimate; pod terminated.`,
              extensions: { code: ext.json.code || "over_per_session", retry: "do_not_retry", purser: ext.json }
            }],
            data: { [launchField]: null }
          },
          headers: { "X-Agent-Decision": "refused", "X-Purser-Launch": "true_up_failed" }
        };
      }
    }

    const balCap = id.balanceCapHeader ?? balanceCapUsd;
    let balanceFloorMinor = null;
    if (typeof balCap === "number" && balCap > 0) {
      // Floor filled in on next myself query that includes clientBalance.
      balanceFloorMinor = null;
      store.upsertPod({
        pod_id: podData.id,
        hold_id: holdId,
        session_id: id.sessionId,
        agent_id: id.agentId,
        principal_id: id.principalId,
        operator_id: id.operatorId,
        cost_per_hr: actualHourly,
        estimated_cost_per_hr: estimatedHourly,
        granted_minor: Math.max(auth.json.granted_minor, trueUpGrant),
        checkpointed_minor: 0,
        max_duration_seconds: duration,
        started_at_ms: nowFn(),
        last_metered_at_ms: nowFn(),
        last_uptime_seconds: 0,
        desired_status: podData.desiredStatus || "RUNNING",
        gpu_type_id: gpuTypeId,
        image_name: podData.imageName || input.imageName,
        hard_stop_action: hardStopAction,
        budget_state: auth.json.budget_state || "normal",
        balance_floor_minor: balanceFloorMinor,
        metadata: { balance_cap_usd: balCap, cloud_type: input.cloudType }
      });
    } else {
      store.upsertPod({
        pod_id: podData.id,
        hold_id: holdId,
        session_id: id.sessionId,
        agent_id: id.agentId,
        principal_id: id.principalId,
        operator_id: id.operatorId,
        cost_per_hr: actualHourly,
        estimated_cost_per_hr: estimatedHourly,
        granted_minor: Math.max(auth.json.granted_minor, trueUpGrant),
        checkpointed_minor: 0,
        max_duration_seconds: duration,
        started_at_ms: nowFn(),
        last_metered_at_ms: nowFn(),
        desired_status: podData.desiredStatus || "RUNNING",
        gpu_type_id: gpuTypeId,
        image_name: podData.imageName || input.imageName,
        hard_stop_action: hardStopAction,
        budget_state: auth.json.budget_state || "normal",
        metadata: { cloud_type: input.cloudType }
      });
    }

    const outHeaders = {
      "X-Agent-Decision": "allowed",
      "X-Agent-Hold-Id": holdId,
      "X-Purser-Pod-Id": podData.id,
      "X-Purser-Cost-Per-Hr": String(actualHourly),
      ...(auth.json.receipt_id ? { "X-Agent-Receipt": auth.json.receipt_id } : {})
    };
    for (const [hk, outName] of [
      ["x-agent-budget-remaining", "X-Agent-Budget-Remaining"],
      ["x-agent-budget-scope", "X-Agent-Budget-Scope"],
      ["x-agent-budget-state", "X-Agent-Budget-State"],
      ["x-agent-budget-low", "X-Agent-Budget-Low"],
      ["x-agent-runway-seconds", "X-Agent-Runway-Seconds"]
    ]) {
      const v = auth.res.headers.get?.(hk);
      if (v) outHeaders[outName] = v;
    }

    return { status: up.status, body: up.body, headers: outHeaders };
  }

  async function terminatePod(runpodKey, podId, userAgent) {
    return upstreamGraphql(runpodKey, {
      query: "mutation($id: String!) { podTerminate(input: { podId: $id }) }",
      variables: { id: podId }
    }, userAgent);
  }

  async function stopPod(runpodKey, podId, userAgent) {
    return upstreamGraphql(runpodKey, {
      query: "mutation($id: String!) { podStop(input: { podId: $id }) { id desiredStatus } }",
      variables: { id: podId }
    }, userAgent);
  }

  async function hardStopPod(pod, runpodKey, userAgent, reason) {
    if (pod.hard_stopped) return;
    const action = pod.hard_stop_action || hardStopAction;
    if (action === "stop") {
      await stopPod(runpodKey, pod.pod_id, userAgent);
    } else {
      await terminatePod(runpodKey, pod.pod_id, userAgent);
    }
    const spent = Math.max(pod.checkpointed_minor, spendFromUptime({
      uptimeSeconds: pod.last_uptime_seconds,
      costPerHr: pod.cost_per_hr
    }));
    await authorizerFetch(`/v1/holds/${pod.hold_id}/commit`, {
      method: "POST",
      body: {
        actual_minor: spent,
        settlement_ref: `runpod:${pod.pod_id}`,
        delivery: "unknown"
      }
    });
    store.markHardStopped(pod.pod_id);
    await emitSignal(pod, "hard_stop", "hard_stop", 0, { reason, action });
  }

  async function finalizeStop(pod, gqlBody, upBody) {
    const uptime = pod.last_uptime_seconds;
    // Prefer uptime from response if present
    const nested = findPodInResponse(upBody, pod.pod_id);
    const uptimeFromResp = nested?.runtime?.uptimeInSeconds ?? nested?.uptimeSeconds;
    const finalUptime = typeof uptimeFromResp === "number" ? uptimeFromResp : uptime;
    const spent = spendFromUptime({ uptimeSeconds: finalUptime, costPerHr: pod.cost_per_hr });
    await authorizerFetch(`/v1/holds/${pod.hold_id}/commit`, {
      method: "POST",
      body: {
        actual_minor: Math.max(spent, pod.checkpointed_minor),
        settlement_ref: `runpod:${pod.pod_id}`,
        delivery: "delivered"
      }
    });
    store.markHardStopped(pod.pod_id);
  }

  function findPodInResponse(body, podId) {
    const data = body?.data;
    if (!data) return null;
    if (data.pod?.id === podId) return data.pod;
    if (data.myself?.pods) return data.myself.pods.find((p) => p.id === podId) || null;
    for (const k of Object.keys(data)) {
      if (data[k]?.id === podId) return data[k];
    }
    return null;
  }

  async function observeStatusResponse(id, upBody, runpodKey, userAgent) {
    const myself = upBody?.data?.myself;
    if (myself && typeof myself.clientBalance === "number") {
      const balMinor = usdToMinor(myself.clientBalance);
      for (const pod of store.listActivePods({ sessionId: id.sessionId || undefined })) {
        const capUsd = pod.metadata?.balance_cap_usd ?? balanceCapUsd;
        if (typeof capUsd === "number" && capUsd > 0) {
          const floor = balMinor - usdToMinor(capUsd);
          // Recompute floor from current balance only once when unset, using balance at observe time.
          // Benten: cap $8 from $63.85 → floor $55.85. We set floor = clientBalance - cap when first seen.
          if (pod.balance_floor_minor == null) {
            store.updateMetering(pod.pod_id, { balance_floor_minor: Math.max(0, floor) });
          }
        }
        if (Array.isArray(myself.pods)) {
          const match = myself.pods.find((p) => p.id === pod.pod_id);
          if (match) {
            await applyPodObservation(pod, match, runpodKey, userAgent);
          }
        }
      }
      // Register prepaid balance with authorizer for runway signals
      if (id.sessionId) {
        const burn = typeof myself.currentSpendPerHr === "number" ? myself.currentSpendPerHr : 0;
        await authorizerFetch(`/v1/balances/runpod:${id.sessionId}`, {
          method: "POST",
          body: {
            session_id: id.sessionId,
            rail: "gpu",
            balance_minor: balMinor,
            burn_rate_minor_per_sec: usdToMinor(burn) / 3600,
            low_runway_seconds: warnRunwayMinutes * 60
          }
        }).catch(() => {});
      }
    }

    const single = upBody?.data?.pod;
    if (single?.id) {
      const tracked = store.getPod(single.id);
      if (tracked && !tracked.hard_stopped) {
        await applyPodObservation(tracked, single, runpodKey, userAgent);
      }
    }
  }

  async function applyPodObservation(pod, remote, runpodKey, userAgent) {
    const uptime = remote.runtime?.uptimeInSeconds ?? remote.uptimeSeconds ?? pod.last_uptime_seconds;
    const cost = Number(remote.costPerHr) > 0 ? Number(remote.costPerHr) : pod.cost_per_hr;
    store.updateMetering(pod.pod_id, {
      last_uptime_seconds: uptime,
      cost_per_hr: cost,
      desired_status: remote.desiredStatus || pod.desired_status,
      last_metered_at_ms: nowFn()
    });
    const refreshed = store.getPod(pod.pod_id);
    await meterPod(refreshed, runpodKey, userAgent);
  }

  async function meterPod(pod, runpodKey, userAgent) {
    if (!pod || pod.hard_stopped) return;
    const now = nowFn();
    const wallSeconds = Math.floor((now - pod.started_at_ms) / 1000);
    const uptime = Math.max(pod.last_uptime_seconds, wallSeconds > 0 && pod.last_uptime_seconds === 0 ? 0 : pod.last_uptime_seconds);
    // Prefer observed uptime; fall back to wall clock if never observed.
    const effectiveUptime = pod.last_uptime_seconds > 0 ? pod.last_uptime_seconds : wallSeconds;
    const spent = spendFromUptime({ uptimeSeconds: effectiveUptime, costPerHr: pod.cost_per_hr });
    const delta = spent - pod.checkpointed_minor;

    if (delta > 0) {
      const cp = await authorizerFetch(`/v1/holds/${pod.hold_id}/checkpoint`, {
        method: "POST",
        headers: { "Idempotency-Key": `cp_${pod.pod_id}_${spent}` },
        body: {
          checkpoint_minor: delta,
          idempotency_key: `cp_${pod.pod_id}_${spent}`,
          settlement_ref: `runpod:${pod.pod_id}:uptime:${effectiveUptime}`,
          delivery: "delivered"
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
        await hardStopPod(pod, runpodKey, userAgent, "checkpoint_hard_stop");
        return;
      }
    }

    // Extend lease so long jobs don't expire the hold.
    await authorizerFetch(`/v1/holds/${pod.hold_id}/extend`, {
      method: "POST",
      body: { additional_ttl_seconds: Math.min(600, Math.max(120, meterIntervalMs / 1000 * 12)), additional_minor: 0 }
    }).catch(() => {});

    const latest = store.getPod(pod.pod_id);
    const remainingGrant = Math.max(0, latest.granted_minor - latest.checkpointed_minor);
    const burnPerSec = (latest.cost_per_hr * 1_000_000) / 3600;
    const runwaySeconds = burnPerSec > 0 ? Math.floor(remainingGrant / burnPerSec) : null;

    // Balance-floor runway
    let balanceRunway = null;
    if (latest.balance_floor_minor != null) {
      // Approximate remaining above floor from grant remaining (proxy already checkpoints against session budget).
      balanceRunway = runwaySeconds;
    }

    const effectiveRunway = runwaySeconds;
    const warnSec = warnRunwayMinutes * 60;
    const softSec = softMinutes * 60;

    // Max wall time
    if (wallSeconds >= latest.max_duration_seconds) {
      await hardStopPod(latest, runpodKey, userAgent, "max_wall_time");
      return;
    }

    // Budget state from authorizer session
    let budgetState = latest.budget_state || "normal";
    try {
      const bud = await authorizerFetch(
        `/v1/sessions/${encodeURIComponent(latest.session_id)}/budget?agent_id=${encodeURIComponent(latest.agent_id)}`
      );
      if (bud.res.ok && bud.json.budget_state) budgetState = bud.json.budget_state;
      if (bud.json.scopes) {
        // derive from remaining
      }
    } catch {}

    if (effectiveRunway != null && effectiveRunway <= softSec && budgetState === "normal") {
      budgetState = "soft_stop";
    } else if (effectiveRunway != null && effectiveRunway <= warnSec && budgetState === "normal") {
      budgetState = "warn";
    }

    if (budgetState === "hard_stop" || (effectiveRunway != null && effectiveRunway <= 0)) {
      store.updateMetering(latest.pod_id, { budget_state: "hard_stop" });
      await hardStopPod(latest, runpodKey, userAgent, "budget_hard_stop");
      return;
    }

    if (budgetState === "soft_stop" || (effectiveRunway != null && effectiveRunway <= softSec)) {
      store.updateMetering(latest.pod_id, { budget_state: "soft_stop", soft_stop_emitted: 1 });
      if (!latest.soft_stop_emitted) {
        await emitSignal(latest, "soft_stop", "soft_stop", effectiveRunway, {
          warn_runway_minutes: warnRunwayMinutes,
          message: "Checkpoint and pull partial results; hard_stop imminent."
        });
      }
      return;
    }

    if (budgetState === "warn" || (effectiveRunway != null && effectiveRunway <= warnSec)) {
      store.updateMetering(latest.pod_id, { budget_state: "warn", warn_emitted: 1 });
      if (!latest.warn_emitted) {
        await emitSignal(latest, "warn", "warn", effectiveRunway, {
          warn_runway_minutes: warnRunwayMinutes,
          message: `About ${warnRunwayMinutes} minutes of runway left; prepare to checkpoint.`
        });
      }
    }
  }

  async function meterOnce({ runpodKey = heldApiKey || "test-key", userAgent = "purser-meter/0.4" } = {}) {
    for (const pod of store.listActivePods()) {
      await meterPod(pod, runpodKey, userAgent);
    }
  }

  function startMetering() {
    if (!autoMeter || meterTimer) return;
    meterTimer = setInterval(() => {
      meterOnce().catch(() => {});
    }, meterIntervalMs);
    if (meterTimer.unref) meterTimer.unref();
  }

  function stopMetering() {
    if (meterTimer) clearInterval(meterTimer);
    meterTimer = null;
  }

  async function handleGraphql(req, res) {
    const raw = await readBody(req);
    let gqlBody;
    try {
      gqlBody = JSON.parse(raw || "{}");
    } catch {
      return json(res, 400, { errors: [{ message: "invalid_json" }] });
    }

    const id = identityFrom(req);
    const ops = detectGraphqlOperations(gqlBody.query || "");
    const launchOp = ops.find((o) => LAUNCH_MUTATIONS.has(o));
    const stopOp = ops.find((o) => STOP_MUTATIONS.has(o));

    if (launchOp) {
      const out = await handleLaunch(req, gqlBody, id);
      return json(res, out.status, out.body, out.headers);
    }

    const runpodKey = resolveRunpodKey(req);
    if (!runpodKey) {
      return json(res, 401, {
        errors: [{ message: "RunPod API key required", extensions: { code: "unauthorized_caller" } }]
      });
    }

    if (stopOp) {
      const podId = extractPodIdFromStop(gqlBody) || gqlBody.variables?.id;
      const up = await upstreamGraphql(runpodKey, gqlBody, req.headers["user-agent"]);
      if (podId) {
        const tracked = store.getPod(podId);
        if (tracked && !tracked.hard_stopped) {
          await finalizeStop(tracked, gqlBody, up.body);
        }
      }
      return json(res, up.status, up.body, { "X-Agent-Decision": "allowed", "X-Purser-Stop": stopOp });
    }

    // Pass-through queries (myself, pod, gpuTypes, etc.)
    const up = await upstreamGraphql(runpodKey, gqlBody, req.headers["user-agent"]);
    await observeStatusResponse(id, up.body, runpodKey, req.headers["user-agent"]).catch(() => {});
    return json(res, up.status, up.body, { "X-Agent-Decision": "passthrough" });
  }

  async function handleStatus(req, res, url) {
    const sessionId = url.searchParams.get("session_id") || req.headers["x-agent-session"] || "";
    const pods = store.listActivePods(sessionId ? { sessionId } : {});
    const signals = store.listSignals({ sessionId: sessionId || undefined, unackedOnly: url.searchParams.get("unacked") === "1" });
    return json(res, 200, {
      session_id: sessionId || null,
      warn_runway_minutes: warnRunwayMinutes,
      soft_stop_runway_minutes: softMinutes,
      hard_stop_action: hardStopAction,
      max_concurrent_pods: maxConcurrentPods,
      max_duration_seconds: maxDurationSeconds,
      pods: pods.map((p) => ({
        pod_id: p.pod_id,
        hold_id: p.hold_id,
        session_id: p.session_id,
        agent_id: p.agent_id,
        cost_per_hr: p.cost_per_hr,
        granted_minor: p.granted_minor,
        checkpointed_minor: p.checkpointed_minor,
        spent_usd: minorToUsd(p.checkpointed_minor),
        last_uptime_seconds: p.last_uptime_seconds,
        budget_state: p.budget_state,
        hard_stopped: p.hard_stopped,
        gpu_type_id: p.gpu_type_id,
        started_at: new Date(p.started_at_ms).toISOString(),
        balance_floor_minor: p.balance_floor_minor
      })),
      signals
    }, { "Cache-Control": "no-store" });
  }

  async function handleOperatorAction(req, res, url) {
    const opToken = req.headers["x-operator-token"] || "";
    if (opToken !== operatorToken) {
      return json(res, 403, { error: "unauthorized_caller", message: "Operator token required." });
    }
    const parts = url.pathname.split("/");
    // /v1/runpod/pods/:id/kill or /extend
    const podId = decodeURIComponent(parts[4] || "");
    const action = parts[5];
    const pod = store.getPod(podId);
    if (!pod) return json(res, 404, { error: "not_found" });
    const runpodKey = heldApiKey || resolveRunpodKey(req);
    if (action === "kill") {
      await hardStopPod(pod, runpodKey || "missing", req.headers["user-agent"], "operator_kill");
      return json(res, 200, { ok: true, pod_id: podId, action: "kill" });
    }
    if (action === "extend") {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      const addSeconds = Number(body.additional_seconds) || 3600;
      const addMinor = Number.isInteger(body.additional_minor) ? body.additional_minor : estimateGrantMinor({
        gpuTypeId: pod.gpu_type_id,
        maxDurationSeconds: addSeconds,
        priceTable,
        maxCostPerHrUsd: pod.cost_per_hr
      });
      const ext = await authorizerFetch(`/v1/holds/${pod.hold_id}/extend`, {
        method: "POST",
        body: { additional_ttl_seconds: Math.min(addSeconds, 86400), additional_minor: addMinor }
      });
      if (ext.res.ok) {
        store.updateMetering(podId, {
          granted_minor: ext.json.granted_minor,
          max_duration_seconds: pod.max_duration_seconds + addSeconds
        });
      }
      return json(res, ext.res.status, ext.json);
    }
    return json(res, 404, { error: "not_found" });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      if (req.method === "GET" && url.pathname === "/health") {
        return json(res, 200, {
          status: "ok",
          service: "purser-runpod-proxy",
          version: "0.4",
          authorizer: authorizerUrl,
          upstream: upstreamUrl,
          active_pods: store.countActivePods(),
          hard_stop_action: hardStopAction,
          warn_runway_minutes: warnRunwayMinutes
        });
      }
      if (req.method === "GET" && (url.pathname === "/v1/runpod/status" || url.pathname === "/status")) {
        return handleStatus(req, res, url);
      }
      if (req.method === "POST" && /^\/v1\/runpod\/pods\/[^/]+\/(kill|extend)$/.test(url.pathname)) {
        return handleOperatorAction(req, res, url);
      }
      if (req.method === "POST" && (url.pathname === "/" || url.pathname === "/graphql" || url.pathname.startsWith("/graphql"))) {
        return handleGraphql(req, res);
      }
      return json(res, 404, { error: "not_found" });
    } catch (err) {
      return json(res, 500, { errors: [{ message: err.message || "internal_error" }] });
    }
  });

  async function start(port = 8789, host = "127.0.0.1") {
    startMetering();
    return new Promise((resolve) => {
      server.listen(port, host, () => resolve({ server, address: server.address(), store }));
    });
  }

  async function close() {
    closed = true;
    stopMetering();
    store.close();
    await new Promise((r) => server.close(r));
  }

  /** Recover metering after restart: re-list active pods from durable store. */
  async function recover(runpodKey) {
    const active = store.listActivePods();
    for (const pod of active) {
      if (!runpodKey) continue;
      const up = await upstreamGraphql(runpodKey, {
        query: `query($id: String!) { pod(input: { podId: $id }) { id desiredStatus costPerHr runtime { uptimeInSeconds } } }`,
        variables: { id: pod.pod_id }
      });
      const remote = up.body?.data?.pod;
      if (!remote || remote.desiredStatus === "EXITED") {
        await finalizeStop(pod, {}, up.body);
        continue;
      }
      await applyPodObservation(pod, remote, runpodKey, "purser-recover/0.4");
    }
    return active.length;
  }

  return {
    server,
    store,
    start,
    close,
    meterOnce,
    recover,
    hardStopPod,
    estimateGrantMinor: (args) => estimateGrantMinor({ priceTable, maxCostPerHrUsd, maxDurationSeconds, ...args }),
    config: {
      authorizerUrl,
      upstreamUrl,
      maxDurationSeconds,
      warnRunwayMinutes,
      softStopRunwayMinutes: softMinutes,
      maxConcurrentPods,
      hardStopAction,
      balanceCapUsd,
      priceTable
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
    balanceCapUsd: process.env.PURSER_RUNPOD_BALANCE_CAP_USD
      ? Number(process.env.PURSER_RUNPOD_BALANCE_CAP_USD)
      : null,
    webhookUrl: process.env.PURSER_CHECKPOINT_WEBHOOK || "",
    operatorToken: process.env.PURSER_OPERATOR_TOKEN || "purser_operator_dev_token"
  });
  const port = Number(getArg("--port", "8789"));
  const { address } = await proxy.start(port);
  console.log(`Purser RunPod proxy listening on http://${address.address}:${address.port}`);
}
