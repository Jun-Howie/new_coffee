"""Private client for the Lizilizi public realtime ticket endpoint.

The long-lived API key is used only for the HTTPS ticket request.  The
returned one-time secret is deliberately excluded from representations and
must be exchanged by exactly one realtime connection.
"""
from __future__ import annotations

import asyncio
import contextlib
from dataclasses import dataclass, field
import json
import math
import os
import time
from typing import Awaitable, Callable
from urllib.parse import urlencode

import httpx


TICKET_URL = "https://api.lizilizi.com/v1/realtime/client_secrets"
WEBSOCKET_URL = "wss://api.lizilizi.com/v1/realtime"
SERVICE_CODE = "lizi-omni"
_MAX_SECRET_SECONDS = 60 * 60
_MIN_SECRET_SECONDS = 5
_DEFAULT_RETRIES = 2
_SHARED_CLIENT: httpx.AsyncClient | None = None
_SHARED_LOOP: asyncio.AbstractEventLoop | None = None


def _shared_client() -> httpx.AsyncClient:
    global _SHARED_CLIENT, _SHARED_LOOP
    loop = asyncio.get_running_loop()
    if _SHARED_CLIENT is None or _SHARED_CLIENT.is_closed or _SHARED_LOOP is not loop:
        _SHARED_CLIENT = httpx.AsyncClient(
            follow_redirects=False,
            trust_env=False,
            timeout=httpx.Timeout(10.0, connect=5.0),
            limits=httpx.Limits(max_keepalive_connections=4, max_connections=8, keepalive_expiry=120.0),
        )
        _SHARED_LOOP = loop
    return _SHARED_CLIENT


async def prewarm_connection() -> None:
    """Establish a reusable TLS keep-alive socket without consuming ticket quota."""
    with contextlib.suppress(Exception):
        await _shared_client().head("https://api.lizilizi.com/", timeout=5.0)


async def aclose_shared_client() -> None:
    global _SHARED_CLIENT, _SHARED_LOOP
    client = _SHARED_CLIENT
    _SHARED_CLIENT = None
    _SHARED_LOOP = None
    if client is not None and not client.is_closed:
        with contextlib.suppress(Exception):
            await client.aclose()


class TicketError(RuntimeError):
    """Sanitized ticket failure safe for application logs."""

    def __init__(
        self, *, status: int | None, code: str, retryable: bool,
        request_id: str | None = None,
    ):
        self.status = status
        self.code = code
        self.retryable = retryable
        if isinstance(request_id, str):
            request_id = request_id[:128]
        self.request_id = request_id or None
        status_label = str(status) if status is not None else "network"
        detail = f"{status_label}/{code}"
        if self.request_id:
            detail = f"{detail}/{self.request_id}"
        super().__init__(f"Lizilizi ticket request failed ({detail})")


@dataclass(frozen=True)
class EphemeralTicket:
    session_id: str
    value: str = field(repr=False)
    expires_at: int

    def usable(self, *, now: float | None = None, margin: float = _MIN_SECRET_SECONDS) -> bool:
        current = time.time() if now is None else now
        return self.expires_at > current + margin


def omni_api_key() -> str:
    """Return the server-only API key without ever embedding it in errors."""
    value = os.getenv("COFFEE_OMNI_API_KEY", "")
    if not isinstance(value, str):
        value = ""
    value = value.strip()
    if not value or any(character.isspace() for character in value) or len(value) > 8192:
        raise TicketError(status=None, code="api_key_missing", retryable=False)
    return value


def _request_id(response: httpx.Response) -> str | None:
    """Return a log-safe platform request id, never a header dump."""
    headers = getattr(response, "headers", None)
    raw = headers.get("X-Request-Id") if headers is not None else None
    if not isinstance(raw, str):
        return None
    value = "".join(character for character in raw.strip()
                    if character.isprintable() and not character.isspace())
    return value[:128] or None


