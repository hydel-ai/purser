export const dynamic = "force-dynamic";

function refuse() {
  return Response.json(
    {
      error: "forbidden",
      code: "demo_mode",
      message:
        "This public site is a simulation only. Run Purser locally: npx @hydel-ai/purser"
    },
    { status: 403 }
  );
}

export const GET = refuse;
export const POST = refuse;
export const PUT = refuse;
export const PATCH = refuse;
export const DELETE = refuse;
