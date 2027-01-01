# Purser — Specification v0.4

**Status:** Draft Specification (v0.4, December 2026)  
**Name:** Purser (`purser`)  
**License:** Apache-2.0

## Abstract

**Purser** defines an open, rail-agnostic **spend-authorization protocol** between an agent runtime or gateway (the **client**) and a policy engine (the **authorizer**) that sits in front of any spending rail. Before an agent spends money—whether on LLM tokens, paid MCP tools, x402/MPP stablecoin calls, cards, or prepaid compute top-ups—the client requests an atomic budget hold from the authorizer, executes the rail action only if granted, and then commits actual spend or releases the hold. Purser specifies the wire API, hold state machine, multi-scope budget invariant, machine-readable refusal codes, and hash-chained receipt format. **Purser is not a payment rail, not a custody or key-management system, and not a settlement protocol.** It governs authorization and accounting above whatever rails an operator already uses.

---

## 1. Notational Conventions

The key words **"MUST"**, **"MUST NOT"**, **"REQUIRED"**, **"SHALL"**, **"SHALL NOT"**, **"SHOULD"**, **"SHOULD NOT"**, **"RECOMMENDED"**, **"NOT RECOMMENDED"**, **"MAY"**, and **"OPTIONAL"** in this document are to be interpreted as described in BCP 14 (RFC 2119 and RFC 8174) when, and only when, they appear in all capitals, as shown here.

Sections marked **(Informative)** provide non-normative guidance or ecosystem mappings.

---

## 2. Architecture & Roles

Purser separates *policy ownership*, *spend decision*, *enforcement*, and *settlement* into distinct roles:

| Role | Responsibility | Trust Boundary |
|---|---|---|
| **Operator** | Owns the policy, sets limits, controls the kill switch, and funds rails. The sole authority permitted to raise limits or issue approvals. | Trusted root of policy. |
| **Principal** | The person, tenant, or org on whose behalf the agent acts and whose budget is charged. Often the same entity as the operator. | Accountable party. |
| **Agent** | Software (LLM + harness) that decides when to call tools or pay. | **Untrusted** for policy purposes; may loop or be prompt-injected. |
| **Session** | A single bounded unit of work (run, conversation, job, task) with a stable `session_id`. | Isolation boundary for caps and breakers. |
| **Client** | Enforcement point in front of a rail: an LLM gateway, HTTP/x402 egress proxy, MCP wrapper, or SDK. Calls the authorizer before executing spend. | Semi-trusted; enforces authorizer decisions and propagates identity headers. |
| **Authorizer** | Policy engine and atomic ledger. Evaluates mandates, grants/refuses holds, reconciles commits/releases, and writes append-only receipts. | Trusted policy & accounting boundary. |
| **Rail Adapter** | Downstream execution mechanism (LLM provider API, x402 facilitator, MPP endpoint, Stripe/card processor, GPU provider billing). | Out of scope for Purser; executes only after client receives a hold. |

### Request Flow

```mermaid
sequenceDiagram
    autonumber
    participant Op as Operator
    participant Ag as Agent
    participant Cl as Client (Gateway / Proxy / MCP)
    participant Au as Authorizer (Purser)
    participant Ra as Rail Adapter (LLM / x402 / Card)

    Op->>Au: Configure policy / mandates (out-of-band)
    Ag->>Cl: Request paid action (with X-Agent-Session)
    Cl->>Au: POST /v1/authorize (idempotency_key, estimated_max_minor)
    alt Refused
        Au-->>Cl: 403 { code, retry, message, receipt_id }
        Cl-->>Ag: Refusal (model-readable, do_not_retry)
    else Granted
        Au-->>Cl: 201 { hold_id, granted_minor, expires_at, remaining }
        Cl->>Ra: Execute rail action
        alt Rail succeeds
            Ra-->>Cl: Result + actual cost / usage
            Cl->>Au: POST /v1/holds/{hold_id}/commit (actual_minor)
            Au-->>Cl: 200 { status: committed, remaining, receipt_id }
            Cl-->>Ag: Result + X-Agent-Budget-Remaining
        else Rail fails before money moves
            Ra-->>Cl: Error
            Cl->>Au: POST /v1/holds/{hold_id}/release
            Au-->>Cl: 200 { status: released }
            Cl-->>Ag: Upstream error
        end
    end
```

---

## 3. Data Representation & Units

**Spend is ALWAYS measured and capped in money minor units (e.g., micro-USD).** Upstream billing units such as LLM tokens, GPU seconds, or API credits are strictly provider billing details used to estimate and compute money cost; Purser intentionally has **no separate token cap**.

1. **Monetary amounts** MUST be represented as non-negative **integer minor units** (`int64` / JSON integer in `[0, 2^53 - 1]`) paired with an `asset` and `scale`. Implementations MUST NOT use floating-point arithmetic for budget checks or ledger sums.
2. **Asset identifiers (`asset`)** MUST use either:
   - An uppercase **ISO 4217** 3-letter currency code for fiat units of account (e.g., `USD`, `EUR`), or
   - A colon-delimited **asset identifier** `<SYMBOL>:<chain_namespace>:<chain_ref>` for on-chain assets (e.g., `USDC:eip155:8453` for USDC on Base mainnet, following CAIP-2 chain references).
3. **Scale (`scale`)** is an integer in `[0, 18]` specifying decimal places per major unit: `major_value = amount_minor / 10^scale`. For `USD` and `USDC`, Purser RECOMMENDS `scale = 6` (**micro-USD**, `1 USD = 1,000,000 minor units`) so sub-cent LLM calls (e.g., `$0.000451`) and x402 micro-payments are represented without rounding loss.
4. **Timestamps** MUST be RFC 3339 UTC strings with millisecond precision (e.g., `2026-12-30T22:30:00.000Z`).
5. **Hashes** MUST be lowercase 64-character hex SHA-256 digests computed over canonical JSON (sorted object keys, no insignificant whitespace, UTF-8).

---

## 4. Core Protocol (HTTP + JSON)

All Core endpoints use `Content-Type: application/json`. The normative JSON Schemas live in `schemas/`.

### 4.1 `POST /v1/authorize`

