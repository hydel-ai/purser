"use client";

import { useCallback, useEffect, useState } from "react";

function usd(minor) {
  if (minor == null || Number.isNaN(Number(minor))) return "—";
  return `$${(Number(minor) / 1_000_000).toFixed(4)}`;
}

function Pill({ state }) {
  const s = state || "normal";
  return <span className={`pill ${s}`}>{s}</span>;
}

export default function DashboardPage() {
  const [sessionId, setSessionId] = useState("");
  const [bootstrap, setBootstrap] = useState(null);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      const qs = sessionId.trim() ? `?session_id=${encodeURIComponent(sessionId.trim())}` : "";
      const res = await fetch(`/api/overview${qs}`, { cache: "no-store" });
      const json = await res.json();
      setData(json);
      setError("");
    } catch (err) {
      setError(err.message || "refresh_failed");
    }
  }, [sessionId]);

  useEffect(() => {
    fetch("/api/bootstrap", { cache: "no-store" })
      .then((r) => r.json())
      .then(setBootstrap)
      .catch((err) => setError(err.message));
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 5000);
    return () => clearInterval(t);
  }, [refresh]);

  const scope = data?.budget?.scopes?.session;
  const origin = typeof window !== "undefined" ? window.location.origin : "https://purser.example";

  async function killPod(id) {
    await fetch(`/api/pods/${encodeURIComponent(id)}/kill`, { method: "POST" });
    await refresh();
  }
  async function extendPod(id) {
    await fetch(`/api/pods/${encodeURIComponent(id)}/extend`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ additional_seconds: 3600 })
    });
    await refresh();
  }

  return (
    <>
      <div className="bg" aria-hidden="true" />
      <header className="top">
        <div className="brand">
          <span className="mark" aria-hidden="true" />
          <div>
            <h1>Purser</h1>
            <p className="tag">Spend authorizer for agents</p>
          </div>
        </div>
        <div className="top-actions">
          <label className="field">
            <span>Session</span>
            <input
              value={sessionId}
              onChange={(e) => setSessionId(e.target.value)}
              placeholder="sess_…"
              onKeyDown={(e) => e.key === "Enter" && refresh()}
            />
          </label>
          <button type="button" className="btn primary" onClick={refresh}>Refresh</button>
        </div>
      </header>

      <main>
        <section className="hero-status">
          <p className="eyebrow">
            {bootstrap?.demo_mode ? "Private dashboard · sample / demo" : "Hosted"}
            {bootstrap?.viewer?.email || bootstrap?.viewer?.name
              ? ` · ${bootstrap.viewer.name || bootstrap.viewer.email}`
              : ""}
          </p>
          <h2>
            {scope ? usd(scope.remaining_minor) + " remaining" : "No session selected"}
            {data?.sample_data ? <span className="sample-banner">sample data</span> : null}
          </h2>
          <p className="sub">
            {scope
              ? `Session limit ${usd(scope.limit_minor)} · held ${usd(scope.held_minor)} · committed ${usd(scope.committed_minor)}`
              : "Point Benten at a self-hosted Purser RunPod proxy, set a budget, done. This private app shows live sample rows until wired to your host."}
          </p>
          {error ? <p className="sub" style={{ color: "var(--danger)" }}>{error}</p> : null}
        </section>

        <section className="grid">
          <article className="panel">
            <header>
              <h3>Live holds</h3>
              <p>Reserved budget not yet committed</p>
            </header>
            {!data?.holds?.length ? (
              <p className="empty">No active holds.</p>
            ) : (
              <table>
                <thead>
                  <tr><th>Hold</th><th>Agent</th><th>Rail</th><th>Granted</th><th>Status</th></tr>
                </thead>
                <tbody>
                  {data.holds.map((h) => (
                    <tr key={h.hold_id}>
                      <td className="mono">{h.hold_id}</td>
                      <td>{h.agent_id}</td>
                      <td>{h.rail}</td>
                      <td className="mono">{usd(h.granted_minor)}</td>
                      <td><Pill state={h.status} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </article>

          <article className="panel">
            <header>
              <h3>RunPod pods</h3>
              <p>Metered GPU leases</p>
            </header>
            {!data?.pods?.length ? (
              <p className="empty">No tracked pods.</p>
            ) : (
              <table>
                <thead>
                  <tr><th>Pod</th><th>$/hr</th><th>Spent</th><th>State</th><th></th></tr>
                </thead>
                <tbody>
                  {data.pods.map((p) => (
                    <tr key={p.pod_id}>
                      <td className="mono">
                        {p.pod_id}
                        <div style={{ color: "var(--muted)", fontSize: "0.78rem" }}>{p.gpu_type_id}</div>
                      </td>
                      <td className="mono">{Number(p.cost_per_hr).toFixed(2)}</td>
                      <td className="mono">{usd(p.checkpointed_minor)}</td>
                      <td><Pill state={p.budget_state} /></td>
                      <td className="row-actions">
                        <button type="button" className="btn ghost" onClick={() => extendPod(p.pod_id)}>Extend 1h</button>
                        <button type="button" className="btn danger" onClick={() => killPod(p.pod_id)}>Kill</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </article>

          <article className="panel">
            <header>
              <h3>Spend &amp; receipts</h3>
              <p>Recent ledger events</p>
            </header>
            {!data?.receipts?.length ? (
              <p className="empty">No receipts yet.</p>
            ) : (
              <table>
                <thead>
                  <tr><th>Decision</th><th>Rail</th><th>Amount</th><th>Receipt</th></tr>
                </thead>
                <tbody>
                  {data.receipts.slice(0, 20).map((r) => (
                    <tr key={r.receipt_id}>
                      <td>{r.decision}</td>
                      <td>{r.rail}</td>
                      <td className="mono">{usd(r.amount_minor)}</td>
                      <td className="mono">{r.receipt_id}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </article>

          <article className="panel">
            <header>
              <h3>Checkpoint signals</h3>
              <p>warn → soft_stop → hard_stop</p>
            </header>
            {!data?.signals?.length ? (
              <p className="empty">No checkpoint signals.</p>
            ) : (
              <table>
                <thead>
                  <tr><th>Kind</th><th>Pod</th><th>Runway</th></tr>
                </thead>
                <tbody>
                  {data.signals.slice(0, 20).map((s) => (
                    <tr key={s.signal_id}>
                      <td><Pill state={s.kind} /></td>
                      <td className="mono">{s.pod_id}</td>
                      <td className="mono">{s.runway_seconds != null ? `${s.runway_seconds}s` : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </article>
        </section>

        <section className="panel quickstart">
          <header>
            <h3>Five-minute Benten hookup</h3>
            <p>Two lines in <code>runpod_ctl.py</code> — run the self-hosted service for live enforcement</p>
          </header>
          <pre className="code">{`GQL_URL = "http://127.0.0.1:8790/runpod/graphql"  # was https://api.runpod.io/graphql
# + header X-Agent-Session: SESSION_ID
# Dashboard (this app): ${origin}`}</pre>
        </section>
      </main>

      <footer>
        <span>Purser {bootstrap?.version || "0.4"} · private Grok Bot sign-in</span>
      </footer>
    </>
  );
}
