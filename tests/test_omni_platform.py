import asyncio
import json
import time
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

from coffee_helper import omni_platform


def _client(handler):
    return httpx.AsyncClient(
        transport=httpx.MockTransport(handler),
        follow_redirects=False,
        trust_env=False,
    )


def test_fetch_client_secret_uses_fixed_endpoint_and_server_key(monkeypatch):
    monkeypatch.setenv("COFFEE_OMNI_API_KEY", "  sk_private  ")
    now = 1_800_000_000
    seen = {}

    def handler(request):
        seen["url"] = str(request.url)
        seen["authorization"] = request.headers.get("authorization")
        seen["content_type"] = request.headers.get("content-type")
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, json={
            "session_id": "realtime_session_1",
            "client_secret": {"value": "ticket+with/slash", "expires_at": now + 300},
        })

    async def run():
        async with _client(handler) as client:
            return await omni_platform.fetch_client_secret(client, clock=lambda: now)

    ticket = asyncio.run(run())
    assert seen == {
        "url": "https://api.lizilizi.com/v1/realtime/client_secrets",
        "authorization": "Bearer sk_private",
        "content_type": "application/json",
        "body": {"service_code": "lizi-omni"},
    }
    assert ticket.session_id == "realtime_session_1"
    assert ticket.value == "ticket+with/slash"
    assert ticket.expires_at == now + 300
    assert ticket.value not in repr(ticket)


def test_signing_rate_limit_has_stable_sanitized_code(monkeypatch):
    monkeypatch.setenv("COFFEE_OMNI_API_KEY", "server-only-key")
    request = httpx.Request("POST", omni_platform.TICKET_URL)
    response = httpx.Response(
        429, request=request,
        json={"error": {"code": "untrusted_platform_detail"}},
    )
    client = httpx.AsyncClient(transport=httpx.MockTransport(lambda _request: response))

    async def run():
        async with client:
            return await omni_platform.fetch_client_secret(client)

    with pytest.raises(omni_platform.TicketError) as raised:
        asyncio.run(run())
    assert raised.value.status == 429
    assert raised.value.code == "rate_limited"
    assert raised.value.retryable is False


def test_ticket_ws_uri_uses_encoded_one_time_secret():
    ticket = omni_platform.EphemeralTicket(
        session_id="s", value="ticket+with/slash?", expires_at=int(time.time()) + 300)
    url = omni_platform.ticket_ws_uri(ticket)
    parsed = urlsplit(url)
    assert (parsed.scheme, parsed.netloc, parsed.path) == (
        "wss", "api.lizilizi.com", "/v1/realtime")
    assert parse_qs(parsed.query) == {"token": ["ticket+with/slash?"]}
    assert "Authorization" not in url


@pytest.mark.parametrize("status,code", [
    (400, "invalid_request"),
    (401, "invalid_api_key"),
    (402, "api_key_quota_exhausted"),
    (403, "service_access_disabled"),
])
def test_permanent_ticket_errors_are_not_retried_or_leaked(monkeypatch, status, code):
    api_key = "sk_do_not_log"
    monkeypatch.setenv("COFFEE_OMNI_API_KEY", api_key)
    calls = 0

    def handler(_request):
        nonlocal calls
        calls += 1
        return httpx.Response(status, json={"error": {
            "code": code, "message": "secret response body " + api_key}})

    async def run():
        async with _client(handler) as client:
            return await omni_platform.fetch_client_secret(client, retries=2)

    with pytest.raises(omni_platform.TicketError) as raised:
        asyncio.run(run())
    assert calls == 1
    assert raised.value.status == status
    assert raised.value.code == code
    assert raised.value.retryable is False
    assert api_key not in str(raised.value)
    assert "secret response body" not in str(raised.value)


def test_ticket_503_retries_with_bounded_backoff(monkeypatch):
    monkeypatch.setenv("COFFEE_OMNI_API_KEY", "sk_private")
    now = 1_800_000_000
    calls = 0
    delays = []

    def handler(_request):
        nonlocal calls
        calls += 1
        if calls < 3:
            return httpx.Response(503, json={"error": {"code": "dependency_unavailable"}})
        return httpx.Response(200, json={
            "session_id": "s", "client_secret": {"value": "once", "expires_at": now + 60}})

    async def fake_sleep(delay):
        delays.append(delay)

    async def run():
        async with _client(handler) as client:
            return await omni_platform.fetch_client_secret(
                client, retries=2, clock=lambda: now, sleep=fake_sleep)

    assert asyncio.run(run()).value == "once"
    assert calls == 3
    assert delays == [0.25, 0.5]


@pytest.mark.parametrize("payload", [
    {},
    {"session_id": "s", "client_secret": {"value": "", "expires_at": 1_800_000_300}},
    {"session_id": "s", "client_secret": {"value": "once", "expires_at": 1_800_000_001}},
    {"session_id": "bad id", "client_secret": {"value": "once", "expires_at": 1_800_000_300}},
])
def test_invalid_success_response_is_rejected_without_payload(monkeypatch, payload):
    monkeypatch.setenv("COFFEE_OMNI_API_KEY", "sk_private")

    async def run():
        async with _client(lambda _: httpx.Response(200, json=payload)) as client:
            return await omni_platform.fetch_client_secret(client, clock=lambda: 1_800_000_000)

    with pytest.raises(omni_platform.TicketError) as raised:
        asyncio.run(run())
    assert raised.value.code == "invalid_ticket_response"
    assert "once" not in str(raised.value)


def test_missing_api_key_fails_before_network(monkeypatch):
    monkeypatch.delenv("COFFEE_OMNI_API_KEY", raising=False)
    called = False

    def handler(_request):
        nonlocal called
        called = True
        return httpx.Response(500)

    async def run():
        async with _client(handler) as client:
            return await omni_platform.fetch_client_secret(client)

    with pytest.raises(omni_platform.TicketError) as raised:
        asyncio.run(run())
    assert raised.value.code == "api_key_missing"
    assert called is False
