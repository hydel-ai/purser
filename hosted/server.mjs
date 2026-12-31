#!/usr/bin/env node
/**
 * One-process Purser: authorizer + OpenAI proxy + RunPod proxy + dashboard.
 *   node hosted/server.mjs
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { envVar, resolveOperatorToken } from "../reference/env.mjs";
import { createAuthorizer } from "../reference/authorizer.mjs";
import { createOpenAIProxy } from "../reference/openai-proxy.mjs";
import { createRunpodProxy } from "../reference/runpod-proxy.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const staticDir = path.join(__dirname, "dashboard-static");

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    "Content-Type": typeof body === "string" ? "text/html; charset=utf-8" : "application/json",
    ...headers
  });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

function contentType(filePath) {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".js")) return "text/javascript; charset=utf-8";
  return "application/octet-stream";
}

async function proxyTo(targetBase, req, res, stripPrefix = "", mappedUrl = null) {
  const url = new URL(mappedUrl ?? req.url, "http://localhost");
  let destPath = url.pathname + url.search;
  if (stripPrefix && destPath.startsWith(stripPrefix)) destPath = destPath.slice(stripPrefix.length) || "/";
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const headers = { ...req.headers };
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
    if (!["transfer-encoding", "content-encoding", "content-length"].includes(k)) outHeaders[k] = v;
  });
  res.writeHead(up.status, outHeaders);
  res.end(buf);
}

export async function createHostedService(options = {}) {
  const port = Number(options.port ?? envVar("PORT") ?? process.env.PORT ?? 8790);
  const host = options.host || "127.0.0.1";
  const policyPath = options.policyPath || path.join(root, "examples/policy-default.json");
  const policy = options.policy || JSON.parse(fs.readFileSync(policyPath, "utf8"));
  policy.recipients = policy.recipients || { mode: "allowlist", allow: [] };
  policy.recipients.allow = [...new Set([...(policy.recipients.allow || []), "api.runpod.io"])];

  const operatorToken = resolveOperatorToken(options.operatorToken);
  const databaseUrl = options.databaseUrl || envVar("DATABASE_URL") || "";
  const dataDir = options.dataDir || path.join(root, "hosted-data");
  fs.mkdirSync(dataDir, { recursive: true });

  const authorizer = createAuthorizer({
    policy,
    dbPath: databaseUrl ? ":memory:" : path.join(dataDir, "purser.sqlite"),
    databaseUrl: databaseUrl || undefined,
    authorizerId: options.authorizerId || "hosted_purser",
    operatorToken
  });
  await authorizer.init();
  const { server: authServer, address: authAddr } = await authorizer.startServer(0, "127.0.0.1");
  const authorizerUrl = `http://127.0.0.1:${authAddr.port}`;

  const openai = createOpenAIProxy({
    authorizerUrl,
    upstreamUrl: options.openaiUpstream || process.env.OPENAI_BASE_URL || "https://api.openai.com",
    upstreamApiKey: process.env.OPENAI_API_KEY || "",
    mockUpstream: options.mockOpenai ?? !process.env.OPENAI_API_KEY
  });
  const { server: openaiServer, address: openaiAddr } = await openai.start(0, "127.0.0.1");
  const openaiUrl = `http://127.0.0.1:${openaiAddr.port}`;

  const maxHourly = process.env.PURSER_RUNPOD_MAX_HOURLY_USD
    ? Number(process.env.PURSER_RUNPOD_MAX_HOURLY_USD) : null;
  const runpod = createRunpodProxy({
    authorizerUrl,
    upstreamUrl: options.runpodUpstream || process.env.PURSER_RUNPOD_UPSTREAM || "https://api.runpod.io/graphql",
    heldApiKey: process.env.PURSER_RUNPOD_API_KEY || "",
    storePath: path.join(dataDir, "runpod-pods.sqlite"),
    warnRunwayMinutes: Number(process.env.PURSER_RUNPOD_WARN_MINUTES || 10),
    maxConcurrentPods: Number(process.env.PURSER_RUNPOD_MAX_CONCURRENT || 1),
    maxDurationSeconds: Number(process.env.PURSER_RUNPOD_MAX_DURATION_SECONDS || 3 * 3600),
    maxHourlyRateUsd: maxHourly,
    hardStopAction: process.env.PURSER_RUNPOD_HARD_STOP || "terminate",
    balanceCapUsd: process.env.PURSER_RUNPOD_BALANCE_CAP_USD
      ? Number(process.env.PURSER_RUNPOD_BALANCE_CAP_USD) : null,
    webhookUrl: process.env.PURSER_CHECKPOINT_WEBHOOK || "",
    operatorToken,
    autoMeter: options.autoMeter !== false,
    ...(options.runpodProxyOpts || {})
  });
  const { server: runpodServer, address: runpodAddr } = await runpod.start(0, "127.0.0.1");
  const runpodUrl = `http://127.0.0.1:${runpodAddr.port}`;
  // After restart, surface enforcement_degraded for tracked pods lacking an in-memory key.
  await runpod.recover(process.env.PURSER_RUNPOD_API_KEY || "").catch(() => {});

  function isOperator(req) {
    return (req.headers["x-operator-token"] || "") === operatorToken;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

      if (req.method === "GET" && url.pathname === "/health") {
        return send(res, 200, {
          status: "ok",
          service: "purser-hosted",
          version: "0.5.0",
          endpoints: {
            dashboard: "/",
            authorize: "/v1/authorize",
            openai: "/openai/v1/chat/completions",
            runpod: "/runpod/graphql",
            runpod_status: "/runpod/v1/runpod/status"
          }
        });
      }

      if (req.method === "GET" && url.pathname === "/api/bootstrap") {
        return send(res, 200, {
          service: "purser-hosted",
          version: "0.5.0",
          demo_mode: !databaseUrl,
          runpod: runpod.config
        }, { "Cache-Control": "no-store" });
      }

      if (req.method === "GET" && url.pathname === "/api/overview") {
        const sessionId = url.searchParams.get("session_id") || "";
        const pods = runpod.store.listActivePods(sessionId ? { sessionId } : {});
        const signals = runpod.store.listSignals({ sessionId: sessionId || undefined });
        let budget = null;
        let receipts = [];
        let holds = [];

        if (sessionId) {
          budget = await (await fetch(`${authorizerUrl}/v1/sessions/${encodeURIComponent(sessionId)}/budget`)).json();
          const rj = await (await fetch(`${authorizerUrl}/v1/receipts?session_id=${encodeURIComponent(sessionId)}`)).json();
          receipts = rj.receipts || [];
        } else {
          // Sample rows so the empty dashboard still explains itself.
          budget = {
            session_id: "sess_sample", asset: "USD", scale: 6, budget_state: "normal", sample: true,
            scopes: {
              session: {
                limit_minor: 20_000_000, committed_minor: 1_045_000,
                held_minor: 2_090_000, remaining_minor: 16_865_000
              }
            }
          };
          holds = [{ hold_id: "hold_sample", session_id: "sess_sample", agent_id: "coding_agent", rail: "gpu", granted_minor: 2_090_000, status: "held", sample: true }];
          receipts = [{ receipt_id: "rcpt_sample_000001", decision: "held", rail: "gpu", amount_minor: 2_090_000, sample: true }];
        }

        try {
          const stmt = sessionId
            ? authorizer.storage.db?.prepare?.("SELECT hold_id, session_id, agent_id, rail, granted_minor, checkpointed_minor, status FROM holds WHERE session_id = ? ORDER BY created_at_ms DESC LIMIT 50")
            : authorizer.storage.db?.prepare?.("SELECT hold_id, session_id, agent_id, rail, granted_minor, checkpointed_minor, status FROM holds ORDER BY created_at_ms DESC LIMIT 50");
          const rows = sessionId ? stmt?.all?.(sessionId) : stmt?.all?.();
          if (rows?.length) holds = rows;
        } catch { /* postgres may not expose sync prepare */ }

        const enforcement = typeof runpod.enforcementStatus === "function"
          ? runpod.enforcementStatus()
          : { enforcement_degraded: false };
        return send(res, 200, {
          budget, holds, pods, signals, receipts: receipts.slice(0, 50),
          sample_data: Boolean(budget?.sample),
          enforcement
        }, { "Cache-Control": "no-store" });
      }

      if (req.method === "POST" && /^\/api\/pods\/[^/]+\/(kill|extend)$/.test(url.pathname)) {
        if (!isOperator(req)) return send(res, 403, { error: "unauthorized_caller" });
        const podId = decodeURIComponent(url.pathname.split("/")[3]);
        const action = url.pathname.split("/")[4];
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const up = await fetch(`${runpodUrl}/v1/runpod/pods/${encodeURIComponent(podId)}/${action}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Operator-Token": operatorToken },
          body: Buffer.concat(chunks).toString("utf8") || "{}"
        });
        return send(res, up.status, await up.json());
      }

      if (url.pathname.startsWith("/v1/")) return proxyTo(authorizerUrl, req, res);
      if (url.pathname.startsWith("/openai/")) return proxyTo(openaiUrl, req, res, "/openai");
      if (url.pathname.startsWith("/runpod")) {
        const mapped = req.url.replace(/^\/runpod/, "") || "/";
        return proxyTo(runpodUrl, req, res, "", mapped);
      }

      let rel = url.pathname === "/" ? "/index.html" : path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, "");
      const filePath = path.join(staticDir, rel);
      if (filePath.startsWith(staticDir) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        res.writeHead(200, { "Content-Type": contentType(filePath), "Cache-Control": "no-store" });
        fs.createReadStream(filePath).pipe(res);
        return;
      }
      return send(res, 404, { error: "not_found" });
    } catch (err) {
      return send(res, 500, { error: "internal_error", message: err.message });
    }
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  const boundPort = server.address().port;

  return {
    server, port: boundPort, host, authorizer, authorizerUrl, openaiUrl, runpod, runpodUrl, operatorToken,
    async close() {
      await new Promise((r) => server.close(r));
      await runpod.close();
      await new Promise((r) => openaiServer.close(r));
      await new Promise((r) => authServer.close(r));
      authorizer.close();
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // Prefer the CLI banner (`bin/purser.mjs` / `npx @hydel-ai/purser`).
  const { spawn } = await import("node:child_process");
  const bin = path.join(root, "bin/purser.mjs");
  const child = spawn(process.execPath, [bin, ...process.argv.slice(2)], { stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 0));
}
