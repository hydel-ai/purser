import { getProjectForUser } from "../../../../../../../lib/projects.mjs";
import { withUser } from "../../../../../../../lib/session.mjs";
import { getStack } from "../../../../../../../lib/stacks.mjs";

export const dynamic = "force-dynamic";

export async function POST(req, { params }) {
  return withUser(async (user) => {
    const { id, podId } = await params;
    const project = await getProjectForUser(id, user.id);
    if (!project) return Response.json({ error: "not_found" }, { status: 404 });
    const stack = await getStack(id, { policy: JSON.parse(project.policy_json) });
    const body = await req.text();
    const up = await fetch(`${stack.runpodUrl}/v1/runpod/pods/${encodeURIComponent(podId)}/extend`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Operator-Token": stack.operatorToken },
      body: body || "{}"
    });
    return Response.json(await up.json(), { status: up.status });
  });
}
