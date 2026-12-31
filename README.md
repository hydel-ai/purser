# Purser

**Hold money before an AI agent spends it. Meter while it runs. Warn, then stop.**

## Get started

### 1. Run it

```bash
npx @hydel-ai/purser
# or from a clone: npm run start:hosted
# or: docker build -t purser . && docker run --rm -p 8790:8790 purser
```

SQLite by default, `$20` session budget, dashboard at **http://127.0.0.1:8790/**. The process prints a copy-paste `curl` for one metered OpenAI-style request.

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
GQL_URL = "http://127.0.0.1:8790/runpod/graphql"
# headers: Authorization (your RunPod key) + X-Agent-Session
```

### 3. Set a budget

Default is `$20 / session` in `examples/policy-default.json` (`defaults.per_session_minor`). Edit and restart. (Benten-shaped budgets: `examples/policy-benten.json`.)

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
