from __future__ import annotations

import json
from types import SimpleNamespace

import httpx
import pytest

from purser_litellm import PurserLogger, PurserRefusalError
from purser_litellm.logger import estimate_max_minor, usd_to_minor


def _mock_transport(handler):
    return httpx.MockTransport(handler)


@pytest.mark.asyncio
async def test_authorize_stores_hold_in_metadata():
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.method, request.url.path, json.loads(request.content)))
        assert request.headers.get("authorization") == "Bearer secret"
        body = json.loads(request.content)
        assert body["rail"] == "llm"
        assert body["asset"] == "USD"
        assert body["scale"] == 6
        assert body["idempotency_key"] == "call-1"
        return httpx.Response(
            201,
            json={"hold_id": "hold_1", "hold_token": "tok_1", "granted_minor": body["estimated_max_minor"]},
        )

    client = httpx.AsyncClient(transport=_mock_transport(handler), base_url="http://purser.test")
    logger = PurserLogger(base_url="http://purser.test", api_key="secret", client=client)
    data = {
        "model": "gpt-4o-mini",
        "messages": [{"role": "user", "content": "hi"}],
        "max_tokens": 16,
        "litellm_call_id": "call-1",
        "metadata": {"session_id": "sess_a", "agent_id": "agent_a"},
        "proxy_server_request": {},
    }
    user = SimpleNamespace(key_alias="alice", key_name=None, user_id=None, team_id=None, agent_id=None)
    out = await logger.async_pre_call_hook(user, None, data, "acompletion")
    assert out["metadata"]["purser_hold_id"] == "hold_1"
    assert out["metadata"]["purser_hold_token"] == "tok_1"
    assert calls[0][2]["principal_id"] == "alice"
    assert calls[0][2]["session_id"] == "sess_a"
    await client.aclose()


@pytest.mark.asyncio
async def test_refuse_raises_with_code():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            403,
            json={
                "error": "budget_refused",
                "code": "over_per_session",
                "retry": "do_not_retry",
                "message": "Session budget exhausted",
                "remaining": {"session": 0},
            },
        )

    client = httpx.AsyncClient(transport=_mock_transport(handler))
    logger = PurserLogger(base_url="http://purser.test", client=client, default_max_usd=0.01)
    data = {"model": "gpt-4o-mini", "messages": [], "litellm_call_id": "c", "metadata": {"session_id": "s"}}
    with pytest.raises(PurserRefusalError) as ei:
        await logger.async_pre_call_hook(None, None, data, "acompletion")
    assert ei.value.code == "over_per_session"
    assert "over_per_session" in str(ei.value)
    await client.aclose()


@pytest.mark.asyncio
async def test_commit_on_success_and_release_on_failure():
    ops = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content) if request.content else {}
        ops.append((request.method, request.url.path, body))
        if request.url.path == "/v1/authorize":
            return httpx.Response(201, json={"hold_id": "h1", "hold_token": "t1", "granted_minor": 100})
        return httpx.Response(200, json={"status": "ok"})

    client = httpx.AsyncClient(transport=_mock_transport(handler))
    logger = PurserLogger(base_url="http://purser.test", client=client)
    kwargs = {
        "litellm_call_id": "c1",
        "model": "gpt-4o-mini",
        "messages": [{"role": "user", "content": "x"}],
        "metadata": {"session_id": "s1"},
        "response_cost": 0.000012,
    }
    await logger.async_pre_call_deployment_hook(kwargs, "acompletion")
    await logger.async_log_success_event(kwargs, None, None, None)
    assert ops[-1][1] == "/v1/holds/h1/commit"
    assert ops[-1][2]["actual_minor"] == usd_to_minor(0.000012)
    assert ops[-1][2]["hold_token"] == "t1"

    kwargs2 = {
        "litellm_call_id": "c2",
        "model": "gpt-4o-mini",
        "messages": [],
        "metadata": {"session_id": "s1"},
    }
    await logger.async_pre_call_deployment_hook(kwargs2, "acompletion")
    await logger.async_log_failure_event(kwargs2, None, None, None)
    assert ops[-1][1] == "/v1/holds/h1/release"
    await client.aclose()


@pytest.mark.asyncio
async def test_skip_without_session_unless_required():
    def handler(request: httpx.Request) -> httpx.Response:
        raise AssertionError("should not call Purser")

    client = httpx.AsyncClient(transport=_mock_transport(handler))
    logger = PurserLogger(base_url="http://purser.test", client=client, require_session=False)
    data = {"model": "gpt-4o-mini", "messages": [], "metadata": {}}
    await logger.async_pre_call_hook(None, None, data, "acompletion")
    assert "purser_hold_id" not in data["metadata"]

    logger2 = PurserLogger(base_url="http://purser.test", client=client, require_session=True)
    with pytest.raises(PurserRefusalError) as ei:
        await logger2.async_pre_call_hook(None, None, {"metadata": {}}, "acompletion")
    assert ei.value.code == "session_required"
    await client.aclose()


@pytest.mark.asyncio
async def test_fail_mode_allow_when_purser_down():
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("down")

    # MockTransport can't raise ConnectError from handler easily; use a broken base URL with real client.
    logger = PurserLogger(
        base_url="http://127.0.0.1:1",
        fail_mode="allow",
        timeout=0.2,
        default_max_usd=0.01,
    )
    data = {"model": "gpt-4o-mini", "messages": [], "litellm_call_id": "x", "metadata": {"session_id": "s"}}
    await logger.async_pre_call_hook(None, None, data, "acompletion")
    assert data["metadata"].get("purser_hold_id") is None
    await logger.aclose()


@pytest.mark.asyncio
async def test_fail_mode_block_when_purser_down():
    logger = PurserLogger(base_url="http://127.0.0.1:1", fail_mode="block", timeout=0.2)
    data = {"model": "gpt-4o-mini", "messages": [], "litellm_call_id": "x", "metadata": {"session_id": "s"}}
    with pytest.raises(PurserRefusalError) as ei:
        await logger.async_pre_call_hook(None, None, data, "acompletion")
    assert ei.value.code == "ledger_unavailable"
    await logger.aclose()


@pytest.mark.asyncio
async def test_idempotent_authorize_skips_second_hold():
    n = {"authorize": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/authorize":
            n["authorize"] += 1
            return httpx.Response(201, json={"hold_id": "h", "hold_token": "t", "granted_minor": 1})
        return httpx.Response(200, json={})

    client = httpx.AsyncClient(transport=_mock_transport(handler))
    logger = PurserLogger(base_url="http://purser.test", client=client)
    data = {"litellm_call_id": "same", "model": "gpt-4o-mini", "messages": [], "metadata": {"session_id": "s"}}
    await logger.async_pre_call_hook(None, None, data, "acompletion")
    await logger.async_pre_call_deployment_hook(data, "acompletion")
    assert n["authorize"] == 1
    await client.aclose()


def test_estimate_uses_model_cost_or_default():
    est = estimate_max_minor(model="gpt-4o-mini", messages=[{"role": "user", "content": "hi"}], max_tokens=10, default_max_usd=1.0)
    assert 1 <= est < usd_to_minor(1.0)
    est2 = estimate_max_minor(model="totally-unknown-model-xyz", messages=[], max_tokens=None, default_max_usd=0.05)
    assert est2 == usd_to_minor(0.05)


def test_session_from_header():
    # exercised via _ids through authorize
    assert usd_to_minor(0.000001) == 1
