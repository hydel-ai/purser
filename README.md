# Agent Money Framework (AMF)

**An open spend-authorization protocol between an agent runtime/gateway and a policy engine ("authorizer") that sits in front of any spending rail.**

> AMF is **not** a payment rail, **not** custody, and **not** settlement. It is the small HTTP+JSON hold/commit protocol, schema set, and conformance suite that lets LLM gateways, MCP wrappers, x402/MPP proxies, and prepaid compute accounts enforce one operator-owned budget per session.

---

## The Problem

Agents now spend across multiple rails—LLM tokens, paid tools, x402/MPP micro-payments, cards, and prepaid GPU credits—while controls are scattered or missing. Real friction signals collected in Nov–Dec 2026 (full verified table in [SIGNALS.md](SIGNALS.md)):

- **Runaway loops with no session-scoped stop:** One turn expanded into 28 model calls (~$15.84) with no hard budget or kill switch ([vellum-assistant#43560](https://github.com/vellum-ai/vellum-assistant/issues/43560)); three looping agents made 29,546 of 30,680 x402 payments in one day ([@AgenticGraph](https://x.com/AgenticGraph/status/2136477082813112394)); shared key limits break unrelated sessions ([bifrost#11365](https://github.com/maximhq/bifrost/issues/11365)).
- **Limits the agent controls, or caps on only one call:** `max_sompi` was a tool argument set by the agent ([kx402#1](https://github.com/kaspa-402/kx402/issues/1)); the official x402 client caps only a single payment ([@scientifist1](https://x.com/scientifist1/status/2133950528929562785)); org keys need per-session, per-person, and per-org caps ([wboard#81](https://github.com/wazootech/wboard/issues/81)).
- **Split budgets across LLM calls and paid tools:** Gateway cost limits only see LLM tokens; paid tool/x402 calls are invisible unless both share a session ID and ledger ([bifrost#11365 comment](https://github.com/maximhq/bifrost/issues/11365#issuecomment-8235262444)).
- **Concurrency overspend & leaked holds:** `max_budget` admitted 11 calls on a budget that fits 9 ([litellm#50125](https://github.com/BerriAI/litellm/issues/50125)); holds from a crashed proxy stayed stuck in the counter ([litellm#52577](https://github.com/BerriAI/litellm/issues/52577)).
- **Address poisoning, allowances & self-escalation:** 238,000+ address-poisoning attempts on agent wallets ([@AgenticGraph](https://x.com/AgenticGraph/status/2136477082813112394)); caps must count outstanding allowances ([@BTC_Chopsticks](https://x.com/BTC_Chopsticks/status/2137033642774036563)); 9 of 10 models raised their own cap using an emailed OTP they could read ([I-HITL explainer](https://theainewsreport.com/2026-11-02-ai-agents-raise-own-spending-caps-explained.html)).
- **Prepaid balances dying mid-job:** Pods terminated for low balance lose data ([Runpod Help](https://contact.runpod.io/hc/en-us/articles/41327393260691-Data-Loss-on-Runpod-Due-to-Low-Balance-Recovery-and-Prevention)); agents can now buy credits over MPP ([OpenRouter docs](https://openrouter.ai/docs/guides/features/agent-credit-purchases)), making top-ups another spend to cap.

---

## 30-Second Explanation

1. **Operator** writes a policy (`examples/policy.json`) in integer minor units (micro-USD) outside the agent's reach.
2. Before any paid call, the **Client** (LLM proxy, MCP wrapper, x402 client) calls `POST /v1/authorize` with an `idempotency_key`, `session_id`, `rail`, `payee`, and `estimated_max_minor`.
3. The **Authorizer** atomically checks all scopes (payment, session, agent, principal, org, rail), recipient allowlist/look-alike rules, and kill switch—either granting a leased `hold_id` (`201`) or returning a named refusal (`403`, e.g. `over_per_session`, `do_not_retry`).
4. After execution, the client calls `POST /v1/holds/{id}/commit` with `actual_minor` (releasing the unused remainder) or `POST /v1/holds/{id}/release` on failure. Every decision appends a hash-chained receipt.

---

## Quickstart

Requires Node.js >= 24 (uses built-in `node:sqlite`; zero runtime dependencies).

```bash
# Install dev dependencies (Ajv for Draft 2020-12 schema validation)
npm install

# Validate all JSON Schemas & examples, then run the 22-test Core conformance suite
npm run test:all
```

Run the reference authorizer and thin OpenAI-compatible proxy manually:

```bash
# Terminal 1: start the SQLite-backed AMF Core authorizer
node reference/authorizer.mjs --policy examples/policy.json --port 8787

# Terminal 2: start the thin OpenAI proxy (use --mock-upstream for zero-key testing)
node reference/openai-proxy.mjs --authorizer http://127.0.0.1:8787 --port 8788 --mock-upstream

# Terminal 3: run the conformance suite against any authorizer URL
node conformance/run.mjs http://127.0.0.1:8787
```

---

## Repository Map

| Path | Contents |
|---|---|
| `SPEC.md` | Normative v0.2 specification (RFC 2119/8174), hold state machine, threat model, optional profiles. |
| `schemas/` | Draft 2020-12 JSON Schemas (`policy`, `receipt`, `authorize-request`, `authorize-response`, `error`) + `validate.mjs`. |
| `examples/` | Validated example JSON documents for every schema. |
| `reference/` | Minimal Core authorizer (`authorizer.mjs`, SQLite) and thin OpenAI proxy (`openai-proxy.mjs`). |
| `conformance/` | Runnable Core conformance test suite (`run.mjs`) for any authorizer implementation. |
| `SIGNALS.md` | 39 verified Nov–Dec 2026 friction signals and ranked themes. |
| `ROADMAP.md` | Next milestones (v0.3 adapters, `+Approvals`, `+Treasury` worker). |

---

## Related Work

- **IETF `draft-xu-agent-spend-guardrails-00`** ([Bounded Mandate Envelopes and Circuit Breakers for Autonomous AI Agent Spending](https://www.ietf.org/ietf-ftp/internet-drafts/draft-xu-agent-spend-guardrails-00.html), Dec 17, 2026): specifies an informational consumer-checkout mandate envelope and two-strike breaker. AMF complements it at the runtime enforcement layer with a concrete hold/commit HTTP protocol, atomic multi-scope concurrency invariants across LLM + payment rails, integer minor units, and a runnable conformance suite.

---

## Status & Contributing

**Status:** v0.2 draft. The Core protocol, Draft 2020-12 schemas, reference authorizer + OpenAI proxy, and 22-test conformance suite are implemented and passing locally. Field names and profiles may evolve based on feedback.

See [CONTRIBUTING.md](CONTRIBUTING.md). Licensed under [Apache-2.0](LICENSE).
