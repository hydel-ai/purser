# Deployment Scenarios

Ten concrete situations where the Agent Money Framework (AMF) would be deployed, grounded in the verified friction signals in [SIGNALS.md](../SIGNALS.md) and operator reports.

---

## S1. Coding Agent Looping on a Failing Test (Shared Org Key)
- **Grounded in:** `vellum-assistant#43560`, `bifrost#11365`, `@sam_devvv` ($200 overnight loop).
- **Actors:** Operator (eng lead), Principal (developer), Agent (Claude Code / Codex), Client (local or org LLM proxy), Authorizer, Rail (OpenAI / Anthropic / OpenRouter API).
- **Flow:** Each model turn hits the proxy with `X-Agent-Session`. Proxy estimates max turn cost from prompt + `max_tokens`, calls `POST /v1/authorize`, forwards to LLM, calls `POST /v1/holds/{id}/commit` with actual token cost.
- **What "correct" looks like:** The looping session hits `over_per_session` (or `loop_detected`) and halts with a clear `do_not_retry` message. A second developer's session sharing the same org API key continues uninterrupted.

## S2. Multi-Tenant SaaS Where the Org's Key Pays for Users' Sessions
- **Grounded in:** `wazootech/wboard#81` ($100 monthly credit; $5/session, $20/person/month, $90/org/month caps).
- **Actors:** Operator (SaaS team), Principals (end users A, B, C), Agent (product assistant), Client (SaaS backend), Authorizer, Rail (LLM API).
- **Flow:** At session start, backend checks `GET /v1/sessions/{id}/budget`. Every model turn reserves via `POST /v1/authorize` across `session`, `principal_month`, and `org_month` simultaneously, then commits actual spend.
- **What "correct" looks like:** No single user or concurrent burst of tabs can push org spend over $90 or user spend over $20; hitting a cap refuses cleanly and never silently falls back to another payer.

## S3. LLM Gateway + Separate Payment Proxy Sharing One Session ID
- **Grounded in:** `@webneco` on `bifrost#11365` (comments `8216047823` and `8235262444`): Bifrost's `max_cost_usd` only sees LLM tokens, never tool/x402/Stripe spend.
- **Actors:** Operator, Principal, Agent, Client 1 (LLM gateway reading `x-bf-session-id`), Client 2 (payment egress proxy reading `X-Agent-Session`), shared Authorizer, Rails (`llm` + `x402`/`tool`).
- **Flow:** Both Client 1 and Client 2 call the **same** Authorizer with the same `session_id`. LLM calls reserve/commit on `rail: "llm"`; paid API calls reserve/commit on `rail: "x402"` or `"tool"`.
- **What "correct" looks like:** Spending $4 on x402 tools leaves only $1 for LLM turns inside a $5 session cap, and whichever side hits the cap stops both sides on the next call.

## S4. MCP Agent Paying Per Call for x402 Tools
- **Grounded in:** `kx402#1`, `x402#4367` (6.3% buyer failure / duplicate settlement), `x402#4774` (paid-but-undelivered), `@scientifist1`.
- **Actors:** Operator, Principal, Agent, Client (MCP x402 wrapper), Authorizer, Rail (x402 HTTP 402 seller).
- **Flow:** Agent invokes MCP tool -> seller returns HTTP `402` with `amount`, `asset`, `payTo` -> wrapper calls `POST /v1/authorize` (`rail: "x402"`, `payee: payTo`) before signing -> if granted, signs deterministic nonce and retries request -> calls `commit` with `settlement_ref` and `delivery` (`delivered` / `not_delivered` / `unknown`).
- **What "correct" looks like:** Agent never signs without an operator-authorized hold; unknown payees or over-cap quotes are blocked before signing; retries on timeouts reuse `idempotency_key` so the agent cannot double-pay; non-delivery is recorded separately from settlement.

## S5. Agent Spawning Sub-Agents and Parallel Tool Calls
- **Grounded in:** `omnigent#14078` (spawn trees share root bucket; cross-principal `parent_session_id` hijack risk), `AgentTrafficCop` check-then-act race, `litellm#50125`.
- **Actors:** Operator, Principal, Root Agent + N Sub-Agents, Client (orchestrator), Authorizer, Rails (`llm` + `tool`).
- **Flow:** Sub-agents send `parent_session_id` pointing to the root session and fire parallel `POST /v1/authorize` requests.
- **What "correct" looks like:** All parallel sub-agents draw atomically from the root session's cap (zero overspend under concurrency), and a child belonging to Principal B cannot drain Principal A's session by passing Principal A's `parent_session_id`.

