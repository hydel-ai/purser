# Edge Cases Matrix

35 concrete edge cases across deployment scenarios S1–S10, mapped to `SPEC.md` v0.1 sections and noting where the current spec is silent or ambiguous.

| ID | Scenario | Edge Case | Expected Spec Behavior | Spec Section / Status |
|---|---|---|---|---|
| EC-01 | S1, S6 | **Estimate too high** (authorize $1.00, actual $0.05) | Commit records $0.05 and releases $0.95 back to all scopes immediately. | §4.2, §5.1 |
| EC-02 | S1, S6 | **Estimate too low on metered LLM rail** (authorize $0.10, actual $0.25) | If `allow_metered_overage: true`, commit records $0.25 + `overage_minor: 0.15`; next authorize sees true spend. | §4.2 (Note: allows single-call overshoot past session limit — see BLINDSPOTS) |
| EC-03 | S4, S9 | **Estimate too low on fixed-price rail** (authorize $0.10 on `x402`/`card`, commit $0.25) | Refused with `409 overage_not_allowed`. | §4.2 |
| EC-04 | S6 | **Streaming LLM response (`stream: true`)** | Proxy must stream SSE chunks, parse final `usage`, and commit real cost rather than failing JSON parse or recording $0. | **Spec is silent** on SSE/streaming accounting mechanics |
| EC-05 | S6 | **Client cancels/disconnects mid-stream** (upstream billed tokens, no final usage chunk arrived) | Client cannot know exact usage; must either commit conservative estimate or release. | **Spec is silent** (releasing undercounts real spend; committing full hold overcounts) |
| EC-06 | S6 | **Upstream omits `usage` field** (e.g., some providers/errors return 200 without usage) | Cannot commit 0 silently; must estimate or keep hold. | **Spec is silent** (cf. `bifrost#9628`) |
| EC-07 | S10 | **Retry after network timeout when `commit` succeeded** | Second `commit` with same `actual_minor` returns `200 OK` idempotently without double-counting. | §4.2 |
| EC-08 | S10 | **`commit` arrives AFTER hold expired, while rail actually charged** | Current spec says `409 invalid_state_transition` on expired hold — **money moved on rail, but ledger records $0!** | §4.2, §5.1 (**Critical gap** — client must fall back to `/v1/report` or spec needs late-commit reconciliation) |
| EC-09 | S3, S10 | **Double reporting via both `commit` AND `/v1/report`** for the same rail transaction | Authorizer has separate `holds` and `reports` tables; same `settlement_ref` or `idempotency_key` could be counted twice! | **Spec is silent** on deduplicating `idempotency_key` / `settlement_ref` across `/v1/authorize` and `/v1/report` |
| EC-10 | S9 | **Partial or full refund after purchase** (negative adjustment) | Need to credit back budget or record refund receipt without allowing negative `actual_minor` abuse. | **Spec is silent** (`amount_minor >= 0` in schema; no `POST /v1/refunds` endpoint) |
| EC-11 | S4 | **Currency/asset conversion rounding** (sub-unit fraction during conversion) | Ceiling integer division so conversion never undercounts spend. | §6.4 |
| EC-12 | S4 | **Exchange rate changes between `authorize` and `commit`** | Commit is in hold's asset; if policy rate changes mid-hold, which rate applies? | **Spec is silent** (should lock rate at `authorize` time) |
| EC-13 | S2, S5 | **Rolling window vs. calendar window boundary** (spending 100% at 23:59:59 UTC and 100% at 00:00:01 UTC) | Rolling window blocks 2x burst; calendar window permits it. | §6.3 |
| EC-14 | S5 | **Sub-agent session inheritance** (child passes valid `parent_session_id` of same principal) | Child draws from root session budget; root kill kills child. | §6.6 |
| EC-15 | S5 | **Cross-principal `parent_session_id` hijack** (Principal B passes Principal A's `session_id`) | Must NOT inherit Principal A's session bucket; isolates to B's own session. | §6.6 |
| EC-16 | S2, S3 | **Multi-scope partial grant** (session has $5 left, org has $0.50 left, request asks for $1.00) | Must refuse whole request with `over_per_org`, reserving $0 in all scopes (no partial grant). | §5.2 |
| EC-17 | S7 | **Time-based spend (hourly GPU pod) outliving hold TTL** (pod runs 4 hours, max hold lease is 15 min) | Hold expires after 15 min while pod keeps accruing hourly charges! | **Spec is silent** on hold renewal (`POST /v1/holds/{id}/extend`) or streaming/metered lease pattern |
| EC-18 | S7 | **Duplicate low-balance webhook triggering double auto top-up** | Idempotency key scoped to trigger prevents second top-up. | §12.2 |
| EC-19 | S7 | **Agent attempts to redirect `prepaid_topup` to attacker account** | Refused via destination lock / recipient allowlist (`recipient_not_allowed`). | §12.2, §8.3 |
| EC-20 | S10 | **Authorizer outage (single point of failure)** | Client fails closed (`503 ledger_unavailable`); zero unbudgeted spend escapes, at cost of availability. | §4.1, §8.3 (tradeoff worth documenting explicitly) |
| EC-21 | S10 | **Client crashes after `authorize` and never calls `commit` or `release`** | Hold expires after `ttl_seconds`; subsequent traffic on the same scope still sees expired hold reclaimed (no TTL reset bug). | §5.2 |
| EC-22 | S10 | **Malicious/buggy client lies about `actual_minor`** (commits `0` after spending $10) | Authorizer cannot verify rail truth without provider webhooks/reconciliation; threat model notes compromised client limitation. | §8.2 (partial mitigation only) |
| EC-23 | S10 | **Multiple authorizer instances writing receipts concurrently** | Independent SQLite DBs fork the hash chain; shared DB needs serialized `seq` + `prev_hash` inside the transaction. | §5.2, §10 (spec does not explicitly require a single serialized chain per ledger) |
| EC-24 | S2, S4 | **Idempotency key reused across two different sessions** | Same key + different `session_id` changes `action_hash` -> `409 idempotency_conflict`. | §4.7 |
| EC-25 | S1, S10 | **Kill switch triggered while holds are in-flight (`held`)** | New `authorize` calls return `403 kill_switch`; in-flight `held` holds can still `commit` unless `void_active_holds: true`. | §4.5 |
| EC-26 | S2 | **Policy budget lowered mid-session** (session already spent $4, operator lowers cap to $3) | Next `authorize` sees `committed ($4) > limit ($3)` -> `remaining = 0`, refused with `over_per_session`. | §6.1, §5.2 |
| EC-27 | S8 | **Prompt-injected agent tries to raise cap via `agent_cap_minor`** | Ignored; effective cap = `min(operator_cap, agent_cap_minor)`. | §6.5 |
| EC-28 | S8 | **Prompt-injected agent pays look-alike EVM address** | Refused with `403 recipient_lookalike` even if prefix/suffix match allowlisted payee. | §8.3 |
| EC-29 | S8 | **Prompt-injected agent grants huge ERC-20 allowance** (`action_kind: "allowance"`) | Allowance counts at full amount against caps; refused if over limit. | §8.3, §5.2 (Note: spec doesn't specify how/when a revoked allowance is released!) |
| EC-30 | S4 | **x402 seller settles payment on-chain but returns HTTP 500 (non-delivery)** | Commit records `actual_minor` (money left wallet!) with `delivery: "not_delivered"` so audit trail shows paid-but-undelivered. | §4.2, §10 |
| EC-31 | S4 | **x402 seller returns inflated 402 price above listed quote** | Pre-flight `authorize` checks against per-payment/session cap, but authorizer doesn't know catalog price unless passed in policy/metadata. | §4.1 (**Spec is silent** on quote-vs-listing verification) |
| EC-32 | S1, S3 | **Shared session between LLM proxy and x402 proxy** | Spend on x402 reduces remaining budget seen by LLM proxy, and vice versa. | §11.2, §5.2 |
| EC-33 | S10 | **Clock skew between client and authorizer** | Authorizer clock is authoritative; client must not compute expiry from local clock if skewed. | §4.7 |
| EC-34 | S9 | **Approval timeout under `+Approvals`** | `pending` hold expires after `approvals.expires_seconds`; late operator approval returns `409`. | §5.1, §9 |
| EC-35 | S1 | **Zero-cost request (`estimated_max_minor: 0` or `actual_minor: 0`)** | Valid non-negative integer; hold granted/committed for 0 and receipted. | §3, §4.1 |
