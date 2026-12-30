#!/usr/bin/env node
import http from "node:http";
import crypto from "node:crypto";

// Prices in micro-USD (10^-6 USD) per 1M tokens
const MODEL_PRICES_PER_M = {
  "gpt-4o-mini": { input: 150000, output: 600000 },
  "gpt-4o": { input: 2500000, output: 10000000 },
  "claude-sonnet": { input: 3000000, output: 15000000 },
  default: { input: 1000000, output: 3000000 }
};

function estimateMaxMicroUsd(body) {
  const prices = MODEL_PRICES_PER_M[body.model] || MODEL_PRICES_PER_M.default;
  const promptChars = JSON.stringify(body.messages || "").length;
  const estPromptTokens = Math.max(16, Math.ceil(promptChars / 3.5));
  const maxOutTokens = Number.isInteger(body.max_tokens) && body.max_tokens > 0 ? body.max_tokens : 1024;
  const inCost = Math.ceil((estPromptTokens * prices.input) / 1_000_000);
  const outCost = Math.ceil((maxOutTokens * prices.output) / 1_000_000);
  return Math.max(1, inCost + outCost);
}

function actualMicroUsd(model, usage) {
  const prices = MODEL_PRICES_PER_M[model] || MODEL_PRICES_PER_M.default;
  const promptTokens = Number(usage?.prompt_tokens || 0);
  const completionTokens = Number(usage?.completion_tokens || 0);
  return Math.ceil((promptTokens * prices.input + completionTokens * prices.output) / 1_000_000);
}

export function createOpenAIProxy({ authorizerUrl, upstreamUrl, mockUpstream = false }) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ status: "ok", authorizerUrl, mockUpstream }));
    }
    if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "only POST /v1/chat/completions is supported in this thin reference proxy" }));
    }

    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "invalid JSON" }));
    }

    // Header convention: X-Agent-Session (informative fallback: Bifrost x-bf-session-id)
    const sessionId = req.headers["x-agent-session"] || req.headers["x-bf-session-id"];
    const agentId = req.headers["x-agent-id"] || "openai_proxy_agent";
    const principalId = req.headers["x-agent-principal"] || "default_principal";
    const idemKey = req.headers["x-agent-intent"] || req.headers["idempotency-key"] || "llm_" + crypto.randomUUID();

    const estimatedMax = estimateMaxMicroUsd(body);
    const authRes = await fetch(`${authorizerUrl}/v1/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        idempotency_key: idemKey,
        session_id: sessionId,
        agent_id: agentId,
        principal_id: principalId,
        rail: "llm",
        payee: mockUpstream ? "api.openai.com" : new URL(upstreamUrl).hostname,
        estimated_max_minor: estimatedMax,
        asset: "USD",
        scale: 6,
        metadata: { model: body.model || "default" }
      })
    });

    const authJson = await authRes.json();
    if (!authRes.ok) {
      res.writeHead(authRes.status, {
        "Content-Type": "application/json",
        "X-Agent-Decision": "refused",
        ...(authJson.code ? { "X-Agent-Refusal-Code": authJson.code } : {}),
        ...(authJson.retry ? { "X-Agent-Retry": authJson.retry } : {}),
        ...(authJson.receipt_id ? { "X-Agent-Receipt": authJson.receipt_id } : {})
      });
      return res.end(JSON.stringify(authJson));
    }

    const holdId = authJson.hold_id;
    let upstreamStatus = 200;
    let upstreamBody;

    try {
      if (mockUpstream) {
        upstreamBody = {
          id: "chatcmpl_" + crypto.randomUUID().slice(0, 12),
          object: "chat.completion",
          model: body.model || "gpt-4o-mini",
          choices: [{ index: 0, message: { role: "assistant", content: "mock ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }
        };
      } else {
        const fwdHeaders = { "Content-Type": "application/json" };
        if (req.headers.authorization) fwdHeaders.Authorization = req.headers.authorization;
        const up = await fetch(`${upstreamUrl}/v1/chat/completions`, {
          method: "POST",
          headers: fwdHeaders,
          body: JSON.stringify(body)
        });
        upstreamStatus = up.status;
        upstreamBody = await up.json();
      }
    } catch (err) {
      await fetch(`${authorizerUrl}/v1/holds/${holdId}/release`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "upstream_network_error" })
      });
      res.writeHead(502, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "upstream_error", message: String(err) }));
    }

    if (upstreamStatus >= 400) {
      await fetch(`${authorizerUrl}/v1/holds/${holdId}/release`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: `upstream_http_${upstreamStatus}` })
      });
      res.writeHead(upstreamStatus, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(upstreamBody));
    }

    const actual = actualMicroUsd(body.model || "default", upstreamBody.usage);
    const commitRes = await fetch(`${authorizerUrl}/v1/holds/${holdId}/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        actual_minor: actual,
        settlement_ref: upstreamBody.id,
        delivery: "delivered"
      })
    });
    const commitJson = await commitRes.json();

    const outHeaders = {
      "Content-Type": "application/json",
      "X-Agent-Decision": "allowed",
      ...(commitJson.receipt_id ? { "X-Agent-Receipt": commitJson.receipt_id } : {})
    };
    const remHeader = commitRes.headers.get("x-agent-budget-remaining");
    const scopeHeader = commitRes.headers.get("x-agent-budget-scope");
    if (remHeader) outHeaders["X-Agent-Budget-Remaining"] = remHeader;
    if (scopeHeader) outHeaders["X-Agent-Budget-Scope"] = scopeHeader;

    res.writeHead(200, outHeaders);
    res.end(JSON.stringify(upstreamBody));
  });

  return {
    start(port = 8788, host = "127.0.0.1") {
      return new Promise((resolve) => server.listen(port, host, () => resolve({ server, address: server.address() })));
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const getArg = (flag, def) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1] : def;
  };
  const authorizerUrl = getArg("--authorizer", "http://127.0.0.1:8787");
  const upstreamUrl = getArg("--upstream", process.env.UPSTREAM_BASE_URL || "https://api.openai.com");
  const mockUpstream = args.includes("--mock-upstream");
  const port = Number(getArg("--port", "8788"));
  const proxy = createOpenAIProxy({ authorizerUrl, upstreamUrl, mockUpstream });
  const { address } = await proxy.start(port);
  console.log(`AMF OpenAI proxy listening on http://${address.address}:${address.port} -> authorizer=${authorizerUrl} (mock=${mockUpstream})`);
}
