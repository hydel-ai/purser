/**
 * Product tests: API key auth, tenant isolation, dashboard session gate.
 * No real RunPod calls or spend.
 */
import assert from "node:assert/strict";
import { sql } from "../../lib/db.mjs";
import {
  createProject,
  createKey,
  getProjectForUser,
  hashApiKey,
  resolveApiKey,
  revokeKey
} from "../../lib/projects.mjs";
import { getStack } from "../../lib/stacks.mjs";

async function ensureUser(id, email) {
  const existing = await sql("SELECT id FROM users WHERE email = $1", [email]);
  if (existing[0]) return existing[0].id;
  await sql(
    `INSERT INTO users (id, email, name, image, created_at_ms) VALUES ($1, $2, $3, NULL, $4)`,
    [id, email, email, Date.now()]
  );
  return id;
}

async function authorizeHold(stack, { sessionId, agentId = "benten", amount = 100_000 }) {
  const res = await fetch(`${stack.authorizerUrl}/v1/authorize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Agent-Session": sessionId,
      "X-Agent-Id": agentId,
      "X-Agent-Principal": "benten_owner",
      "Idempotency-Key": `idem_${sessionId}_${amount}_${Math.random()}`
    },
    body: JSON.stringify({
      idempotency_key: `idem_${sessionId}_${amount}_${Date.now()}`,
      session_id: sessionId,
      agent_id: agentId,
      principal_id: "benten_owner",
      rail: "gpu",
      payee: "api.runpod.io",
      action_kind: "runpod.podFindAndDeployOnDemand",
      estimated_max_minor: amount,
      asset: "USD",
      purpose: "work"
    })
  });
  const json = await res.json();
  return { status: res.status, json };
}

async function testKeyAuth() {
  console.log("• key auth (valid, revoked, wrong)");
  const userId = await ensureUser("usr_key_test", "key@test.local");
  const created = await createProject(userId, "Key test");
  const resolved = await resolveApiKey(created.api_key);
  assert.equal(resolved.projectId, created.id);

  const bad = await resolveApiKey("psk_this_key_does_not_exist_at_all");
  assert.equal(bad, null);

  const wrongHash = hashApiKey("psk_totally_wrong_key_value_here!!");
  assert.notEqual(wrongHash, hashApiKey(created.api_key));

  const keys = await createKey(created.id, userId, "second");
  assert.ok(keys.api_key.startsWith("psk_"));
  await revokeKey(created.id, userId, keys.id);
  const revoked = await resolveApiKey(keys.api_key);
  assert.equal(revoked, null);

  // Original key still valid
  assert.equal((await resolveApiKey(created.api_key)).projectId, created.id);
  console.log("  ok");
}

async function testTenantIsolation() {
  console.log("• tenant isolation (A cannot read/affect B)");
  const userA = await ensureUser("usr_iso_a", "a@test.local");
  const userB = await ensureUser("usr_iso_b", "b@test.local");
  const projA = await createProject(userA, "Project A");
  const projB = await createProject(userB, "Project B");

  // Cross-user project access
  assert.equal(await getProjectForUser(projB.id, userA), null);
  assert.equal(await getProjectForUser(projA.id, userB), null);

  // Key for A does not resolve to B
  const keyA = await resolveApiKey(projA.api_key);
  assert.equal(keyA.projectId, projA.id);
  assert.notEqual(keyA.projectId, projB.id);

  const stackA = await getStack(projA.id);
  const stackB = await getStack(projB.id);
  assert.notEqual(stackA.authorizerUrl, stackB.authorizerUrl);

  const holdA = await authorizeHold(stackA, { sessionId: "sess_iso_a", amount: 150_000 });
  assert.ok(
    (holdA.status === 201 || holdA.status === 200) && holdA.json?.hold_id,
    `authorize A failed: ${JSON.stringify(holdA)}`
  );

  const holdsB = await stackB.authorizer.storage.all("SELECT hold_id FROM holds");
  assert.equal(holdsB.length, 0, "project B must not see project A holds");

  const holdsA = await stackA.authorizer.storage.all("SELECT hold_id, session_id FROM holds");
  assert.ok(holdsA.length >= 1);
  assert.ok(holdsA.every((h) => h.session_id === "sess_iso_a"));

  // Revoke cannot touch other project
  const revoked = await revokeKey(projB.id, userA, "key_fake");
  assert.equal(revoked, null);

  console.log("  ok");
}

async function testDashboardSessionRequired() {
  console.log("• dashboard API requires session");
  const { withUser, unauthorized } = await import("../../lib/session.mjs");

  const denied = await withUser(async () => Response.json({ ok: true }), { user: null });
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).error, "unauthorized");

  const allowed = await withUser(async (user) => Response.json({ id: user.id }), {
    user: { id: "usr_session_test" }
  });
  assert.equal(allowed.status, 200);
  assert.equal((await allowed.json()).id, "usr_session_test");

  const bare = unauthorized();
  assert.equal(bare.status, 401);
  console.log("  ok");
}

async function testDevModeNeverImplicit() {
  console.log("• dev login only with PURSER_DEV_MODE=1 (never just missing OAuth)");
  const { isDevAuthMode, authModeLabel } = await import("../../lib/secrets.mjs");

  const prev = {
    PURSER_DEV_MODE: process.env.PURSER_DEV_MODE,
    PURSER_DEV_AUTH: process.env.PURSER_DEV_AUTH,
    CURSOR_APP_ID: process.env.CURSOR_APP_ID,
    NODE_ENV: process.env.NODE_ENV,
    AUTH_GITHUB_ID: process.env.AUTH_GITHUB_ID,
    AUTH_GITHUB_SECRET: process.env.AUTH_GITHUB_SECRET,
    AUTH_GOOGLE_ID: process.env.AUTH_GOOGLE_ID,
    AUTH_GOOGLE_SECRET: process.env.AUTH_GOOGLE_SECRET
  };

  function restore() {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  try {
    // Missing OAuth alone must not enable dev login.
    delete process.env.PURSER_DEV_MODE;
    delete process.env.PURSER_DEV_AUTH;
    delete process.env.CURSOR_APP_ID;
    delete process.env.AUTH_GITHUB_ID;
    delete process.env.AUTH_GITHUB_SECRET;
    delete process.env.AUTH_GOOGLE_ID;
    delete process.env.AUTH_GOOGLE_SECRET;
    process.env.NODE_ENV = "development";
    assert.equal(isDevAuthMode(), false);
    assert.equal(authModeLabel(), "none");

    // Explicit flag enables local-only.
    process.env.PURSER_DEV_MODE = "1";
    assert.equal(isDevAuthMode(), true);
    assert.equal(authModeLabel(), "local_dev");

    // Production never allows it, even with the flag.
    process.env.NODE_ENV = "production";
    assert.equal(isDevAuthMode(), false);
    assert.equal(authModeLabel(), "none");

    // Published Cursor app never allows it.
    process.env.NODE_ENV = "development";
    process.env.CURSOR_APP_ID = "app_published_test";
    process.env.PURSER_DEV_MODE = "1";
    assert.equal(isDevAuthMode(), false);
  } finally {
    restore();
  }
  console.log("  ok");
}

async function main() {
  console.log("product tests");
  try {
    await testKeyAuth();
    await testTenantIsolation();
    await testDashboardSessionRequired();
    await testDevModeNeverImplicit();
    console.log("all product tests passed");
  } finally {
    await import("../../lib/stacks.mjs");
    const stacks = globalThis.__purserStacks;
    if (stacks) {
      for (const stack of [...stacks.values()]) {
        try {
          await stack.close();
        } catch {
          /* ignore */
        }
      }
      stacks.clear();
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
