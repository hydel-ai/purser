# Purser

**Hold money before an AI agent spends it. Meter while it runs. Warn, then stop.**

Purser is a small HTTP+JSON spend-authorization protocol (and a Node reference implementation) that sits in front of rails like OpenAI and RunPod. Before spend, the client calls `authorize` and gets a hold. After spend it `commit`s (or `release`s). Budgets are integer micro-USD across session/agent/principal scopes, with `warn → soft_stop → hard_stop` so prepaid GPU jobs can checkpoint before the account drains.

It is **not** a payment rail, custody, or settlement system.

## Five-minute quickstart

```bash
npm install
npm run start:hosted          # dashboard + authorizer + OpenAI + RunPod on :8790
npm run test:all              # schemas + conformance + mocked RunPod suite
```

Open [http://127.0.0.1:8790/](http://127.0.0.1:8790/). Operator token (kill/extend): `purser_operator_dev_token`.

| Path | Role |
|---|---|
| `/v1/*` | Authorizer |
| `/openai/v1/chat/completions` | OpenAI proxy |
| `/runpod/graphql` | RunPod GraphQL proxy |

## Benten / RunPod (two lines)

Keep your RunPod key. Change the URL and add a session header:

```python
GQL_URL = "http://127.0.0.1:8790/runpod/graphql"  # was https://api.runpod.io/graphql

def gql(query, variables=None):
    return requests.post(GQL_URL, headers={
        "Authorization": f"Bearer {RUNPOD_API_KEY}",
        "Content-Type": "application/json",
        "User-Agent": "benten-test/1.0",
        "X-Agent-Session": SESSION_ID,   # add this
        "X-Agent-Id": "benten",
        "X-Agent-Principal": "benten_owner",
    }, json={"query": query, "variables": variables or {}}, timeout=60).json()
```

Launches are authorized before `podFindAndDeployOnDemand`; failed launches release the hold (fallback GPUs re-authorize). Runtime is metered from `uptimeInSeconds × costPerHr`. Default **10 minutes** of runway → warn; hard_stop calls **`podTerminate`**. Poll `GET /runpod/v1/runpod/status?session_id=…` for signals. See `examples/benten_runpod_ctl.py` and `examples/policy-benten.json`.

## Repo map

| Path | What |
|---|---|
| `SPEC.md` | Protocol (Core + RunPod adapter) |
| `reference/` | Authorizer, SQLite/Postgres, OpenAI + RunPod proxies |
| `hosted/` | One-process service + dashboard |
| `conformance/` | Core conformance suite |
| `testing/runpod/` | Mocked RunPod tests (no real pods / $) |
| `ROADMAP.md` | Next / deferred |

Apache-2.0. Unrelated to the npm package `purser` (Colony wallet). Env vars use `PURSER_*` (legacy `AMF_*` fallback for one version).
