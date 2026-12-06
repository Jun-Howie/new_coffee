"""Bounded, same-origin WMP2 relay. Provider credentials never reach the browser."""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import hmac
import logging
import re
import secrets
import ssl
import time
from dataclasses import dataclass, field
from urllib.parse import urlencode, urlsplit

import anyio
from fastapi import HTTPException
from websockets.asyncio.client import connect

from . import rtc_voice, rtc_model
from .rtc_openplatform import Adapter, ProtocolError

HANDLE_SECONDS = 60
IDLE_SECONDS = 60
LIFETIME_SECONDS = 30 * 60
CHECK_SECONDS = 1
MAX_BINARY = 1024 * 1024
MAX_TEXT = 256 * 1024

# A private, unregistered logger avoids URL/header/frame logging even when the
# application enables debug logging on the standard websockets logger.
QUIET_LOGGER = logging.Logger('coffee-rtc-upstream', level=logging.CRITICAL + 1)
QUIET_LOGGER.addHandler(logging.NullHandler())
QUIET_LOGGER.propagate = False
QUIET_LOGGER.disabled = True


class FixedOriginConnect(connect):
    def process_redirect(self, exc):
        # Never let a handshake redirect carry the ticket to another URL.
        return exc


def open_upstream(url):
    return FixedOriginConnect(url, proxy=None, ssl=ssl.create_default_context(),
                              logger=QUIET_LOGGER, compression=None, open_timeout=10,
                              ping_interval=20, ping_timeout=20, close_timeout=3,
                              max_size=MAX_BINARY, max_queue=4, write_limit=32768)


@dataclass
class Pending:
    digest: bytes = field(repr=False)
    secret: str = field(repr=False)
    endpoint: str
    expires_at: int
    deadline: float
    epoch: int
    provider: str = 'legacy'


class RelayState:
    def __init__(self):
        self.pending = None
        self.minting = False
        self.active = None
        self.active_task = None
        self.active_done = None
        self.closing = False

    def issue(self, secret, endpoint, epoch, provider='legacy'):
        now = time.time()
        expires = min(secret['expires_at'], int(now) + HANDLE_SECONDS)
        if expires <= now:
            raise HTTPException(502, '实时语音连接暂不可用，请稍后重试')
        handle = secrets.token_urlsafe(32)
        self.pending = Pending(hashlib.sha256(handle.encode()).digest(), secret['value'],
                               endpoint, expires, time.monotonic() + expires - now, epoch, provider)
        return {'client_secret': {'value': handle, 'expires_at': expires}}

    def consume(self, handle, endpoint, epoch, provider='legacy'):
        # No await: validate and reserve the one active connection atomically.
        pending = self.pending
        if self.active is not None or pending is None:
            raise HTTPException(403, '实时语音连接无效')
        if (time.time() >= pending.expires_at or time.monotonic() >= pending.deadline
                or pending.epoch != epoch or pending.endpoint != endpoint or pending.provider != provider):
            self.pending = None
            raise HTTPException(403, '实时语音连接无效')
        if not hmac.compare_digest(pending.digest, hashlib.sha256(handle.encode()).digest()):
            raise HTTPException(403, '实时语音连接无效')
        self.pending = None
        marker = self.active = object()
        self.active_task = asyncio.current_task()
        self.active_done = asyncio.Event()
        self.closing = False
        return marker, pending

    def release(self, marker):
        if self.active is marker:
            done = self.active_done
            self.active = self.active_task = self.active_done = None
            self.closing = False
            if done is not None:
                done.set()

    async def close(self):
        self.pending = None
        task, done = self.active_task, self.active_done
        if task is not None and task is not asyncio.current_task():
            if not self.closing:
                self.closing = True
                task.cancel()
            if done is not None:
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(done.wait(), 10)


