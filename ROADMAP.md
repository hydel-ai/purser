# Roadmap

## Shipped (v0.1–v0.5)
- Core hold/commit protocol, schemas, SQLite + Postgres authorizer, OpenAI proxy, 22-test conformance.
- Long-job rails: extend, checkpoint, `budget_low` / runway, `shutdown_reserve` (`warn → soft_stop → hard_stop`).
- Late commits, operator refunds, per-authorizer receipt chains, crash / multi-instance tests.
- **RunPod GraphQL adapter**, mocked RunPod suite, legacy one-process demo (`start:hosted-legacy`).
- **Hosted product (v0.5):** Auth.js (GitHub/Google + local dev mode), projects, hashed/revocable API keys, per-project authorizer stacks, login dashboard, tenant isolation tests.

## Deferred (cut from the tree for clarity — reintroduce when needed)
- **JSONL receipt export + offline verifier** (`verify-receipts`) and **`+Anchoring`** (chain-head hashes to a pluggable writer) — mock-only weight; receipts already live in durable storage.
- **`+Onchain-Enforcement`** (ERC-4337/7579 stolen-key backstop) — spec-only, no runnable path.
- **`+Approvals` / `+Treasury` / `+Breakers` / `+Stablecoin` workers** — policy hooks exist; dedicated workers + conformance not shipped.
- **x402 / MPP egress proxy**, **MCP tool wrapper**, **Bifrost session-budget bridge**.
- **Teams/orgs, billing, email** — product is single owner per project for now.
- Research dump (`SIGNALS.md`) and the OpenRouter/rail **simulation harness** — useful once, not part of the daily read path.
