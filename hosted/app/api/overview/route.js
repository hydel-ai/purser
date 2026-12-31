import { getIdentity } from "../../../cursor/identity.js";
import { sampleOverview } from "../../../lib/sample.mjs";

export async function GET(request) {
  const identity = await getIdentity(request);
  const body = sampleOverview();
  body.viewer = identity.verified
    ? { name: identity.name, email: identity.email }
    : null;
  return Response.json(body, { headers: { "cache-control": "private, no-store" } });
}
