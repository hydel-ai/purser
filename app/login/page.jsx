"use client";

import { signIn } from "next-auth/react";
import Link from "next/link";
import { useEffect, useState } from "react";

export default function LoginPage() {
  const [mode, setMode] = useState(null);

  useEffect(() => {
    fetch("/api/auth-mode")
      .then((r) => r.json())
      .then(setMode)
      .catch(() => setMode({ mode: "local_dev" }));
  }, []);

  const isDev = !mode || mode.mode === "local_dev";

  return (
    <main className="wrap">
      <nav className="nav">
        <Link className="nav-brand" href="/">
          Purser
        </Link>
      </nav>
      <h1 className="brand" style={{ fontSize: "2.2rem" }}>
        Sign in
      </h1>
      <p className="tagline">
        Connect your agents under a project. Upstream provider keys stay on your side — Purser
        never stores them.
      </p>

      {isDev && (
        <div className="flash flash-warn">
          <strong>Local dev mode.</strong> OAuth client IDs are not configured, so you can sign
          in as a local developer without GitHub or Google.
        </div>
      )}

      <div className="cta-row" style={{ marginTop: "1.5rem" }}>
        {isDev && (
          <button
            className="btn btn-primary"
            type="button"
            onClick={() => signIn("dev", { mode: "local", callbackUrl: "/projects" })}
          >
            Continue as Dev User
          </button>
        )}
        {mode?.github && (
          <button className="btn btn-ghost" type="button" onClick={() => signIn("github", { callbackUrl: "/projects" })}>
            GitHub
          </button>
        )}
        {mode?.google && (
          <button className="btn btn-ghost" type="button" onClick={() => signIn("google", { callbackUrl: "/projects" })}>
            Google
          </button>
        )}
      </div>
    </main>
  );
}