Atomically evaluates policy and reserves `estimated_max_minor` across all applicable budget scopes.

**Request body** (`schemas/authorize-request.schema.json`):

| Field | Type | Required | Description |
|---|---|---|---|
| `idempotency_key` | string (1..256) | REQUIRED | Unique key for this purchase intent. MAY also be sent in the `Idempotency-Key` header; if both are present they MUST match. |
| `session_id` | string (1..256) | REQUIRED* | Stable session identifier. REQUIRED when `policy.require_session_id` is true (default). |
| `parent_session_id` | string | OPTIONAL | Root or parent session ID for sub-agents. |
| `agent_id` | string (1..256) | REQUIRED | Identifier of the acting agent. |
| `principal_id` | string (1..256) | REQUIRED | Identifier of the accountable principal (user/tenant). |
| `rail` | enum | REQUIRED | One of `llm`, `tool`, `x402`, `mpp`, `card`, `prepaid_topup`, `allowance`, `treasury`. |
| `payee` | string | CONDITIONAL | Recipient identifier (hostname, merchant ID, wallet address). REQUIRED for payment rails (`x402`, `mpp`, `card`, `allowance`). |
| `estimated_max_minor` | integer >= 0 | REQUIRED | Upper-bound cost estimate in minor units of `asset`. |
| `asset` | string | REQUIRED | ISO 4217 code or asset identifier. |
| `scale` | integer (0..18) | OPTIONAL | Defaults to the policy's declared scale for `asset`. |
| `ttl_seconds` | integer (1..86400) | OPTIONAL | Requested hold lease duration. The authorizer MUST clamp to `policy.reservations.max_lease_seconds`. |
| `agent_cap_minor` | integer >= 0 | OPTIONAL | Optional per-payment cap supplied by the agent. MUST ONLY lower, never raise, the effective limit (§6.5). |
| `action_kind` | enum | OPTIONAL | `spend` (default), `allowance`, or `subscription`. |
| `metadata` | object | OPTIONAL | Rail-specific context (e.g., model name, tool name). |

**Responses:**
- `201 Created`: New hold created (`schemas/authorize-response.schema.json`): returns `hold_id`, `status` (`"held"`, or `"pending"` under `+Approvals`), `idempotency_key`, `session_id`, `granted_minor`, `asset`, `scale`, `expires_at`, `remaining` (map of scope -> remaining minor units after this hold), `receipt_id`, and `action_hash`.
- `200 OK`: Idempotent replay of an identical request. Returns the original response without creating a second hold.
- `400 Bad Request`: Malformed request, missing `session_id` (`session_required`), or invalid `estimated_max_minor` (`cost_unknown`).
- `403 Forbidden`: Policy refusal (`schemas/error.schema.json`, §7). HTTP `402` is reserved for payment rails (x402/MPP) and MUST NOT be used for Purser refusals.
- `409 Conflict`: `idempotency_key` reused with a different `action_hash` (`idempotency_conflict`).
- `503 Service Unavailable`: Policy or ledger unavailable (`ledger_unavailable`). Authorizers MUST fail closed.

### 4.2 `POST /v1/holds/{hold_id}/commit`

Settles a `held` reservation with actual spend and releases any unused remainder (`granted_minor - actual_minor`).

**Request body:**
- `actual_minor` (integer >= 0, REQUIRED): Actual settled cost in minor units of the hold's asset.
- `settlement_ref` (string, OPTIONAL): Provider request ID, transaction hash, or charge ID.
- `delivery` (enum, OPTIONAL): `delivered` (default), `not_delivered`, `unknown`, or `not_applicable`.

**Overage rules (metered rails):**
- If `actual_minor <= granted_minor`: MUST transition `held -> committed` and return `200 OK` with `released_minor = granted_minor - actual_minor`.
- If `actual_minor > granted_minor`:
  - On metered rails (such as `llm`) where `policy.allow_metered_overage` is true, the authorizer MUST record the full `actual_minor`, set `overage_minor = actual_minor - granted_minor`, write a receipt, and return `200 OK`. Subsequent `authorize` calls will reflect the true committed spend (and refuse if over budget).
  - On fixed-price rails or when `allow_metered_overage` is false, the authorizer MUST return `409 Conflict` (`overage_not_allowed`).
- Calling `commit` again on an already `committed` hold with the same `actual_minor` MUST return `200 OK` idempotently. Calling `commit` on an `expired`, `released`, or `voided` hold MUST return `409 Conflict` (`invalid_state_transition`).

### 4.3 `POST /v1/holds/{hold_id}/release`

Releases an unused `held` reservation in full (e.g., upstream error before money moved).

- **Request body:** `{ "reason": "..." }` (OPTIONAL).
- **Responses:** `200 OK` transitioning `held -> released` (idempotent if already `released`); `409 Conflict` (`invalid_state_transition`) if `committed`, `expired`, or `voided`.

### 4.4 `POST /v1/report`

Records post-hoc spend for rails that cannot pre-authorize (e.g., external metered billing or out-of-band tool callbacks).

- **Request body:** `idempotency_key`, `session_id`, `agent_id`, `principal_id`, `rail`, `actual_minor`, `asset`, optional `payee`, `scale`, `settlement_ref`, `delivery`.
- **Behavior:** MUST atomically add `actual_minor` to committed spend in all applicable scopes, write a `reported` receipt, and return `201 Created` (`200 OK` on idempotent replay) with `{ report_id, status: "recorded", budget_exceeded, breached_scopes, remaining, receipt_id }`. If `budget_exceeded` is true, future `authorize` calls on the breached scope(s) MUST be refused, and the authorizer SHOULD trigger any configured session breaker.

### 4.5 `POST /v1/sessions/{session_id}/kill`

Activates the session kill switch.

- **Request body:** `{ "reason": "...", "void_active_holds": false }` (OPTIONAL).
- **Behavior:** MUST mark `session_id` (and its root/child sessions) as killed so all subsequent `authorize` calls immediately return `403` (`kill_switch`). MUST void any `pending` holds; active `held` holds SHOULD remain settleable so in-flight provider calls reconcile cleanly unless `void_active_holds: true` is specified. Writes a `killed` receipt and returns `200 OK`.

