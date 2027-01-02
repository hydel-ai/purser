from __future__ import annotations

import asyncio
import httpx
import litellm
import pytest

from purser_litellm import PurserLogger, PurserRefusalError


async def _wait_callbacks():
    await asyncio.sleep(0.5)


async def _receipt_decisions(base_url: str, session_id: str) -> list[str]:
    receipts = (await httpx.AsyncClient().get(f"{base_url}/v1/receipts", params={"session_id": session_id})).json()
    rows = receipts.get("receipts", []) if isinstance(receipts, dict) else receipts
    return [r.get("decision") for r in rows]


@pytest.mark.e2e
@pytest.mark.asyncio
async def test_allow_then_commit(purser_server):
    base = purser_server["base_url"]
    logger = PurserLogger(base_url=base, default_max_usd=0.005, fail_mode="block")
    litellm.callbacks = [logger]
    session = "sess_allow_commit"
    resp = await litellm.acompletion(
        model="gpt-4o-mini",
        messages=[{"role": "user", "content": "hello"}],
        mock_response="world",
        max_tokens=32,
        metadata={"session_id": session, "agent_id": "agent_1", "principal_id": "user_1"},
    )
    assert resp.choices[0].message.content
    await _wait_callbacks()
    decisions = await _receipt_decisions(base, session)
    assert "committed" in decisions
    await logger.aclose()


@pytest.mark.e2e
@pytest.mark.asyncio
async def test_refuse_when_over_budget(purser_server):
    base = purser_server["base_url"]
    session = "sess_over"
    # Leave a full-session hold open so the next LLM authorize must refuse.
    hold = (
        await httpx.AsyncClient().post(
            f"{base}/v1/authorize",
            json={
                "idempotency_key": "fill-session",
                "session_id": session,
                "agent_id": "filler",
                "principal_id": "p",
                "rail": "llm",
                "estimated_max_minor": 10_000,
                "asset": "USD",
                "scale": 6,
            },
        )
    ).json()
    assert hold.get("hold_id"), hold

    logger = PurserLogger(base_url=base, fail_mode="block")
    litellm.callbacks = [logger]
    with pytest.raises(PurserRefusalError) as ei:
        await litellm.acompletion(
            model="gpt-4o-mini",
            messages=[{"role": "user", "content": "again"}],
            mock_response="nope",
            metadata={"session_id": session, "agent_id": "a", "principal_id": "p"},
        )
    assert ei.value.code in {"over_per_session", "over_per_payment", "budget_hard_stop", "grant_too_small"}
    await logger.aclose()


@pytest.mark.e2e
@pytest.mark.asyncio
async def test_release_on_failure(purser_server):
    base = purser_server["base_url"]
    logger = PurserLogger(base_url=base, default_max_usd=0.005, fail_mode="block")
    litellm.callbacks = [logger]
    session = "sess_fail"
    with pytest.raises(Exception):
        await litellm.acompletion(
            model="gpt-4o-mini",
            messages=[{"role": "user", "content": "x"}],
            mock_response=Exception("boom"),
            max_tokens=16,
            metadata={"session_id": session, "agent_id": "a", "principal_id": "p"},
        )
    await _wait_callbacks()
    assert "released" in await _receipt_decisions(base, session)
    await logger.aclose()


@pytest.mark.e2e
@pytest.mark.asyncio
async def test_concurrent_calls_do_not_overspend(purser_server):
    """Hold-first: two concurrent gpt-4o-mini max-output estimates vs $0.01 session → one refuses."""
    base = purser_server["base_url"]
    logger = PurserLogger(base_url=base, fail_mode="block")
    litellm.callbacks = [logger]
    session = "sess_concurrent"

    async def one(i: int):
        try:
            # No max_tokens → estimate uses model max_output_tokens (~$0.0098), so only one hold fits.
            await litellm.acompletion(
                model="gpt-4o-mini",
                messages=[{"role": "user", "content": f"c{i}"}],
                mock_response=f"r{i}",
                metadata={"session_id": session, "agent_id": "a", "principal_id": "p"},
            )
            return "ok"
        except PurserRefusalError as e:
            return f"refused:{e.code}"
        except Exception as e:
            return f"err:{type(e).__name__}:{e}"

    results = await asyncio.gather(one(1), one(2))
    await _wait_callbacks()
    assert results.count("ok") == 1, results
    assert any(str(r).startswith("refused:") for r in results), results

    receipts = (await httpx.AsyncClient().get(f"{base}/v1/receipts", params={"session_id": session})).json()
    committed = [r for r in receipts.get("receipts", []) if r.get("decision") == "committed"]
    total = sum(int(r.get("amount_minor") or 0) for r in committed)
    assert total <= 10_000
    await logger.aclose()


@pytest.mark.e2e
@pytest.mark.asyncio
async def test_streaming_commits_once(purser_server):
    base = purser_server["base_url"]
    logger = PurserLogger(base_url=base, default_max_usd=0.005, fail_mode="block")
    litellm.callbacks = [logger]
    session = "sess_stream"
    stream = await litellm.acompletion(
        model="gpt-4o-mini",
        messages=[{"role": "user", "content": "stream"}],
        mock_response="hello stream",
        stream=True,
        max_tokens=32,
        metadata={"session_id": session, "agent_id": "a", "principal_id": "p"},
    )
    chunks = []
    async for c in stream:
        chunks.append(c)
    assert chunks
    await _wait_callbacks()
    receipts = (await httpx.AsyncClient().get(f"{base}/v1/receipts", params={"session_id": session})).json()
    committed = [r for r in receipts.get("receipts", []) if r.get("decision") == "committed"]
    assert len(committed) == 1
    await logger.aclose()


@pytest.mark.e2e
@pytest.mark.asyncio
async def test_fail_mode_allow_when_down(purser_server):
    # Point at a dead port; allow mode must not block the LLM call.
    logger = PurserLogger(base_url="http://127.0.0.1:1", fail_mode="allow", timeout=0.2, default_max_usd=0.01)
    litellm.callbacks = [logger]
    resp = await litellm.acompletion(
        model="gpt-4o-mini",
        messages=[{"role": "user", "content": "hi"}],
        mock_response="still works",
        metadata={"session_id": "sess_down", "agent_id": "a", "principal_id": "p"},
    )
    assert resp.choices[0].message.content == "still works"
    await logger.aclose()
