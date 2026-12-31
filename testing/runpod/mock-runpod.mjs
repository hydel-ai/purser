#!/usr/bin/env node
/**
 * Mock RunPod GraphQL server for Purser adapter tests.
 * Speaks the Benten shapes: podFindAndDeployOnDemand, myself, pod, podTerminate.
 */
import http from "node:http";
import crypto from "node:crypto";

export function createMockRunpod({
  initialBalanceUsd = 63.85,
  defaultCostPerHr = 2.09,
  /** Set of gpuTypeIds that fail to launch (simulates unavailable). */
  unavailableGpuTypes = new Set(),
  /** Advance uptime automatically based on wall clock from launch. */
  autoUptime = true,
  /** When set, only this Bearer token is accepted (others → 401). */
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
    const c = q.match(/costPerHr/); // n/a in input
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
      const cost = body.variables?.input?.__mockCostPerHr
        ?? (gpuTypeId.includes("H100") ? 2.99 : defaultCostPerHr);
      const id = "pod_" + crypto.randomBytes(6).toString("hex");
      const env = body.variables?.input?.env || input.env || [];
      const pod = {
        id,
        name: input.name || body.variables?.input?.name || "benten-job",
        desiredStatus: "RUNNING",
        costPerHr: cost,
        imageName: input.imageName || body.variables?.input?.imageName || "runpod/pytorch",
        machine: { gpuDisplayName: gpuTypeId },
        env: Array.isArray(env) ? env : [],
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
        // Debit balance for runtime
        clientBalance = Math.max(0, clientBalance - (pod.uptimeSeconds / 3600) * pod.costPerHr);
        terminates += 1;
      }
      if (field === "podTerminate") {
        data.podTerminate = null;
      } else {
        data.podStop = pod
          ? { id: pod.id, desiredStatus: "EXITED" }
          : null;
      }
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
            runtime: {
              uptimeInSeconds: uptimeOf(pod),
              ports: portsFor(pod)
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

  function portsFor(pod) {
    return pod.ports;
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
    // Auth check (Bearer)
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

  /** Simulate a pod disappearing outside Purser (watchdog / console kill). */
  function removePod(id) {
    pods.delete(id);
  }

  /** Seed a running pod Purser never launched. */
  function seedPod(partial = {}) {
    const id = partial.id || ("pod_ext_" + crypto.randomBytes(4).toString("hex"));
    const pod = {
      id,
      name: partial.name || "external",
      desiredStatus: partial.desiredStatus || "RUNNING",
      costPerHr: partial.costPerHr ?? defaultCostPerHr,
      imageName: partial.imageName || "runpod/pytorch",
      machine: partial.machine || { gpuDisplayName: "NVIDIA A100 80GB PCIe" },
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
    unavailableGpuTypes
  };
}
