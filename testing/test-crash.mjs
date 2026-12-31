#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { canonicalJson, sha256Hex } from "../reference/authorizer.mjs";

const root = path.resolve(import.meta.dirname, "..");
const dbFile = `/tmp/purser-crash-${crypto.randomBytes(4).toString("hex")}.sqlite`;
const port = 18795;
const authId = "authz_crash_node";

function startNode() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      path.join(root, "reference/authorizer.mjs"),
      "--policy", path.join(root, "examples/policy.json"),
      "--port", String(port),
      "--db", dbFile,
      "--id", authId
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d.toString()));
    child.stdout.on("data", (d) => {
      if (d.toString().includes("listening on")) resolve(child);
    });
    child.on("exit", (code, sig) => {
      if (sig !== "SIGKILL" && sig !== "SIGTERM") reject(new Error(`early exit ${code}/${sig}: ${err}`));
    });
  });
}

let child;
try {
  child = await startNode();
  const baseUrl = `http://127.0.0.1:${port}`;
  const sid = "sess_crash_" + crypto.randomBytes(4).toString("hex");

  // 1. Create 2 short-TTL uncommitted holds (will expire across crash)
  const expKeys = [];
  for (let i = 0; i < 2; i++) {
    const ik = `crash_exp_${i}`;
    expKeys.push(ik);
    const r = await fetch(`${baseUrl}/v1/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        idempotency_key: ik, session_id: sid, agent_id: "crash_ag", principal_id: "crash_pr",
        rail: "llm", payee: "api.openai.com", estimated_max_minor: 50_000, asset: "USD", ttl_seconds: 1
      })
    });
    assert.equal(r.status, 201);
  }

  // 2. Hammer with 20 sequential/concurrent authorize+commit cycles, then SIGKILL mid-flight!
  const confirmedCommits = [];
  const inflight = [];
  for (let i = 0; i < 20; i++) {
    const ik = `crash_tx_${i}`;
    const p = (async () => {
      try {
        const a = await fetch(`${baseUrl}/v1/authorize`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            idempotency_key: ik, session_id: sid, agent_id: "crash_ag", principal_id: "crash_pr",
            rail: "llm", payee: "api.openai.com", estimated_max_minor: 100_000, asset: "USD", ttl_seconds: 1
          })
        });
        if (a.status !== 201) return;
        const aj = await a.json();
        const c = await fetch(`${baseUrl}/v1/holds/${aj.hold_id}/commit`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            actual_minor: 60_000,
            settlement_ref: `tx_${i}`,
            hold_token: aj.hold_token
          })
        });
        if (c.status === 200) {
          confirmedCommits.push({ ik, hold_id: aj.hold_id, amount: 60_000 });
          if (confirmedCommits.length === 5) child.kill("SIGKILL");
        }
      } catch {
        // Expected ECONNRESET on requests killed mid-flight
      }
    })();
    inflight.push(p);
  }
  await Promise.allSettled(inflight);
  assert.ok(confirmedCommits.length >= 1, "Expected at least 1 confirmed commit before SIGKILL");
  console.log(`SIGKILL delivered mid-load after ${confirmedCommits.length} confirmed commits.`);

  // 3. Wait for 1s TTL holds to expire, then restart fresh process on same SQLite DB
  await new Promise((r) => setTimeout(r, 1200));
  child = await startNode();

  // 4. Verify durability: committed_minor >= confirmedCommits * 60_000, held_minor === 0 (expired holds reclaimed!)
  const bRes = await fetch(`${baseUrl}/v1/sessions/${sid}/budget?agent_id=crash_ag&principal_id=crash_pr`);
  const b = await bRes.json();
  const minExpected = confirmedCommits.length * 60_000;
  assert.ok(b.scopes.session.committed_minor >= minExpected, `Lost committed spend! expected >= ${minExpected}, got ${b.scopes.session.committed_minor}`);
  assert.equal(b.scopes.session.held_minor, 0, `Expected 0 held_minor after expiry recovery, got ${b.scopes.session.held_minor}`);

  // 5. Verify no double counting on idempotency replay after restart
  const first = confirmedCommits[0];
  const replay = await fetch(`${baseUrl}/v1/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      idempotency_key: first.ik, session_id: sid, agent_id: "crash_ag", principal_id: "crash_pr",
      rail: "llm", payee: "api.openai.com", estimated_max_minor: 100_000, asset: "USD", ttl_seconds: 1
    })
  });
  assert.equal(replay.status, 200);
  const bAfter = await (await fetch(`${baseUrl}/v1/sessions/${sid}/budget?agent_id=crash_ag&principal_id=crash_pr`)).json();
  assert.equal(bAfter.scopes.session.committed_minor, b.scopes.session.committed_minor, "Replay after restart double-counted!");

  // 6. Verify receipt hash chain is 100% intact across crash + recovery
  const { receipts } = await (await fetch(`${baseUrl}/v1/receipts?session_id=${encodeURIComponent(sid)}`)).json();
  assert.ok(receipts.length >= confirmedCommits.length * 2);
  let prev = "0".repeat(64);
  for (let i = 0; i < receipts.length; i++) {
    const r = receipts[i];
    assert.equal(r.seq, i + 1);
    assert.equal(r.prev_hash, prev);
    const { hash, ...rest } = r;
    assert.equal(hash, sha256Hex(canonicalJson(rest)));
    prev = hash;
  }
  console.log(`PASS crash test (SIGKILL + restart): confirmed=${confirmedCommits.length}, recovered_committed=${b.scopes.session.committed_minor}, held_after_expiry=0, intact_receipts=${receipts.length}`);
} finally {
  if (child) child.kill("SIGTERM");
  for (const suffix of ["", "-wal", "-shm"]) {
    try { fs.rmSync(dbFile + suffix, { force: true }); } catch {}
  }
}
