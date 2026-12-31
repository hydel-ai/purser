import Link from "next/link";
import { authModeLabel } from "../lib/secrets.mjs";

export const dynamic = "force-dynamic";

export default function HomePage() {
  const mode = authModeLabel();
  return (
    <main className="wrap">
      <p className="muted" style={{ marginBottom: "2.5rem" }}>
        {mode === "local_dev" ? (
          <span className="badge badge-dev">Local dev mode — PURSER_DEV_MODE=1</span>
        ) : mode === "oauth" ? (
          <span className="badge badge-ok">Sign in with GitHub or Google</span>
        ) : (
          <span className="badge badge-warn">Sign-in not configured</span>
        )}
      </p>
      <h1 className="brand">Purser</h1>
      <p className="tagline">
        Hold money before an agent spends it. Meter while it runs. Warn, then stop — with a
        project dashboard for budgets, holds, and receipts.
      </p>
      <div className="cta-row">
        <Link className="btn btn-primary" href="/login">
          Sign in
        </Link>
        <Link className="btn btn-ghost" href="/projects">
          Open dashboard
        </Link>
      </div>
    </main>
  );
}
