import { getIdentity } from "../../../cursor/identity.js";

export async function GET(request) {
  const identity = await getIdentity(request);
  return Response.json({
    service: "purser-hosted",
    version: "0.4",
    demo_mode: true,
    sample_data: true,
    viewer: identity.verified
      ? { name: identity.name, email: identity.email, appVisibility: identity.appVisibility }
      : null,
    operators: [{ operator_id: "op_demo", name: "demo", api_key_prefix: "purser_op_demo", active: true }],
    runpod: {
      warnRunwayMinutes: 10,
      hardStopAction: "terminate",
      maxConcurrentPods: 1,
      maxDurationSeconds: 10800
    },
    links: {
      runpod_status: "/api/overview",
      docs: "https://github.com/hydel-ai/purser"
    }
  }, { headers: { "cache-control": "private, no-store" } });
}
