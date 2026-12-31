#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createAuthorizer } from "../reference/authorizer.mjs";
import { verifyExportDirectory } from "../reference/verify-receipts.mjs";
import { createAnchorWriter, verifyAnchor } from "../reference/anchor.mjs";

const root = path.resolve(import.meta.dirname, "..");
const policy = JSON.parse(fs.readFileSync(path.join(root, "examples/policy.json"), "utf8"));
const tmpDir = `/tmp/purser-export-${crypto.randomBytes(4).toString("hex")}`;
const anchorFile = path.join(tmpDir, "anchors.jsonl");

try {
  const auth = createAuthorizer({
    policy,
    authorizerId: "authz_exp_test",
    receiptExportDir: path.join(tmpDir, "receipts"),
    anchorFilePath: anchorFile
  });
  await auth.init();

  const h = await auth.authorize({
    idempotency_key: "exp_1", session_id: "s_exp", agent_id: "ag", principal_id: "pr",
    rail: "llm", payee: "api.openai.com", estimated_max_minor: 100_000, asset: "USD"
  });
  assert.equal(h.status, 201);
  const c = await auth.commitHold(h.body.hold_id, { actual_minor: 75_000, settlement_ref: "tx_exp_1" });
  assert.equal(c.status, 200);

  // 1. Verify exported JSONL segments alone
  const v = verifyExportDirectory(path.join(tmpDir, "receipts"));
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(v.chains.authz_exp_test.count, 2);

  // 2. Publish +Anchoring record & verify privacy (hashes only, no PII) + verification
  const anchor = await auth.publishAnchor();
  assert.equal(anchor.protocol, "purser-anchor/v0.3");
  assert.equal(anchor.authorizer_id, "authz_exp_test");
  assert.equal(anchor.head_seq, 2);
  assert.equal(anchor.payee, undefined);
  assert.equal(anchor.amount_minor, undefined);
  assert.equal(anchor.session_id, undefined);

  const { receipts } = (await auth.getReceipts()).body;
  const av = verifyAnchor(anchor, receipts);
  assert.equal(av.ok, true);

  // 3. Tamper detection check on exported segment
  const segPath = path.join(tmpDir, "receipts/authz_exp_test/segment-000001.jsonl");
  const orig = fs.readFileSync(segPath, "utf8");
  fs.writeFileSync(segPath, orig.replace("75000", "75001"));
  const vTampered = verifyExportDirectory(path.join(tmpDir, "receipts"));
  assert.equal(vTampered.ok, false, "Tampered JSONL segment MUST fail verification!");

  await auth.close();
  console.log("PASS receipt JSONL export, standalone verify, tamper detection, and +Anchoring (hashes-only).");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
