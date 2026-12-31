"use client";

import { useEffect, useState } from "react";

function usd(micro) {
  return `$${(Number(micro || 0) / 1_000_000).toFixed(2)}`;
}

function phaseLabel(phase) {
  if (phase === "warn") return "budget_low / warn";
  if (phase === "soft_stop") return "soft_stop";
  if (phase === "hard_stop") return "hard_stop";
  if (phase === "running") return "running";
  return phase || "—";
}

export default function DemoPanel() {
  const [state, setState] = useState(null);
  const [err, setErr] = useState("");
  const [budgetInput, setBudgetInput] = useState("2.50");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    async function pull() {
      try {
        const res = await fetch("/api/demo", { cache: "no-store" });
        const data = await res.json();
        if (!alive) return;
        if (!res.ok) {
          setErr(data.message || data.code || "demo unavailable");
          return;
        }
        setState(data);
        setErr("");
      } catch (e) {
        if (alive) setErr(e.message || "network error");
      }
    }
    pull();
    const t = setInterval(pull, 1000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  async function act(action, extra = {}) {
    setBusy(true);
    try {
      const res = await fetch("/api/demo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...extra })
      });
      const data = await res.json();
      if (!res.ok) {
        setErr(data.message || data.code || "action failed");
        return;
      }
      setState(data);
      setErr("");
    } catch (e) {
      setErr(e.message || "action failed");
    } finally {
      setBusy(false);
    }
  }

  const limit = state?.session_limit_minor || 0;
  const used = (state?.session_committed_minor || 0) + (state?.session_held_minor || 0);
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;

  return (
    <section className="demo" aria-live="polite">
      <div className="demo-head">
        <div>
          <p className="eyebrow">Live demo · real authorizer · no real spend</p>
          <h2>Watch agents hit the budget wall</h2>
        </div>
        <span className={`phase phase-${state?.phase || "running"}`}>{phaseLabel(state?.phase)}</span>
      </div>

      <div className="meter" title={`${usd(used)} of ${usd(limit)}`}>
        <div className="meter-fill" style={{ width: `${pct}%` }} />
      </div>
      <p className="meter-label">
        Session {usd(used)} / {usd(limit)}
        {state?.session_held_minor ? ` · held ${usd(state.session_held_minor)}` : ""}
      </p>

      <ul className="agent-list">
        {(state?.agents || []).map((a) => (
          <li key={a.id}>
            <div>
              <strong>{a.label}</strong>
              <span className="muted"> · {a.blurb}</span>
            </div>
            <div className="agent-meta">
              <span className="mono">{a.status}</span>
              <span className="mono">{usd(a.spent_minor)}</span>
            </div>
          </li>
        ))}
      </ul>

      <ol className="event-list">
        {(state?.events || []).slice(0, 10).map((e) => (
          <li key={e.id} className={`ev ev-${e.kind}`}>
            <span className="ev-kind">{e.kind}</span>
            <span>{e.message}</span>
          </li>
        ))}
      </ol>

      <div className="demo-controls">
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => act("reset")}>
          Reset
        </button>
        <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => act("rogue")}>
          Make an agent go rogue
        </button>
        <label className="budget-edit">
          <span className="muted">Budget $</span>
          <input
            type="number"
            min="0.5"
            max="20"
            step="0.5"
            value={budgetInput}
            onChange={(e) => setBudgetInput(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={() => act("budget", { session_dollars: Number(budgetInput) })}
          >
            Apply
          </button>
        </label>
      </div>
      {err ? <p className="demo-error">{err}</p> : null}
    </section>
  );
}
