# Purser

**Hold money before an AI agent spends it. Meter while it runs. Warn, then stop.**

## Get started

### 1. Run it

```bash
npx @hydel-ai/purser
# or from a clone: npm run start:hosted
# custom policy / port (8790 may already be taken):
#   PURSER_PORT=8792 npx @hydel-ai/purser --policy examples/policy-benten.json
# or: docker build -t purser . && docker run --rm -p 8790:8790 purser
```

SQLite by default, `$20` session budget, dashboard at **http://127.0.0.1:8790/** (or `PURSER_PORT`). The process prints a copy-paste `curl` for one metered OpenAI-style request. The operator token is minted per process and is **not** printed; set `PURSER_OPERATOR_TOKEN` to pin it.

### 2. Point your agent at it

**OpenAI SDK (Python)**

```python
from openai import OpenAI
client = OpenAI(
    base_url="http://127.0.0.1:8790/openai/v1",
    api_key="sk-…",  # your key — pass-through; Purser never stores it
    default_headers={"X-Agent-Session": "sess_demo"},
)
```

**OpenAI SDK (JavaScript)**

```js
import OpenAI from "openai";
const client = new OpenAI({
  baseURL: "http://127.0.0.1:8790/openai/v1",
  apiKey: process.env.OPENAI_API_KEY,
  defaultHeaders: { "X-Agent-Session": "sess_demo" },
});
```

**RunPod GraphQL**

```python
import os
GQL_URL = os.environ.get("PURSER_GQL_URL", "http://127.0.0.1:8790/runpod/graphql")
# Authorization: Bearer $RUNPOD_API_KEY  (pass-through; never persisted)
# X-Agent-Session: $PURSER_SESSION (default sess_demo)
```

See `examples/benten_runpod_ctl.py`. Override the key env name with `PURSER_RUNPOD_KEY_ENV` (default `RUNPOD_API_KEY`).

### 3. Set a budget

Default is `$20 / session` in `examples/policy-default.json` (`defaults.per_session_minor`). Edit and restart, or pass `--policy` / `PURSER_POLICY`. (Benten-shaped budgets: `examples/policy-benten.json`.)

### Environment

| Var | Role |
|---|---|
| `PURSER_PORT` / `--port` | Listen port (default `8790`) |
| `PURSER_HOST` / `--host` | Bind address (default `127.0.0.1`) |
| `PURSER_POLICY` / `--policy` | Path to policy JSON |
| `PURSER_OPERATOR_TOKEN` | Pin operator token (otherwise minted, not printed) |
| `PURSER_GQL_URL` / `PURSER_RUNPOD_URL` | Client: Purser RunPod GraphQL URL |
| `PURSER_SESSION` | Client: `X-Agent-Session` value |
| `RUNPOD_API_KEY` | Client: pass-through RunPod key (`PURSER_RUNPOD_KEY_ENV` to rename) |
| `PURSER_RUNPOD_API_KEY` | Optional **held** RunPod key (survives restart; recommended when Purser must enforce stop without a live client). Pass-through keys are memory-only: after a Purser restart, status shows `enforcement_degraded` and launches for that principal are refused until a Bearer key is presented on `myself`/`status` (or this held key is set). Pass-through keys are retained in memory until billing settlement finishes. |
| `PURSER_RUNPOD_MAX_HOURLY_USD` | Optional hard ceiling on $/hr |
| `PURSER_RUNPOD_BALANCE_CAP_USD` | Optional RunPod balance-floor cap |
| `PURSER_RUNPOD_MAX_DURATION_SECONDS` | Max wall time (client headers cannot raise it) |
| `PURSER_RUNPOD_MAX_CONCURRENT` | Max concurrent pods per principal / account |
| `PURSER_RUNPOD_SETTLEMENT_LAG_MS` | Wait after stop before billing true-up (default 5 min) |

**RunPod billing scope:** Per-pod reconciliation uses `GET /v2/billing/pods` and needs a key with **`billing:read`**. Without it (HTTP 403), Purser falls back to a `clientBalance` delta only when no other pod/session overlapped the baseline→settlement window (including pods launched during settlement lag). Network volumes and serverless spend are **not detected** by that check — balance-delta true-ups can mis-attribute if they ran; prefer a `billing:read` key.

---

Purser is an open spend-authorization protocol plus a local authorizer, OpenAI proxy, RunPod GraphQL proxy, and dashboard. It is **not** a payment rail, custody, or settlement system. Upstream provider keys stay pass-through.

| Path | Role |
|---|---|
| `/` | Dashboard |
| `/v1/*` | Authorizer |
| `/openai/v1/*` | OpenAI-compatible proxy |
| `/runpod/graphql` | RunPod GraphQL proxy |

```bash
npm install
npm run test:all   # schemas + conformance + RunPod mocks + demo guards
```

## Repo map

| Path | What |
|---|---|
| `bin/purser.mjs` | Zero-config CLI (`npx @hydel-ai/purser`) |
| `hosted/` | One-process dashboard + proxies |
| `reference/` | Authorizer, SQLite/Postgres, OpenAI + RunPod proxies |
| `app/` | Public marketing demo site (simulation only) |
| `SPEC.md` | Protocol |
| `conformance/` | Core suite |
| `Dockerfile` | Same zero-config stack on `:8790` |
| `ROADMAP.md` | Next / deferred |

Apache-2.0. Unrelated to the npm package `purser` (Colony wallet). Env vars use `PURSER_*`.
