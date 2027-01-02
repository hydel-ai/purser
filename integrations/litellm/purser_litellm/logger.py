"""LiteLLM CustomLogger: Purser hold → commit/release around LLM spend."""

from __future__ import annotations

import json
import math
import os
from typing import Any, Mapping, MutableMapping, Optional

import httpx
import litellm
from litellm.exceptions import BudgetExceededError
from litellm.integrations.custom_logger import CustomLogger

SCALE = 6
MICRO = 10**SCALE
HOLD_ID_KEY = "purser_hold_id"
HOLD_TOKEN_KEY = "purser_hold_token"
DEFAULT_TIMEOUT = 2.0


class PurserRefusalError(BudgetExceededError):
    """Purser refused a hold — LiteLLM should block the request."""

    def __init__(self, code: str, message: str, *, current_cost: float = 0.0, max_budget: float = 0.0):
        self.code = code
        super().__init__(
            current_cost=current_cost,
            max_budget=max_budget,
            message=f"Purser refused ({code}): {message}",
        )


def _env(name: str, default: str | None = None) -> str | None:
    v = os.environ.get(name)
    return default if v is None or v == "" else v


def usd_to_minor(usd: float | int | None) -> int:
    if usd is None or usd < 0:
        return 0
    return int(math.ceil(float(usd) * MICRO))


def _dict(value: Any) -> dict[str, Any]:
    return dict(value) if isinstance(value, Mapping) else {}


def _meta(payload: Mapping[str, Any]) -> dict[str, Any]:
    return _dict(payload.get("metadata")) or _dict(_dict(payload.get("litellm_params")).get("metadata"))


def _ensure_meta(payload: MutableMapping[str, Any]) -> dict[str, Any]:
    meta = payload.get("metadata")
    if not isinstance(meta, dict):
        meta = {}
        payload["metadata"] = meta
    return meta


def _headers(payload: Mapping[str, Any]) -> dict[str, str]:
    raw = _dict(payload.get("proxy_server_request")).get("headers") or payload.get("headers") or {}
    return {str(k).lower(): str(v) for k, v in _dict(raw).items() if v is not None}


