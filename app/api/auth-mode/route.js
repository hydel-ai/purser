import { authModeLabel, isDevAuthMode, oauthConfigured } from "../../../lib/secrets.mjs";

export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json({
    mode: authModeLabel(),
    local_dev: isDevAuthMode(),
    oauth: oauthConfigured(),
    github: Boolean(process.env.AUTH_GITHUB_ID && process.env.AUTH_GITHUB_SECRET),
    google: Boolean(process.env.AUTH_GOOGLE_ID && process.env.AUTH_GOOGLE_SECRET)
  });
}
