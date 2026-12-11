"""Same-origin Omni session tickets. Provider credentials never reach the browser."""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import hmac
import secrets
import time
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from fastapi import HTTPException


HANDLE_SECONDS = 60


@dataclass
class Pending:
    digest: bytes = field(repr=False)
    secret: str = field(repr=False)
    session_id: str | None
    endpoint: str
    expires_at: int
    deadline: float
    epoch: int
    provider: str = 'omni'


class RelaySession:
    """One live cup may hold a single Omni websocket ticket."""

    def __init__(self):
        self.pending = None
        self.active = None
        self.active_task = None
        self.active_done = None
        # Ticket minting crosses an await boundary.  Keep it on the per-live
        # relay so two browser requests cannot mint two upstream credentials
        # for the same cup at the same time.
        self.minting = False
        self.closing = False

    def issue(self, secret, endpoint, epoch, provider='omni'):
        now = time.time()
        expires = min(secret['expires_at'], int(now) + HANDLE_SECONDS)
        if expires <= now:
            raise HTTPException(502, '实时语音连接暂不可用，请稍后重试')
        session_id = secret.get('session_id')
        if (provider == 'omni-platform'
                and (not isinstance(session_id, str) or not 0 < len(session_id) <= 256
                     or any(character.isspace() for character in session_id))):
            raise HTTPException(502, '实时语音连接暂不可用，请稍后重试')
        handle = secrets.token_urlsafe(32)
        self.pending = Pending(hashlib.sha256(handle.encode()).digest(), secret['value'],
                               session_id, endpoint, expires,
                               time.monotonic() + expires - now, epoch, provider)
        issued = {'client_secret': {'value': handle, 'expires_at': expires}}
        if session_id is not None:
            issued['session_id'] = session_id
        return issued

    def has_pending(self, epoch=None):
        """Return whether an unconsumed handle is still usable, clearing stale state."""
        pending = self.pending
        if pending is None:
            return False
        if (time.time() >= pending.expires_at or time.monotonic() >= pending.deadline
                or epoch is not None and pending.epoch != epoch):
            self.pending = None
            return False
        return True

    def consume(self, handle, endpoint, epoch, provider='omni'):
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
