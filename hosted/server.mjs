#!/usr/bin/env node
/**
 * Hosted Purser: authorizer + OpenAI proxy + RunPod proxy + dashboard + multi-tenant keys.
 *
 * Quickstart:
 *   node hosted/server.mjs
 *   # Dashboard: http://127.0.0.1:8790/
 *   # Authorizer: http://127.0.0.1:8790/v1/*
 *   # OpenAI proxy: http://127.0.0.1:8790/openai/v1/chat/completions
 *   # RunPod proxy: http://127.0.0.1:8790/runpod/graphql
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { envVar } from "../reference/env.mjs";
import { createAuthorizer } from "../reference/authorizer.mjs";
import { createOpenAIProxy } from "../reference/openai-proxy.mjs";
import { createRunpodProxy } from "../reference/runpod-proxy.mjs";
import { createTenantStore } from "./tenants.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const publicDir = path.join(__dirname, "dashboard-static");

function loadPolicy(policyPath) {
  return JSON.parse(fs.readFileSync(policyPath, "utf8"));
}

function ensureRunpodAllowlisted(policy) {
  policy.recipients = policy.recipients || { mode: "allowlist", allow: [] };
  policy.recipients.allow = [...new Set([...(policy.recipients.allow || []), "api.runpod.io"])];
  return policy;
}

function send(res, status, body, headers = {}) {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json",
    ...headers
  });
  res.end(payload);
}

function contentType(filePath) {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (filePath.endsWith(".svg")) return "image/svg+xml";
  if (filePath.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

function serveStatic(req, res, url) {
  let rel = url.pathname === "/" ? "/index.html" : url.pathname;
  rel = path.normalize(rel).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(publicDir, rel);
  if (!filePath.startsWith(publicDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    return false;
  }
  res.writeHead(200, { "Content-Type": contentType(filePath), "Cache-Control": "no-store" });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

export async function createHostedService(options = {}) {
  const port = Number(options.port || envVar("PORT") || 8790);
  const host = options.host || "127.0.0.1";
  const policyPath = options.policyPath || path.join(root, "examples/policy-benten.json");
  const defaultPolicy = ensureRunpodAllowlisted(options.policy || loadPolicy(policyPath));
  const operatorToken = options.operatorToken || envVar("OPERATOR_TOKEN") || "purser_operator_dev_token";
  const databaseUrl = options.databaseUrl || envVar("DATABASE_URL") || "";
  const dbPath = options.dbPath || (databaseUrl ? undefined : path.join(root, "hosted-data/purser.sqlite"));
  const tenantDb = options.tenantDbPath || path.join(root, "hosted-data/tenants.sqlite");
  const runpodStore = options.runpodStorePath || path.join(root, "hosted-data/runpod-pods.sqlite");
  const demoMode = options.demoMode ?? !envVar("DATABASE_URL");

  const tenants = createTenantStore({ dbPath: tenantDb });
  const demo = tenants.seedDemo(defaultPolicy);

  const authorizer = createAuthorizer({
    policy: defaultPolicy,
    dbPath: databaseUrl ? ":memory:" : dbPath,
    databaseUrl: databaseUrl || undefined,
    authorizerId: options.authorizerId || "hosted_purser",
    operatorToken
  });
  await authorizer.init();

  // Internal authorizer HTTP (loopback only) — hosted front door proxies to it.
  const { server: authServer, address: authAddr } = await authorizer.startServer(0, "127.0.0.1");
  const authorizerUrl = `http://127.0.0.1:${authAddr.port}`;

  const openai = createOpenAIProxy({
    authorizerUrl,
    upstreamUrl: options.openaiUpstream || process.env.OPENAI_BASE_URL || "https://api.openai.com",
    upstreamApiKey: process.env.OPENAI_API_KEY || "",
    mockUpstream: options.mockOpenai ?? !(process.env.OPENAI_API_KEY)
  });
  const { server: openaiServer, address: openaiAddr } = await openai.start(0, "127.0.0.1");
  const openaiUrl = `http://127.0.0.1:${openaiAddr.port}`;

  const runpod = createRunpodProxy({
    authorizerUrl,
    upstreamUrl: options.runpodUpstream || process.env.PURSER_RUNPOD_UPSTREAM || "https://api.runpod.io/graphql",
    heldApiKey: process.env.PURSER_RUNPOD_API_KEY || "",
    storePath: runpodStore,
    warnRunwayMinutes: Number(process.env.PURSER_RUNPOD_WARN_MINUTES || 10),
    maxConcurrentPods: Number(process.env.PURSER_RUNPOD_MAX_CONCURRENT || 1),
    maxDurationSeconds: Number(process.env.PURSER_RUNPOD_MAX_DURATION_SECONDS || 3 * 3600),
    hardStopAction: process.env.PURSER_RUNPOD_HARD_STOP || "terminate",
    balanceCapUsd: process.env.PURSER_RUNPOD_BALANCE_CAP_USD
      ? Number(process.env.PURSER_RUNPOD_BALANCE_CAP_USD)
      : null,
    webhookUrl: process.env.PURSER_CHECKPOINT_WEBHOOK || "",
    operatorToken,
    autoMeter: options.autoMeter !== false,
    // In demo/tests without a real upstream, tests inject their own proxy.
    ...(options.runpodProxyOpts || {})
  });
  // Only start runpod listener if not replaced; we reverse-proxy via front door.
  let runpodUrl = null;
  let runpodServer = null;
  if (!options.skipRunpodListen) {
    const started = await runpod.start(0, "127.0.0.1");
    runpodServer = started.server;
    runpodUrl = `http://127.0.0.1:${started.address.port}`;
  }

  async function proxyTo(targetBase, req, res, stripPrefix) {
    const url = new URL(req.url, "http://localhost");
    let destPath = url.pathname + url.search;
    if (stripPrefix && destPath.startsWith(stripPrefix)) {
      destPath = destPath.slice(stripPrefix.length) || "/";
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const headers = { ...req.headers, host: undefined };
    delete headers.host;
    const up = await fetch(`${targetBase}${destPath}`, {
      method: req.method,
      headers,
      body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks),
      redirect: "manual"
    });
    const buf = Buffer.from(await up.arrayBuffer());
    const outHeaders = {};
    up.headers.forEach((v, k) => {
      if (["transfer-encoding", "content-encoding", "content-length"].includes(k)) return;
      outHeaders[k] = v;
    });
    res.writeHead(up.status, outHeaders);
    res.end(buf);
  }

  function requireOperator(req) {
    const key = req.headers["x-purser-key"] || "";
    const bearer = (req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
    const opToken = req.headers["x-operator-token"] || "";
    if (opToken && opToken === operatorToken) {
      return { operator_id: "root", name: "root", policy: defaultPolicy, root: true };
    }
    const raw = key || (bearer.startsWith("purser_op_") ? bearer : "");
    if (!raw) return null;
    return tenants.resolveApiKey(raw);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

      if (req.method === "GET" && url.pathname === "/health") {
        return send(res, 200, {
          status: "ok",
          service: "purser-hosted",
          version: "0.4",
          demo_mode: demoMode,
          authorizer_id: authorizer.authorizer_id,
          endpoints: {
            dashboard: "/",
            authorize: "/v1/authorize",
            openai_proxy: "/openai/v1/chat/completions",
            runpod_graphql: "/runpod/graphql",
            runpod_status: "/runpod/v1/runpod/status"
          },
          demo_api_key_prefix: demo?.api_key?.slice(0, 16) || null
        });
      }

      // Dashboard API
      if (url.pathname.startsWith("/api/")) {
        return handleDashboardApi(req, res, url);
      }

      // Core authorizer
      if (url.pathname.startsWith("/v1/") || url.pathname === "/health-authorizer") {
        if (url.pathname === "/health-authorizer") {
          return proxyTo(authorizerUrl, { ...req, url: "/health" }, res, "");
        }
        return proxyTo(authorizerUrl, req, res, "");
      }

      // OpenAI proxy mount
      if (url.pathname.startsWith("/openai/")) {
        return proxyTo(openaiUrl, req, res, "/openai");
      }

      // RunPod proxy mount
      if (url.pathname.startsWith("/runpod")) {
        if (!runpodUrl) return send(res, 503, { error: "runpod_proxy_unavailable" });
        // Map /runpod/graphql → /graphql, /runpod/v1/... → /v1/...
        const mapped = req.url.replace(/^\/runpod/, "") || "/";
        return proxyTo(runpodUrl, { ...req, url: mapped }, res, "");
      }

      if (serveStatic(req, res, url)) return;

      return send(res, 404, { error: "not_found" });
    } catch (err) {
      return send(res, 500, { error: "internal_error", message: err.message });
    }
  });

  async function handleDashboardApi(req, res, url) {
    // Public bootstrap (no secrets): sample/demo shape for the UI
    if (req.method === "GET" && url.pathname === "/api/bootstrap") {
      const ops = tenants.listOperators();
      return send(res, 200, {
        service: "purser-hosted",
        version: "0.4",
        demo_mode: demoMode,
        sample_data: demoMode,
        operators: ops.map((o) => ({
          operator_id: o.operator_id,
          name: o.name,
          api_key_prefix: o.api_key_prefix,
          active: o.active === 1 || o.active === true
        })),
        // Never re-expose full demo key after startup; UI uses operator token locally.
        hint: demo
          ? "Demo operator created on first boot. Check server logs for the one-time API key."
          : null,
        runpod: runpod.config,
        links: {
          runpod_status: "/runpod/v1/runpod/status",
          authorizer_alerts: "/v1/alerts",
          authorizer_receipts: "/v1/receipts"
        }
      }, { "Cache-Control": "no-store" });
    }

    if (req.method === "POST" && url.pathname === "/api/operators") {
      const op = requireOperator(req);
      if (!op?.root) return send(res, 403, { error: "unauthorized_caller" });
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const created = tenants.createOperator({
        name: body.name || "operator",
        policy: ensureRunpodAllowlisted(body.policy || defaultPolicy)
      });
      return send(res, 201, created);
    }

    if (req.method === "GET" && url.pathname === "/api/overview") {
      const op = requireOperator(req);
      // Allow unauthenticated sample overview in demo mode for private-app preview
      const sessionId = url.searchParams.get("session_id") || "";
      const pods = runpod.store.listActivePods(sessionId ? { sessionId } : {});
      const signals = runpod.store.listSignals({ sessionId: sessionId || undefined });
      let budget = null;
      let receipts = [];
      let alerts = [];
      let holds = [];
      if (sessionId) {
        const b = await fetch(`${authorizerUrl}/v1/sessions/${encodeURIComponent(sessionId)}/budget`);
        budget = await b.json();
        const r = await fetch(`${authorizerUrl}/v1/receipts?session_id=${encodeURIComponent(sessionId)}`);
        const rj = await r.json();
        receipts = rj.receipts || rj || [];
        const a = await fetch(`${authorizerUrl}/v1/alerts?session_id=${encodeURIComponent(sessionId)}`);
        const aj = await a.json();
        alerts = aj.alerts || aj || [];
      } else if (demoMode) {
        // Sample rows so the dashboard is useful before any traffic
        budget = {
          session_id: "sess_sample",
          asset: "USD",
          scale: 6,
          scopes: {
            session: {
              limit_minor: 20_000_000,
              committed_minor: 1_045_000,
              held_minor: 2_090_000,
              remaining_minor: 16_865_000
            }
          },
          budget_state: "normal",
          sample: true
        };
        holds = [{
          hold_id: "hold_sample",
          session_id: "sess_sample",
          agent_id: "benten",
          rail: "gpu",
          granted_minor: 2_090_000,
          status: "held",
          sample: true
        }];
        receipts = [{
          receipt_id: "rcpt_sample_000001",
          decision: "held",
          rail: "gpu",
          amount_minor: 2_090_000,
          session_id: "sess_sample",
          sample: true
        }];
      }

      // Live holds from sqlite authorizer when possible
      try {
        if (authorizer.storage?.db && sessionId) {
          const rows = authorizer.storage.db.prepare?.(
            "SELECT hold_id, session_id, agent_id, rail, granted_minor, checkpointed_minor, status, expires_at_ms FROM holds WHERE session_id = ? ORDER BY created_at_ms DESC LIMIT 50"
          )?.all?.(sessionId);
          if (rows) holds = rows;
        } else if (authorizer.storage?.db && !sessionId) {
          const rows = authorizer.storage.db.prepare?.(
            "SELECT hold_id, session_id, agent_id, rail, granted_minor, checkpointed_minor, status, expires_at_ms FROM holds ORDER BY created_at_ms DESC LIMIT 50"
          )?.all?.();
          if (rows?.length) holds = rows;
        }
      } catch {
        // postgres path may not expose sync prepare; overview still works
      }

      return send(res, 200, {
        operator: op ? { operator_id: op.operator_id, name: op.name } : null,
        budget,
        holds,
        pods,
        signals,
        receipts: Array.isArray(receipts) ? receipts.slice(0, 50) : [],
        alerts: Array.isArray(alerts) ? alerts.slice(0, 50) : [],
        sample_data: Boolean(budget?.sample)
      }, { "Cache-Control": "no-store" });
    }

    if (req.method === "POST" && /^\/api\/pods\/[^/]+\/kill$/.test(url.pathname)) {
      const op = requireOperator(req);
      if (!op) return send(res, 403, { error: "unauthorized_caller" });
      const podId = decodeURIComponent(url.pathname.split("/")[3]);
      const up = await fetch(`${runpodUrl}/v1/runpod/pods/${encodeURIComponent(podId)}/kill`, {
        method: "POST",
        headers: { "X-Operator-Token": operatorToken }
      });
      return send(res, up.status, await up.json());
    }

    if (req.method === "POST" && /^\/api\/pods\/[^/]+\/extend$/.test(url.pathname)) {
      const op = requireOperator(req);
      if (!op) return send(res, 403, { error: "unauthorized_caller" });
      const podId = decodeURIComponent(url.pathname.split("/")[3]);
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const up = await fetch(`${runpodUrl}/v1/runpod/pods/${encodeURIComponent(podId)}/extend`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Operator-Token": operatorToken },
        body: Buffer.concat(chunks).toString("utf8") || "{}"
      });
      return send(res, up.status, await up.json());
    }

    if (req.method === "POST" && /^\/api\/sessions\/[^/]+\/kill$/.test(url.pathname)) {
      const op = requireOperator(req);
      if (!op) return send(res, 403, { error: "unauthorized_caller" });
      const sessionId = decodeURIComponent(url.pathname.split("/")[3]);
      const up = await fetch(`${authorizerUrl}/v1/sessions/${encodeURIComponent(sessionId)}/kill`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Operator-Token": operatorToken },
        body: JSON.stringify({ reason: "dashboard_kill", void_active_holds: false })
      });
      return send(res, up.status, await up.json());
    }

    return send(res, 404, { error: "not_found" });
  }

  await new Promise((resolve) => server.listen(port, host, resolve));

  return {
    server,
    port,
    host,
    authorizer,
    authorizerUrl,
    openaiUrl,
    runpod,
    runpodUrl,
    tenants,
    demo,
    operatorToken,
    async close() {
      await new Promise((r) => server.close(r));
      if (runpodServer) await runpod.close();
      await new Promise((r) => openaiServer.close(r));
      await new Promise((r) => authServer.close(r));
      authorizer.close();
      tenants.close();
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const svc = await createHostedService();
  console.log(`Purser hosted listening on http://${svc.host}:${svc.port}`);
  console.log(`  Dashboard     http://${svc.host}:${svc.port}/`);
  console.log(`  Authorizer    http://${svc.host}:${svc.port}/v1/authorize`);
  console.log(`  OpenAI proxy  http://${svc.host}:${svc.port}/openai/v1/chat/completions`);
  console.log(`  RunPod proxy  http://${svc.host}:${svc.port}/runpod/graphql`);
  if (svc.demo?.api_key) {
    console.log(`  Demo API key (once): ${svc.demo.api_key}`);
    console.log(`  Operator token:      ${svc.operatorToken}`);
  }
}