def estimate_max_minor(*, model: str | None, messages: Any, max_tokens: int | None, default_max_usd: float) -> int:
    costs = litellm.model_cost or {}
    pricing = {}
    if model:
        pricing = costs.get(model) or costs.get(model.split("/", 1)[-1]) or {}
    if not pricing:
        return max(1, usd_to_minor(default_max_usd))
    try:
        prompt_tokens = max(1, len(json.dumps(messages or [], default=str)) // 4)
    except (TypeError, ValueError):
        prompt_tokens = 1
    cap = int(pricing.get("max_output_tokens") or 4096)
    out_tokens = min(max_tokens or cap, cap)
    cost = prompt_tokens * float(pricing.get("input_cost_per_token") or 0) + out_tokens * float(
        pricing.get("output_cost_per_token") or 0
    )
    return max(1, usd_to_minor(cost if cost > 0 else default_max_usd))


class PurserLogger(CustomLogger):
    """Hold with Purser before an LLM call; commit actual cost or release on failure."""

    def __init__(
        self,
        *,
        base_url: str | None = None,
        api_key: str | None = None,
        fail_mode: str | None = None,
        default_max_usd: float | None = None,
        require_session: bool | None = None,
        timeout: float = DEFAULT_TIMEOUT,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        super().__init__()
        self.base_url = (base_url or _env("PURSER_URL", "http://127.0.0.1:8790")).rstrip("/")
        self.api_key = api_key if api_key is not None else _env("PURSER_API_KEY")
        mode = (fail_mode or _env("PURSER_FAIL_MODE", "block") or "block").lower()
        self.fail_mode = "allow" if mode == "allow" else "block"
        self.default_max_usd = float(
            default_max_usd if default_max_usd is not None else (_env("PURSER_DEFAULT_MAX_USD", "0.05") or "0.05")
        )
        if require_session is None:
            require_session = (_env("PURSER_REQUIRE_SESSION", "false") or "false").lower() in ("1", "true", "yes")
        self.require_session = bool(require_session)
        self.timeout = timeout
        self._client = client
        self._owns_client = client is None

    async def _http(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(timeout=self.timeout)
            self._owns_client = True
        return self._client

    async def aclose(self) -> None:
        if self._owns_client and self._client is not None:
            await self._client.aclose()
            self._client = None

    def _auth_headers(self) -> dict[str, str]:
        h = {"Content-Type": "application/json"}
        if self.api_key:
            h["Authorization"] = f"Bearer {self.api_key}"
        return h

    def _ids(self, payload: Mapping[str, Any], user_api_key_dict: Any = None) -> tuple[str | None, str, str]:
        headers, meta = _headers(payload), _meta(payload)
        session = headers.get("x-agent-session") or meta.get("session_id") or meta.get("agent_session")
        u = user_api_key_dict
        principal = (
            headers.get("x-agent-principal")
            or meta.get("principal_id")
            or (getattr(u, "key_alias", None) if u is not None else None)
            or (getattr(u, "key_name", None) if u is not None else None)
            or (getattr(u, "user_id", None) if u is not None else None)
            or (getattr(u, "team_id", None) if u is not None else None)
            or "default-principal"
        )
        agent = headers.get("x-agent-id") or meta.get("agent_id") or (getattr(u, "agent_id", None) if u else None) or principal
        return (str(session) if session else None, str(agent), str(principal))

    async def _request(self, method: str, path: str, body: dict[str, Any]) -> httpx.Response:
        client = await self._http()
        return await client.request(method, f"{self.base_url}{path}", headers=self._auth_headers(), json=body)

    def _fail_closed(self, exc: Exception) -> None:
        if self.fail_mode != "allow":
            raise PurserRefusalError("ledger_unavailable", f"Purser unreachable ({exc}); failing closed.") from exc

    async def _authorize_payload(
        self,
        payload: MutableMapping[str, Any],
        *,
        user_api_key_dict: Any = None,
        call_id: str | None = None,
    ) -> Optional[dict[str, Any]]:
        meta = _ensure_meta(payload)
        if meta.get(HOLD_ID_KEY):
            return None

        session_id, agent_id, principal_id = self._ids(payload, user_api_key_dict)
        if not session_id:
            if self.require_session:
                raise PurserRefusalError("session_required", "session_id required (x-agent-session or metadata)")
            return None

        idem = str(
            call_id
            or payload.get("litellm_call_id")
            or _dict(payload.get("litellm_params")).get("litellm_call_id")
            or f"litellm-{os.urandom(8).hex()}"
        )
        try:
            max_tokens_i = int(payload.get("max_tokens") or payload.get("max_completion_tokens"))
        except (TypeError, ValueError):
            max_tokens_i = None

        estimated = estimate_max_minor(
            model=str(payload.get("model") or "") or None,
            messages=payload.get("messages"),
            max_tokens=max_tokens_i,
            default_max_usd=self.default_max_usd,
        )
        body = {
            "idempotency_key": idem,
            "session_id": session_id,
            "agent_id": agent_id,
            "principal_id": principal_id,
            "rail": "llm",
            "estimated_max_minor": estimated,
            "asset": "USD",
            "scale": SCALE,
            "metadata": {"model": payload.get("model"), "source": "purser-litellm"},
        }
        try:
            res = await self._request("POST", "/v1/authorize", body)
        except Exception as exc:  # noqa: BLE001
            self._fail_closed(exc)
            return None

        data = res.json() if res.content else {}
        if res.status_code in (200, 201) and data.get("hold_id"):
            meta[HOLD_ID_KEY] = data["hold_id"]
            meta[HOLD_TOKEN_KEY] = data.get("hold_token")
            lp = payload.get("litellm_params")
            if isinstance(lp, dict):
                lp_meta = lp.setdefault("metadata", {})
                if isinstance(lp_meta, dict):
                    lp_meta[HOLD_ID_KEY] = meta[HOLD_ID_KEY]
                    lp_meta[HOLD_TOKEN_KEY] = meta.get(HOLD_TOKEN_KEY)
            return data

        code = str(data.get("code") or "budget_refused")
        message = str(data.get("message") or res.text or "authorization refused")
        remaining = _dict(data.get("remaining")).get("session") or 0
        raise PurserRefusalError(code, message, current_cost=estimated / MICRO, max_budget=float(remaining) / MICRO)

    async def async_pre_call_hook(self, user_api_key_dict, cache, data, call_type):  # noqa: ANN001
        if isinstance(data, dict):
            await self._authorize_payload(data, user_api_key_dict=user_api_key_dict)
        return data

    async def async_pre_call_deployment_hook(self, kwargs, call_type):  # noqa: ANN001
        if isinstance(kwargs, dict):
            await self._authorize_payload(kwargs, call_id=kwargs.get("litellm_call_id"))
        return kwargs

    def _hold(self, kwargs: Mapping[str, Any]) -> tuple[str | None, str | None]:
        meta = _meta(kwargs)
        return meta.get(HOLD_ID_KEY), meta.get(HOLD_TOKEN_KEY)

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time):  # noqa: ANN001
        hold_id, hold_token = self._hold(kwargs)
        if not hold_id:
            return
        body: dict[str, Any] = {"actual_minor": usd_to_minor(kwargs.get("response_cost") or 0.0), "delivery": "delivered"}
        if hold_token:
            body["hold_token"] = hold_token
        try:
            await self._request("POST", f"/v1/holds/{hold_id}/commit", body)
        except Exception:
            if self.fail_mode == "block":
                raise

    async def async_log_failure_event(self, kwargs, response_obj, start_time, end_time):  # noqa: ANN001
        hold_id, hold_token = self._hold(kwargs)
        if not hold_id:
            return
        body: dict[str, Any] = {"reason": "llm_call_failed"}
        if hold_token:
            body["hold_token"] = hold_token
        try:
            await self._request("POST", f"/v1/holds/{hold_id}/release", body)
        except Exception:
            if self.fail_mode == "block":
                raise


proxy_handler_instance = PurserLogger()
