#!/usr/bin/env node
import http from "node:http";
import crypto from "node:crypto";

// Prices in micro-USD (10^-6 USD) per 1M tokens.
// Spend is ALWAYS measured in money minor units; tokens are only an upstream billing detail.
export const MODEL_PRICES_PER_M = {
  "gpt-4o-mini": { input: 150000, output: 600000 },
  "gpt-4o": { input: 2500000, output: 10000000 },
  "claude-sonnet": { input: 3000000, output: 15000000 },
  default: { input: 1000000, output: 3000000 }
};

export function lookupPrices(model) {
  if (!model) return MODEL_PRICES_PER_M.default;
  if (MODEL_PRICES_PER_M[model]) return MODEL_PRICES_PER_M[model];
  const bare = model.includes("/") ? model.split("/").slice(1).join("/") : model;
  return MODEL_PRICES_PER_M[bare] || MODEL_PRICES_PER_M.default;
}

export function estimatePromptTokens(body) {
  const promptChars = JSON.stringify(body.messages || []).length;
  return Math.max(1, Math.ceil(promptChars / 4));
}

export function estimateMicroUsd(body) {
  const prices = lookupPrices(body.model);
  const estPromptTokens = estimatePromptTokens(body);
  const maxOut = Number.isInteger(body.max_tokens)
    ? body.max_tokens
    : Number.isInteger(body.max_completion_tokens)
      ? body.max_completion_tokens
      : 1024;
  return Math.max(
    1,
    Math.ceil((estPromptTokens * prices.input + maxOut * prices.output) / 1_000_000)
  );
}

/**
 * Derive an upstream max_tokens ceiling strictly from the granted dollar amount
 * and model prices, so a single LLM call cannot meaningfully exceed its grant.
 */
export function deriveMaxTokens({ model, promptTokens, grantedMinor, requestedMaxTokens }) {
  const prices = lookupPrices(model);
  const inputCost = Math.ceil((promptTokens * prices.input) / 1_000_000);
  const remainingForOutput = grantedMinor - inputCost;
  if (remainingForOutput <= 0) {
    return { ok: false, derivedMaxTokens: 0, inputCost };
  }
  const derivedMaxTokens = Math.floor((remainingForOutput * 1_000_000) / prices.output);
  if (derivedMaxTokens < 1) {
    return { ok: false, derivedMaxTokens: 0, inputCost };
  }
  const effectiveMaxTokens = Number.isInteger(requestedMaxTokens) && requestedMaxTokens > 0
    ? Math.min(requestedMaxTokens, derivedMaxTokens)
    : derivedMaxTokens;
  return { ok: true, derivedMaxTokens, effectiveMaxTokens, inputCost };
}

export function actualMicroUsd(model, usage, fallbackOutputChars = 0, fallbackPromptChars = 0) {
  if (usage && typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0) {
    return Math.max(1, Math.ceil(usage.cost * 1_000_000));
  }
  const prices = lookupPrices(model);
  const pt = usage?.prompt_tokens ?? Math.ceil(fallbackPromptChars / 4);
  const ct = usage?.completion_tokens ?? Math.ceil(fallbackOutputChars / 4);
  return Math.max(1, Math.ceil((pt * prices.input + ct * prices.output) / 1_000_000));
}

