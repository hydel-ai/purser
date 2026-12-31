import { getProjectForUser, updateProjectPolicy } from "../../../../lib/projects.mjs";
import { withUser } from "../../../../lib/session.mjs";
import { projectBaseUrls } from "../../../../lib/stacks.mjs";

export const dynamic = "force-dynamic";

export async function GET(req, { params }) {
  return withUser(async (user) => {
    const { id } = await params;
    const project = await getProjectForUser(id, user.id);
    if (!project) return Response.json({ error: "not_found" }, { status: 404 });
    const origin = new URL(req.url).origin;
    return Response.json({
      id: project.id,
      name: project.name,
      created_at_ms: project.created_at_ms,
      policy: JSON.parse(project.policy_json),
      urls: projectBaseUrls(origin)
    });
  });
}

export async function PATCH(req, { params }) {
  return withUser(async (user) => {
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    if (!body.policy) return Response.json({ error: "policy_required" }, { status: 400 });
    const updated = await updateProjectPolicy(id, user.id, body.policy);
    if (!updated) return Response.json({ error: "not_found" }, { status: 404 });
    return Response.json({ policy: updated });
  });
}
