import { cookies, headers } from "next/headers";
import { clientIp, demoAction, getOrCreateDemo, serializeDemo } from "../../../lib/demo.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const COOKIE = "purser_demo";

function json(data, status = 200, setCookie) {
  const headersOut = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  if (setCookie) headersOut["Set-Cookie"] = setCookie;
  return new Response(JSON.stringify(data), { status, headers: headersOut });
}

async function readId() {
  const jar = await cookies();
  return jar.get(COOKIE)?.value || null;
}

function cookieHeader(id) {
  return `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60}`;
}

export async function GET() {
  const h = await headers();
  const ip = clientIp(h);
  const existing = await readId();
  const got = await getOrCreateDemo(existing, ip);
  if (got.error) return json(got.error, got.error.status);
  return json(serializeDemo(got.demo), 200, cookieHeader(got.demo.id));
}

export async function POST(req) {
  const h = await headers();
  const ip = clientIp(h);
  const existing = await readId();
  let body = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  const action = String(body.action || "tick");
  const got = await demoAction(existing, ip, action, body);
  if (got.error) return json(got.error, got.error.status);
  return json(serializeDemo(got.demo), 200, cookieHeader(got.demo.id));
}
