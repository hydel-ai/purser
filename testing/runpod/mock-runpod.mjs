#!/usr/bin/env node
/**
 * Mock RunPod GraphQL server for Purser adapter tests.
 * Enforces real RunPod field shapes (Pod.env is [String] — no subfields).
 */
import http from "node:http";
import crypto from "node:crypto";

/**
 * Subset of https://graphql-spec.runpod.io/ used by Purser.
 * Leaf / list-of-leaf types must not have selection sets.
 */
const SCHEMA = {
  Query: {
    myself: "User",
    pod: "Pod",
    gpuTypes: "[GpuType]"
  },
  Mutation: {
    podFindAndDeployOnDemand: "Pod",
    podRentInterruptable: "Pod",
    podTerminate: "Void",
    podStop: "Pod"
  },
  User: {
    id: "String",
    clientBalance: "Float",
    currentSpendPerHr: "Float",
    spendDetails: "SpendDetails",
    pods: "[Pod]"
  },
  SpendDetails: {
    localStoragePerHour: "Float",
    networkStoragePerHour: "Float",
    gpuComputePerHour: "Float"
  },
  Pod: {
    id: "String",
    name: "String",
    desiredStatus: "String",
    costPerHr: "Float",
    containerDiskInGb: "Int",
    volumeInGb: "Int",
    imageName: "String",
    env: "[String]", // real RunPod: list of "KEY=value" — NOT EnvironmentVariable
    runtime: "PodRuntime",
    machine: "PodMachineInfo"
  },
  PodRuntime: {
    uptimeInSeconds: "Int",
    ports: "[PodRuntimePorts]"
  },
  PodRuntimePorts: {
    ip: "String",
    isIpPublic: "Boolean",
    privatePort: "Int",
    publicPort: "Int",
    type: "String"
  },
  PodMachineInfo: {
    gpuDisplayName: "String"
  },
  GpuType: {
    id: "String",
    displayName: "String",
    memoryInGb: "Int"
  }
};

function isLeafType(t) {
  if (!t || t === "Void") return true;
  const base = t.replace(/^\[|\]!?$/g, "").replace(/!$/, "");
  return ["String", "Float", "Int", "Boolean", "ID", "Void"].includes(base);
}

