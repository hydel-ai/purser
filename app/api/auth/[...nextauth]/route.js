import { getAuth } from "../../../../lib/auth.mjs";

export const dynamic = "force-dynamic";

export async function GET(req, ctx) {
  const auth = await getAuth();
  return auth.handlers.GET(req, ctx);
}

export async function POST(req, ctx) {
  const auth = await getAuth();
  return auth.handlers.POST(req, ctx);
}
