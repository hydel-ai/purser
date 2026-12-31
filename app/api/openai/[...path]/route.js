export const dynamic = "force-dynamic";

function refuse() {
  return Response.json(
    {
      error: "forbidden",
      code: "demo_mode",
      message:
        "No real OpenAI proxy on the public demo. Run locally: npx @hydel-ai/purser — then use http://127.0.0.1:8790/openai/v1"
    },
    { status: 403 }
  );
}

export const GET = refuse;
export const POST = refuse;
export const PUT = refuse;
export const PATCH = refuse;
export const DELETE = refuse;
