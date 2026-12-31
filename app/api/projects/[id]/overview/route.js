import { getProjectForUser } from "../../../../../lib/projects.mjs";
import { withUser } from "../../../../../lib/session.mjs";
import { getStack } from "../../../../../lib/stacks.mjs";

export const dynamic = "force-dynamic";

export async function GET(req, { params }) {
  return withUser(async (user) => {
    const { id } = await params;
    const project = await getProjectForUser(id, user.id);
    if (!project) return Response.json({ error: "not_found" }, { status: 404 });

    const sessionId = new URL(req.url).searchParams.get("session_id") || "";
    const stack = await getStack(id, { policy: JSON.parse(project.policy_json) });
    const pods = stack.runpod.store.listActivePods(sessionId ? { sessionId } : {});
    const signals = stack.runpod.store.listSignals({ sessionId: sessionId || undefined });

    let budget = null;
    let receipts = [];
    let holds = [];

    if (sessionId) {
      try {
        budget = await (
          await fetch(`${stack.authorizerUrl}/v1/sessions/${encodeURIComponent(sessionId)}/budget`)
        ).json();
      } catch {
        budget = null;
      }
      try {
        const rj = await (
          await fetch(
            `${stack.authorizerUrl}/v1/receipts?session_id=${encodeURIComponent(sessionId)}`
          )
        ).json();
        receipts = rj.receipts || [];
      } catch {
        receipts = [];
      }
    }

    try {
      if (sessionId) {
        holds = await stack.authorizer.storage.all(
          "SELECT hold_id, session_id, agent_id, rail, granted_minor, checkpointed_minor, status, created_at_ms FROM holds WHERE session_id = ? ORDER BY created_at_ms DESC LIMIT 50",
          [sessionId]
        );
      } else {
        holds = await stack.authorizer.storage.all(
          "SELECT hold_id, session_id, agent_id, rail, granted_minor, checkpointed_minor, status, created_at_ms FROM holds ORDER BY created_at_ms DESC LIMIT 50"
        );
      }
    } catch {
      holds = [];
    }

    let spendByAgent = [];
    let spendBySession = [];
    try {
      spendByAgent = await stack.authorizer.storage.all(
        `SELECT agent_id,
                SUM(CASE WHEN status IN ('committed','held','checkpointed') THEN COALESCE(checkpointed_minor,0) ELSE 0 END) AS checkpointed_minor,
                SUM(CASE WHEN status = 'held' THEN granted_minor ELSE 0 END) AS held_minor,
                COUNT(*) AS hold_count
         FROM holds GROUP BY agent_id ORDER BY held_minor DESC LIMIT 20`
      );
      spendBySession = await stack.authorizer.storage.all(
        `SELECT session_id, agent_id,
                SUM(CASE WHEN status IN ('committed','held','checkpointed') THEN COALESCE(checkpointed_minor,0) ELSE 0 END) AS checkpointed_minor,
                SUM(CASE WHEN status = 'held' THEN granted_minor ELSE 0 END) AS held_minor
         FROM holds GROUP BY session_id, agent_id ORDER BY held_minor DESC LIMIT 20`
      );
    } catch {
      /* empty project */
    }

    return Response.json(
      {
        budget,
        holds,
        pods,
        signals,
        receipts: receipts.slice(0, 50),
        spend_by_agent: spendByAgent,
        spend_by_session: spendBySession
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  });
}