async def issue_handle(live, check):
    config = rtc_voice.configuration()
    if config is None or not config.same_origin_relay:
        raise HTTPException(503, '实时语音暂不可用')
    state = live.rtc_relay
    if state.active is not None or state.minting:
        raise HTTPException(409, '实时语音连接正在使用')
    state.minting = True
    try:
        model_service = rtc_model.binding(live) if config.provider == 'openplatform' else None
        result = await rtc_voice.issue_token(check, **({'model_service': model_service} if model_service else {}))
        check()
        current = rtc_voice.configuration()
        if current is None or not current.same_origin_relay or current.endpoint != config.endpoint or current.provider != config.provider:
            raise HTTPException(503, '实时语音暂不可用')
        return state.issue(result['client_secret'], config.endpoint, live.epoch, config.provider)
    finally:
        state.minting = False


def same_origin(ws):
    try:
        origin = urlsplit(ws.headers.get('origin', ''))
        target = urlsplit(str(ws.url))
        scheme = {'ws': 'http', 'wss': 'https'}.get(target.scheme)
        return (origin.scheme == scheme and origin.netloc.lower() == target.netloc.lower()
                and not origin.username and not origin.password and origin.path in ('', '/')
                and not origin.query and not origin.fragment
                and (scheme == 'https' or scheme == 'http'
                     and target.hostname in ('127.0.0.1', 'localhost', '::1')))
    except ValueError:
        return False


class PolicyEnd(Exception):
    def __init__(self, code=1008):
        self.code = code


def bounded_message(value):
    if isinstance(value, bytes):
        if len(value) > MAX_BINARY:
            raise PolicyEnd(1009)
    elif isinstance(value, str):
        if len(value.encode('utf-8')) > MAX_TEXT:
            raise PolicyEnd(1009)
    else:
        raise PolicyEnd()
    return value


def audit_bean_transcript(live, text):
    """Record only finalized user speech while this experience awaits a bean."""
    if (getattr(live, 'active', False) and getattr(live, 'experience', False)
            and getattr(live, 'choosing_bean', False)):
        record = getattr(live, 'log_bean_dialogue', None)
        if callable(record):
            record('asr_transcript', transcript=text, source='rtc', epoch=live.epoch)


def audit_voice_utterance(live, role, text):
    """Record finalized user and assistant speech across the full session."""
    if getattr(live, 'active', False) and role in ('user', 'assistant') and isinstance(text, str) and text.strip():
        record = getattr(live, 'log_voice_session', None)
        turn = getattr(live, '_voice_latency_turn', None)
        if role == 'user':
            sequence = getattr(live, '_voice_latency_sequence', 0) + 1
            live._voice_latency_sequence = sequence
            turn = {'id': f'{live.epoch}:{sequence}', 'epoch': live.epoch,
                    'final_at': time.monotonic(), 'claimed': False}
            live._voice_latency_turn = turn
        if callable(record):
            record('user_transcript' if role == 'user' else 'assistant_transcript',
                   transcript=text, source='rtc',
                   turn=turn['id'] if turn and turn['epoch'] == live.epoch else None)


def audit_first_audio(live, utterance_id, size):
    if not getattr(live, 'active', False):
        return
    mark = {'at': time.monotonic(), 'epoch': live.epoch, 'utterance_id': utterance_id}
    live._rtc_first_pcm = mark
    record = getattr(live, 'log_voice_session', None)
    if callable(record):
        record('first_tts_pcm', source='rtc', utterance_id=utterance_id, audio_bytes=size)


async def serve(ws, live, check):
    # Own a relay task, never an ASGI server or TestClient wrapper task whose
    # lifetime may extend beyond this route returning.
    task = asyncio.create_task(_serve_session(ws, live, check))
    try:
        await task
    except asyncio.CancelledError:
        pass
    finally:
        if not task.done():
            task.cancel()
        with anyio.CancelScope(shield=True):
            await asyncio.gather(task, return_exceptions=True)


