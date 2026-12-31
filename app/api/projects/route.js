import { createProject, listProjectsForUser } from "../../../lib/projects.mjs";
import { withUser } from "../../../lib/session.mjs";

export const dynamic = "force-dynamic";

export async function GET() {
  return withUser(async (user) => {
    const projects = await listProjectsForUser(user.id);
    return Response.json({ projects });
  });
}

export async function POST(req) {
  return withUser(async (user) => {
    const body = await req.json().catch(() => ({}));
    const created = await createProject(user.id, body.name);
    return Response.json(created, { status: 201 });
  });
}
