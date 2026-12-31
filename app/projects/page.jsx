"use client";

import Link from "next/link";
import { signOut } from "next-auth/react";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

export default function ProjectsPage() {
  const router = useRouter();
  const [projects, setProjects] = useState(null);
  const [name, setName] = useState("My project");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [newKey, setNewKey] = useState(null);

  async function load() {
    const res = await fetch("/api/projects");
    if (res.status === 401) {
      router.replace("/login");
      return;
    }
    const data = await res.json();
    setProjects(data.projects || []);
  }

  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, []);

  async function createProject(e) {
    e.preventDefault();
    setBusy(true);
    setError("");
    setNewKey(null);
    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name })
      });
      if (res.status === 401) {
        router.replace("/login");
        return;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "create_failed");
      setNewKey(data);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="wrap">
      <nav className="nav">
        <Link className="nav-brand" href="/">
          Purser
        </Link>
        <button className="btn btn-ghost btn-sm" type="button" onClick={() => signOut({ callbackUrl: "/" })}>
          Sign out
        </button>
      </nav>

      <h1 className="brand" style={{ fontSize: "2rem" }}>
        Projects
      </h1>
      <p className="tagline">Each project gets its own API key, budgets, and proxy URLs.</p>

      {newKey && (
        <div className="flash">
          <strong>Copy your API key now</strong> — it is shown once.
          <div className="snippet" style={{ marginTop: "0.75rem" }}>
            {newKey.api_key}
          </div>
          <Link className="btn btn-primary btn-sm" href={`/projects/${newKey.id}`}>
            Open {newKey.name}
          </Link>
        </div>
      )}

      {error && <p className="badge badge-stop">{error}</p>}

      <section className="panel">
        <h2>Create project</h2>
        <form className="row" onSubmit={createProject}>
          <input
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Project name"
            required
          />
          <button className="btn btn-primary" type="submit" disabled={busy}>
            {busy ? "Creating…" : "Create"}
          </button>
        </form>
      </section>

      <section className="panel">
        <h2>Your projects</h2>
        {projects === null ? (
          <p className="muted">Loading…</p>
        ) : projects.length === 0 ? (
          <p className="muted">No projects yet.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Id</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {projects.map((p) => (
                <tr key={p.id}>
                  <td>{p.name}</td>
                  <td className="mono muted">{p.id}</td>
                  <td>
                    <Link href={`/projects/${p.id}`}>Open</Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
