# purser-litellm

Hold money with [Purser](https://github.com/hydel-ai/purser) before a LiteLLM call spends it. Commit actual `response_cost` on success; release the hold on failure.

This package is the opt-in integration meant for LiteLLM users today, and a candidate for upstreaming later as `litellm/integrations/purser/`.

## 60-second quickstart

### 1. Run Purser

```bash
# from the purser repo (avoid 8790 if it is taken)
PURSER_PORT=8792 npx @hydel-ai/purser --no-open
# or: node reference/authorizer.mjs --policy examples/policy-default.json --port 8792
```

### 2a. LiteLLM Proxy

```bash
pip install purser-litellm
export PURSER_URL=http://127.0.0.1:8792
```

`config.yaml`:

```yaml
model_list:
  - model_name: gpt-4o-mini
    litellm_params:
      model: openai/gpt-4o-mini

litellm_settings:
  callbacks:
    - purser_litellm.proxy_handler_instance
```

Send a session on every request:

```bash
curl http://127.0.0.1:4000/v1/chat/completions \
  -H "Authorization: Bearer sk-…" \
  -H "x-agent-session: sess_demo" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'
```

### 2b. LiteLLM SDK

```python
import litellm
from purser_litellm import PurserLogger

litellm.callbacks = [PurserLogger()]  # reads PURSER_URL, etc.

resp = await litellm.acompletion(
    model="gpt-4o-mini",
    messages=[{"role": "user", "content": "hi"}],
    metadata={"session_id": "sess_demo", "agent_id": "coding_agent"},
)
```

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `PURSER_URL` | `http://127.0.0.1:8790` | Authorizer base URL |
| `PURSER_API_KEY` | _(none)_ | Optional Bearer token |
| `PURSER_FAIL_MODE` | `block` | `block` refuses when Purser is down; `allow` skips the hold |
| `PURSER_DEFAULT_MAX_USD` | `0.05` | Hold size when model pricing is unknown |
| `PURSER_REQUIRE_SESSION` | `false` | If `true`, missing session id refuses; otherwise the call is skipped |

## Behavior

1. **Pre-call** (`async_pre_call_hook` on the proxy, `async_pre_call_deployment_hook` on the SDK): `POST /v1/authorize` with an estimated max cost (model pricing × max tokens, or `PURSER_DEFAULT_MAX_USD`). `idempotency_key` = LiteLLM call id. Rail `llm`, asset `USD`, scale `6`.
2. On refusal, raises `PurserRefusalError` (a `BudgetExceededError`) including the Purser refusal code.
3. Stores `purser_hold_id` / `purser_hold_token` in request metadata.
4. **Success** (including the final streaming event): commit `response_cost` as micro-USD.
5. **Failure**: release the hold.

Session id comes from `x-agent-session` or metadata (`session_id`). Principal prefers virtual-key alias/name, then user, then team. Agent id comes from `x-agent-id` / metadata, else the principal.

Why holds matter: LiteLLM’s own session budget can admit concurrent requests before spend is recorded ([#34732](https://github.com/BerriAI/litellm/issues/34732)). Purser reserves capacity first, so two in-flight calls cannot both clear a hard cap.

## Develop / test

```bash
cd integrations/litellm
pip install -e '.[dev]'
pytest -q                 # unit + e2e (spawns reference authorizer; not port 8790)
pytest -q -m 'not e2e'    # unit only
```

Not published to PyPI from this PR — install from the repo path or a git URL.