export function createOpenAIProxy({
  authorizerUrl = "http://127.0.0.1:8787",
  upstreamUrl = "https://api.openai.com",
  upstreamApiKey = "",
  mockUpstream = false
}) {
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ status: "ok", authorizer: authorizerUrl, mockUpstream, version: "0.2" }));
    }
    if (req.method !== "POST" || !req.url.startsWith("/v1/chat/completions")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "not_found" }));
    }

    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "invalid_json" }));
    }

    const sessionId = req.headers["x-agent-session"] || req.headers["x-bf-session-id"] || req.headers["x-bf-vk"] || "";
    const parentSessionId = req.headers["x-agent-parent-session"] || undefined;
    const agentId = req.headers["x-agent-id"] || "openai-proxy-client";
    const principalId = req.headers["x-agent-principal"] || "default-principal";
    const purpose = req.headers["x-agent-purpose"] || "work";
    // Always mint a fresh authorize key so client Idempotency-Key replay cannot
    // re-run a paid upstream call against a prior hold.
    const idemKey = "px_" + crypto.randomBytes(10).toString("hex");
    const promptChars = JSON.stringify(body.messages || []).length;
    const promptTokens = estimatePromptTokens(body);

    const estimatedMax = req.headers["x-agent-estimated-max-minor"]
      ? Number(req.headers["x-agent-estimated-max-minor"])
      : estimateMicroUsd(body);

    // 1. Authorize with Purser (fail closed on outage)
    let authRes;
    try {
      authRes = await fetch(`${authorizerUrl}/v1/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey },
        body: JSON.stringify({
          idempotency_key: idemKey,
          session_id: sessionId || undefined,
          parent_session_id: parentSessionId,
          agent_id: agentId,
          principal_id: principalId,
          rail: "llm",
          payee: new URL(upstreamUrl).hostname,
          estimated_max_minor: estimatedMax,
          asset: "USD",
          scale: 6,
          purpose,
          metadata: { model: body.model || "default", stream: Boolean(body.stream) }
        })
      });
    } catch {
      res.writeHead(503, {
        "Content-Type": "application/json",
        "X-Agent-Decision": "refused",
        "X-Agent-Budget-Scope": "system"
      });
      return res.end(JSON.stringify({
        error: "service_unavailable",
        code: "ledger_unavailable",
        retry: "do_not_retry",
        scope: "system",
        asset: "USD",
        scale: 6,
        message: "Authorizer unreachable; failing closed."
      }));
    }

    const authJson = await authRes.json();
    if (!authRes.ok) {
      const forwardHeaders = {
        "Content-Type": "application/json",
        "X-Agent-Decision": "refused",
        ...(authJson.receipt_id ? { "X-Agent-Receipt": authJson.receipt_id } : {})
      };
      for (const h of ["x-agent-budget-remaining", "x-agent-budget-scope", "x-agent-budget-state", "x-agent-budget-low", "x-agent-runway-seconds"]) {
        if (authRes.headers.get(h)) forwardHeaders[h] = authRes.headers.get(h);
      }
      res.writeHead(authRes.status, forwardHeaders);
      return res.end(JSON.stringify(authJson));
    }

    if (authRes.headers.get("x-idempotent-replay") === "true") {
      res.writeHead(409, { "Content-Type": "application/json", "X-Agent-Decision": "refused" });
      return res.end(JSON.stringify({
        error: "conflict",
        code: "idempotent_replay",
        message: "Authorize replay cannot re-execute upstream spend."
      }));
    }

    const holdId = authJson.hold_id;
    const holdToken = authJson.hold_token;
    const grantedMinor = authJson.granted_minor;

    // 2. Normative v0.2: derive max_tokens strictly from granted dollar amount & model price
    const requestedMax = Number.isInteger(body.max_tokens)
      ? body.max_tokens
      : Number.isInteger(body.max_completion_tokens)
        ? body.max_completion_tokens
        : undefined;
    const derived = deriveMaxTokens({
      model: body.model || "default",
      promptTokens,
      grantedMinor,
      requestedMaxTokens: requestedMax
    });

    if (!derived.ok) {
      try {
        await fetch(`${authorizerUrl}/v1/holds/${holdId}/release`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "grant_too_small", hold_token: holdToken })
        });
      } catch {}
      res.writeHead(403, { "Content-Type": "application/json", "X-Agent-Decision": "refused" });
      return res.end(JSON.stringify({
        error: "budget_refused",
        code: "grant_too_small",
        retry: "do_not_retry",
        scope: "payment",
        session_id: sessionId || undefined,
        limit_minor: grantedMinor,
        asset: "USD",
        scale: 6,
        message: `Granted ${grantedMinor} micro-USD cannot cover estimated input cost (${derived.inputCost}) plus 1 output token.`
      }));
    }

    const upstreamPayload = { ...body };
    if ("max_completion_tokens" in upstreamPayload) {
      upstreamPayload.max_completion_tokens = derived.effectiveMaxTokens;
    } else {
      upstreamPayload.max_tokens = derived.effectiveMaxTokens;
    }

    const releaseOnError = async (reason) => {
      try {
        await fetch(`${authorizerUrl}/v1/holds/${holdId}/release`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason, hold_token: holdToken })
        });
      } catch {}
    };

    const commitActual = async (actual, settlementRef, delivery = "delivered") => {
      const cRes = await fetch(`${authorizerUrl}/v1/holds/${holdId}/commit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actual_minor: actual,
          settlement_ref: settlementRef,
          delivery,
          hold_token: holdToken
        })
      });
      const cJson = await cRes.json();
      return { cRes, cJson };
    };

    const copyBudgetHeaders = (srcHeaders, target) => {
      for (const [k, outName] of [
        ["x-agent-budget-remaining", "X-Agent-Budget-Remaining"],
        ["x-agent-budget-scope", "X-Agent-Budget-Scope"],
        ["x-agent-budget-state", "X-Agent-Budget-State"],
        ["x-agent-budget-low", "X-Agent-Budget-Low"],
        ["x-agent-runway-seconds", "X-Agent-Runway-Seconds"]
      ]) {
        const v = srcHeaders.get(k);
        if (v) target[outName] = v;
      }
    };

    // 3a. Streaming SSE path (normative v0.2: request usage + conservative disconnect commit)
    if (body.stream === true && !mockUpstream) {
      const authHeader = req.headers["authorization"] || (upstreamApiKey ? `Bearer ${upstreamApiKey}` : "");
      upstreamPayload.stream_options = { ...(upstreamPayload.stream_options || {}), include_usage: true };

      let up;
      try {
        up = await fetch(`${upstreamUrl.replace(/\/$/, "")}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(authHeader ? { Authorization: authHeader } : {})
          },
          body: JSON.stringify(upstreamPayload)
        });
      } catch {
        await releaseOnError("upstream_network_error");
        res.writeHead(502, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "upstream_network_error" }));
      }

      if (!up.ok || !up.body) {
        const errText = await up.text();
        await releaseOnError(`upstream_http_${up.status}`);
        res.writeHead(up.status, { "Content-Type": "application/json" });
        return res.end(errText);
      }

      const sseHeaders = {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "X-Agent-Decision": "allowed",
        "X-Agent-Hold-Id": holdId,
        "X-Agent-Derived-Max-Tokens": String(derived.effectiveMaxTokens),
        ...(authJson.receipt_id ? { "X-Agent-Receipt": authJson.receipt_id } : {})
      };
      copyBudgetHeaders(authRes.headers, sseHeaders);
      res.writeHead(200, sseHeaders);

      let lastUsage = null;
      let settlementId = `stream_${holdId}`;
      let outputChars = 0;
      let clientClosed = false;
      req.on("close", () => { clientClosed = true; });

      const decoder = new TextDecoder();
      let buf = "";
      try {
        for await (const chunk of up.body) {
          const text = decoder.decode(chunk, { stream: true });
          if (!clientClosed) res.write(text);
          buf += text;
          const lines = buf.split("\n");
          buf = lines.pop() || "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) continue;
            const payload = trimmed.slice(5).trim();
            if (!payload || payload === "[DONE]") continue;
            try {
              const evt = JSON.parse(payload);
              if (evt.id) settlementId = evt.id;
              if (evt.usage) lastUsage = evt.usage;
              const delta = evt.choices?.[0]?.delta?.content;
              if (typeof delta === "string") outputChars += delta.length;
            } catch {}
          }
        }
      } catch {
        // Upstream or client disconnect mid-stream; still commit conservatively below
      }

      if (!clientClosed) res.end();
      const gotFinalUsage = Boolean(lastUsage);
      const actual = actualMicroUsd(body.model || "default", lastUsage, outputChars, promptChars);
      try {
        await commitActual(actual, settlementId, gotFinalUsage ? "delivered" : "unknown");
      } catch {}
      return;
    }

    // 3b. Non-streaming path
    let upstreamBody;
    if (mockUpstream) {
      const mockCompletionTokens = Math.min(200, derived.effectiveMaxTokens);
      upstreamBody = {
        id: "chatcmpl_mock_" + crypto.randomBytes(6).toString("hex"),
        object: "chat.completion",
        model: body.model || "gpt-4o-mini",
        purser_derived_max_tokens: derived.effectiveMaxTokens,
        choices: [{ index: 0, message: { role: "assistant", content: "mock ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: promptTokens, completion_tokens: mockCompletionTokens, total_tokens: promptTokens + mockCompletionTokens }
      };
    } else {
      const authHeader = req.headers["authorization"] || (upstreamApiKey ? `Bearer ${upstreamApiKey}` : "");
      let up;
      try {
        up = await fetch(`${upstreamUrl.replace(/\/$/, "")}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(authHeader ? { Authorization: authHeader } : {})
          },
          body: JSON.stringify(upstreamPayload)
        });
      } catch {
        await releaseOnError("upstream_network_error");
        res.writeHead(502, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "upstream_network_error" }));
      }
      if (!up.ok) {
        const errText = await up.text();
        await releaseOnError(`upstream_http_${up.status}`);
        res.writeHead(up.status, { "Content-Type": "application/json" });
        return res.end(errText);
      }
      upstreamBody = await up.json();
    }

    const actual = actualMicroUsd(body.model || "default", upstreamBody.usage, 0, promptChars);
    const { cRes, cJson } = await commitActual(actual, upstreamBody.id, "delivered");

    const outHeaders = {
      "Content-Type": "application/json",
      "X-Agent-Decision": "allowed",
      "X-Agent-Derived-Max-Tokens": String(derived.effectiveMaxTokens),
      ...(cJson.receipt_id ? { "X-Agent-Receipt": cJson.receipt_id } : {})
    };
    copyBudgetHeaders(cRes.headers, outHeaders);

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
  console.log(`Purser v0.2 OpenAI proxy listening on http://${address.address}:${address.port} -> authorizer=${authorizerUrl} (mock=${mockUpstream})`);
}