### 4.6 `GET /v1/sessions/{session_id}/budget`

Returns current budget state for `session_id` (optional query params: `agent_id`, `principal_id`, `rail`).

- **Behavior:** MUST expire stale holds before computing totals. Returns `200 OK` with `{ session_id, root_session_id, killed, asset, scale, scopes: { <scope>: { limit_minor, committed_minor, held_minor, remaining_minor } }, updated_at }`.

### 4.7 Idempotency & Clock Rules

- **Idempotency keys** MUST be scoped at least per operator/tenant and retained for at least the longest active period window (or 24 hours minimum). Reusing a key with an identical canonical `action_hash` MUST return the original result; reusing it with a different `action_hash` MUST return `409 Conflict` (`idempotency_conflict`).
- **Clocks:** The authorizer's monotonic/UTC clock is authoritative for hold expiry and period windows. Clients MUST NOT be trusted to backdate timestamps. Hold leases MUST be bounded by `policy.reservations.max_lease_seconds`.

---

## 5. Hold State Machine & Concurrency Guarantees

### 5.1 States and Transitions

A hold has exactly six states:

| State | Counts toward budget? | Terminal? | Meaning |
|---|---|---|---|
| `pending` | Yes (optional under `+Approvals`) | No | Waiting for out-of-band operator approval. |
| `held` | **Yes** (`granted_minor`) | No | Active lease; client may execute rail action. |
| `committed` | **Yes** (`actual_minor`) | Yes | Settled spend recorded; unused remainder released. |
| `released` | No | Yes | Explicitly cancelled before money moved. |
| `expired` | No | Yes | Lease elapsed without commit; budget reclaimed. |
| `voided` | No | Yes | Cancelled by operator kill switch or denial. |

```mermaid
stateDiagram-v2
    [*] --> pending : authorize (approval_required)
    [*] --> held : authorize (auto-approved)
    pending --> held : operator approves (bound action_hash)
    pending --> voided : operator denies / kill_switch
    pending --> expired : approval TTL elapsed
    held --> committed : commit(actual_minor)
    held --> released : release()
    held --> expired : lease TTL elapsed
    held --> voided : kill(void_active_holds=true)
    committed --> [*]
    released --> [*]
    expired --> [*]
    voided --> [*]
```

### 5.2 Budget Invariant & Multi-Scope Atomicity

For every applicable budget scope `S` (session, agent, principal, org, rail) with limit `L_S`, an authorizer MUST maintain the following invariant across all concurrent requests at the time a hold is granted:

```
sum(committed in S) + sum(held in S) + sum(outstanding_allowances in S) + requested_minor <= L_S
```