/** Validate selection sets against SCHEMA; mirrors RunPod's "must not have a selection" errors. */
export function validateRunpodQuery(query = "") {
  let q = String(query).replace(/#[^\n]*/g, "").replace(/"(?:\\.|[^"\\])*"/g, '""');
  // Strip (...) argument lists so braces only mark selection sets.
  while (/\([^()]*\)/.test(q)) q = q.replace(/\([^()]*\)/g, " ");

  function parseSet(s, typeName) {
    const fields = SCHEMA[typeName];
    if (!fields) return `Unknown type ${typeName}`;
    let i = 0;
    while (i < s.length) {
      while (i < s.length && /\s|,/.test(s[i])) i += 1;
      if (i >= s.length || s[i] === "}") break;
      if (s.slice(i, i + 2) === "...") {
        // skip fragment spreads
        while (i < s.length && s[i] !== "{" && /[^\s{]/.test(s[i])) i += 1;
        if (s[i] === "{") {
          let depth = 0; const start = i;
          for (; i < s.length; i += 1) {
            if (s[i] === "{") depth += 1;
            else if (s[i] === "}") {
              depth -= 1;
              if (depth === 0) { i += 1; break; }
            }
          }
          void start;
        }
        continue;
      }
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
      if (!m) return `Invalid selection in ${typeName}`;
      const name = m[0];
      i += name.length;
      while (i < s.length && /\s/.test(s[i])) i += 1;
      const hasSel = s[i] === "{";
      if (!(name in fields)) {
        return `Cannot query field "${name}" on type "${typeName}".`;
      }
      const ft = fields[name];
      if (hasSel) {
        if (isLeafType(ft)) {
          return `Field "${name}" must not have a selection since type "${ft}" has no subfields.`;
        }
        let depth = 0; const start = i;
        for (; i < s.length; i += 1) {
          if (s[i] === "{") depth += 1;
          else if (s[i] === "}") {
            depth -= 1;
            if (depth === 0) { i += 1; break; }
          }
        }
        const inner = s.slice(start + 1, i - 1);
        const child = ft.replace(/^\[|\]!?$/g, "").replace(/!$/, "");
        const err = parseSet(inner, child);
        if (err) return err;
      } else if (!isLeafType(ft)) {
        return `Field "${name}" of type "${ft}" must have a selection of subfields.`;
      }
    }
    return null;
  }

  const root = /\bmutation\b/i.test(q) ? "Mutation" : "Query";
  // Find top-level selection after operation
  const brace = q.indexOf("{");
  if (brace < 0) return { ok: true };
  let depth = 0; let end = brace;
  for (let i = brace; i < q.length; i += 1) {
    if (q[i] === "{") depth += 1;
    else if (q[i] === "}") {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  const err = parseSet(q.slice(brace + 1, end), root);
  return err ? { ok: false, message: err } : { ok: true };
}

function envToStrings(env) {
  if (!Array.isArray(env)) return [];
  return env.map((e) => {
    if (typeof e === "string") return e;
    if (e && typeof e === "object" && e.key != null) return `${e.key}=${e.value ?? ""}`;
    return String(e);
  });
}

/** Match reference/provider-billing.mjs documented rates. */
const DISK_USD_PER_GB_MONTH = 0.10;
const HOURS_PER_MONTH = 730;

export function mockStorageHourly(volumeInGb = 0, containerDiskInGb = 0) {
  return (Math.max(0, volumeInGb) + Math.max(0, containerDiskInGb))
    * DISK_USD_PER_GB_MONTH / HOURS_PER_MONTH;
}

export function createMockRunpod({
  initialBalanceUsd = 63.85,
  defaultCostPerHr = 2.09,
  unavailableGpuTypes = new Set(),
  autoUptime = true,
  validApiKey = null,
  nowFn = () => Date.now(),
  /** Delay before terminate debit hits clientBalance (ms). 0 = immediate. */
  settlementLagMs = 0,
  defaultVolumeInGb = 20,
  defaultContainerDiskInGb = 20
} = {}) {
  const pods = new Map();
  let clientBalance = initialBalanceUsd;
  let launches = 0;
  let terminates = 0;
  let queries = 0;
  /** @type {{ atMs: number, amountUsd: number, podId: string }[]} */
  const pendingCharges = [];
  /** Settled per-pod charges for REST /v2/billing/pods: { amountUsd, timeBilledMs } */
  const billingByPod = new Map();

  function addBilling(podId, amountUsd, timeBilledMs) {
    const prev = billingByPod.get(podId) || { amountUsd: 0, timeBilledMs: 0 };
    billingByPod.set(podId, {
      amountUsd: prev.amountUsd + amountUsd,
      timeBilledMs: prev.timeBilledMs + (timeBilledMs || 0)
    });
  }

  function flushSettledCharges() {
    const now = nowFn();
    const still = [];
    for (const c of pendingCharges) {
      if (c.atMs <= now) {
        clientBalance = Math.max(0, clientBalance - c.amountUsd);
        addBilling(c.podId, c.amountUsd, c.timeBilledMs || 0);
      } else still.push(c);
    }
    pendingCharges.length = 0;
    pendingCharges.push(...still);
  }

  function diskHourly(pod) {
    return mockStorageHourly(pod.volumeInGb || 0, pod.containerDiskInGb || 0);
  }

  function totalHourly(pod) {
    return (pod.costPerHr || 0) + diskHourly(pod);
  }

  function detectOps(query = "") {
    const ops = [];
    const re = /\b(podFindAndDeployOnDemand|podRentInterruptable|podTerminate|podStop|pod|myself|gpuTypes)\b/g;
    let m;
    while ((m = re.exec(query)) !== null) ops.push(m[1]);
    return [...new Set(ops)];
  }

  function extractInput(body) {
    if (body.variables?.input) return body.variables.input;
    const q = body.query || "";
    const out = {};
    const m = q.match(/gpuTypeId\s*:\s*"([^"]+)"/);
    if (m) out.gpuTypeId = m[1];
    const name = q.match(/name\s*:\s*"([^"]+)"/);
    if (name) out.name = name[1];
    const img = q.match(/imageName\s*:\s*"([^"]+)"/);
    if (img) out.imageName = img[1];
    const cloud = q.match(/cloudType\s*:\s*([A-Z_]+)/);
    if (cloud) out.cloudType = cloud[1];
    return out;
  }

  function extractId(body) {
    return body.variables?.id || body.variables?.input?.podId || null;
  }

  function uptimeOf(pod) {
    if (!autoUptime) return pod.uptimeSeconds;
    if (pod.desiredStatus === "EXITED") return pod.uptimeSeconds;
    return Math.floor((nowFn() - pod.startedAtMs) / 1000) + pod.baseUptime;
  }

  function spendPerHr() {
    let s = 0;
    for (const p of pods.values()) {
      if (p.desiredStatus !== "EXITED") s += totalHourly(p);
    }
    return s;
  }

  function spendDetails() {
    let gpu = 0;
    let local = 0;
    for (const p of pods.values()) {
      if (p.desiredStatus === "EXITED") continue;
      gpu += p.costPerHr || 0;
      local += diskHourly(p);
    }
    return {
      gpuComputePerHour: gpu,
      localStoragePerHour: local,
      networkStoragePerHour: 0
    };
  }

  function publicPod(p) {
    return {
      id: p.id,
      name: p.name,
      desiredStatus: p.desiredStatus,
      costPerHr: p.costPerHr,
      containerDiskInGb: p.containerDiskInGb,
      volumeInGb: p.volumeInGb,
      machine: p.machine,
      env: p.env || [],
      runtime: {
        uptimeInSeconds: uptimeOf(p),
        ports: p.ports
      }
    };
  }

  function handle(body) {
    flushSettledCharges();
    const schemaCheck = validateRunpodQuery(body.query || "");
    if (!schemaCheck.ok) {
      return {
        status: 400,
        body: { errors: [{ message: schemaCheck.message }] }
      };
    }

    const ops = detectOps(body.query);
    const data = {};

    if (ops.includes("podFindAndDeployOnDemand") || ops.includes("podRentInterruptable")) {
      const field = ops.includes("podFindAndDeployOnDemand")
        ? "podFindAndDeployOnDemand"
        : "podRentInterruptable";
      const input = extractInput(body);
      const gpuTypeId = input.gpuTypeId || body.variables?.input?.gpuTypeId || "NVIDIA A100 80GB PCIe";
      if (unavailableGpuTypes.has(gpuTypeId)) {
        return {
          status: 200,
          body: {
            data: { [field]: null },
            errors: [{ message: `No stock for GPU type ${gpuTypeId}`, extensions: { gpuTypeId } }]
          }
        };
      }
      // Like real RunPod: costPerHr is the whole-pod compute rate (per-GPU unit × gpuCount).
      // Disk is NOT included in costPerHr (REST v2 + pricing docs).
      const gpuCount = Number(input.gpuCount ?? body.variables?.input?.gpuCount ?? 1) || 1;
      const unit = body.variables?.input?.__mockUnitCostPerHr
        ?? (gpuTypeId.includes("H100") ? 2.99 : defaultCostPerHr);
      const cost = body.variables?.input?.__mockCostPerHr != null
        ? Number(body.variables.input.__mockCostPerHr)
        : unit * gpuCount;
      const volumeInGb = Number(
        input.volumeInGb ?? body.variables?.input?.volumeInGb ?? defaultVolumeInGb
      ) || 0;
      const containerDiskInGb = Number(
        input.containerDiskInGb ?? body.variables?.input?.containerDiskInGb ?? defaultContainerDiskInGb
      ) || 0;
      const id = "pod_" + crypto.randomBytes(6).toString("hex");
      const pod = {
        id,
        name: input.name || body.variables?.input?.name || "benten-job",
        desiredStatus: "RUNNING",
        costPerHr: cost,
        volumeInGb,
        containerDiskInGb,
        gpuCount,
        imageName: input.imageName || body.variables?.input?.imageName || "runpod/pytorch",
        machine: { gpuDisplayName: gpuTypeId },
        env: envToStrings(body.variables?.input?.env || input.env || []),
        startedAtMs: nowFn(),
        baseUptime: 0,
        uptimeSeconds: 0,
        ports: [
          { ip: "100.64.0.10", isIpPublic: false, privatePort: 22, publicPort: 22022, type: "tcp" }
        ]
      };
      pods.set(id, pod);
      launches += 1;
      data[field] = {
        id: pod.id,
        name: pod.name,
        desiredStatus: pod.desiredStatus,
        costPerHr: pod.costPerHr,
        containerDiskInGb: pod.containerDiskInGb,
        volumeInGb: pod.volumeInGb,
        imageName: pod.imageName,
        machine: pod.machine
      };
      return { status: 200, body: { data } };
    }

    if (ops.includes("podTerminate") || ops.includes("podStop")) {
      const field = ops.includes("podTerminate") ? "podTerminate" : "podStop";
      const id = extractId(body);
      const pod = pods.get(id);
      if (pod) {
        pod.uptimeSeconds = uptimeOf(pod);
        pod.desiredStatus = "EXITED";
        pod.stoppedAtMs = nowFn();
        const amountUsd = (pod.uptimeSeconds / 3600) * totalHourly(pod);
        const timeBilledMs = Math.max(0, pod.uptimeSeconds) * 1000;
        if (settlementLagMs > 0) {
          pendingCharges.push({
            atMs: nowFn() + settlementLagMs,
            amountUsd,
            timeBilledMs,
            podId: pod.id
          });
        } else {
          clientBalance = Math.max(0, clientBalance - amountUsd);
          addBilling(pod.id, amountUsd, timeBilledMs);
        }
        terminates += 1;
      }
      if (field === "podTerminate") data.podTerminate = null;
      else data.podStop = pod ? { id: pod.id, desiredStatus: "EXITED" } : null;
      return { status: 200, body: { data } };
    }

    if (ops.includes("myself")) {
      queries += 1;
      const details = spendDetails();
      data.myself = {
        id: "user_mock",
        clientBalance,
        currentSpendPerHr: spendPerHr(),
        spendDetails: details,
        pods: [...pods.values()].map(publicPod)
      };
      return { status: 200, body: { data } };
    }

    if (ops.includes("pod")) {
      queries += 1;
      const id = extractId(body) || body.variables?.id;
      const pod = pods.get(id);
      data.pod = pod ? publicPod(pod) : null;
      return { status: 200, body: { data } };
    }

    if (ops.includes("gpuTypes")) {
      data.gpuTypes = [
        { id: "NVIDIA A100 80GB PCIe", displayName: "A100 80GB PCIe", memoryInGb: 80 },
        { id: "NVIDIA H100 NVL", displayName: "H100 NVL", memoryInGb: 94 }
      ];
      return { status: 200, body: { data } };
    }

    return { status: 400, body: { errors: [{ message: `unhandled ops: ${ops.join(",")}` }] } };
  }

  function checkAuth(req, res) {
    const auth = req.headers["authorization"] || "";
    if (!auth.toLowerCase().startsWith("bearer ")) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ errors: [{ message: "unauthorized" }] }));
      return null;
    }
    const token = auth.slice(7).trim();
    if (validApiKey != null && token !== validApiKey) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ errors: [{ message: "unauthorized" }] }));
      return null;
    }
    return token;
  }

  function handleBillingPods(url) {
    flushSettledCharges();
    const podId = url.searchParams.get("podId");
    const entries = podId
      ? (billingByPod.has(podId) ? [[podId, billingByPod.get(podId)]] : [])
      : [...billingByPod.entries()];
    const records = entries
      .filter(([, v]) => v && v.amountUsd > 0)
      .map(([id, v]) => ({
        startTime: new Date(0).toISOString(),
        endTime: new Date(nowFn()).toISOString(),
        podId: id,
        totalAmount: v.amountUsd,
        gpuAmount: v.amountUsd,
        cpuAmount: 0,
        diskAmount: 0,
        timeBilledMs: v.timeBilledMs || 0,
        diskSpaceBilledGb: 0
      }));
    const amount = records.reduce((n, r) => n + r.totalAmount, 0);
    return {
      status: 200,
      body: {
        records,
        metadata: {
          query: { podId: podId || null, bucketSize: url.searchParams.get("bucketSize") || "hour" },
          recordCount: records.length,
          totals: { totalAmount: amount, gpuAmount: amount, cpuAmount: 0, diskAmount: 0 },
          uniquePodCount: new Set(records.map((r) => r.podId)).size
        }
      }
    };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ status: "ok", launches, terminates, pods: pods.size }));
    }
    if (req.method === "GET" && (url.pathname === "/v2/billing/pods" || url.pathname === "/billing/pods")) {
      if (!checkAuth(req, res)) return;
      const out = handleBillingPods(url);
      res.writeHead(out.status, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(out.body));
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (!checkAuth(req, res)) return;
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ errors: [{ message: "invalid_json" }] }));
    }
    const out = handle(body);
    res.writeHead(out.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(out.body));
  });

  async function start(port = 0, host = "127.0.0.1") {
    return new Promise((resolve) => {
      server.listen(port, host, () => resolve({ server, address: server.address() }));
    });
  }

  function setUptime(podId, seconds) {
    const p = pods.get(podId);
    if (!p) return;
    p.baseUptime = seconds;
    p.startedAtMs = nowFn();
    p.uptimeSeconds = seconds;
  }

  function setBalance(usd) {
    clientBalance = usd;
  }

  function getPod(id) {
    return pods.get(id);
  }

  function removePod(id) {
    pods.delete(id);
  }

  function seedPod(partial = {}) {
    const id = partial.id || ("pod_ext_" + crypto.randomBytes(4).toString("hex"));
    const pod = {
      id,
      name: partial.name || "external",
      desiredStatus: partial.desiredStatus || "RUNNING",
      costPerHr: partial.costPerHr ?? defaultCostPerHr,
      volumeInGb: partial.volumeInGb ?? defaultVolumeInGb,
      containerDiskInGb: partial.containerDiskInGb ?? defaultContainerDiskInGb,
      imageName: partial.imageName || "runpod/pytorch",
      machine: partial.machine || { gpuDisplayName: "NVIDIA A100 80GB PCIe" },
      env: envToStrings(partial.env || []),
      startedAtMs: nowFn(),
      baseUptime: partial.uptimeSeconds || 0,
      uptimeSeconds: partial.uptimeSeconds || 0,
      ports: partial.ports || []
    };
    pods.set(id, pod);
    return pod;
  }

  function setBillingAmount(podId, amountUsd, timeBilledMs = 3_600_000) {
    billingByPod.set(podId, { amountUsd, timeBilledMs });
  }

  return {
    server,
    start,
    close: () => new Promise((r) => server.close(r)),
    pods,
    setUptime,
    setBalance,
    getPod,
    removePod,
    seedPod,
    setBillingAmount,
    flushSettledCharges,
    billingByPod,
    pendingCharges,
    stats: () => {
      flushSettledCharges();
      return { launches, terminates, queries, clientBalance, spendPerHr: spendPerHr() };
    },
    unavailableGpuTypes,
    validateRunpodQuery
  };
}
