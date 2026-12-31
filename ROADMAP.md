# Roadmap

## v0.1 (Completed)
- Normative protocol specification (`SPEC.md`, RFC 2119/8174) with Core + optional profiles (`+Approvals`, `+Treasury`, `+Breakers`, `+Stablecoin`).
- Validated Draft 2020-12 JSON Schemas (`schemas/`) and examples (`examples/`).
- Minimal SQLite-backed Core authorizer and thin OpenAI-compatible proxy (`reference/`).
- 12-test Core conformance suite (`conformance/run.mjs`).

## v0.2 (Completed — Simulation-Hardened Protocol)
- **Late commits (`committed_late`):** Expired holds with `settlement_ref` commit accurately, trip over-cap scopes, and alert operators.
- **Operator/webhook-authenticated refunds (`POST /v1/refunds`):** `refund_crediting: "operator_approval" | "auto"` (safe default: `operator_approval`) with refund-looping guard.
- **Universal long-job safety rails:** `POST /v1/holds/{id}/extend`, `POST /v1/holds/{id}/checkpoint`, `budget_low` / `runway_seconds` warnings (including prepaid GPU balances), and `shutdown_reserve_minor` (`warn → soft_stop → hard_stop`).
- **Per-authorizer receipt chains:** `authorizer_id` on every receipt with serialized `(seq, prev_hash)` per running copy of the referee service.
- **Unified idempotency namespace** across `authorize`, `checkpoint`, `report`, and `refunds`.
- **LLM proxy `max_tokens` derivation** strictly from dollar grants (money-only caps, no separate token cap), normative streaming disconnect accounting, FX rate locking at `authorize`, and allowance revocation release.
- **22-test conformance suite** (22/22 passing) + **16-scenario rail & live OpenRouter simulation harness** (16/16 passing, 0 spec gaps).

## v0.3 (Completed — Durability, PostgreSQL, Receipt Export & Blockchain Profiles)
- **Normative Durability & Storage:** Commit-before-grant fsync/transaction rules, crash recovery, fail-closed `ledger_unavailable`, and multi-instance row-level locking.
- **PostgreSQL storage adapter** alongside SQLite (`PURSER_DATABASE_URL`), verified with full conformance + 2-instance 50-parallel-request concurrency test (0 overspend) + `SIGKILL` crash recovery test.
- **Append-only JSONL receipt export** (S3/R2-compatible layout) + standalone offline verifier (`reference/verify-receipts.mjs`).
- **Optional profiles `+Anchoring`** (hashes-only chain head anchoring with pluggable local/mock writer) and `+Onchain-Enforcement` (ERC-4337/ERC-7579 stolen-key backstop + `kx402` covenant-vault composition).

## v0.4 (Current — RunPod adapter, hosted mode, dashboard)
1. **RunPod GraphQL adapter** (`reference/runpod-proxy.mjs`): authorize `podFindAndDeployOnDemand` against session/agent budget using price-table × max-duration grants; true-up from `costPerHr`; release hold on failed launch (fallback GPU retries); meter via `uptimeInSeconds × costPerHr` checkpoints; configurable warn runway **minutes** (default 10); hard_stop defaults to **`podTerminate`**; durable pod tracking + restart recovery; pass-through keys or held secrets; balance-floor mode (`clientBalance - cap`); max concurrent pods / max wall time.
2. **Hosted mode** (`hosted/server.mjs`): one process serving authorizer + OpenAI proxy + RunPod proxy + dashboard, SQLite or Postgres, multi-tenant operator API keys (`X-Purser-Key`).
3. **Dashboard** (`hosted/public/`): budgets, live holds, spend/receipts, checkpoint signals, kill/extend controls.
4. **Tests:** mocked RunPod GraphQL suite (`testing/runpod/`) covering over-budget refuse, metering, warn→soft_stop→hard_stop terminate, restart recovery, concurrent launch overspend guard — no real RunPod calls.

## Next
1. **Bifrost session-budget bridge:** Integrate `x-bf-session-id <-> X-Agent-Session` so Bifrost's session guard and an external payment proxy share one Purser authorizer.
2. **x402 & MPP egress proxy:** Intercept HTTP `402`, call `POST /v1/authorize` before signing, derive deterministic EIP-3009 nonces from `idempotency_key`, and record `delivery` on commit.
3. **MCP tool wrapper:** Wrap paid MCP tools with automatic `authorize / commit / release`.
4. **`+Approvals` / `+Treasury` / `+Breakers` reference workers** with conformance tests.
