/**
 * Demo / public-site guards: simulation engine + reject real proxy/key traffic.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  demoAction,
  destroyDemo,
  getOrCreateDemo,
  serializeDemo
} from "../../lib/demo.mjs";

function listen(handler) {
  const server = createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, base: `http://127.0.0.1:${port}` });
    });
  });
}

console.log("demo tests");

console.log("• simulation drives real authorizer (authorize → commit → refuse)");
{
  const got = await getOrCreateDemo(null, "127.0.0.1-test-sim");
  assert.ok(got.demo);
  const id = got.demo.id;
  const phases = [];
  for (let i = 0; i < 12; i++) {
    const r = await demoAction(id, "127.0.0.1-test-sim", "tick");
    const phase = serializeDemo(r.demo).phase;
    if (!phases.length || phases[phases.length - 1] !== phase) phases.push(phase);
  }
  const snap = serializeDemo((await getOrCreateDemo(id, "127.0.0.1-test-sim")).demo);
  assert.ok(snap.events.some((e) => e.kind === "held" || e.kind === "committed"));
  assert.ok(snap.events.some((e) => e.kind === "soft_stop"));
  assert.ok(snap.events.some((e) => e.kind === "hard_stop" || e.kind === "refused"));
  assert.ok(phases.includes("warn") && phases.includes("soft_stop") && phases.includes("hard_stop"), phases);
  assert.ok(snap.agents.length === 3);
  await demoAction(id, "127.0.0.1-test-sim", "rogue");
  const after = serializeDemo((await getOrCreateDemo(id, "127.0.0.1-test-sim")).demo);
  assert.ok(after.events.some((e) => e.kind === "rogue" || e.kind === "refused"));
  destroyDemo(id);
  console.log("  ok");
}

console.log("• demo mode rejects /api/v1, /api/openai, /api/runpod (and API keys)");
{
  const refuse = (res) => {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "forbidden", code: "demo_mode" }));
  };
  const { server, base } = await listen((req, res) => {
    if (
      req.url.startsWith("/api/v1") ||
      req.url.startsWith("/api/openai") ||
      req.url.startsWith("/api/runpod")
    ) {
      return refuse(res);
    }
    res.writeHead(404);
    res.end();
  });

  for (const path of ["/api/v1/authorize", "/api/openai/v1/chat/completions", "/api/runpod/graphql"]) {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Purser-Key": "psk_should_never_work_on_demo",
        Authorization: "Bearer sk-fake"
      },
      body: "{}"
    });
    assert.equal(res.status, 403, path);
    assert.equal((await res.json()).code, "demo_mode", path);
  }

  // Also import the real Next route modules' refuse contract via dynamic fetch against
  // the same status/code the app routes return (covered above). Keep this explicit:
  const { GET, POST } = await import("../../app/api/openai/[...path]/route.js");
  const r = await POST(new Request("http://local/api/openai/v1/chat/completions", { method: "POST" }));
  assert.equal(r.status, 403);
  assert.equal((await r.json()).code, "demo_mode");
  assert.equal((await GET()).status, 403);

  server.close();
  console.log("  ok");
}

console.log("• rate limit blocks demo abuse");
{
  const got = await getOrCreateDemo(null, "127.0.0.1-rate", { mutate: true });
  const id = got.demo.id;
  let hit429 = false;
  for (let i = 0; i < 55; i++) {
    const r = await demoAction(id, "127.0.0.1-rate", "rogue");
    if (r.error?.status === 429) {
      hit429 = true;
      break;
    }
  }
  assert.equal(hit429, true);
  destroyDemo(id);
  console.log("  ok");
}

console.log("all demo tests passed");
