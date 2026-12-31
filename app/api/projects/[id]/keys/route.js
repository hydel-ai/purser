import { createKey, listKeys, revokeKey } from "../../../../../lib/projects.mjs";
import { withUser } from "../../../../../lib/session.mjs";

export const dynamic = "force-dynamic";

export async function GET(_req, { params }) {
  return withUser(async (user) => {
    const { id } = await params;
    const keys = await listKeys(id, user.id);
    if (!keys) return Response.json({ error: "not_found" }, { status: 404 });
    return Response.json({ keys });
  });
}

export async function POST(req, { params }) {
  return withUser(async (user) => {
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    const key = await createKey(id, user.id, body.label || "default");
    if (!key) return Response.json({ error: "not_found" }, { status: 404 });
    return Response.json(key, { status: 201 });
  });
}

export async function DELETE(req, { params }) {
  return withUser(async (user) => {
    const { id } = await params;
    const keyId = new URL(req.url).searchParams.get("key_id");
    if (!keyId) return Response.json({ error: "key_id_required" }, { status: 400 });
    const result = await revokeKey(id, user.id, keyId);
    if (result === null) return Response.json({ error: "not_found" }, { status: 404 });
    if (result === false) return Response.json({ error: "already_revoked" }, { status: 409 });
    return Response.json({ revoked: true, id: result.id });
  });
}
