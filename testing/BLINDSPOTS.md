# Purser v0.1 Blind Spots — Resolved in v0.2

> **Status:** All 8 blind spots discovered during v0.1 simulation have been resolved in **Purser v0.2** (`SPEC.md`, Draft 2020-12 schemas, reference authorizer & OpenAI proxy), verified by **22/22 conformance tests** and **16/16 simulation scenarios** (0 `SPEC_GAP`, 0 `FAIL`).

Findings from simulating 18 scenarios (mock paid tool, x402 seller, card merchant with refunds, hourly GPU provider, fault injection, and real OpenRouter LLM traffic). Normative `SPEC.md` was **not** silently mutated; each gap below includes simulation evidence and a concrete v0.2 proposal.

---

## 1. [RESOLVED in v0.2 — was CRITICAL] Late Commit After Hold Expiry Drops Real Spend to $0 (`EC-08`)
- **What happened in simulation:** A slow paid tool (`delay_ms=1250`) outlived a 1-second hold lease and legitimately charged `300,000` micro-USD. When the client called `POST /v1/holds/{id}/commit`, the authorizer returned `409 invalid_state_transition` because the hold had transitioned to `expired`. Result: **rail charged $0.30, ledger recorded $0.00.**
- **Why it matters:** Slow LLM reasoning turns, 60-second image/video generation, or congested on-chain confirmations routinely exceed short hold leases. Silently dropping settled spend undercounts budgets and breaks audit reconciliation.
- **Proposed v0.2 fix:**
  1. Add `late_commit` semantics to `POST /v1/holds/{id}/commit`: if a hold is `expired` and the client supplies `settlement_ref` proving money actually moved, transition `expired -> committed_late` (or require the client to fall back to `POST /v1/report` with the same `idempotency_key` when commit returns `409 expired`), recording true spend and flagging `breached_scopes` if any limit was crossed.

## 2. [RESOLVED in v0.2 — was CRITICAL] No Lease Renewal for Long-Running Time-Based Spend like Hourly GPU Pods (`EC-17`)
- **What happened in simulation:** A GPU pod rented at $2/hr ticked 6 hours ($12 burned) while `max_lease_seconds` caps any single hold at 15 minutes (900s). There is no protocol way to extend an active hold or stream incremental commits against one pod rental without either letting the hold expire or opening unlinked holds.
- **Why it matters:** Directly affects Arslan's GPU-agent workflow (RunPod / Vast.ai pods billed per hour) and any long-running compute/sandbox session.
- **Proposed v0.2 fix:**
  1. Add `POST /v1/holds/{id}/extend` (`{ additional_ttl_seconds, additional_minor? }`) to atomically renew a lease and optionally top up the reserved amount.
  2. Support incremental metered checkpoints (`POST /v1/holds/{id}/checkpoint` or periodic `/v1/report` linked to a `lease_id`).

## 3. [RESOLVED in v0.2 — was HIGH] No Refund, Credit, or Dispute Adjustment Primitive (`EC-10`)
- **What happened in simulation:** The mock card merchant captured $1.00 and later refunded $0.40. Attempting to record the refund via `POST /v1/report` with `actual_minor: -400000` was rejected with `400` because `amount_minor >= 0` is enforced everywhere. The refunded $0.40 stays permanently burned in the session/monthly ledger.
- **Why it matters:** Card purchases, hotel/flight holds, and escrow/dispute resolutions routinely refund partially or in full. Allowing negative `actual_minor` on `/v1/report` would open an abuse vector for a buggy/compromised client to mint fake budget, so refunds need a dedicated, verifiable primitive.
- **Proposed v0.2 fix:**
  1. Add `POST /v1/refunds` (referencing an existing `hold_id` or `settlement_ref`, capped at `<= original_committed_minor`, authenticated as operator/webhook rather than untrusted agent) writing a `refunded` receipt in the hash chain and optionally crediting back the originating scope(s) per policy (`credit_refunds_to_budget: true|false`).

## 4. [RESOLVED in v0.2 — was HIGH] Cross-Endpoint Idempotency Namespace Split (`EC-09` — Fixed in Reference, Missing in Spec)
- **What happened in simulation:** Calling `POST /v1/authorize` + `commit` with `idempotency_key: K` and then calling `POST /v1/report` with the **same** `idempotency_key: K` and `settlement_ref` counted the spend **twice** (`400,000` instead of `200,000`) because `holds` and `reports` had separate idempotency namespaces.
- **Status:** Fixed in `reference/authorizer.mjs` and added as conformance test #13.
- **Proposed v0.2 fix:** Make §4.7 explicitly mandate a **single shared idempotency namespace** across `/v1/authorize` and `/v1/report` (and optional deduplication on `(rail, settlement_ref)`).

