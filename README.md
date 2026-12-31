# Purser

**Hold money before an AI agent spends it. Meter while it runs. Warn, then stop.**

Purser is a spend-authorization protocol and hosted product: project API keys, an OpenAI proxy, a RunPod GraphQL proxy, and a dashboard for budgets, holds, receipts, and warn → soft_stop → hard_stop. Upstream provider keys stay pass-through — Purser never stores them.

It is **not** a payment rail, custody, or settlement system.

## Five-minute quickstart (local product)

```bash
npm install
npm run start:hosted          # sets PURSER_DEV_MODE=1; Next.js on :3000
npm run test:all              # schemas + conformance + RunPod mocks + product tests
```

Open [http://localhost:3000/](http://localhost:3000/). With `PURSER_DEV_MODE=1`, use **Continue as Dev User**, create a project, and copy the API key (shown once). Dev login is never enabled just because OAuth secrets are missing, and it is disabled in production / on the published app.

| Path | Role |
|---|---|
| `/projects` | Dashboard (session required) |
| `/api/v1/*` | Authorizer (project API key) |
| `/api/openai/*` | OpenAI proxy |
| `/api/runpod/graphql` | RunPod GraphQL proxy |

Legacy single-process demo (no multi-tenant auth): `npm run start:hosted-legacy`.

## Connect an agent (two lines)

Change the base URL and add `X-Purser-Key` (snippets are also on the project page):

```python
GQL_URL = "http://localhost:3000/api/runpod/graphql"
PURSER_KEY = "psk_…"

def gql(query, variables=None):
    return requests.post(GQL_URL, headers={
        "Authorization": f"Bearer {RUNPOD_API_KEY}",  # your key — pass-through
        "X-Purser-Key": PURSER_KEY,
        "Content-Type": "application/json",
        "X-Agent-Session": SESSION_ID,
        "X-Agent-Id": "benten",
        "X-Agent-Principal": "benten_owner",
    }, json={"query": query, "variables": variables or {}}, timeout=60).json()
```

## Auth & secrets (hosted)

Sign-in uses **Auth.js** (GitHub / Google). Session secret is created at runtime and stored in the product DB.

| Env | Required to go live |
|---|---|
| `DATABASE_URL` | Set by the host when the app declares Postgres |
| `AUTH_GITHUB_ID` / `AUTH_GITHUB_SECRET` | GitHub OAuth app |
| `AUTH_GOOGLE_ID` / `AUTH_GOOGLE_SECRET` | Google OAuth client |
| `AUTH_SECRET` | Optional override; otherwise auto-generated in DB |
| `PURSER_DEV_MODE=1` | Local only — enables Continue as Dev User; ignored when `NODE_ENV=production` or `CURSOR_APP_ID` is set |

If OAuth is missing in production, the login page shows **Sign-in not configured** (no anonymous bypass).

## Deploy (OAuth callbacks)

Proposed public app URL: `https://purser-3687.vercel.app` (rename on the publish card changes the host).

Register these exact callback URLs in the OAuth apps:

| Provider | Authorization callback URL |
|---|---|
| GitHub | `https://purser-3687.vercel.app/api/auth/callback/github` |
| Google | `https://purser-3687.vercel.app/api/auth/callback/google` |

GitHub: OAuth App → Authorization callback URL. Google: Cloud Console → Credentials → OAuth client → Authorized redirect URIs.

## Repo map

| Path | What |
|---|---|
| `SPEC.md` | Protocol (Core + RunPod adapter) |
| `app/` + `lib/` | Hosted product (Auth.js, projects, keys, dashboard) |
| `reference/` | Authorizer, SQLite/Postgres, OpenAI + RunPod proxies |
| `hosted/server.mjs` | Legacy one-process demo |
| `conformance/` | Core conformance suite |
| `testing/runpod/` | Mocked RunPod tests (no real pods / $) |
| `testing/product/` | Key auth, tenant isolation, session gate, dev-mode gate |
| `ROADMAP.md` | Next / deferred |

Apache-2.0. Unrelated to the npm package `purser` (Colony wallet). Env vars use `PURSER_*` (legacy `AMF_*` fallback for one version).
