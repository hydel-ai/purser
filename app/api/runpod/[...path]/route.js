export const dynamic = "force-dynamic";

function refuse() {
  return Response.json(
    {
      error: "forbidden",
      code: "demo_mode",
      message:
        "No real RunPod proxy on the public demo. Run locally: npx @hydel-ai/purser — then use http://127.0.0.1:8790/runpod/graphql"
    },
    { status: 403 }
  );
}

export const GET = refuse;
export const POST = refuse;
export const PUT = refuse;
export const PATCH = refuse;
export const DELETE = refuse;
