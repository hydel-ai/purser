import crypto from "node:crypto";

// Purser v0.3 reads PURSER_* first and falls back to legacy AMF_* for one version.
export function envVar(name) {
  return process.env["PURSER_" + name] ?? process.env["AMF_" + name];
}

/** Fresh operator secret — never a fixed string baked into the package. */
export function mintOperatorToken() {
  return `op_${crypto.randomBytes(24).toString("base64url")}`;
}

/** Env override when set; otherwise mint a new token for this process. */
export function resolveOperatorToken(explicit) {
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  const fromEnv = envVar("OPERATOR_TOKEN");
  if (fromEnv && String(fromEnv).trim()) return String(fromEnv).trim();
  return mintOperatorToken();
}
