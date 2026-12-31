import { envVar } from "./env.mjs";
import fs from "node:fs";
import path from "node:path";

/**
 * Append-only JSONL receipt segment exporter.
 * Layout: <root>/<authorizer_id>/segment-000001.jsonl
 * Supports local directory and optional S3/R2-compatible HTTP PUT endpoint via env.
 */
export function createReceiptExporter({
  dir = envVar("RECEIPT_EXPORT_DIR") || "",
  s3Endpoint = envVar("RECEIPT_EXPORT_S3_ENDPOINT") || "",
  s3Bucket = envVar("RECEIPT_EXPORT_BUCKET") || "",
  segmentSize = 100
} = {}) {
  if (!dir && !s3Endpoint) return null;

  return {
    async append(receipt) {
      const segNum = Math.floor((receipt.seq - 1) / segmentSize) + 1;
      const segName = `segment-${String(segNum).padStart(6, "0")}.jsonl`;
      const relKey = `${receipt.authorizer_id}/${segName}`;
      const line = JSON.stringify(receipt) + "\n";

      if (dir) {
        const fullPath = path.join(dir, relKey);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        // Append + fsync for durable segment export
        const fd = fs.openSync(fullPath, "a");
        try {
          fs.writeSync(fd, line);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      }

      if (s3Endpoint && s3Bucket) {
        // S3/R2-compatible segment upload (put full segment object or individual receipt object)
        const objUrl = `${s3Endpoint.replace(/\/$/, "")}/${s3Bucket}/${receipt.authorizer_id}/seq-${String(receipt.seq).padStart(8, "0")}.jsonl`;
        await fetch(objUrl, {
          method: "PUT",
          headers: { "Content-Type": "application/x-ndjson" },
          body: line
        });
      }

      return { key: relKey, segment: segNum };
    }
  };
}
