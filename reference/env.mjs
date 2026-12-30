// Purser v0.3 reads PURSER_* first and falls back to legacy AMF_* for one version.
export function envVar(name) {
  return process.env["PURSER_" + name] ?? process.env["AMF_" + name];
}
