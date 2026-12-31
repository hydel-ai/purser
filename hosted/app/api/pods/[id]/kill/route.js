import { requireIdentity } from "../../../../../cursor/identity.js";

export async function POST(request, { params }) {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;
  const { id } = await params;
  // Published dashboard is sample/demo unless wired to a live Purser host.
  // Kill is acknowledged for UX; self-hosted `node hosted/server.mjs` enforces for real.
  return Response.json({
    ok: true,
    pod_id: id,
    action: "kill",
    sample: true,
    message: "Sample mode: wire this dashboard to a live Purser host for real terminates.",
    viewer: identity.email || identity.name
  });
}
