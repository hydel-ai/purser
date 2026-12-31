#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import EmbeddedPostgres from "embedded-postgres";
import { canonicalJson, sha256Hex } from "../reference/authorizer.mjs";

const root = path.resolve(import.meta.dirname, "..");
const dbDir = "/tmp/purser-pg-test-" + crypto.randomBytes(4).toString("hex");
const port = 5441;
const dbUrl = `postgres://purser:purser@127.0.0.1:${port}/purser_test`;

const epg = new EmbeddedPostgres({ databaseDir: dbDir, user: "purser", password: "purser", port, persistent: false });
await epg.initialise();
await epg.start();
await epg.createDatabase("purser_test");

const testOperatorToken = `op_test_${crypto.randomBytes(16).toString("hex")}`;

function spawnAuth(authPort, authId) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      path.join(root, "reference/authorizer.mjs"),
      "--policy", path.join(root, "examples/policy.json"),
      "--port", String(authPort),
      "--id", authId,
      "--operator-token", testOperatorToken
    ], {
      env: { ...process.env, PURSER_DATABASE_URL: dbUrl, PURSER_OPERATOR_TOKEN: testOperatorToken },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let errBuf = "";
    child.stderr.on("data", (d) => (errBuf += d.toString()));
    child.stdout.on("data", (d) => {
      if (d.toString().includes("listening on")) resolve(child);
    });
    child.on("exit", (code) => reject(new Error(`authorizer ${authId} exited early (${code}): ${errBuf}`)));
  });
}

function runCmd(cmd, args, env) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env, stdio: "inherit" });
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`Command exited ${code}`))));
  });
}

let p1, p2;
try {
  // Part A: Run full 22-test conformance suite against Postgres-backed authorizer
  console.log("\n=== PART A: Full 22-test Conformance Suite against PostgreSQL ===");
  p1 = await spawnAuth(18787, "authz_pg_conformance");
  await runCmd(
    process.execPath,
    [path.join(root, "conformance/run.mjs"), "http://127.0.0.1:18787"],
    { ...process.env, PURSER_OPERATOR_TOKEN: testOperatorToken }
  );
  p1.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 200));

  // Part B: 2-Instance Postgres Concurrency Test (50 parallel requests across 2 processes)
  console.log("\n=== PART B: 2-Instance Postgres Concurrency Test (50 parallel requests) ===");
  p1 = await spawnAuth(18791, "authz_pg_node_1");
  p2 = await spawnAuth(18792, "authz_pg_node_2");

  const sid = "sess_pg_2inst_" + crypto.randomBytes(4).toString("hex");
  const reqs = Array.from({ length: 50 }, (_, i) => {
    const target = i % 2 === 0 ? "http://127.0.0.1:18791" : "http://127.0.0.1:18792";
    return fetch(`${target}/v1/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        idempotency_key: `pg50_${sid}_${i}`,
        session_id: sid,
        agent_id: "pg_agent_" + sid,
        principal_id: "pg_princ_" + sid,
        rail: "llm",
        payee: "api.openai.com",
        estimated_max_minor: 1_000_000,
        asset: "USD"
      })
    }).then(async (r) => ({ status: r.status, body: await r.json(), node: i % 2 === 0 ? 1 : 2 }));
  });

  const results = await Promise.all(reqs);
  const granted = results.filter((r) => r.status === 201);
  const refused = results.filter((r) => r.status === 403);
  console.log(`50 parallel requests across 2 Postgres instances -> granted=${granted.length}, refused=${refused.length}`);
  // Policy: per_session_minor=5M, shutdown_reserve_minor=250k -> normal_available=4.75M -> at most 4 x 1M granted!
  assert.equal(granted.length, 4, `Expected exactly 4 granted (0 overspend), got ${granted.length}`);
  assert.equal(refused.length, 46, `Expected 46 refused, got ${refused.length}`);

  // Verify distinct, unbroken per-authorizer_id receipt chains on both nodes
  for (const [nodePort, aid] of [[18791, "authz_pg_node_1"], [18792, "authz_pg_node_2"]]) {
    const rRes = await fetch(`http://127.0.0.1:${nodePort}/v1/receipts`, {
      headers: { Authorization: `Bearer ${testOperatorToken}` }
    });
    const { receipts } = await rRes.json();
    assert.ok(receipts.length >= 20, `Expected >=20 receipts on ${aid}, got ${receipts.length}`);
    let prev = "0".repeat(64);
    for (let i = 0; i < receipts.length; i++) {
      const rc = receipts[i];
      assert.equal(rc.authorizer_id, aid);
      assert.equal(rc.seq, i + 1);
      assert.equal(rc.prev_hash, prev);
      const { hash, ...rest } = rc;
      assert.equal(hash, sha256Hex(canonicalJson(rest)));
      prev = hash;
    }
    console.log(`PASS receipt chain intact on ${aid}: ${receipts.length} receipts (seq 1..${receipts.length})`);
  }
  console.log("PASS 2-instance Postgres concurrency test (0 overspend, 2 intact per-authorizer chains).");
} finally {
  if (p1) p1.kill("SIGTERM");
  if (p2) p2.kill("SIGTERM");
  await epg.stop();
  fs.rmSync(dbDir, { recursive: true, force: true });
}
