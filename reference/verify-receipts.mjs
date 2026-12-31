#!/usr/bin/env node
import { envVar } from "./env.mjs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const GENESIS_HASH = "0".repeat(64);

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
}

function sha256Hex(str) {
  return crypto.createHash("sha256").update(str).digest("hex");
}

export function verifyExportDirectory(exportDir) {
  if (!fs.existsSync(exportDir)) {
    return { ok: false, error: `Export directory not found: ${exportDir}`, chains: {} };
  }
  const byAuthorizer = new Map();
  const entries = fs.readdirSync(exportDir, { withFileTypes: true });
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const subDir = path.join(exportDir, ent.name);
    const segs = fs.readdirSync(subDir).filter((f) => f.endsWith(".jsonl")).sort();
    for (const seg of segs) {
      const lines = fs.readFileSync(path.join(subDir, seg), "utf8").split("\n").filter(Boolean);
      for (const line of lines) {
        const rec = JSON.parse(line);
        const aid = rec.authorizer_id || ent.name;
        if (!byAuthorizer.has(aid)) byAuthorizer.set(aid, []);
        byAuthorizer.get(aid).push(rec);
      }
    }
  }

  const chains = {};
  const errors = [];
  for (const [aid, list] of byAuthorizer.entries()) {
    list.sort((a, b) => a.seq - b.seq);
    let prev = GENESIS_HASH;
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      const expectedSeq = i + 1;
      if (r.seq !== expectedSeq) {
        errors.push(`[${aid}] sequence gap: expected ${expectedSeq}, got ${r.seq}`);
        break;
      }
      if (r.prev_hash !== prev) {
        errors.push(`[${aid}] prev_hash mismatch at seq ${r.seq}`);
        break;
      }
      const { hash, ...withoutHash } = r;
      const calc = sha256Hex(canonicalJson(withoutHash));
      if (hash !== calc) {
        errors.push(`[${aid}] hash mismatch at seq ${r.seq}`);
        break;
      }
      prev = hash;
    }
    chains[aid] = { count: list.length, head_seq: list.at(-1)?.seq || 0, head_hash: prev };
  }

  return { ok: errors.length === 0 && byAuthorizer.size > 0, errors, chains };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2] || envVar("RECEIPT_EXPORT_DIR");
  if (!dir) {
    console.error("Usage: node reference/verify-receipts.mjs <export-dir>");
    process.exit(1);
  }
  const res = verifyExportDirectory(dir);
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exit(1);
}