async def _serve_session(ws, live, check):
    state = live.rtc_relay
    marker = upstream = None
    tasks = []
    close_code = 1000
    try:
        # Parse before redacting the ASGI scope to prevent normal access logging
        # of even the one-time opaque browser handle.
        query = list(ws.query_params.multi_items())
        origin_ok = same_origin(ws)
        ws.scope['query_string'] = b''
        config = rtc_voice.configuration()
        check()
        if (not origin_ok or config is None or not config.same_origin_relay
                or len(query) != 1 or query[0][0] != 'token'
                or not re.fullmatch(r'[A-Za-z0-9_-]{43}', query[0][1])):
            raise PolicyEnd()
        marker, pending = state.consume(query[0][1], config.endpoint, live.epoch, config.provider)
        epoch = live.epoch
        # Only this fixed, server-configured path receives the upstream ticket.
        path = '/v1/realtime?' if pending.provider == 'openplatform' else '/ws?'
        url = pending.endpoint.replace('https://', 'wss://', 1) + path + urlencode({'token': pending.secret})
        adapter = None
        if pending.provider == 'openplatform':
            target = urlsplit(str(ws.url))
            scheme = 'https' if target.scheme == 'wss' else 'http'
            observation = scheme + '://' + target.netloc + target.path.removesuffix('/ws') + '/observation'
            adapter = Adapter(observation,
                              on_transcript=lambda text: (audit_bean_transcript(live, text),
                                                          audit_voice_utterance(live, 'user', text)),
                              on_assistant=lambda text: audit_voice_utterance(live, 'assistant', text),
                              on_first_audio=lambda identifier, size: audit_first_audio(live, identifier, size))
        await ws.accept()
        async with open_upstream(url) as upstream:
            check()
            began = last_activity = time.monotonic()

            def quick_check():
                if not live.active or live.ws is None or live.epoch != epoch or state.active is not marker:
                    raise PolicyEnd()

            async def from_browser():
                nonlocal last_activity
                while True:
                    message = await ws.receive()
                    if message['type'] == 'websocket.disconnect':
                        return
                    value = message.get('bytes') if message.get('bytes') is not None else message.get('text')
                    bounded_message(value)
                    quick_check()
                    for frame in adapter.browser(value) if adapter else [value]:
                        await asyncio.wait_for(upstream.send(bounded_message(frame)), 10)
                    last_activity = time.monotonic()

            async def from_upstream():
                nonlocal last_activity
                async for value in upstream:
                    bounded_message(value)
                    quick_check()
                    for frame in adapter.upstream(value) if adapter else [value]:
                        bounded_message(frame)
                        if isinstance(frame, bytes):
                            await asyncio.wait_for(ws.send_bytes(frame), 10)
                        else:
                            await asyncio.wait_for(ws.send_text(frame), 10)
                    last_activity = time.monotonic()

            async def watchdog():
                while True:
                    await asyncio.sleep(CHECK_SECONDS)
                    check()
                    current = rtc_voice.configuration()
                    if (live.epoch != epoch or current is None or not current.same_origin_relay
                            or current.endpoint != pending.endpoint or current.provider != pending.provider
                            or time.monotonic() - began >= LIFETIME_SECONDS
                            or time.monotonic() - last_activity >= IDLE_SECONDS):
                        raise PolicyEnd()

            tasks = [asyncio.create_task(from_browser()), asyncio.create_task(from_upstream()),
                     asyncio.create_task(watchdog())]
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
    except asyncio.CancelledError:
        close_code = 1001
    except (HTTPException, PolicyEnd, ProtocolError) as exc:
        close_code = exc.code if isinstance(exc, PolicyEnd) else 1008
    except Exception:
        # Do not log provider URLs, status responses, payloads, or exception text.
        close_code = 1011
    finally:
        ws.scope['query_string'] = b''
        # ASGI servers cancel a disconnected handler; still finish bounded
        # socket/task cleanup and release the active slot before returning.
        try:
            with anyio.CancelScope(shield=True):
                for task in tasks:
                    task.cancel()
                if tasks:
                    await asyncio.gather(*tasks, return_exceptions=True)
                if upstream is not None:
                    with contextlib.suppress(Exception):
                        await asyncio.wait_for(upstream.close(), 3)
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(ws.close(code=close_code), 3)
        finally:
            if marker is not None:
                state.release(marker)
