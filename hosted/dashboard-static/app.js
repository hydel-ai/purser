const $ = (id) => document.getElementById(id);

function usd(minor) {
  if (minor == null || Number.isNaN(Number(minor))) return "—";
  return `$${(Number(minor) / 1_000_000).toFixed(4)}`;
}

function statePill(state) {
  const s = state || "normal";
  return `<span class="pill ${s}">${s}</span>`;
}

function esc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function authHeaders() {
  const token = $("opToken").value.trim();
  return token ? { "X-Operator-Token": token } : {};
}

async function loadBootstrap() {
  const res = await fetch("/api/bootstrap", { headers: { "Cache-Control": "no-store" } });
  const data = await res.json();
  $("modeLabel").textContent = data.demo_mode ? "Local hosted" : "Hosted";
  $("footerMeta").textContent = `Purser ${data.version}`;
  const origin = location.origin;
  $("quickstartCode").textContent =
`# OpenAI SDK
base_url = "${origin}/openai/v1"
default_headers = {"X-Agent-Session": "sess_demo"}

# RunPod GraphQL
GQL_URL = "${origin}/runpod/graphql"
# headers: Authorization (your key) + X-Agent-Session

# Budget: edit examples/policy-default.json (per_session_minor), restart`;
  return data;
}

function renderHolds(holds) {
  const el = $("holdsTable");
  if (!holds?.length) {
    el.innerHTML = `<p class="empty">No active holds.</p>`;
    return;
  }
  el.innerHTML = `<table>
    <thead><tr><th>Hold</th><th>Agent</th><th>Rail</th><th>Granted</th><th>Status</th></tr></thead>
    <tbody>
      ${holds.map((h) => `<tr>
        <td class="mono">${esc(h.hold_id)}</td>
        <td>${esc(h.agent_id)}</td>
        <td>${esc(h.rail)}</td>
        <td class="mono">${usd(h.granted_minor)}</td>
        <td>${statePill(h.status)}</td>
      </tr>`).join("")}
    </tbody>
  </table>`;
}

function renderPods(pods) {
  const el = $("podsTable");
  if (!pods?.length) {
    el.innerHTML = `<p class="empty">No tracked pods.</p>`;
    return;
  }
  el.innerHTML = `<table>
    <thead><tr><th>Pod</th><th>$/hr</th><th>Spent</th><th>State</th><th></th></tr></thead>
    <tbody>
      ${pods.map((p) => `<tr>
        <td class="mono">${esc(p.pod_id)}<div style="color:var(--muted);font-size:0.78rem">${esc(p.gpu_type_id || "")}</div></td>
        <td class="mono">${Number(p.cost_per_hr).toFixed(2)}</td>
        <td class="mono">${usd(p.checkpointed_minor)}</td>
        <td>${statePill(p.budget_state)}${p.hard_stopped ? " · stopped" : ""}</td>
        <td class="row-actions">
          <button class="btn ghost" data-extend="${esc(p.pod_id)}">Extend 1h</button>
          <button class="btn danger" data-kill="${esc(p.pod_id)}">Kill</button>
        </td>
      </tr>`).join("")}
    </tbody>
  </table>`;

  el.querySelectorAll("[data-kill]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-kill");
      await fetch(`/api/pods/${encodeURIComponent(id)}/kill`, {
        method: "POST",
        headers: authHeaders()
      });
      await refresh();
    });
  });
  el.querySelectorAll("[data-extend]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-extend");
      await fetch(`/api/pods/${encodeURIComponent(id)}/extend`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ additional_seconds: 3600 })
      });
      await refresh();
    });
  });
}

function renderReceipts(receipts) {
  const el = $("receiptsTable");
  if (!receipts?.length) {
    el.innerHTML = `<p class="empty">No receipts yet.</p>`;
    return;
  }
  el.innerHTML = `<table>
    <thead><tr><th>Decision</th><th>Rail</th><th>Amount</th><th>Receipt</th></tr></thead>
    <tbody>
      ${receipts.slice(0, 20).map((r) => `<tr>
        <td>${esc(r.decision || r.status || "—")}</td>
        <td>${esc(r.rail || "—")}</td>
        <td class="mono">${usd(r.amount_minor ?? r.actual_minor ?? r.granted_minor)}</td>
        <td class="mono">${esc(r.receipt_id || "—")}</td>
      </tr>`).join("")}
    </tbody>
  </table>`;
}

function renderSignals(signals) {
  const el = $("signalsTable");
  if (!signals?.length) {
    el.innerHTML = `<p class="empty">No checkpoint signals.</p>`;
    return;
  }
  el.innerHTML = `<table>
    <thead><tr><th>Kind</th><th>Pod</th><th>Runway</th><th>When</th></tr></thead>
    <tbody>
      ${signals.slice(0, 20).map((s) => `<tr>
        <td>${statePill(s.kind)}</td>
        <td class="mono">${esc(s.pod_id)}</td>
        <td class="mono">${s.runway_seconds != null ? `${s.runway_seconds}s` : "—"}</td>
        <td class="mono">${esc(new Date(s.created_at_ms).toLocaleString())}</td>
      </tr>`).join("")}
    </tbody>
  </table>`;
}

async function refresh() {
  const session = $("sessionId").value.trim();
  const qs = session ? `?session_id=${encodeURIComponent(session)}` : "";
  const res = await fetch(`/api/overview${qs}`, {
    headers: { ...authHeaders(), "Cache-Control": "no-store" }
  });
  const data = await res.json();

  const scope = data.budget?.scopes?.session;
  const enf = data.enforcement;
  const degradedBanner = enf?.enforcement_degraded
    ? `<span class="sample-banner">enforcement degraded — missing API key for ${esc((enf.pods_missing_api_key || []).join(", ") || "pod(s)")}; set PURSER_RUNPOD_API_KEY or re-auth via myself/status</span>`
    : "";
  if (scope) {
    $("budgetHeadline").innerHTML =
      `${usd(scope.remaining_minor)} remaining` +
      (data.sample_data ? `<span class="sample-banner">sample data</span>` : "") +
      degradedBanner;
    $("budgetSub").textContent =
      `Session limit ${usd(scope.limit_minor)} · held ${usd(scope.held_minor)} · committed ${usd(scope.committed_minor)}` +
      (data.budget.budget_state ? ` · state ${data.budget.budget_state}` : "");
  } else {
    $("budgetHeadline").innerHTML = "No session selected" + degradedBanner;
    $("budgetSub").textContent = "Enter a session id to inspect live budget, or leave blank for sample/demo rows.";
  }

  renderHolds(data.holds || []);
  renderPods(data.pods || []);
  renderReceipts(data.receipts || []);
  renderSignals(data.signals || []);
}

$("refreshBtn").addEventListener("click", () => refresh());
$("sessionId").addEventListener("keydown", (e) => {
  if (e.key === "Enter") refresh();
});

const saved = localStorage.getItem("purser_op_token");
if (saved) $("opToken").value = saved;
$("opToken").addEventListener("change", () => {
  localStorage.setItem("purser_op_token", $("opToken").value.trim());
});

await loadBootstrap();
await refresh();
setInterval(refresh, 5000);