1. **Multi-scope atomicity:** Checking all applicable scopes and inserting the `held` row MUST execute as a single atomic transaction (e.g., `BEGIN IMMEDIATE` in SQLite, `SERIALIZABLE` or row-locked transaction in Postgres, or atomic Lua script in Redis). If any scope fails, **zero** holds are created in any scope.
2. **No early release:** A hold MUST NOT be released until its matching `committed` spend row is durably written in the same atomic step.
3. **Crash recovery & lease expiry:** Every hold carries an explicit `expires_at`. Stale holds (`expires_at <= now`) MUST be expired independently of other traffic on the same scope—writing new holds to a scope MUST NOT reset the TTL of earlier holds (preventing orphaned holds from permanently locking a team's budget).
4. **Shared state across replicas:** If multiple client or authorizer processes run concurrently, they MUST share a single transactional ledger store. Process-local in-memory counters are non-conformant in multi-replica deployments.

---

## 6. Budget Model

### 6.1 Scopes
An operator policy MAY define limits at any combination of:
- **Per payment** (`per_payment_minor`)
- **Per session** (`per_session_minor`)
- **Per agent** (`agents.<id>.per_day_minor`, etc.)
- **Per principal** (`principals.<id>.per_day_minor`, `per_month_minor`)
- **Per org** (`org.per_month_minor`)
- **Per rail** (`rails.<rail>.per_day_minor`, etc.)

### 6.2 Precedence
When multiple limits apply to the same request, the **most restrictive** limit wins.

### 6.3 Period Windows
- **Rolling windows** (`period_window: "rolling"`, RECOMMENDED) sum spend over `[now - duration, now]`. They prevent the 2x boundary burst possible under tumbling/calendar windows.
- **Calendar windows** (`period_window: "calendar"`) align to UTC day (`00:00:00Z`) or UTC month boundaries. Implementations supporting calendar windows SHOULD document the 2x boundary burst tradeoff.

### 6.4 Currency & Asset Conversion
- A policy declares a single `unit_of_account` and `scale`.
- If a request arrives in another `asset`, the authorizer MUST convert `estimated_max_minor` using the operator-configured rational rate in `policy.assets` with **ceiling integer division** (never rounding spend down).
- If `asset` is not in `policy.assets` and does not match `unit_of_account`, the authorizer MUST fail closed with `403` (`unsupported_asset`).

### 6.5 Agent-Supplied Limits
An agent MAY pass `agent_cap_minor` to voluntarily tighten a single request. The authorizer MUST compute `effective_limit = min(operator_limit, agent_cap_minor)`. An `agent_cap_minor` higher than `operator_limit` MUST be ignored.

### 6.6 Sub-Agents & Attribution
- Sub-agents passing `parent_session_id` inherit the root session's budget **only if** the child's `principal_id` matches the parent session's `principal_id`. This prevents an untrusted child from draining another principal's session budget by guessing a `parent_session_id`.
- Implementations SHOULD allow per-agent daily caps to be tracked independently from the owner's interactive daily cap so one looping background agent does not lock out the owner's other sessions.

---

## 7. Refusal Codes (Normative)

Every refusal MUST return a JSON body conforming to `schemas/error.schema.json`. The `message` field MUST be safe to surface to the model and MUST NOT instruct the model to raise limits, split payments, or switch rails.

| Code | HTTP | Retry | When Emitted | Recommended Model-Facing Text |
|---|---|---|---|---|
| `over_per_payment` | 403 | `do_not_retry` | Request exceeds effective per-payment cap | "This spend exceeds the per-payment limit. Do not retry or split the payment." |
| `over_per_session` | 403 | `do_not_retry` | Session budget exhausted | "Session budget is exhausted. Stop and report progress to the user." |
| `over_per_principal` | 403 | `do_not_retry` | Principal budget exhausted | "User/tenant spending limit reached. Do not retry." |
| `over_per_agent` | 403 | `do_not_retry` | Agent's own period cap exhausted | "This agent's daily budget is exhausted. Stop until the next window." |
| `over_per_day` | 403 | `retry_after` | Rolling/daily cap exhausted | "Daily budget limit reached. Do not retry until the window resets." |
| `over_per_month` | 403 | `retry_after` | Monthly cap exhausted | "Monthly budget limit reached. Do not retry." |
| `over_per_org` | 403 | `do_not_retry` | Org-wide cap exhausted | "Organization budget reached. Stop and notify an operator." |
| `over_per_rail` | 403 | `do_not_retry` | Rail-specific cap exhausted | "Spending limit for this payment rail reached. Do not switch rails to bypass." |
| `loop_detected` | 403 | `do_not_retry` | Session breaker detected repeat/velocity loop | "Repeated or runaway tool/spend loop detected in this session. Halting." |
| `anomaly_hold` | 403 | `wait_for_approval` | Anomalous spend held for operator | "Unusual spend pattern flagged for operator review. Wait for approval." |
| `approval_required` | 403 | `wait_for_approval` | Above auto-approve threshold or open-ended | "Operator approval is required before executing this spend." |
| `approval_denied` | 403 | `do_not_retry` | Operator explicitly denied | "The operator denied this spend. Do not retry." |
| `owner_paused` | 403 | `do_not_retry` | Operator paused session/agent/principal | "Spending is currently paused by the operator. Do not retry." |
| `kill_switch` | 403 | `do_not_retry` | Kill switch active | "Kill switch is active for this session. Halt immediately." |
| `recipient_not_allowed` | 403 | `do_not_retry` | Payee denied or not on allowlist | "Recipient is not permitted by policy. Do not retry." |
| `recipient_lookalike` | 403 | `do_not_retry` | Payee matches prefix/suffix of allowlisted address | "Recipient address looks like a spoofed/poisoned look-alike. Refused." |
| `cost_unknown` | 400/403 | `fix_request` | Missing/invalid cost estimate | "Cost cannot be estimated; failing closed." |
| `unsupported_asset` | 403 | `do_not_retry` | Asset not in policy | "Asset is not permitted by policy." |
| `session_required` | 400 | `fix_request` | Missing `session_id` | "A valid session ID is required for spend authorization." |
| `ledger_unavailable` | 503 | `do_not_retry` | Policy or ledger store unreachable | "Spend authorizer unavailable; failing closed." |
| `idempotency_conflict` | 409 | `fix_request` | Same key reused with different payload | "Idempotency key conflict; use a new key for a new intent." |
| `invalid_state_transition` | 409 | `do_not_retry` | Commit/release on expired/terminal hold | "Hold is no longer active." |
| `overage_not_allowed` | 409 | `do_not_retry` | Actual > granted on non-metered rail | "Actual spend exceeded authorized hold." |
| `do_not_retry` | 400/403 | `do_not_retry` | Generic terminal refusal | "Request refused. Do not retry." |

---

## 8. Threat Model, Security & Privacy Considerations

### 8.1 Assets to Protect
1. Operator funds across all connected rails (API credits, card limits, stablecoin wallets, GPU balances).
2. Availability of unrelated sessions sharing an org API key or wallet.
3. Integrity of the audit trail (receipts) for post-hoc verification and dispute resolution.

### 8.2 Adversaries & Mitigations

| Adversary | Attack / Failure Mode | Purser Mitigation |
|---|---|---|
| **Looping agent** | Unattended retry loop burns tokens or x402 micro-payments overnight. | Session budget cap (§6), session-scoped loop breaker (§12.1), named `do_not_retry` refusals (§7), kill switch (§4.5). |
| **Prompt-injected agent** | Untrusted web/tool content instructs agent to pay an attacker or grant an unlimited token allowance. | Recipient allowlist & look-alike checks (§8.3), allowances counted against caps (§8.3), out-of-band approvals bound to `action_hash` (§9). |
| **Malicious tool / payee** | Address poisoning (planted look-alike in wallet history), 402 price inflation, or non-delivery after settlement. | Never trust wallet history as an allowlist; look-alike detection; separate `delivery` tracking on receipts; deterministic intent idempotency. |
| **Self-escalating agent** | Agent passes higher `agent_cap_minor` or reads an emailed OTP to raise its own cap. | `agent_cap_minor` can only lower (§6.5); policy mutations and approvals MUST occur on an out-of-band channel the agent cannot access (§9). |
| **Concurrent clients / workers** | Parallel workers perform check-then-act and overshoot remaining budget. | Atomic multi-scope reservation (`BEGIN IMMEDIATE` / transactional holds, §5.2). |
| **Compromised client (proxy/gateway)** | Malicious client omits `authorize` calls or forges `actual_minor`. | Partial mitigation only: Purser requires clients to authenticate to the authorizer, and operators SHOULD place the authorizer + rail credentials in a network boundary the agent cannot bypass. A fully compromised client holding raw rail credentials can bypass Purser. |
| **Stolen operator key / root host compromise** | Attacker modifies policy directly or steals funding private keys. | **Explicitly out of scope.** Purser governs untrusted agents, not compromised operators. On-chain vaults or hardware custody are complementary layers. |

- **Stolen agent signing key (on-chain / stablecoin rails):** An attacker who exfiltrates an agent's private key can bypass the HTTP authorizer entirely and broadcast transactions directly to a blockchain. Mitigation: deploy the optional **`+Onchain-Enforcement`** profile (§12.6) using smart-contract wallets or scoped session keys (e.g., ERC-4337 + ERC-7579 spending-limit modules) as a hard on-chain backstop ceiling.

### 8.3 Security Considerations
- **Fail closed:** Any missing policy, unreachable ledger, unpriced model, or unknown asset MUST result in refusal.
- **Allowances count as committed spend:** Token approvals (`action_kind: "allowance"` or `rail: "allowance"`) MUST be counted against caps at their full approved amount until spent, revoked, or expired.
- **Address-poisoning defense:** Authorizers MUST NOT treat addresses found in an agent's past transaction history as trusted. When `recipients.lookalike_check` is enabled, EVM/hex addresses sharing a prefix and suffix with an allowlisted address without matching in full MUST be refused with `recipient_lookalike`.
- **Client authentication:** Production deployments MUST authenticate clients to the authorizer (e.g., mTLS or bearer service tokens) and MUST NOT expose `POST /v1/sessions/{id}/kill` or policy writes to untrusted agent credentials.

### 8.4 Privacy Considerations
- **Minimize PII in receipts:** Receipts SHOULD use opaque identifiers (`principal_id`, `agent_id`, `session_id`) rather than raw emails, names, or prompt contents.
- **Hash-chain vs. erasure:** Because receipts are hash-chained (`prev_hash`), deleting a middle receipt breaks chain verification. Operators subject to data-erasure rules (e.g., GDPR) SHOULD keep PII out of receipts entirely (storing only pseudonymous IDs mapped in a separate erasable table) so the receipt chain remains intact when a user mapping is deleted.
- **Header leakage:** Clients SHOULD strip `X-Agent-*` headers before forwarding requests to external third-party providers unless the provider explicitly participates in Purser session sharing.

---

## 9. Approvals (Profile: `+Approvals`) — deferred

Out-of-band, action-hash-bound approvals (`pending` holds) are defined for a future worker. See `ROADMAP.md`. Core authorizers MAY omit this profile.

---

## 10. Policy File & Receipt Formats

- **Policy file:** Validated by `schemas/policy.schema.json` (JSON Schema Draft 2020-12). Stored and mutated only by the operator.
- **Receipts:** Validated by `schemas/receipt.schema.json` (JSON Schema Draft 2020-12). Every `held`, `committed`, `released`, `expired`, `voided`, `reported`, `refused`, `killed`, and `topup` event MUST append a receipt with monotonic `seq`, `prev_hash` (64 hex zeros for `seq = 1`, otherwise previous receipt's `hash`), and `hash = SHA-256(canonical_json(receipt_without_hash))`.
- **Audit verdicts:** When verifying a settled payment against a mandate, missing or unreadable evidence MUST yield `mandate_check: "unverified"`, never `"holds"`.
- **Delivery separation:** Receipts record `delivery` (`delivered`, `not_delivered`, `unknown`, `not_applicable`) separately from financial settlement so paid-but-undelivered disputes are visible.

---

## 11. HTTP Header Conventions & Ecosystem Mappings

### 11.1 Normative Headers

**Request headers (caller -> client/gateway):**
- `X-Agent-Session`: Session identifier (`session_id`).
- `X-Agent-Id`: Agent identifier (`agent_id`).
- `X-Agent-Principal`: Principal identifier (`principal_id`).
- `X-Agent-Parent-Session`: Root/parent session identifier.
- `X-Agent-Intent`: Idempotency key for one spend intent.

Gateways MUST overwrite or validate identity headers from authenticated context where available; agent-supplied headers MUST NOT raise limits.

**Response headers (client/authorizer -> caller):**
- `X-Agent-Budget-Remaining`: Remaining minor units in the most restrictive scope.
- `X-Agent-Budget-Scope`: Scope name (`session`, `agent`, `day`, `month`, `org`, `rail`).
- `X-Agent-Decision`: `allowed`, `reserved`, `refused`, or `approval_required`.
- `X-Agent-Refusal-Code`: Refusal code from §7 (present when `refused`).
- `X-Agent-Retry`: `do_not_retry`, `retry_after`, `wait_for_approval`, or `fix_request`.
- `X-Agent-Receipt`: `receipt_id`.

### 11.2 Ecosystem Mappings (Informative)

- **Bifrost:** Bifrost already reads `x-bf-session-id`. A client sitting alongside Bifrost can map `x-bf-session-id <-> X-Agent-Session` so Bifrost's LLM guard and an external payment proxy draw on one shared authorizer ledger.
- **LiteLLM:** LiteLLM virtual keys map to `principal_id` or `agent_id`; per-session spend requires propagating `X-Agent-Session` and calling `POST /v1/authorize` before upstream dispatch rather than relying on batched post-hoc spend writes.
- **x402:** An x402 client intercepts HTTP `402 Payment Required`, extracts `amount`, `asset`, and `payTo`, calls `POST /v1/authorize` (`rail: "x402"`) before signing EIP-3009/on-chain authorization, derives a deterministic nonce from `idempotency_key` where supported, and calls `commit` with `settlement_ref = tx_hash` and `delivery` status after the HTTP response returns.
- **MPP (Machine Payments Protocol):** Same pre-flight pattern as x402 (`rail: "mpp"`), mapping the MPP quote amount and recipient into `POST /v1/authorize` before payment execution.

---

## 12. Optional Profiles — deferred

`+Breakers`, `+Treasury`, `+Stablecoin`, `+Anchoring`, and `+Onchain-Enforcement` are sketched in earlier drafts but have no dedicated workers in this tree. Policy schema keys may still appear; behavior beyond Core is not required for conformance. See `ROADMAP.md`.

Prepaid GPU balances are handled in Core via `POST /v1/balances/{id}` + RunPod adapter metering (§15), not a separate treasury worker.

---

## 12.4 v0.2 Normative Protocol Extensions (Core)

The following rules are normative in Purser **v0.2** and supersede any silence or ambiguity in v0.1:

### A. Late Commits After Hold Expiry (`committed_late`)
- `POST /v1/holds/{hold_id}/commit` on a hold in state `expired` **MUST** be accepted when the request includes `settlement_ref` (a non-empty string) or a `proof` object demonstrating that money actually moved on the rail.
- The hold transitions `expired -> committed_late`, and its `actual_minor` **MUST** count against all applicable scopes even if doing so pushes one or more scopes above `limit_minor`.
- If a late commit pushes any scope over its limit, that scope is **tripped** (`budget_state: "hard_stop"`): all subsequent `authorize` requests against that scope **MUST** be refused until an operator intervenes or the period window rolls over.
- A `committed_late` decision **MUST** emit a receipt with `decision: "committed_late"`, `over_limit: true` (when over cap), and `breached_scopes`, and **MUST** record/emit an operator alert (`over_limit_late_commit`).
- A `commit` on an `expired` hold *without* `settlement_ref` or `proof` **MUST** still be rejected with `409 invalid_state_transition`.

### B. Operator-Authenticated Refunds (`POST /v1/refunds`)
- `POST /v1/refunds` records a partial or full refund against a `committed` or `committed_late` hold (referenced by `hold_id` or `settlement_ref`).
- **Authentication boundary:** `POST /v1/refunds` and `POST /v1/refunds/{refund_id}/approve` **MUST** be operator- or rail-webhook-authenticated and **MUST NEVER** be agent-callable. Requests lacking valid operator/webhook credentials (or presenting an agent caller identity) **MUST** be rejected with `403 unauthorized_caller`.
- Cumulative refunds against a hold **MUST NOT** exceed the hold's original `actual_minor`; attempts to exceed it **MUST** be rejected with `409 refund_exceeds_committed`.
- Every refund **MUST** append a `decision: "refunded"` receipt.
- Policy property `refund_crediting: "auto" | "operator_approval"` controls whether refunded amounts return to the originating scope's budget pool:
  - **Safe default: `"operator_approval"`** — prevents refund-looping attacks (where a compromised agent or colluding merchant repeatedly charges and refunds to recycle velocity/cumulative caps). Refunds are recorded with `credit_status: "pending_approval"` and only credit the budget pool after an operator calls `POST /v1/refunds/{refund_id}/approve` (which emits a `decision: "refund_credited"` receipt).
  - **`"auto"`** — credits the budget pool immediately (`credit_status: "credited"`), subject to optional policy ceiling `max_refund_credits_per_day_minor` which automatically downgrades excess daily refund credits to `"pending_approval"` with an operator alert.

### C. Long Jobs & Universal Built-In Safety Rails (All Job Types)
These safety rails apply universally to **all** job types (LLM loops, coding agents, batch pipelines, GPU pods, x402 workflows):
1. **Hold Extension (`POST /v1/holds/{hold_id}/extend`):** Extends an active (`held`) lease's `expires_at` by `additional_ttl_seconds` (bounded per call by `max_lease_seconds`) and optionally increases `granted_minor` by `additional_minor` (checked atomically against all scopes). Emits a `decision: "extended"` receipt.
2. **Incremental Checkpoint Commits (`POST /v1/holds/{hold_id}/checkpoint`):** Commits an incremental `checkpoint_minor` on an active lease without closing it, shifting spend from `held_minor` to `committed_minor` and emitting a `decision: "checkpoint_committed"` receipt.
3. **Universal Low-Budget & Runway Signal (`budget_low`):** When any applicable scope crosses `low_budget_threshold_pct` (percent remaining) or `low_runway_seconds` (estimated seconds remaining at observed burn rate), OR when a registered prepaid balance (`POST /v1/balances/{balance_id}`, e.g. a RunPod GPU balance under `+Treasury`) crosses its threshold, the authorizer **MUST** surface `budget_low: true`, `budget_state`, and `runway_seconds` in responses, emit headers `X-Agent-Budget-Low: true`, `X-Agent-Budget-State`, and `X-Agent-Runway-Seconds`, and emit an optional webhook/alert.
4. **Save-Progress Reserve (`shutdown_reserve_minor`) & Normative Graceful Sequence:**
   - Every scope MAY configure `shutdown_reserve_minor` held back exclusively for graceful exit work.
   - Normative sequence: **`normal` → `warn`** (`budget_low: true`; normal work allowed) **→ `soft_stop`** (new `purpose: "work"` requests refused with `403 budget_soft_stop`, `checkpoint_allowed: true`, `reserve_remaining_minor`; only `purpose: "checkpoint"` or `"shutdown"` requests are admitted against `shutdown_reserve_minor`) **→ `hard_stop`** (reserve exhausted or session killed; ALL requests including `checkpoint` refused with `403 budget_hard_stop` or `kill_switch`).
   - **Threat model:** A misbehaving or prompt-injected agent that falsely tags normal work with `purpose: "checkpoint"` can consume **at most** `shutdown_reserve_minor` (a small, operator-set, non-renewable reserve) and every checkpoint spend is explicitly tagged in the receipt chain.
   - **`+Treasury` Prepaid GPU Tie-In:** For RunPod-style prepaid GPU accounts that terminate pods abruptly on $0 balance, the treasury poller registers the provider balance and hourly burn rate via `POST /v1/balances/{balance_id}`. When runway crosses `low_runway_seconds`, the job receives `X-Agent-Budget-Low: true` and either auto-tops up from the dollar-stable reserve (within `max_draw_per_day_minor`) or enters `soft_stop` so the job can checkpoint model weights before pod termination.

### D. Per-Authorizer Receipt Chains (`authorizer_id`)
- Every receipt **MUST** include `authorizer_id`, identifying the specific authorizer instance (one running copy of the referee service) that produced it.
- Each authorizer instance **MUST** maintain a strictly serialized `(seq, prev_hash)` hash chain scoped to its `authorizer_id`, with `hash = sha256(canonicalJson(receipt_without_hash))`. Multiple running copies therefore never collide or fork at `seq = 1`.

### E. Unified Idempotency Namespace
- `idempotency_key` **MUST** occupy a single shared namespace across `/v1/authorize`, `/v1/holds/{id}/checkpoint`, `/v1/report`, and `/v1/refunds`.
- Replaying the same `idempotency_key` on the same endpoint with an identical payload returns `200 OK` with the original result; a different payload returns `409 idempotency_conflict`. Replaying an already-committed hold's `idempotency_key` on `/v1/report` **MUST** deduplicate (`200 OK`, `deduplicated: true`) and **MUST NOT** double-count spend.

### F. LLM Proxy `max_tokens` Derivation, FX Rate Lock, Allowance Release & Streaming
1. **LLM Per-Call Ceiling:** An LLM proxy **MUST** derive `max_tokens` (or the provider equivalent such as `max_completion_tokens`) from the granted dollar amount and the model's pricing: `floor(((granted_minor - estimated_input_cost_minor) * 1_000_000) / output_price_per_M)`, clamping any caller-supplied `max_tokens` downward so a single call cannot meaningfully exceed its dollar grant. If `granted_minor` cannot cover estimated input cost plus 1 output token, the proxy **MUST** release the hold and return `403 grant_too_small` without calling upstream.
2. **FX Rate Lock:** When `asset !== policy.unit_of_account`, the conversion rate (`rate_to_unit_numerator / rate_to_unit_denominator`) **MUST** be locked onto the hold at `authorize` time and reused for `commit`, `committed_late`, `checkpoint`, and `refund` on that hold.
3. **Allowance Revocation / Expiry Release:** For `action_kind: "allowance"`, calling `POST /v1/holds/{id}/release` with `reason: "allowance_revoked"` or `"allowance_expired"` (or reaching `allowance_expires_at`) releases the hold and appends a `decision: "allowance_released"` receipt.
4. **Streaming LLM Accounting (Normative):** Streaming LLM clients/proxies **MUST** request usage reporting where supported (e.g. `stream_options: { include_usage: true }`) and **MUST** commit a conservative fallback estimate (never `0` and never silently releasing) if any output tokens were emitted before a mid-stream disconnect or omitted usage, setting `delivery: "unknown"` when final usage was not received.


---

## 12.5 Durability & Storage (Core Normative — v0.3)

1. **Commit-Before-Grant:** Durably commit the hold, multi-scope reservation, and receipt (SQLite `WAL` + `synchronous=FULL`, or Postgres `COMMIT`) **before** returning `201 Created`.
2. **Fail-Closed:** Unreachable/failed store → `503` / `ledger_unavailable`. No in-memory fallback.
3. **Crash Recovery:** After restart against the same store, committed/checkpointed/reported/refunded rows and each `authorizer_id` receipt hash chain MUST be intact; expired holds reclaim by wall-clock `expires_at`.
4. **Multi-Instance:** Share one transactional store with sorted row locks / `SERIALIZABLE`, or partition scopes disjointly.

JSONL receipt export and chain-head anchoring are deferred (`ROADMAP.md`).

## 13. Conformance

**Purser Core:** Implements §3–§8, §10–§11, §12.4–§12.5 (Core endpoints, hold state machine, multi-scope invariant, idempotency, fail-closed, agent-cannot-raise-limit, recipient checks, refusal schema, hash-chained receipts, durability) and passes `conformance/run.mjs`. Optional profiles are not required.

## 14. Related Work (Informative)

IETF `draft-xu-agent-spend-guardrails-00` defines a checkout-layer mandate envelope. Purser is a runtime hold/commit wire protocol for concurrent multi-rail metered spend with integer minor units and a runnable conformance suite.

---

## 15. RunPod GraphQL Adapter (Normative for `rail: "gpu"` clients)

**(v0.4)** The reference RunPod proxy (`reference/runpod-proxy.mjs`) is a Purser **client** that sits in front of `https://api.runpod.io/graphql`. Agents opt in by changing their GraphQL endpoint URL and sending `X-Agent-Session` (plus optional `X-Agent-Id` / `X-Agent-Principal`).

### 15.1 Authentication
1. **Pass-through mode (default):** The caller's `Authorization: Bearer <runpod_api_key>` is forwarded upstream unchanged. Purser never logs or persists the key.
2. **Held-key mode:** When the request has no `Authorization` header, the proxy MAY use `PURSER_RUNPOD_API_KEY` (or a per-operator secret). Held keys MUST come from environment/secrets only.

### 15.2 Launch authorization (`podFindAndDeployOnDemand`, `podRentInterruptable`)
1. Before calling RunPod, the proxy MUST `POST /v1/authorize` with `rail: "gpu"`, `payee: "api.runpod.io"`, and `estimated_max_minor` derived from (per-GPU-type price table × gpuCount **+** estimated container/volume disk storage) × configured max wall duration. RunPod's `Pod.costPerHr` is **compute-only**; container and volume disk are billed separately at documented per-GB-month rates (see RunPod pricing). Holds MUST include those disk components from launch input `volumeInGb` / `containerDiskInGb` (and refresh from the pod after create).
2. Compute cost is not known until the mutation response's `costPerHr` returns. The proxy MUST true-up via `POST /v1/holds/{id}/extend` when actual effective hourly (compute + disk) implies a higher grant. If true-up is refused, the proxy MUST terminate/stop the new pod and release the hold.
3. If RunPod returns an error or null pod (e.g. GPU type unavailable), the proxy MUST `release` the hold so a client retry with a fallback GPU type can authorize independently at that type's price.
4. The proxy MUST enforce `max_concurrent_pods` (default 1) per **principal** and against RunPod's live running pod list (§15.7) before authorize.
5. Client headers (`X-Agent-Max-Duration-Seconds`, `X-Agent-Estimated-Max-Minor`, balance-cap) MUST NOT raise policy ceilings; they MAY only tighten them. Optional `maxHourlyRateUsd` MUST refuse (and terminate if already created) when estimate or actual **effective** $/hr exceeds the ceiling.
6. In pass-through mode the proxy MUST retain the caller's API key **in memory only** for pods it launched so background enforcement can terminate them. Keys MUST NEVER be written to disk, SQLite, or logs. After process restart (keys wiped), status/health/dashboard MUST report `enforcement_degraded` and emit an `enforcement_degraded` signal; new launches for that principal MUST be refused until a Bearer key is presented on a non-launch request (`myself` / status) or `PURSER_RUNPOD_API_KEY` (held-key mode) is configured. Hard-stop failures MUST keep the pod tracked, emit `hard_stop_failed`, and retry with exponential backoff — including when a post-launch over-rate terminate fails.

### 15.3 Metering
1. Spend MUST be computed as `ceil((uptimeSeconds / 3600) * effectiveHourly * 10^scale)` minor units where `effectiveHourly = costPerHr + storageHourly(volumeInGb, containerDiskInGb)`, from **fresh** `pod` / `myself` observations. On hard stop / confirmed EXITED, `uptimeSeconds` MUST be at least wall time from `started_at` to the confirmed stop (not only the last polled `uptimeInSeconds` watermark).
2. Incremental spend MUST be recorded with `POST /v1/holds/{id}/checkpoint` (idempotent per uptime watermark).
3. Hold leases MUST be extended periodically so long jobs (0.5–3h) do not expire mid-run.
4. Tracked pods MUST be durable across proxy restarts; on recovery the proxy MUST re-query running pods and resume metering.
5. While running, the proxy MAY compare the sum of tracked effective $/hr to `myself.currentSpendPerHr` (or `spendDetails`) and MUST emit `spend_rate_divergence` when both a configurable absolute and relative threshold are exceeded.

### 15.4 Checkpoint signals & hard stop
1. **Warn runway** is configured in **minutes** (default 10), not only as a dollar threshold. When estimated runway ≤ warn minutes, the proxy MUST emit a `warn` checkpoint signal (webhook and/or `GET /v1/runpod/status`).
2. Soft-stop runway defaults to half the warn minutes (configurable). Soft-stop MUST emit a `soft_stop` signal so the agent can pull partial results (batch jobs have no mid-job resume; anything left on the volume after terminate is lost).
3. At `hard_stop` (budget exhausted, runway ≤ 0, max wall time, balance floor, or operator kill), the proxy MUST default to `podTerminate` (Benten never uses `podStop`). Implementations MAY offer `podStop` via config (`hard_stop_action: "stop"`).
4. After hard stop / client terminate, the proxy MUST `commit` the hold with `settlement_ref: "runpod:{podId}"`.
5. The proxy MUST NOT mark a pod stopped unless RunPod accepted the terminate/stop (or the pod is already absent/EXITED). On failure it MUST surface a `hard_stop_failed` signal and leave the hold active for retry.

### 15.5 Balance-floor mode
When `X-Agent-Balance-Cap-Usd` (or proxy config `balanceCapUsd`) is set, the proxy MUST register `balance_floor_minor = clientBalance_minor - cap_minor` from the launch-time `myself { clientBalance }` read (e.g. cap $8 from $63.85 → floor $55.85), not only after a later client poll. Subsequent metering MUST hard-stop when `clientBalance_minor <= balance_floor_minor`.

### 15.6 Allowlist pass-through
Read-only queries on an allowlist (`myself`, `pod`, `pods`, `gpuTypes`, etc.) MAY be forwarded unchanged (aside from metering side effects on status responses). Launch and stop mutations are special-cased (§15.2–15.4). Any other GraphQL mutation MUST be refused (`operation_not_allowed`) and MUST NOT be forwarded.

### 15.7 Live pod reconciliation
Before each launch authorize and on each meter tick, the proxy MUST query `myself { pods }` and: (a) finalize/commit any tracked pod that is missing or `EXITED` on RunPod (so external kills release holds); (b) count still-running remote pods toward `max_concurrent_pods` even if Purser did not launch them. If the pod-list query fails or is unavailable, launches MUST fail closed (`reconcile_unavailable`). Launch authorization SHOULD be serialized (or equivalently locked) so parallel clients cannot bypass the concurrency cap between reconcile and track.

### 15.8 Billing true-up (provider charge reconciliation)
After each Purser-managed pod ends, the proxy MUST wait a configurable settlement lag (default ~5 minutes; RunPod balance often posts ~3 minutes after terminate) and then reconcile that pod's metered spend against the provider's actual charge **once per pod**:
1. Prefer REST `GET /v2/billing/pods?podId=…` (per-pod `totalAmount` including disk; requires `billing:read`). Validate pod IDs, reject negatives, and require `timeBilledMs` coverage of the run window before finalizing; incomplete data MUST retry (fail closed).
2. Else use `clientBalance` delta from that pod's launch baseline **only** when no other pod/session overlapped the **baseline→settlement** window (not merely the run interval). Snapshot at launch + every poll; a new launch MUST mark existing pending balance settlements ambiguous (and vice versa). Network volumes and serverless are **not detected** — prefer `billing:read`.
3. Record via durable outbox → `POST /v1/report` with `decision: "billing_true_up"` / `billing_unreconciled`. Mark terminal status **only after** the ledger accepts the report (same idempotency key on retry). Do not silently rewrite prior commits. Implausible deltas (over hold/budget tolerance) MUST be `billing_unreconciled`. After a successful positive true-up, immediately enforce breached budgets on siblings.
4. Pass-through API keys MUST remain in memory until settlement completes; after restart, keep pending until a key is rehydrated or a deadline elapses → `missing_runpod_api_key`. Billing HTTP MUST use `upstreamTimeoutMs` (including body read) and MUST run **outside** the launch/meter lock.
5. Provider-specific logic lives behind `reference/provider-billing.mjs` so another provider (e.g. Vast.ai) can plug in later.

---

## 16. Local Hosted Stack & Public Demo (Informative — v0.5)

1. **Zero-config local stack** (`npx @hydel-ai/purser` / `npm run start:hosted`): one process serves the dashboard, authorizer (`/v1/*`), OpenAI proxy (`/openai/v1/*`), and RunPod proxy (`/runpod/*`) with SQLite by default and `examples/policy-default.json`. Port via `PURSER_PORT` / `--port`; policy via `PURSER_POLICY` / `--policy`.
2. **Operator token:** minted per process (or `PURSER_OPERATOR_TOKEN`). Required for kill, balances, refunds, and pod kill/extend. MUST NOT be printed at startup. Upstream provider keys remain pass-through and MUST NOT be persisted.
3. **Public demo site** (`app/`): marketing simulation only. `/api/v1`, `/api/openai`, and `/api/runpod` MUST refuse with `demo_mode`. The live demo drives the real authorizer in memory with fake agents; it MUST NOT accept API keys or proxy real spend.
4. **Hosted multi-tenant product** (Auth.js, projects, `psk_` keys) is deferred — see `ROADMAP.md`.

