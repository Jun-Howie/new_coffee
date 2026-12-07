"""Omni full-duplex voice. The browser never receives an upstream credential."""
from __future__ import annotations

import os
from dataclasses import dataclass, field

from fastapi import HTTPException


PROTOCOL_ID = 'rt-261021-b573f6970e5d'
OMNI_RELAY_ORIGIN = 'https://localhost'
_DISABLED = frozenset({'off', 'none', 'disabled'})


@dataclass(frozen=True)
class Configuration:
    endpoint: str
    gateway: str
    model: str
    scope: str
    key: str = field(repr=False)
    transport: str = 'websocket'
    same_origin_relay: bool = True
    provider: str = 'omni'


class ObservationState:
    """Coach workflow snapshot. Camera facts come from the Omni stage, not a local model."""

    def __init__(self):
        self.revision = 0

    def read(self, live):
        workflow = live.coach.snapshot()
        return {
            'user_confirmation': workflow.get('voice_confirmation'),
            'bean': getattr(live, 'selected_bean', None),
            'phase': live.coach.phase.value,
            'epoch': live.epoch,
            'revision': self.revision,
            'workflow': workflow,
            'observed_at': None,
            'age_seconds': None,
            'fresh': False,
            'status': 'unknown',
            'observation': None,
        }


def configuration():
    """Omni unless realtime voice is explicitly turned off."""
    provider = os.getenv('COFFEE_RTC_PROVIDER', 'omni').strip().lower()
    if provider in _DISABLED:
        return None
    return Configuration(OMNI_RELAY_ORIGIN, OMNI_RELAY_ORIGIN, 'lizi-omni', '', '')


def public_config():
    if configuration() is None:
        return None
    from . import rtc_omni
    return {
        'enabled': True,
        'endpoint': OMNI_RELAY_ORIGIN,
        'protocolId': PROTOCOL_ID,
        'transport': 'websocket',
        'provider': 'omni',
        'lipSync': rtc_omni.omni_lip_sync_enabled(),
        'sameOriginRelay': True,
        'voiceBeanSelection': True,
    }


def select_transport(value):
    if value not in ('legacy', 'rtc'):
        raise HTTPException(400, '语音传输参数无效')
    if value == 'rtc' and configuration() is None:
        raise HTTPException(503, '实时语音暂不可用')
    return value
