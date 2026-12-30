# Roadmap

## v0.1 (Current)
- Normative protocol specification (`SPEC.md`, RFC 2119/8174) with Core + optional profiles (`+Approvals`, `+Treasury`, `+Breakers`, `+Stablecoin`).
- Validated Draft 2020-12 JSON Schemas (`schemas/`) and examples (`examples/`).
- Minimal SQLite-backed Core authorizer and thin OpenAI-compatible proxy (`reference/`).
- 12-test Core conformance suite (`conformance/run.mjs`).

## v0.2 (Next — Real-World Adapters & Multi-Process Store)
1. **Bifrost session-budget bridge:** Integrate `x-bf-session-id <-> X-Agent-Session` so Bifrost's session guard and an external payment proxy share one AMF authorizer.
2. **x402 & MPP egress proxy:** Intercept HTTP `402`, call `POST /v1/authorize` before signing, derive deterministic EIP-3009 nonces from `idempotency_key`, and record `delivery` on commit.
3. **MCP tool wrapper:** Wrap paid MCP tools with automatic `authorize / commit / release`.
4. **Postgres / Redis storage backend** for multi-replica authorizers.

## v0.3 (Profiles)
- **`+Approvals` reference flow:** Out-of-band webhook/mobile approval handler bound to `action_hash`, plus conformance tests.
- **`+Treasury` worker:** Balance poller + idempotent auto top-up within daily draw caps and dollar-stable floor, plus conformance tests.
- **`+Breakers`:** Session-scoped repeat-call and spend-velocity circuit breakers.
