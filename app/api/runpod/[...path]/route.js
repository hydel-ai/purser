import { stackFromRequest } from "../../../../lib/proxy-auth.mjs";
import { proxyFetch } from "../../../../lib/stacks.mjs";

export const dynamic = "force-dynamic";

async function handle(req) {
  const { error, stack } = await stackFromRequest(req);
  if (error) return error;
  // Map /api/runpod/... → runpod proxy root
  const up = await proxyFetch(stack.runpodUrl, req, "/api/runpod");
  const buf = Buffer.from(await up.arrayBuffer());
  const headers = new Headers();
  up.headers.forEach((v, k) => {
    if (!["transfer-encoding", "content-encoding", "content-length"].includes(k)) headers.set(k, v);
  });
  return new Response(buf, { status: up.status, headers });
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
