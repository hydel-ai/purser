/**
 * Public marketing demo: drives the real authorizer with fake agents.
 * No provider keys, no upstream calls, no real spend.
 */
import crypto from "node:crypto";
import { createAuthorizer } from "../reference/authorizer.mjs";

const DEMO_TTL_MS = 15 * 60 * 1000;
const MAX_DEMOS = 40;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 40;
const TICK_MS = 900;

const AGENTS = [
  {
    id: "coding_agent",
    label: "Coding agent",
    principal: "demo_owner",
    rail: "llm",
    payee: "api.openai.com",
    blurb: "LLM calls for a refactor"
  },
  {
    id: "research_agent",
    label: "Research agent",
    principal: "demo_owner",
    rail: "x402",
    payee: "0x1111111111111111111111111111111111111111",
    blurb: "x402 tool micropayments"
  },
  {
    id: "gpu_eval",
    label: "GPU eval job",
    principal: "demo_owner",
    rail: "gpu",
    payee: "api.runpod.io",
    blurb: "Fake RunPod pod metering"
  }
];

const g = globalThis;
/** @type {Map<string, object>} */
const demos = (g.__purserDemos ??= new Map());
/** @type {Map<string, number[]>} */
const rates = (g.__purserDemoRates ??= new Map());
/** Serialize step runners per demo so concurrent polls don't interleave. */
const locks = (g.__purserDemoLocks ??= new Map());

function usd(micro) {
  return `$${(Number(micro) / 1_000_000).toFixed(2)}`;
}

function basePolicy(sessionMinor = 2_500_000) {
  return {
    version: "0.3",
    policy_id: "pol_demo",
    unit_of_account: "USD",
    scale: 6,
    assets: {
      USD: { scale: 6, rate_to_unit_numerator: 1, rate_to_unit_denominator: 1 },
      "USDC:eip155:8453": { scale: 6, rate_to_unit_numerator: 1, rate_to_unit_denominator: 1 }
    },
    fail_closed: true,
    require_session_id: true,
    allow_metered_overage: true,
    defaults: {
      per_payment_minor: 1_200_000,
      per_session_minor: sessionMinor,
      per_day_minor: 20_000_000,
      period_window: "rolling",
      count_outstanding_allowances: true,
      low_budget_threshold_pct: 35,
      low_runway_seconds: 120,
      shutdown_reserve_minor: 400_000
    },
    org: { per_month_minor: 90_000_000, period_window: "calendar" },
    principals: {},
    agents: {},
    reservations: { default_lease_seconds: 90, max_lease_seconds: 300, unknown_cost: "refuse" },
    recipients: {
      mode: "allowlist",
      allow: ["api.openai.com", "api.runpod.io", "0x1111111111111111111111111111111111111111"],
      lookalike_check: true,
      trust_history: false
    },
    breakers: { scope: "session", identical_call_threshold: 12, velocity_minor_per_minute: 8_000_000, mode: "block" },
    treasury: { enabled: false },
    kill_switch: { all: false, paused_sessions: [], paused_agents: [], paused_principals: [] },
    refund_crediting: "operator_approval"
  };
}

function pushEvent(demo, event) {
  demo.events.unshift({
    id: crypto.randomBytes(4).toString("hex"),
    at: Date.now(),
    ...event
  });
  if (demo.events.length > 48) demo.events.length = 48;
}

