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
    pods: "[Pod]"
  },
  Pod: {
    id: "String",
    name: "String",
    desiredStatus: "String",
    costPerHr: "Float",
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

export function createMockRunpod({
  initialBalanceUsd = 63.85,
  defaultCostPerHr = 2.09,
  unavailableGpuTypes = new Set(),
  autoUptime = true,
  validApiKey = null,
  nowFn = () => Date.now()
} = {}) {
  const pods = new Map();
  let clientBalance = initialBalanceUsd;
  let launches = 0;
  let terminates = 0;
  let queries = 0;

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
      if (p.desiredStatus !== "EXITED") s += p.costPerHr;
    }
    return s;
  }

  function handle(body) {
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
      // Like real RunPod: costPerHr is the whole-pod rate (per-GPU unit × gpuCount).
      const gpuCount = Number(input.gpuCount ?? body.variables?.input?.gpuCount ?? 1) || 1;
      const unit = body.variables?.input?.__mockUnitCostPerHr
        ?? (gpuTypeId.includes("H100") ? 2.99 : defaultCostPerHr);
      const cost = body.variables?.input?.__mockCostPerHr != null
        ? Number(body.variables.input.__mockCostPerHr)
        : unit * gpuCount;
      const id = "pod_" + crypto.randomBytes(6).toString("hex");
      const pod = {
        id,
        name: input.name || body.variables?.input?.name || "benten-job",
        desiredStatus: "RUNNING",
        costPerHr: cost,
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
        clientBalance = Math.max(0, clientBalance - (pod.uptimeSeconds / 3600) * pod.costPerHr);
        terminates += 1;
      }
      if (field === "podTerminate") data.podTerminate = null;
      else data.podStop = pod ? { id: pod.id, desiredStatus: "EXITED" } : null;
      return { status: 200, body: { data } };
    }

    if (ops.includes("myself")) {
      queries += 1;
      data.myself = {
        id: "user_mock",
        clientBalance,
        currentSpendPerHr: spendPerHr(),
        pods: [...pods.values()].map((p) => ({
          id: p.id,
          name: p.name,
          desiredStatus: p.desiredStatus,
          costPerHr: p.costPerHr,
          machine: p.machine,
          env: p.env || [],
          runtime: {
            uptimeInSeconds: uptimeOf(p),
            ports: p.ports
          }
        }))
      };
      return { status: 200, body: { data } };
    }

    if (ops.includes("pod")) {
      queries += 1;
      const id = extractId(body) || body.variables?.id;
      const pod = pods.get(id);
      data.pod = pod
        ? {
            id: pod.id,
            name: pod.name,
            desiredStatus: pod.desiredStatus,
            costPerHr: pod.costPerHr,
            machine: pod.machine,
            env: pod.env || [],
            runtime: {
              uptimeInSeconds: uptimeOf(pod),
              ports: pod.ports
            }
          }
        : null;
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

  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ status: "ok", launches, terminates, pods: pods.size }));
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ errors: [{ message: "invalid_json" }] }));
    }
    const auth = req.headers["authorization"] || "";
    if (!auth.toLowerCase().startsWith("bearer ")) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ errors: [{ message: "unauthorized" }] }));
    }
    const token = auth.slice(7).trim();
    if (validApiKey != null && token !== validApiKey) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ errors: [{ message: "unauthorized" }] }));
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
    stats: () => ({ launches, terminates, queries, clientBalance, spendPerHr: spendPerHr() }),
    unavailableGpuTypes,
    validateRunpodQuery
  };
}
