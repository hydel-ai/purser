import { requireIdentity } from "../../../../../cursor/identity.js";

export async function POST(request, { params }) {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;
  const { id } = await params;
  const body = await request.json().catch(() => ({}));
  return Response.json({
    ok: true,
    pod_id: id,
    action: "extend",
    additional_seconds: body.additional_seconds || 3600,
    sample: true,
    message: "Sample mode: wire this dashboard to a live Purser host for real extends.",
    viewer: identity.email || identity.name
  });
}