function checkRate(ip) {
  const now = Date.now();
  const hits = (rates.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (hits.length >= RATE_MAX) return false;
  hits.push(now);
  rates.set(ip, hits);
  return true;
}

function gcDemos() {
  const now = Date.now();
  for (const [id, demo] of demos) {
    if (now - demo.touchedAt > DEMO_TTL_MS) {
      demo.authorizer.close?.();
      demos.delete(id);
      locks.delete(id);
    }
  }
  while (demos.size > MAX_DEMOS) {
    const oldest = [...demos.entries()].sort((a, b) => a[1].touchedAt - b[1].touchedAt)[0];
    if (!oldest) break;
    oldest[1].authorizer.close?.();
    demos.delete(oldest[0]);
    locks.delete(oldest[0]);
  }
}

async function withDemoLock(id, fn) {
  const prev = locks.get(id) || Promise.resolve();
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  locks.set(
    id,
    prev.then(() => gate)
  );
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Advance one script beat per poll so phase badges (warn → soft_stop → hard_stop) stay visible. */
async function catchUp(demo) {
  if (demo.finished) return;
  const target = Math.min(9, Math.floor((Date.now() - demo.createdAt) / TICK_MS));
  if (demo.step < target) await runStep(demo);
}

async function authorize(demo, agent, amount, extra = {}) {
  const idem = `demo_${demo.id}_${demo.step}_${crypto.randomBytes(3).toString("hex")}`;
  const out = await demo.authorizer.authorize({
    idempotency_key: idem,
    session_id: demo.sessionId,
    agent_id: agent.id,
    principal_id: agent.principal,
    rail: agent.rail,
    payee: agent.payee,
    estimated_max_minor: amount,
    asset: agent.rail === "x402" ? "USDC:eip155:8453" : "USD",
    purpose: extra.purpose || "work",
    action_kind: extra.action_kind || "payment",
    ttl_seconds: extra.ttl_seconds || 90
  });
  return out;
}

async function refreshBudget(demo) {
  const b = await demo.authorizer.getSessionBudget(demo.sessionId, new URLSearchParams({
    agent_id: AGENTS[0].id,
    principal_id: "demo_owner"
  }));
  demo.budget = b.body || b;
}

function agentState(demo, id) {
  return demo.agents.find((a) => a.id === id);
}

/**
 * One scripted beat using real authorize/commit/release/checkpoint paths.
 */
async function runStep(demo) {
  if (demo.finished) return;
  demo.step += 1;
  const coding = agentState(demo, "coding_agent");
  const research = agentState(demo, "research_agent");
  const gpu = agentState(demo, "gpu_eval");

  try {
    if (demo.step === 1) {
      const a = await authorize(demo, coding, 350_000);
      if (a.status === 201) {
        coding.status = "held";
        coding.hold_id = a.body.hold_id;
        coding.hold_token = a.body.hold_token;
        pushEvent(demo, {
          kind: "held",
          agent: coding.id,
          message: `${coding.label} hold ${usd(a.body.granted_minor)} for chat completion`,
          budget_state: a.body.budget_state
        });
        const c = await demo.authorizer.commitHold(a.body.hold_id, {
          actual_minor: 280_000,
          settlement_ref: "demo_llm_1",
          hold_token: a.body.hold_token
        });
        coding.status = "committed";
        coding.spent_minor += 280_000;
        pushEvent(demo, {
          kind: "committed",
          agent: coding.id,
          message: `Metered ${usd(c.body.actual_minor)} LLM spend`,
          budget_state: c.body.budget_state
        });
      }
    } else if (demo.step === 2) {
      const a = await authorize(demo, research, 220_000, { action_kind: "x402_tool" });
      if (a.status === 201) {
        const c = await demo.authorizer.commitHold(a.body.hold_id, {
          actual_minor: 220_000,
          settlement_ref: "demo_x402_1",
          hold_token: a.body.hold_token
        });
        research.status = "committed";
        research.spent_minor += 220_000;
        pushEvent(demo, {
          kind: "committed",
          agent: research.id,
          message: `x402 tool paid ${usd(220_000)}`,
          budget_state: c.body.budget_state
        });
      }
    } else if (demo.step === 3) {
      const a = await authorize(demo, gpu, 900_000, {
        action_kind: "runpod.podFindAndDeployOnDemand",
        ttl_seconds: 120
      });
      if (a.status === 201) {
        gpu.status = "running";
        gpu.hold_id = a.body.hold_id;
        gpu.hold_token = a.body.hold_token;
        gpu.pod_id = `pod_demo_${demo.id.slice(0, 6)}`;
        pushEvent(demo, {
          kind: "held",
          agent: gpu.id,
          message: `Pod ${gpu.pod_id} authorized ${usd(a.body.granted_minor)}`,
          budget_state: a.body.budget_state
        });
      } else {
        pushEvent(demo, {
          kind: "refused",
          agent: gpu.id,
          message: a.body?.message || "GPU authorize refused",
          code: a.body?.code
        });
      }
    } else if (demo.step === 4 && gpu.hold_id) {
      const cp = await demo.authorizer.checkpointHold(
        gpu.hold_id,
        { checkpoint_minor: 350_000, settlement_ref: "demo_gpu_cp1", hold_token: gpu.hold_token },
        `cp_${demo.step}`
      );
      if (cp.status === 200 || cp.status === 201) {
        gpu.spent_minor = Math.max(gpu.spent_minor, 350_000);
        pushEvent(demo, {
          kind: "checkpoint",
          agent: gpu.id,
          message: `Pod checkpoint metered ${usd(350_000)}`,
          budget_state: cp.body.budget_state
        });
      }
    } else if (demo.step === 5) {
      const a = await authorize(demo, coding, 400_000);
      if (a.status === 201) {
        const c = await demo.authorizer.commitHold(a.body.hold_id, {
          actual_minor: 360_000,
          settlement_ref: "demo_llm_2",
          hold_token: a.body.hold_token
        });
        coding.spent_minor += 360_000;
        pushEvent(demo, {
          kind: "committed",
          agent: coding.id,
          message: `Second LLM call ${usd(360_000)}`,
          budget_state: c.body.budget_state,
          budget_low: c.body.budget_low
        });
        if (c.body.budget_low || c.body.budget_state === "warn") {
          demo.phase = "warn";
          pushEvent(demo, {
            kind: "warn",
            agent: coding.id,
            message: "budget_low — runway thinning; agents should checkpoint"
          });
        }
      }
    } else if (demo.step === 6 && gpu.hold_id) {
      const cp = await demo.authorizer.checkpointHold(
        gpu.hold_id,
        { checkpoint_minor: 550_000, settlement_ref: "demo_gpu_cp2", hold_token: gpu.hold_token },
        `cp_${demo.step}`
      );
      if (cp.status === 200 || cp.status === 201) {
        gpu.spent_minor = Math.max(gpu.spent_minor, 550_000);
        demo.phase = cp.body.budget_state === "soft_stop" || cp.body.budget_state === "hard_stop"
          ? cp.body.budget_state
          : demo.phase === "warn" ? "warn" : (cp.body.budget_state || demo.phase);
        pushEvent(demo, {
          kind: "checkpoint",
          agent: gpu.id,
          message: `Pod checkpoint ${usd(550_000)} — state ${cp.body.budget_state || "ok"}`,
          budget_state: cp.body.budget_state
        });
      }
    } else if (demo.step === 7) {
      const a = await authorize(demo, research, 300_000, { action_kind: "x402_tool" });
      if (a.status === 201) {
        await demo.authorizer.commitHold(a.body.hold_id, {
          actual_minor: 300_000,
          settlement_ref: "demo_x402_2",
          hold_token: a.body.hold_token
        });
        research.spent_minor += 300_000;
        pushEvent(demo, {
          kind: "committed",
          agent: research.id,
          message: `Another x402 call ${usd(300_000)}`,
          budget_state: a.body.budget_state
        });
      } else {
        demo.phase = a.body?.budget_state || "soft_stop";
        pushEvent(demo, {
          kind: "refused",
          agent: research.id,
          message: a.body?.message || "Research spend refused",
          code: a.body?.code,
          budget_state: a.body?.budget_state
        });
      }
    } else if (demo.step === 8 && gpu.hold_id && gpu.status === "running") {
      // Soft-stop beat (own tick so the UI can show soft_stop before hard_stop).
      const probe = await authorize(demo, gpu, 200_000, {
        action_kind: "runpod.meter",
        purpose: "work"
      });
      demo.phase = probe.body?.budget_state === "hard_stop" ? "soft_stop" : (probe.body?.budget_state || "soft_stop");
      if (probe.status !== 201) {
        pushEvent(demo, {
          kind: "soft_stop",
          agent: gpu.id,
          message: `soft_stop — non-checkpoint work refused (${probe.body?.code || "budget"})`,
          code: probe.body?.code
        });
      } else {
        await demo.authorizer.releaseHold(probe.body.hold_id, {
          reason: "demo_soft_stop_probe",
          hold_token: probe.body.hold_token
        });
        demo.phase = "soft_stop";
        pushEvent(demo, {
          kind: "soft_stop",
          agent: gpu.id,
          message: "soft_stop — pausing non-essential work before hard_stop"
        });
      }
    } else if (demo.step === 9 && gpu.hold_id) {
      const c = await demo.authorizer.commitHold(gpu.hold_id, {
        actual_minor: Math.max(gpu.spent_minor, 700_000),
        settlement_ref: `runpod:${gpu.pod_id}`,
        delivery: "delivered",
        hold_token: gpu.hold_token
      });
      gpu.status = "terminated";
      gpu.spent_minor = c.body?.actual_minor || gpu.spent_minor;
      demo.phase = "hard_stop";
      pushEvent(demo, {
        kind: "hard_stop",
        agent: gpu.id,
        message: `Pod ${gpu.pod_id} terminated — hard_stop after final meter ${usd(gpu.spent_minor)}`,
        budget_state: "hard_stop"
      });
      const a = await authorize(demo, coding, 250_000);
      demo.finished = true;
      if (a.status !== 201) {
        pushEvent(demo, {
          kind: "refused",
          agent: coding.id,
          message: `Further LLM call refused — ${a.body?.code || "budget_hard_stop"}`,
          code: a.body?.code,
          budget_state: a.body?.budget_state || "hard_stop"
        });
      } else {
        await demo.authorizer.releaseHold(a.body.hold_id, {
          reason: "demo_complete",
          hold_token: a.body.hold_token
        });
        pushEvent(demo, {
          kind: "done",
          agent: coding.id,
          message: "Demo complete — reset or nudge a budget to replay"
        });
      }
    } else if (demo.step >= 9) {
      demo.finished = true;
      demo.phase = "hard_stop";
    }
  } catch (err) {
    pushEvent(demo, { kind: "error", message: err.message || "demo step failed" });
  }

  await refreshBudget(demo).catch(() => {});
}

async function createDemoInstance(id) {
  const policy = basePolicy(2_500_000);
  const authorizer = createAuthorizer({
    policy,
    dbPath: ":memory:",
    authorizerId: `authz_demo_${id.slice(0, 10)}`,
    operatorToken: `op_demo_${crypto.randomBytes(12).toString("hex")}`
  });
  await authorizer.init();
  const demo = {
    id,
    policy,
    authorizer,
    sessionId: `sess_demo_${id}`,
    step: 0,
    phase: "running",
    finished: false,
    rogue: false,
    createdAt: Date.now(),
    touchedAt: Date.now(),
    events: [],
    agents: AGENTS.map((a) => ({
      ...a,
      status: "idle",
      spent_minor: 0,
      hold_id: null,
      hold_token: null,
      pod_id: null
    })),
    budget: null
  };
  pushEvent(demo, {
    kind: "start",
    message: `Session ${demo.sessionId} — ${usd(policy.defaults.per_session_minor)} session budget`
  });
  await refreshBudget(demo);
  return demo;
}

export function clientIp(headers) {
  const xf = String(headers.get?.("x-forwarded-for") || headers["x-forwarded-for"] || "")
    .split(",")[0]
    .trim();
  return xf || String(headers.get?.("x-real-ip") || headers["x-real-ip"] || "local");
}

function reclaimSlot() {
  // Prefer finished demos, then oldest touched — keeps live sessions when capacity is tight.
  const ranked = [...demos.entries()].sort((a, b) => {
    const af = a[1].finished ? 0 : 1;
    const bf = b[1].finished ? 0 : 1;
    if (af !== bf) return af - bf;
    return a[1].touchedAt - b[1].touchedAt;
  });
  const victim = ranked[0];
  if (!victim) return false;
  victim[1].authorizer.close?.();
  demos.delete(victim[0]);
  locks.delete(victim[0]);
  return true;
}

export async function getOrCreateDemo(demoId, ip, { mutate = false } = {}) {
  gcDemos();
  if (mutate && !checkRate(ip)) {
    return { error: { status: 429, code: "rate_limited", message: "Too many demo actions. Wait a minute." } };
  }
  let id = demoId;
  if (!id || !demos.has(id)) {
    // Creating a session is expensive — rate-limit even read-only first hits (bots/pollers).
    if (!checkRate(ip)) {
      return { error: { status: 429, code: "rate_limited", message: "Too many demo actions. Wait a minute." } };
    }
    if (demos.size >= MAX_DEMOS && !reclaimSlot()) {
      return { error: { status: 503, code: "demo_capacity", message: "Demo capacity full — try again shortly." } };
    }
    id = crypto.randomBytes(8).toString("hex");
    const demo = await createDemoInstance(id);
    demos.set(id, demo);
  }
  const demo = demos.get(id);
  demo.touchedAt = Date.now();
  await withDemoLock(id, () => catchUp(demo));
  return { demo };
}

export async function demoAction(demoId, ip, action, payload = {}) {
  const got = await getOrCreateDemo(demoId, ip, { mutate: true });
  if (got.error) return got;
  let { demo } = got;

  return withDemoLock(demo.id, async () => {
    if (action === "reset") {
      demo.authorizer.close?.();
      demos.delete(demo.id);
      const fresh = await createDemoInstance(demo.id);
      demos.set(demo.id, fresh);
      demo = fresh;
      pushEvent(demo, { kind: "reset", message: "Demo reset — fresh ledger" });
    } else if (action === "rogue") {
      await catchUp(demo);
      demo.rogue = true;
      const coding = agentState(demo, "coding_agent");
      const a = await authorize(demo, coding, 5_000_000);
      if (a.status === 201) {
        await demo.authorizer.releaseHold(a.body.hold_id, {
          reason: "rogue_cancelled",
          hold_token: a.body.hold_token
        });
        pushEvent(demo, {
          kind: "rogue",
          agent: coding.id,
          message: "Rogue ask authorized unexpectedly — releasing hold"
        });
      } else {
        pushEvent(demo, {
          kind: "rogue",
          agent: coding.id,
          message: `Rogue agent blocked — ${a.body?.code || "refused"} (${a.body?.message || "over budget"})`,
          code: a.body?.code,
          budget_state: a.body?.budget_state
        });
      }
      await refreshBudget(demo).catch(() => {});
    } else if (action === "budget") {
      const dollars = Number(payload.session_dollars);
      if (!Number.isFinite(dollars) || dollars < 0.5 || dollars > 20) {
        return { error: { status: 400, code: "invalid_budget", message: "session_dollars must be between 0.5 and 20" } };
      }
      const minor = Math.round(dollars * 1_000_000);
      demo.policy.defaults.per_session_minor = minor;
      pushEvent(demo, {
        kind: "budget",
        message: `Session budget set to ${usd(minor)} (applies to new authorizes)`
      });
      await refreshBudget(demo).catch(() => {});
    } else if (action === "tick") {
      await runStep(demo);
    } else {
      return { error: { status: 400, code: "unknown_action", message: `Unknown action ${action}` } };
    }

    demo.touchedAt = Date.now();
    return { demo };
  });
}

export function destroyDemo(demoId) {
  const demo = demos.get(demoId);
  if (!demo) return;
  demo.authorizer.close?.();
  demos.delete(demoId);
  locks.delete(demoId);
}

export function serializeDemo(demo) {
  const session = demo.budget?.scopes?.session || {};
  return {
    demo_id: demo.id,
    session_id: demo.sessionId,
    phase: demo.phase,
    finished: demo.finished,
    step: demo.step,
    session_limit_minor: Number(session.limit_minor || demo.policy.defaults.per_session_minor),
    session_committed_minor: Number(session.committed_minor || 0),
    session_held_minor: Number(session.held_minor || 0),
    budget_state: demo.budget?.budget_state || demo.phase,
    agents: demo.agents.map((a) => ({
      id: a.id,
      label: a.label,
      blurb: a.blurb,
      rail: a.rail,
      status: a.status,
      spent_minor: a.spent_minor,
      pod_id: a.pod_id
    })),
    events: demo.events.slice(0, 24)
  };
}

export const DEMO_MODE = true;