def _retry_after(response: httpx.Response, attempt: int) -> float:
    """Honor a short Retry-After on 503; otherwise use bounded exponential backoff."""
    fallback = 0.25 * (2 ** attempt)
    if response.status_code != 503:
        return fallback
    raw = response.headers.get("Retry-After")
    try:
        delay = float(raw)
    except (TypeError, ValueError):
        return fallback
    if not math.isfinite(delay) or delay < 0 or delay > 10:
        return fallback
    return min(10.0, max(0.25, delay))


def _error_code(response: httpx.Response) -> str:
    try:
        payload = response.json()
    except (ValueError, json.JSONDecodeError):
        payload = None
    error = payload.get("error") if isinstance(payload, dict) else None
    code = error.get("code") if isinstance(error, dict) else None
    if (isinstance(code, str) and 0 < len(code) <= 160
            and not any(character.isspace() for character in code)):
        return code
    return f"http_{response.status_code}"


def _parse_ticket(response: httpx.Response, *, now: float) -> EphemeralTicket:
    try:
        payload = response.json()
    except (ValueError, json.JSONDecodeError) as error:
        raise TicketError(
            status=502, code="invalid_ticket_response", retryable=False,
            request_id=_request_id(response),
        ) from error
    if not isinstance(payload, dict):
        raise TicketError(
            status=502, code="invalid_ticket_response", retryable=False,
            request_id=_request_id(response),
        )
    session_id = payload.get("session_id")
    secret = payload.get("client_secret")
    value = secret.get("value") if isinstance(secret, dict) else None
    expires_at = secret.get("expires_at") if isinstance(secret, dict) else None
    valid_expiry = (type(expires_at) in (int, float) and math.isfinite(expires_at)
                    and now + _MIN_SECRET_SECONDS < expires_at <= now + _MAX_SECRET_SECONDS)
    if (not isinstance(session_id, str) or not 0 < len(session_id) <= 256
            or any(character.isspace() for character in session_id)
            or not isinstance(value, str) or not 0 < len(value) <= 8192
            or any(character.isspace() for character in value)
            or not valid_expiry):
        raise TicketError(
            status=502, code="invalid_ticket_response", retryable=False,
            request_id=_request_id(response),
        )
    return EphemeralTicket(session_id=session_id, value=value, expires_at=int(expires_at))


async def fetch_client_secret(
    client: httpx.AsyncClient | None = None,
    *,
    retries: int = _DEFAULT_RETRIES,
    clock: Callable[[], float] = time.time,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> EphemeralTicket:
    """Mint one ticket, retrying only transient gateway/dependency failures."""
    if type(retries) is not int or not 0 <= retries <= 5:
        raise ValueError("retries must be between 0 and 5")
    api_key = omni_api_key()
    if client is None:
        client = _shared_client()
    for attempt in range(retries + 1):
        try:
            response = await client.post(
                TICKET_URL,
                headers={"Authorization": f"Bearer {api_key}"},
                json={"service_code": SERVICE_CODE},
            )
        except (httpx.TimeoutException, httpx.NetworkError) as error:
            failure = TicketError(status=None, code="ticket_request_failed", retryable=True)
            if attempt >= retries:
                raise failure from error
            await sleep(0.25 * (2 ** attempt))
            continue
        if response.status_code == 200:
            return _parse_ticket(response, now=clock())
        # The public SDK treats signing throttles as their own credential
        # outcome. Keep the platform's response body out of logs/UI while
        # preserving HTTP 429 for the browser credential callback.
        code = "rate_limited" if response.status_code == 429 else _error_code(response)
        retryable = response.status_code in (502, 503, 504)
        failure = TicketError(
            status=response.status_code, code=code, retryable=retryable,
            request_id=_request_id(response),
        )
        if not retryable or attempt >= retries:
            raise failure
        await sleep(_retry_after(response, attempt))
    raise TicketError(status=None, code="ticket_request_failed", retryable=True)


def ticket_ws_uri(ticket: EphemeralTicket) -> str:
    """Build the fixed-origin websocket URI without logging or retaining it."""
    if not isinstance(ticket, EphemeralTicket) or not ticket.usable():
        raise TicketError(status=None, code="ticket_expired", retryable=False)
    return WEBSOCKET_URL + "?" + urlencode({"token": ticket.value})