## 5. [RESOLVED in v0.2 — was HIGH] Multi-Instance Receipt Hash-Chain Forking (`EC-23`)
- **What happened in simulation:** Two authorizer instances running against separate local stores both emitted `seq = 1` with `prev_hash = 000...000` and different hashes. Even with a shared Postgres/Redis store, §10 does not explicitly require `seq` + `prev_hash` assignment to be serialized or scoped by `authorizer_id`.
- **Proposed v0.2 fix:** Add `authorizer_id` (or `ledger_id`) to `schemas/receipt.schema.json` and require that either (a) all replicas serialize `(seq, prev_hash)` in one transactional store, or (b) each partition/shard maintains its own `ledger_id` chain so auditors can verify chains without false fork errors.

## 6. [RESOLVED in v0.2 — was MEDIUM] Streaming LLM Accounting & Client Disconnects (`EC-04`, `EC-05`, `EC-06`)
- **What happened in simulation:** Before our fix, `reference/openai-proxy.mjs` called `up.json()` and broke on real OpenRouter `stream: true` SSE responses; we fixed it to inject `stream_options: { include_usage: true }`, stream SSE chunks, and fall back to character-based token estimation if usage is omitted or the caller disconnects mid-stream. However, `SPEC.md` itself is silent on streaming.
- **Proposed v0.2 fix:** Add an informative/normative Streaming Clients note in §4.2 / §11: streaming clients MUST inject usage reporting where supported, MUST commit a conservative fallback estimate (never $0 and never silently release) if tokens were already emitted before a disconnect, and SHOULD set `delivery: "unknown"` when final usage was not received.

## 7. [RESOLVED in v0.2 — was MEDIUM] Metered Single-Call Overshoot Past Hard Cap (`EC-02`)
- **What happened in simulation:** With a $5.00 session cap, a $4.00 LLM hold committed $6.00 (`overage_minor: 2,000,000`), pushing total session spend to $6.00 ($1.00 over the $5.00 cap) because `allow_metered_overage: true` accepts the true billed amount. Subsequent calls are blocked (`remaining: 0`).
- **Why it matters:** On metered LLM APIs, an operator cannot undo tokens already generated if `estimated_max_minor` underestimated `max_tokens` or reasoning tokens.
- **Proposed v0.2 fix:** Make the tradeoff explicit in §5.2: the strict invariant `sum(committed) <= limit` holds for fixed-price rails and pre-call admission, while metered rails can overshoot by up to one in-flight call's estimation error; recommend clients clamp `max_tokens` on the upstream LLM request to fit `granted_minor`.

## 8. [RESOLVED in v0.2 — was MEDIUM] Allowance Lifecycle (Revocation / Expiry) & Exchange-Rate Locking (`EC-12`, `EC-29`)
- **What happened in analysis:** §8.3 requires counting token allowances (`action_kind: "allowance"`) against caps, but `SPEC.md` has no endpoint or transition to release an allowance once the user revokes it on-chain or it expires. Similarly, §6.4 does not specify that asset conversion rates are locked at `authorize` time rather than re-evaluated at `commit`.
- **Proposed v0.2 fix:** Specify rate-locking at `authorize` time in §6.4 and add an allowance revocation/expiry release rule (e.g., `POST /v1/holds/{id}/release` with `reason: "allowance_revoked"` or an explicit `allowance_expires_at`).

---

## Reference Implementation Bugs Fixed During Simulation
1. **`reference/openai-proxy.mjs` (EC-20 — crash on authorizer outage):** Uncaught `fetch()` error crashed the proxy when the authorizer was unreachable instead of failing closed with `503 ledger_unavailable`. **Fixed** + regression test #14 added to `conformance/run.mjs`.
2. **`reference/openai-proxy.mjs` (EC-04 / REAL-02 — streaming & OpenRouter pricing):** Proxy called `up.json()` on SSE streams and did not strip `provider/` prefixes (like `openai/gpt-4o-mini`) or read OpenRouter's exact `usage.cost`. **Fixed** and verified against live OpenRouter streaming traffic.
3. **`reference/authorizer.mjs` (EC-09 — double counting across `commit` + `/v1/report`):** Added cross-table `idempotency_key` deduplication so `/v1/report` never double-counts a hold already authorized/committed. **Fixed** + regression test #13 added to `conformance/run.mjs`.
