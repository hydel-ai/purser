# Purser v0.4

**Purser — an open spend-authorization protocol for AI agents.**

Repository: <https://github.com/hydel-ai/purser>

> Purser is **not** a payment rail, **not** custody, and **not** settlement. It is the HTTP+JSON hold/commit protocol, Draft 2020-12 schema set, durable reference implementation (SQLite & PostgreSQL), OpenAI + **RunPod** proxies, hosted dashboard, and conformance suite that lets agents enforce one operator-owned budget per session.

---

## Five-minute quickstart (hosted)

Requires Node.js >= 24.

```bash
npm install
npm run start:hosted
```

Open the dashboard at [http://127.0.0.1:8790/](http://127.0.0.1:8790/). One process serves:

| Mount | Purpose |
|---|---|
| `/` | Operator dashboard (budgets, holds, pods, kill/extend) |
| `/v1/*` | Purser authorizer |
| `/openai/v1/chat/completions` | OpenAI-compatible proxy |
| `/runpod/graphql` | RunPod GraphQL proxy |

Demo operator API key is printed once on first boot (also `X-Operator-Token: purser_operator_dev_token`).

### Point Benten (or any RunPod agent) here

Benten keeps its own RunPod key (pass-through). Change the GraphQL URL and add a session header:

```python
# runpod_ctl.py — two-line opt-in
GQL_URL = "http://127.0.0.1:8790/runpod/graphql"  # was https://api.runpod.io/graphql

def gql(query, variables=None):
    r = requests.post(
        GQL_URL,
        headers={
            "Authorization": f"Bearer {RUNPOD_API_KEY}",  # pass-through
            "Content-Type": "application/json",
            "User-Agent": "benten-test/1.0",
            "X-Agent-Session": SESSION_ID,               # add this
            "X-Agent-Id": "benten",
            "X-Agent-Principal": "benten_owner",
        },
        json={"query": query, "variables": variables or {}},
        timeout=60,
    )
    r.raise_for_status()
    return r.json()
```

Optional: poll checkpoint warnings before hard stop (default **10 minutes** of runway):

```python
status = requests.get(
    "http://127.0.0.1:8790/runpod/v1/runpod/status",
    params={"session_id": SESSION_ID},
).json()
```

See `examples/benten_runpod_ctl.py` and `examples/policy-benten.json` ($69/day-shaped caps for prepaid RunPod credit).

**What Purser adds for Benten:** a check *before* `podFindAndDeployOnDemand`, a total budget across runs, metering from `uptimeInSeconds × costPerHr`, warn → soft_stop signals so you can pull partial results, and **`podTerminate` on hard_stop** so the account never drains. Failed launches release their hold so GPU fallback retries authorize at their own price.

---

## Key Capabilities (v0.4)

- **Atomic multi-scope holds** across payment, session, agent, principal, org, and rail scopes — integer money minor units (micro-USD).
- **Durable storage (SQLite & PostgreSQL)** with commit-before-grant durability and multi-instance row locks.
- **Safety rails:** hold `/extend`, `/checkpoint`, `budget_low` / `runway_seconds`, `shutdown_reserve_minor` (`normal → warn → soft_stop → hard_stop`).
- **RunPod GraphQL adapter:** authorize launches, meter pods, checkpoint webhooks/status, terminate on hard_stop; pass-through or held API keys.
- **Hosted mode + dashboard:** one deployable service, multi-tenant operator keys, kill/extend controls.
- **OpenAI proxy** with `max_tokens` derived from dollar grants and streaming disconnect accounting.
- **Verifiable receipts**, JSONL export, `+Anchoring`, `+Onchain-Enforcement`.

---

## Tests

```bash
npm run test:all        # schemas + 22 conformance tests + RunPod mocked suite
npm run test:runpod     # RunPod adapter only (mock GraphQL — no real pods / $)
npm run test:postgres   # embedded Postgres multi-instance race
npm run test:crash      # SIGKILL recovery
npm run test:export     # receipt export + anchoring
```

---

## Split processes (optional)

```bash
# Terminal 1 — authorizer
node reference/authorizer.mjs --policy examples/policy-benten.json --db ./purser.sqlite --port 8787

# Terminal 2 — RunPod proxy (pass-through keys; set PURSER_RUNPOD_API_KEY for held-key mode)
node reference/runpod-proxy.mjs --authorizer http://127.0.0.1:8787 --port 8789 \
  --warn-minutes 10 --max-concurrent 1 --hard-stop terminate

# Terminal 3 — OpenAI proxy
node reference/openai-proxy.mjs --authorizer http://127.0.0.1:8787 --port 8788 --mock-upstream
```

PostgreSQL: set `PURSER_DATABASE_URL=postgres://...` (legacy `AMF_DATABASE_URL` still accepted).

---

## Repository Map

| Path | Contents |
|---|---|
| `SPEC.md` | Normative specification (Core + RunPod adapter §15 + optional profiles). |
| `schemas/` | Draft 2020-12 JSON Schemas + `validate.mjs`. |
| `examples/` | Policy / request examples + Benten Python snippet. |
| `reference/` | Authorizer, SQLite/Postgres storage, OpenAI proxy, **RunPod proxy**, receipt export. |
| `hosted/` | One-process service + dashboard UI + multi-tenant keys. |
| `conformance/` | 22-test Core conformance suite. |
| `testing/runpod/` | Mock RunPod GraphQL server + adapter tests. |
| `SIGNALS.md` | Verified friction signals. |
| `ROADMAP.md` | Version history. |

---

## Name

Purser is named after the ship's officer responsible for managing a ship's money and accounts.

**Is this related to the npm package `purser`?** No. The unscoped npm package [`purser`](https://www.npmjs.com/package/purser) is an unrelated Ethereum wallet library by Colony. This project uses `@hydel-ai/purser`.

## Legacy environment variables

Environment variables use the `PURSER_*` prefix. When unset, this version falls back to the corresponding legacy `AMF_*` variable. This fallback will be removed in a future version.

## License

Licensed under [Apache-2.0](LICENSE). See [CONTRIBUTING.md](CONTRIBUTING.md).
