export function unauthorized() {
  return Response.json({ error: "unauthorized" }, { status: 401 });
}

export async function currentUser() {
  const { getAuth } = await import("./auth.mjs");
  const auth = await getAuth();
  const session = await auth.auth();
  if (!session?.user?.id) return null;
  return session.user;
}

/** Testable gate: returns Response on failure, or runs handler(user). */
export async function withUser(handler, { user } = {}) {
  const u = user === undefined ? await currentUser() : user;
  if (!u) return unauthorized();
  return handler(u);
}
