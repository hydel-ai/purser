export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json({
    status: "ok",
    mode: "public_demo",
    message: "Simulation only — no sign-in, no API keys, no real spend."
  });
}
