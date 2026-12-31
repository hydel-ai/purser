/**
 * Per-project authorizer + OpenAI + RunPod stack.
 * Isolation: each project has its own SQLite files, or its own Postgres schema when DATABASE_URL is set.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAuthorizer } from "../reference/authorizer.mjs";
import { createOpenAIProxy } from "../reference/openai-proxy.mjs";
import { createRunpodProxy } from "../reference/runpod-proxy.mjs";
import crypto from "node:crypto";
import { databaseUrlOrEmpty, isPostgres } from "./db.mjs";
import { getOrCreateOperatorToken, getProjectById } from "./projects.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const dataRoot = path.join(root, "hosted-data", "projects");

const cache = globalThis;
cache.__purserStacks ??= new Map();

function schemaForProject(projectId) {
  // Postgres identifiers: p_ + hex id without prefix
  const hex = String(projectId).replace(/^prj_/, "").replace(/[^a-z0-9]/gi, "").toLowerCase();
  return `p_${hex.slice(0, 48)}`;
}

export async function getStack(projectId, { policy } = {}) {
  if (cache.__purserStacks.has(projectId)) {
    const existing = cache.__purserStacks.get(projectId);
    if (policy) existing.policy = policy;
    return existing;
  }

  let resolvedPolicy = policy;
  if (!resolvedPolicy) {
    const project = await getProjectById(projectId);
    if (!project) throw new Error(`unknown_project:${projectId}`);
    resolvedPolicy = project.policy;
  }
  resolvedPolicy.recipients = resolvedPolicy.recipients || { mode: "allowlist", allow: [] };
  resolvedPolicy.recipients.allow = [
    ...new Set([...(resolvedPolicy.recipients.allow || []), "api.runpod.io"])
  ];

  let operatorToken;
  try {
    operatorToken = await getOrCreateOperatorToken(projectId);
  } catch {
    // Stack may be created in tests before the project row exists.
    operatorToken = `op_${crypto.randomBytes(24).toString("base64url")}`;
  }
  const dbUrl = databaseUrlOrEmpty();
  const projectDir = path.join(dataRoot, projectId);
  fs.mkdirSync(projectDir, { recursive: true });

  const authorizer = createAuthorizer({
    policy: resolvedPolicy,
    dbPath: path.join(projectDir, "ledger.sqlite"),
    databaseUrl: isPostgres() ? dbUrl : undefined,
    schema: isPostgres() ? schemaForProject(projectId) : undefined,
    authorizerId: `authz_${crypto.createHash("sha256").update(projectId).digest("hex").slice(0, 16)}`,
    operatorToken
  });
  await authorizer.init();
  const { server: authServer, address: authAddr } = await authorizer.startServer(0, "127.0.0.1");
  const authorizerUrl = `http://127.0.0.1:${authAddr.port}`;

  const openai = createOpenAIProxy({
    authorizerUrl,
    upstreamUrl: process.env.OPENAI_BASE_URL || "https://api.openai.com",
    upstreamApiKey: process.env.OPENAI_API_KEY || "",
    mockUpstream: !process.env.OPENAI_API_KEY
  });
  const { server: openaiServer, address: openaiAddr } = await openai.start(0, "127.0.0.1");

  const runpod = createRunpodProxy({
    authorizerUrl,
    upstreamUrl: process.env.PURSER_RUNPOD_UPSTREAM || "https://api.runpod.io/graphql",
    heldApiKey: process.env.PURSER_RUNPOD_API_KEY || "",
    storePath: path.join(projectDir, "runpod.sqlite"),
    warnRunwayMinutes: Number(process.env.PURSER_RUNPOD_WARN_MINUTES || 10),
    maxConcurrentPods: Number(process.env.PURSER_RUNPOD_MAX_CONCURRENT || 1),
    maxDurationSeconds: Number(process.env.PURSER_RUNPOD_MAX_DURATION_SECONDS || 3 * 3600),
    hardStopAction: process.env.PURSER_RUNPOD_HARD_STOP || "terminate",
    balanceCapUsd: process.env.PURSER_RUNPOD_BALANCE_CAP_USD
      ? Number(process.env.PURSER_RUNPOD_BALANCE_CAP_USD)
      : null,
    webhookUrl: process.env.PURSER_CHECKPOINT_WEBHOOK || "",
    operatorToken,
    autoMeter: true
  });
  const { server: runpodServer, address: runpodAddr } = await runpod.start(0, "127.0.0.1");

  const stack = {
    projectId,
    policy: resolvedPolicy,
    operatorToken,
    authorizer,
    authorizerUrl,
    openaiUrl: `http://127.0.0.1:${openaiAddr.port}`,
    runpod,
    runpodUrl: `http://127.0.0.1:${runpodAddr.port}`,
    async close() {
      await runpod.close();
      await new Promise((r) => openaiServer.close(r));
      await new Promise((r) => authServer.close(r));
      authorizer.close();
      cache.__purserStacks.delete(projectId);
    }
  };
  cache.__purserStacks.set(projectId, stack);
  return stack;
}

export async function proxyFetch(targetBase, req, stripPrefix = "") {
  const url = new URL(req.url, "http://localhost");
  let destPath = url.pathname + url.search;
  if (stripPrefix && destPath.startsWith(stripPrefix)) {
    destPath = destPath.slice(stripPrefix.length) || "/";
  }
  const headers = new Headers(req.headers);
  headers.delete("host");
  const body =
    req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.from(await req.arrayBuffer());
  return fetch(`${targetBase}${destPath}`, {
    method: req.method,
    headers,
    body,
    redirect: "manual"
  });
}

export function projectBaseUrls(origin) {
  let base = (origin || "").replace(/\/$/, "");
  // Prefer public AUTH_URL when the request Host is a bind address.
  const authUrl = (process.env.AUTH_URL || process.env.NEXTAUTH_URL || "").replace(/\/$/, "");
  if (authUrl) base = authUrl;
  else base = base.replace("://0.0.0.0", "://localhost").replace("://127.0.0.1", "://localhost");
  return {
    authorizer: `${base}/api/v1`,
    openai: `${base}/api/openai`,
    runpod: `${base}/api/runpod`
  };
}
