import fs from "node:fs";
import path from "node:path";

/**
 * Pluggable +Anchoring writer (file or mock backend; no real chain txs).
 * Publishes ONLY hashes (authorizer_id, head_seq, head_hash, ts, chain_target) — zero PII.
 */
export function createAnchorWriter({
  backend = "file",
  filePath = "",
  chainTarget = "base:sepolia:mock"
} = {}) {
  const memoryLog = [];

  return {
    backend,
    chainTarget,
    async publish({ authorizer_id, head_seq, head_hash }) {
      const record = {
        protocol: "purser-anchor/v0.3",
        authorizer_id,
        head_seq,
        head_hash,
        ts: new Date().toISOString(),
        chain_target: chainTarget
      };
      if (backend === "file" && filePath) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const fd = fs.openSync(filePath, "a");
        try {
          fs.writeSync(fd, JSON.stringify(record) + "\n");
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      } else {
        memoryLog.push(record);
      }
      return record;
    },
    readAll() {
      if (backend === "file" && filePath && fs.existsSync(filePath)) {
        return fs.readFileSync(filePath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      }
      return [...memoryLog];
    }
  };
}

export function verifyAnchor(anchor, receipts) {
  const match = receipts.find((r) => r.authorizer_id === anchor.authorizer_id && r.seq === anchor.head_seq);
  if (!match) return { ok: false, reason: "anchored_seq_not_found" };
  if (match.hash !== anchor.head_hash) return { ok: false, reason: "head_hash_mismatch" };
  return { ok: true, authorizer_id: anchor.authorizer_id, head_seq: anchor.head_seq, head_hash: anchor.head_hash };
}
