"use client";

import Link from "next/link";
import { signOut } from "next-auth/react";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

function usd(minor) {
  if (minor == null) return "—";
  return `$${(Number(minor) / 1_000_000).toFixed(2)}`;
}

export default function ProjectPage() {
  const { id } = useParams();
  const router = useRouter();
  const [project, setProject] = useState(null);
  const [keys, setKeys] = useState([]);
  const [overview, setOverview] = useState(null);
  const [policyText, setPolicyText] = useState("");
  const [sessionFilter, setSessionFilter] = useState("");
  const [freshKey, setFreshKey] = useState(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    const [pr, kr, ov] = await Promise.all([
      fetch(`/api/projects/${id}`),
      fetch(`/api/projects/${id}/keys`),
      fetch(`/api/projects/${id}/overview${sessionFilter ? `?session_id=${encodeURIComponent(sessionFilter)}` : ""}`)
    ]);
    if (pr.status === 401 || kr.status === 401 || ov.status === 401) {
      router.replace("/login");
      return;
    }
    if (pr.status === 404) {
      setError("Project not found");
      return;
    }
    const p = await pr.json();
    const k = await kr.json();
    const o = await ov.json();
    setProject(p);
    setPolicyText(JSON.stringify(p.policy, null, 2));
    setKeys(k.keys || []);
    setOverview(o);
  }, [id, router, sessionFilter]);

  useEffect(() => {
    load().catch((e) => setError(e.message));
    const t = setInterval(() => load().catch(() => {}), 5000);
    return () => clearInterval(t);
  }, [load]);

  async function savePolicy(e) {
    e.preventDefault();
    setMsg("");
    try {
      const policy = JSON.parse(policyText);
      const res = await fetch(`/api/projects/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ policy })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "save_failed");
      setMsg("Policy saved");
      setProject((p) => ({ ...p, policy: data.policy }));
    } catch (err) {
      setError(err.message);
    }
  }

  async function mintKey() {
    setFreshKey(null);
    const res = await fetch(`/api/projects/${id}/keys`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: "default" })
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data.error || "key_failed");
      return;
    }
    setFreshKey(data.api_key);
    await load();
  }

  async function revoke(keyId) {
    await fetch(`/api/projects/${id}/keys?key_id=${encodeURIComponent(keyId)}`, { method: "DELETE" });
    await load();
  }

  async function podAction(podId, action) {
    await fetch(`/api/projects/${id}/pods/${encodeURIComponent(podId)}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    await load();
  }

  if (error && !project) {
    return (
      <main className="wrap">
        <p className="badge badge-stop">{error}</p>
        <Link href="/projects">Back</Link>
      </main>
    );
  }

  if (!project) {
    return (
      <main className="wrap">
        <p className="muted">Loading…</p>
      </main>
    );
  }

  const urls = project.urls || {};
  const pySnippet = `import requests

PURSER_KEY = "psk_…"  # your project API key
GQL_URL = "${urls.runpod}/graphql"
RUNPOD_API_KEY = "…"  # your RunPod key — Purser does not store it

def gql(query, variables=None):
    return requests.post(GQL_URL, headers={
        "Authorization": f"Bearer {RUNPOD_API_KEY}",
        "X-Purser-Key": PURSER_KEY,
        "Content-Type": "application/json",
        "X-Agent-Session": SESSION_ID,
        "X-Agent-Id": "benten",
        "X-Agent-Principal": "benten_owner",
    }, json={"query": query, "variables": variables or {}}, timeout=60).json()`;

  const curlSnippet = `curl -s ${urls.runpod}/graphql \\
  -H "Authorization: Bearer $RUNPOD_API_KEY" \\
  -H "X-Purser-Key: $PURSER_KEY" \\
  -H "Content-Type: application/json" \\
  -H "X-Agent-Session: sess_demo" \\
  -H "X-Agent-Id: benten" \\
  -d '{"query":"{ myself { id } }"}'`;

  return (
    <main className="wrap">
      <nav className="nav">
        <div className="row">
          <Link className="nav-brand" href="/">
            Purser
          </Link>
          <Link className="muted" href="/projects">
            Projects
          </Link>
        </div>
        <button className="btn btn-ghost btn-sm" type="button" onClick={() => signOut({ callbackUrl: "/" })}>
          Sign out
        </button>
      </nav>

      <h1 className="brand" style={{ fontSize: "2rem" }}>
        {project.name}
      </h1>
      <p className="muted mono">{project.id}</p>

      {freshKey && (
        <div className="flash">
          <strong>New API key (shown once)</strong>
          <div className="snippet">{freshKey}</div>
        </div>
      )}
      {msg && <p className="badge badge-ok">{msg}</p>}
      {error && <p className="badge badge-stop">{error}</p>}

      <section className="panel">
        <h2>Connect your agent</h2>
        <p className="lead">
          Change the base URL and add <span className="mono">X-Purser-Key</span>. Keep sending your
          provider key in <span className="mono">Authorization</span> — Purser passes it through and
          never stores it.
        </p>
        <div className="grid-2">
          <div>
            <div className="label">OpenAI proxy</div>
            <div className="snippet">{urls.openai}</div>
          </div>
          <div>
            <div className="label">RunPod GraphQL proxy</div>
            <div className="snippet">{urls.runpod}/graphql</div>
          </div>
        </div>
        <div className="label">Python</div>
        <div className="snippet">{pySnippet}</div>
        <div className="label">curl</div>
        <div className="snippet">{curlSnippet}</div>
      </section>

      <section className="panel">
        <h2>API keys</h2>
        <p className="lead">Hashed at rest. Revoke anytime.</p>
        <button className="btn btn-primary btn-sm" type="button" onClick={mintKey}>
          Create key
        </button>
        <table className="table" style={{ marginTop: "1rem" }}>
          <thead>
            <tr>
              <th>Prefix</th>
              <th>Label</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k.id}>
                <td className="mono">{k.key_prefix}…</td>
                <td>{k.label}</td>
                <td>
                  {k.revoked_at_ms ? (
                    <span className="badge badge-stop">revoked</span>
                  ) : (
                    <span className="badge badge-ok">active</span>
                  )}
                </td>
                <td>
                  {!k.revoked_at_ms && (
                    <button className="btn btn-danger btn-sm" type="button" onClick={() => revoke(k.id)}>
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="panel">
        <h2>Live overview</h2>
        <p className="lead">Holds, spend, signals, and pods for this project only.</p>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            load();
          }}
        >
          <input
            className="input"
            placeholder="Filter session_id"
            value={sessionFilter}
            onChange={(e) => setSessionFilter(e.target.value)}
          />
          <button className="btn btn-ghost btn-sm" type="submit">
            Refresh
          </button>
        </form>

        <h3 style={{ marginTop: "1.25rem" }}>Spend by agent</h3>
        <table className="table">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Held</th>
              <th>Checkpointed</th>
              <th>Holds</th>
            </tr>
          </thead>
          <tbody>
            {(overview?.spend_by_agent || []).length === 0 ? (
              <tr>
                <td colSpan={4} className="muted">
                  No spend yet
                </td>
              </tr>
            ) : (
              overview.spend_by_agent.map((r) => (
                <tr key={r.agent_id}>
                  <td className="mono">{r.agent_id}</td>
                  <td>{usd(r.held_minor)}</td>
                  <td>{usd(r.checkpointed_minor)}</td>
                  <td>{r.hold_count}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>

        <h3 style={{ marginTop: "1.25rem" }}>Live holds</h3>
        <table className="table">
          <thead>
            <tr>
              <th>Hold</th>
              <th>Session</th>
              <th>Agent</th>
              <th>Rail</th>
              <th>Granted</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {(overview?.holds || []).length === 0 ? (
              <tr>
                <td colSpan={6} className="muted">
                  No holds
                </td>
              </tr>
            ) : (
              overview.holds.map((h) => (
                <tr key={h.hold_id}>
                  <td className="mono">{h.hold_id}</td>
                  <td className="mono">{h.session_id}</td>
                  <td>{h.agent_id}</td>
                  <td>{h.rail}</td>
                  <td>{usd(h.granted_minor)}</td>
                  <td>{h.status}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>

        <h3 style={{ marginTop: "1.25rem" }}>Signals</h3>
        <table className="table">
          <thead>
            <tr>
              <th>Kind</th>
              <th>Session</th>
              <th>Detail</th>
            </tr>
          </thead>
          <tbody>
            {(overview?.signals || []).length === 0 ? (
              <tr>
                <td colSpan={3} className="muted">
                  No warn / soft_stop / hard_stop yet
                </td>
              </tr>
            ) : (
              overview.signals.map((s, i) => (
                <tr key={i}>
                  <td>
                    <span
                      className={`badge ${
                        String(s.kind || s.signal || "").includes("hard")
                          ? "badge-stop"
                          : String(s.kind || s.signal || "").includes("soft") ||
                              String(s.kind || s.signal || "").includes("warn")
                            ? "badge-warn"
                            : "badge-ok"
                      }`}
                    >
                      {s.kind || s.signal || "signal"}
                    </span>
                  </td>
                  <td className="mono">{s.session_id || "—"}</td>
                  <td className="mono muted">{JSON.stringify(s).slice(0, 120)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>

        <h3 style={{ marginTop: "1.25rem" }}>Pods</h3>
        <table className="table">
          <thead>
            <tr>
              <th>Pod</th>
              <th>Session</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {(overview?.pods || []).length === 0 ? (
              <tr>
                <td colSpan={4} className="muted">
                  No active pods
                </td>
              </tr>
            ) : (
              overview.pods.map((p) => (
                <tr key={p.pod_id || p.id}>
                  <td className="mono">{p.pod_id || p.id}</td>
                  <td className="mono">{p.session_id}</td>
                  <td>{p.status || p.state || "—"}</td>
                  <td className="row">
                    <button
                      className="btn btn-danger btn-sm"
                      type="button"
                      onClick={() => podAction(p.pod_id || p.id, "kill")}
                    >
                      Kill
                    </button>
                    <button
                      className="btn btn-ghost btn-sm"
                      type="button"
                      onClick={() => podAction(p.pod_id || p.id, "extend")}
                    >
                      Extend
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>

        <h3 style={{ marginTop: "1.25rem" }}>Receipts</h3>
        <table className="table">
          <thead>
            <tr>
              <th>Receipt</th>
              <th>Decision</th>
              <th>Amount</th>
            </tr>
          </thead>
          <tbody>
            {(overview?.receipts || []).length === 0 ? (
              <tr>
                <td colSpan={3} className="muted">
                  No receipts
                </td>
              </tr>
            ) : (
              overview.receipts.map((r) => (
                <tr key={r.receipt_id}>
                  <td className="mono">{r.receipt_id}</td>
                  <td>{r.decision}</td>
                  <td>{usd(r.amount_minor)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      <section className="panel">
        <h2>Budget policy</h2>
        <p className="lead">JSON policy for this project. Fail-closed by default.</p>
        <form onSubmit={savePolicy}>
          <textarea className="textarea" value={policyText} onChange={(e) => setPolicyText(e.target.value)} />
          <div style={{ marginTop: "0.75rem" }}>
            <button className="btn btn-primary" type="submit">
              Save policy
            </button>
          </div>
        </form>
      </section>
    </main>
  );
}
