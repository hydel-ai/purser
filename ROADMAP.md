# Roadmap

## Shipped
- Core hold/commit protocol, schemas, SQLite + Postgres authorizer, OpenAI proxy, 22-test conformance.
- Long-job rails: extend, checkpoint, `budget_low` / runway, `shutdown_reserve` (`warn → soft_stop → hard_stop`).
- RunPod GraphQL adapter, mocked suite, one-process hosted stack + dashboard.
- Zero-config CLI (`npx @hydel-ai/purser`) and Dockerfile; public marketing demo site (simulated agents, no sign-in / no real spend).
- LiteLLM callback package under `integrations/litellm/` (`purser-litellm`) — hold before spend for proxy + SDK.

## Deferred
- **Hosted multi-tenant product** (Auth.js, projects, API keys, per-project stacks) — not in tree; revisit when demand is clear.
- **Vast.ai GPU adapter** — plug into `reference/provider-billing.mjs` + a Vast proxy sibling of `runpod-proxy.mjs` (holds, meter, settlement true-up). Interface is in place; do not build until needed.
- JSONL receipt export + offline verifier; `+Anchoring`; `+Onchain-Enforcement`.
- `+Approvals` / `+Treasury` / `+Breakers` / `+Stablecoin` workers.
- x402 / MPP egress proxy, MCP tool wrapper, Bifrost session-budget bridge.
- Upstream `purser-litellm` into LiteLLM as opt-in `litellm/integrations/purser/` + docs page.
