import { resolveApiKey } from "./projects.mjs";
import { getStack } from "./stacks.mjs";

export async function stackFromRequest(req) {
  const raw =
    req.headers.get("x-purser-key") ||
    req.headers.get("x-api-key") ||
    "";
  // Prefer dedicated Purser key headers. Authorization is the upstream provider key (pass-through).
  let key = raw;
  if (!key) {
    const auth = req.headers.get("authorization") || "";
    // Only treat Authorization as Purser key when it looks like ours (psk_…).
    if (/^(Bearer\s+)?psk_/i.test(auth)) key = auth;
  }
  const resolved = await resolveApiKey(key);
  if (!resolved) {
    return { error: Response.json({ error: "invalid_api_key" }, { status: 401 }) };
  }
  const stack = await getStack(resolved.projectId, { policy: resolved.policy });
  return { resolved, stack };
}
