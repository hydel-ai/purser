import { authModeLabel } from "../../../lib/secrets.mjs";

export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json({
    status: "ok",
    service: "purser",
    version: "0.5",
    auth_mode: authModeLabel(),
    endpoints: {
      dashboard: "/projects",
      authorize: "/api/v1/authorize",
      openai: "/api/openai/v1/chat/completions",
      runpod: "/api/runpod/graphql"
    }
  });
}
