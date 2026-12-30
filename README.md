# Purser v0.3

**Purser — an open spend-authorization protocol for AI agents.**

Repository: <https://github.com/monker490/purser>

> Purser is **not** a payment rail, **not** custody, and **not** settlement. It is the small HTTP+JSON hold/commit protocol, Draft 2020-12 schema set, durable reference implementation (SQLite & PostgreSQL), and 22-test conformance suite that lets LLM gateways, MCP wrappers, x402/MPP proxies, and prepaid compute accounts enforce one operator-owned budget per session.

---

## Key Capabilities (v0.3)

- **Atomic multi-scope holds** across payment, session, agent, principal, org, and rail scopes — always measured in integer money minor units (micro-USD), never separate token caps.
- **Durable storage (SQLite & PostgreSQL):** Commit-before-grant durability (SQLite `WAL + synchronous=FULL` fsync; PostgreSQL with sorted row-level `SELECT ... FOR UPDATE` locks across multiple authorizer instances).
- **Built-in safety rails for all job types:** Hold extensions (`/extend`), incremental checkpoints (`/checkpoint`), universal `budget_low` / `runway_seconds` signals, and a `shutdown_reserve_minor` graceful sequence (`normal → warn → soft_stop → hard_stop`).
- **Late commits & operator-authenticated refunds:** Expired holds with `settlement_ref` commit cleanly as `committed_late` (tripping over-cap scopes + alerting); `POST /v1/refunds` is operator/webhook-only (`refund_crediting: "operator_approval" | "auto"`).
- **LLM proxy `max_tokens` derivation & streaming accounting:** Clamps upstream `max_tokens` strictly from the granted dollar amount and commits conservative fallback estimates on mid-stream disconnects.
- **Verifiable receipts & optional profiles:** Per-`authorizer_id` hash chains, append-only JSONL receipt export + offline verifier, `+Anchoring` (hashes-only chain heads), and `+Onchain-Enforcement` (ERC-4337/ERC-7579 stolen-key backstop).

---

## Quickstart (SQLite — Zero External Services)

Requires Node.js >= 24.

```bash
npm install

# Validate all 5 Draft 2020-12 schemas & run the 22-test conformance suite (SQLite)
npm run test:all
```

Start a durable file-backed SQLite authorizer + thin OpenAI proxy:

```bash
# Terminal 1: durable SQLite authorizer (WAL + fsync) with optional JSONL receipt export
PURSER_RECEIPT_EXPORT_DIR=./exported-receipts \
  node reference/authorizer.mjs --policy examples/policy.json --db ./purser.sqlite --port 8787

# Terminal 2: thin OpenAI proxy (use --mock-upstream for zero-key testing)
node reference/openai-proxy.mjs --authorizer http://127.0.0.1:8787 --port 8788 --mock-upstream

# Verify exported JSONL receipt segments offline
node reference/verify-receipts.mjs ./exported-receipts
```

---

## Quickstart (PostgreSQL — Multi-Instance)

Point one or more authorizer instances at the same PostgreSQL database via `PURSER_DATABASE_URL`:

```bash
# Instance 1
PURSER_DATABASE_URL="postgres://purser:purser@127.0.0.1:5432/purser" \
  node reference/authorizer.mjs --policy examples/policy.json --port 8787 --id authz_node_1

# Instance 2 (shares budget locks via Postgres row locks; owns its own receipt chain)
PURSER_DATABASE_URL="postgres://purser:purser@127.0.0.1:5432/purser" \
  node reference/authorizer.mjs --policy examples/policy.json --port 8788 --id authz_node_2
```

Run the full PostgreSQL conformance + 2-instance 50-parallel-request concurrency test, crash recovery test (`SIGKILL`), and receipt export/anchoring test:

```bash
npm run test:postgres   # boots embedded Postgres, runs conformance + 2-instance 50-req race
npm run test:crash      # kills authorizer with SIGKILL mid-load, restarts, verifies 0 loss
npm run test:export     # JSONL segment export, offline hash-chain verify, tamper check & +Anchoring
```

---

## Repository Map

| Path | Contents |
|---|---|
| `SPEC.md` | Normative v0.3 specification (RFC 2119/8174): Core, Durability & Storage, Receipt Export, `+Approvals`, `+Breakers`, `+Treasury`, `+Stablecoin`, `+Anchoring`, `+Onchain-Enforcement`. |
| `schemas/` | Draft 2020-12 JSON Schemas (`policy`, `receipt`, `authorize-request`, `authorize-response`, `error`) + `validate.mjs`. |
| `examples/` | Validated example JSON documents for every schema. |
| `reference/` | Reference authorizer (`authorizer.mjs`), SQLite & PostgreSQL storage adapters (`storage/`), OpenAI proxy (`openai-proxy.mjs`), JSONL receipt exporter & verifier, and `+Anchoring` writer. |
| `conformance/` | Runnable 22-test Core conformance suite (`run.mjs`) for any authorizer implementation. |
| `testing/` | Deployment scenarios, 35 edge cases, rail/OpenRouter simulation harness, Postgres multi-instance test, `SIGKILL` crash test, and resolved blind spots. |
| `SIGNALS.md` | 39 verified Nov–Dec 2026 friction signals. |
| `ROADMAP.md` | Version history and next milestones. |

---

## Name

Purser is named after the ship's officer responsible for managing a ship's money and accounts.

**Is this related to the npm package `purser`?** No. The unscoped npm package [`purser`](https://www.npmjs.com/package/purser) is an unrelated Ethereum wallet library by Colony. This project uses `@monker490/purser`.

## Legacy environment variables

The project was previously called Agent Money Framework (AMF). Environment variables now use the `PURSER_*` prefix, for example `PURSER_DATABASE_URL`. When a `PURSER_*` variable is unset, this version falls back to the corresponding legacy `AMF_*` variable. This fallback will be removed in the next version.

## License

Licensed under [Apache-2.0](LICENSE). See [CONTRIBUTING.md](CONTRIBUTING.md).