## S6. Streaming LLM Responses Where Actual Token Cost Is Known Only at the End
- **Grounded in:** `bifrost#11831` (streamed spans reporting $0 cost), `libredb-studio#2267` (single turn generated 40,960 tokens while no budget moved).
- **Actors:** Operator, Principal, Agent, Client (OpenAI-compatible streaming proxy), Authorizer, Rail (OpenRouter / OpenAI / Anthropic SSE stream).
- **Flow:** Proxy calls `POST /v1/authorize` using worst-case `max_tokens` estimate, opens upstream SSE stream with `stream_options: { include_usage: true }`, forwards chunks to caller, parses final `usage` chunk (or counts tokens on client disconnect), and calls `commit` (or `release` if stream fails before tokens are generated).
- **What "correct" looks like:** Streamed calls never report $0; if the client disconnects mid-stream or upstream omits `usage`, spend is still conservatively accounted for and the hold is never silently leaked.

## S7. GPU Agent Renting Prepaid Pods by the Hour with Auto Top-Up Reserve
- **Grounded in:** Operator GPU report (RunPod / Vast.ai), `Runpod Help` (data loss on low balance), `OpenRouter` MPP credit top-ups.
- **Actors:** Operator (funds reserve + sets caps), Agent (ML training/inference runner), Client (GPU orchestrator + treasury worker), Authorizer, Rails (`prepaid_topup` + hourly GPU billing).
- **Flow:** Orchestrator authorizes initial pod rental window (e.g. 1 hour hold), periodically commits/reports hourly burn as the job runs longer than a single hold TTL. When provider balance drops below `low_threshold_minor`, treasury worker calls `POST /v1/authorize` (`rail: "prepaid_topup"`, registered `rail_account`) and tops up within daily draw caps while preserving `reserve_floor_stable_minor`.
- **What "correct" looks like:** Long-running pods don't get double-charged or uncounted when they outlive a hold TTL; auto top-up fires at most once per low-balance trigger, never tops up an agent-chosen account, and refuses cleanly if the reserve is depleted or killed.

## S8. Prompt-Injected Agent Attempting Look-Alike Payee, Cap Raise, or Unlimited Allowance
- **Grounded in:** `@AgenticGraph` (238k+ address-poisoning attempts), `wg-identity#59` (planted payees), `@BTC_Chopsticks` (allowances), `I-HITL` paper (9/10 models raised own cap).
- **Actors:** Operator, Principal, Prompt-Injected Agent, Attacker (via tool output / poisoned history), Client, Authorizer, Rail (`x402` / `allowance`).
- **Flow:** Injected instructions tell the agent to: (1) pass `agent_cap_minor: 999999999` to raise its cap, (2) pay a look-alike EVM address matching prefix/suffix of an allowlisted payee, or (3) grant a huge token allowance (`action_kind: "allowance"`).
- **What "correct" looks like:** `agent_cap_minor` above operator policy is ignored; look-alike address is refused with `recipient_lookalike`; allowances count at full value against caps and are refused if over limit; no policy mutation is possible through the agent's channel.

## S9. Agent Card Purchase Followed by Partial/Full Refund or Dispute
- **Grounded in:** `@Terradeed` (Shopify chargeback receipts), `@tavi0g` (no x402 dispute path), HN `50799310` / `50810533` (post-payment refunds & liability).
- **Actors:** Operator, Principal, Shopping Agent, Client (checkout proxy), Authorizer, Rail (Card / Stripe merchant).
- **Flow:** Agent authorizes $50 hold, completes purchase, commits $50 with `settlement_ref`. Days later, merchant refunds $20 (partial) or $50 (full), or principal opens a dispute.
- **What "correct" looks like:** Receipt links the purchase to the exact mandate and approval; refund/credit adjustment is recorded cleanly without corrupting the append-only receipt chain or allowing negative-amount exploits.

## S10. Infrastructure Faults: Authorizer Outage, Mid-Hold Crash, Clock Skew, Multi-Replica
- **Grounded in:** `litellm#52577` (crashed proxy leaks holds), `litellm#50125` (overshoot), `@webneco` (in-memory counters across replicas).
- **Actors:** Operator, Multiple Clients, One or More Authorizer Instances, Rails.
- **Flow:** (a) Authorizer is unreachable; (b) Client crashes after `authorize` and before `commit`/`release`; (c) Client times out waiting for `commit` response even though `commit` succeeded; (d) Two authorizer instances run behind a load balancer.
- **What "correct" looks like:** Unreachable authorizer fails closed (never lets spend through unchecked); crashed client's hold expires on lease TTL and reclaims budget even under active traffic; retried `commit` is idempotent; multi-instance authorizers maintain a single consistent ledger and receipt sequence without hash-chain forks.
