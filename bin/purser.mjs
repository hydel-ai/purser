#!/usr/bin/env node
/**
 * Zero-config Purser: SQLite ledger + OpenAI/RunPod proxies + dashboard.
 *   npx @hydel-ai/purser
 *   npm run start:hosted
 *   node bin/purser.mjs --policy examples/policy-benten.json --port 8792
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHostedService } from "../hosted/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

function arg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const port = Number(arg("--port", process.env.PURSER_PORT || process.env.PORT || 8790));
const host = arg("--host", process.env.PURSER_HOST || "127.0.0.1");
const policyPath = path.resolve(
  arg("--policy", process.env.PURSER_POLICY || path.join(root, "examples/policy-default.json"))
);
const openBrowser = !process.argv.includes("--no-open");

const svc = await createHostedService({
  port,
  host,
  policyPath
});

const base = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${svc.port}`;
const session = "sess_demo";

console.log("");
console.log("  Purser is running");
console.log(`  Dashboard  ${base}/`);
console.log(`  OpenAI     ${base}/openai/v1`);
console.log(`  RunPod     ${base}/runpod/graphql`);
console.log(`  Policy     ${policyPath}`);
console.log(`  Budget     see policy defaults.per_session_minor`);
console.log("  Operator   token minted (set PURSER_OPERATOR_TOKEN to pin; not printed)");
console.log("");
console.log("  Next — point your agent at the proxy and add a session header:");
console.log("");
console.log(`    X-Agent-Session: ${session}`);
console.log("");
console.log("  Copy-paste (mocked OpenAI until OPENAI_API_KEY is set):");
console.log("");
console.log(`    curl -s ${base}/openai/v1/chat/completions \\`);
console.log(`      -H 'Content-Type: application/json' \\`);
console.log(`      -H 'X-Agent-Session: ${session}' \\`);
console.log(`      -H 'X-Agent-Id: coding_agent' \\`);
console.log(`      -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'`);
console.log("");
console.log("  Then open the dashboard and refresh with that session id.");
console.log("");

if (openBrowser && !process.env.CI && process.env.PURSER_NO_OPEN !== "1") {
  const url = `${base}/`;
  try {
    const { spawn } = await import("node:child_process");
    const plat = process.platform;
    if (plat === "darwin") spawn("open", [url], { stdio: "ignore", detached: true }).unref();
    else if (plat === "win32") spawn("cmd", ["/c", "start", url], { stdio: "ignore", detached: true }).unref();
    else spawn("xdg-open", [url], { stdio: "ignore", detached: true }).unref();
  } catch {
    /* ignore */
  }
}

function shutdown() {
  svc.close().then(() => process.exit(0)).catch(() => process.exit(1));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
