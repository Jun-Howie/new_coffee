"""Authenticated local relay for the original Lizi Omni duplex service."""
from __future__ import annotations

import asyncio
import base64
import binascii
import contextlib
import io
import json
import logging
import math
import os
import re
import ssl
import struct
import time
import unicodedata
from types import SimpleNamespace
from urllib.parse import urlsplit

from fastapi import HTTPException
from PIL import Image
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus

from . import (bean_dialogue, rtc_relay, spoken_confirmation, focused_question,
               omni_preparation, omni_clarification, omni_platform)
from .beans import BEANS
from .domain import SAY, Coach, Recipe
from . import omni_brew_workflow

def validate_jpeg(data: bytes):
    if not 100<len(data)<=2*1024*1024:raise ValueError('invalid frame size')
    with Image.open(io.BytesIO(data)) as image:
        if image.format!='JPEG' or image.width*image.height>4096*2160:raise ValueError('invalid image')
        image.verify()


ENDPOINT = omni_platform.WEBSOCKET_URL
# Lip frames and camera JSON can exceed the previous 512 KiB downlink cap.
UPSTREAM_MAX_BYTES = 3 * 1024 * 1024
_LIP_SYNC_OFF = frozenset({'0', 'false', 'no', 'off'})
_REALTIME_PATH = '/v1/realtime'
_WARMUP_STATUS = {'stage': 'idle', 'elapsed_ms': 0}
_WMP2_HEADER = struct.Struct('>4sBBIdIfH')
_APR1_HEADER = struct.Struct('>4sBHHh')
_WMP2_STREAMS = {2: ('video', 2), 3: ('audio.pair', 1)}
_PLATFORM_PROVIDER = 'omni-platform'
_DIRECT_WMP2_PROVIDER = 'omni-direct-wmp2'
_DIRECT_JSON_PROVIDER = 'omni-direct-json'


def direct_json_media():
    return os.getenv('COFFEE_DIRECT_MEDIA') == 'json' and bool(os.getenv('COFFEE_OMNI_URL', '').strip())


def defer_video_until_bean():
    return os.getenv('COFFEE_DEFER_VIDEO', '0').strip().lower() in {'1', 'true', 'yes', 'on'}

_PLATFORM_PROTOCOL_ID = 'rt-261120-e6d88b3d8dd3'
_PLATFORM_NOTICES = frozenset({
    'authentication_failed', 'authentication_unavailable',
    'client_secret_invalid', 'client_secret_used', 'client_secret_expired',
    'api_key_revoked', 'api_key_disabled', 'api_key_expired',
    'account_disabled', 'service_access_disabled', 'points_exhausted',
    'api_key_quota_exhausted', 'server_shutdown', 'service_unavailable',
    'session_terminated',
})

# A ticket lives in the websocket query string.  The client logger and redirect
# handling must never expose or carry it to a second origin.
_QUIET_LOGGER = logging.Logger('coffee-omni-platform', level=logging.CRITICAL + 1)
_QUIET_LOGGER.addHandler(logging.NullHandler())
_QUIET_LOGGER.propagate = False
_QUIET_LOGGER.disabled = True


class _FixedOriginConnect(connect):
    def process_redirect(self, exc):
        return exc


def _retryable_platform_handshake(error):
    """Documented pre-exchange 503 failures may reuse a still-valid ticket."""
    response = getattr(error, 'response', None)
    if not isinstance(error, InvalidStatus) or getattr(response, 'status_code', None) != 503:
        return False
    body = bytes(getattr(response, 'body', b''))
    try:
        payload = json.loads(body)
    except (TypeError, ValueError, UnicodeDecodeError):
        payload = None
    error_value = payload.get('error') if isinstance(payload, dict) else None
    code = error_value.get('code') if isinstance(error_value, dict) else payload.get('code') if isinstance(payload, dict) else None
    return code in {
        'no_capacity', 'no_instance', 'seat_reservation_unavailable',
        'gateway_unavailable',
    }


def _platform_handshake_status(error):
    """Return only the HTTP status, never the ticket URI or response body."""
    response = getattr(error, 'response', None)
    status = getattr(response, 'status_code', None)
    return status if type(status) is int and 100 <= status <= 599 else None


def _platform_notice(event):
    """Return only a documented platform notice code, never its raw message."""
    if not isinstance(event, dict) or event.get('type') != 'error':
        return None
    code = event.get('code')
    return code if code in _PLATFORM_NOTICES else None


def _platform_target_configuration(event):
    """True when session.updated echoes the audio-only target, not session.init."""
    echoed = event.get('session') if isinstance(event, dict) else None
    if not isinstance(echoed, dict):
        return False
    prompt = echoed.get('system_prompt')
    tools = echoed.get('tools')
    return (
        echoed.get('video_enabled') is False
        or (isinstance(prompt, str) and len(prompt) > 0)
        or (isinstance(tools, (list, tuple, dict)) and len(tools) > 0)
    )


def _platform_close_code(code, notice=None):
    """Translate upstream auth lifecycle closes without exposing a reason."""
    if code in (1000, 4401, 4005, 1001, 1013, 4000, 4500, 1009):
        return code
    if code == 1006:
        if notice == 'server_shutdown':
            return 1001
        if notice == 'authentication_unavailable':
            return 4500
        if notice == 'session_terminated':
            return 4000
        if notice == 'service_unavailable':
            return 1013
        if notice in {
            'api_key_revoked', 'api_key_disabled', 'api_key_expired',
            'account_disabled', 'service_access_disabled', 'points_exhausted',
            'api_key_quota_exhausted',
        }:
            return 4005
        if (isinstance(notice, str) and notice.startswith('client_secret_')
                or notice == 'authentication_failed'):
            return 4401
    return 1011


class _PlatformConnect:
    """Fixed-origin connection with two bounded, ticket-safe handshake retries."""
    def __init__(self, ticket):
        self.ticket = ticket
        self.connection = None

    def _connection(self):
        return _FixedOriginConnect(
            omni_platform.ticket_ws_uri(self.ticket), proxy=None,
            ssl=ssl.create_default_context(), logger=_QUIET_LOGGER,
            compression=None, max_size=UPSTREAM_MAX_BYTES, max_queue=4,
            open_timeout=10, close_timeout=3,
        )

    async def __aenter__(self):
        delays = (0.5, 1.0)
        for attempt in range(3):
            connection = self._connection()
            try:
                socket = await connection.__aenter__()
                self.connection = connection
                return socket
            except InvalidStatus as error:
                if (attempt >= 2 or not self.ticket.usable()
                        or not _retryable_platform_handshake(error)):
                    raise
                await asyncio.sleep(delays[attempt])
        raise RuntimeError('unreachable')

    async def __aexit__(self, exc_type, exc, traceback):
        if self.connection is not None:
            return await self.connection.__aexit__(exc_type, exc, traceback)
        return False


def warm_prefix_status():
    return dict(_WARMUP_STATUS)


def _warmup_stage(stage, started=None, **values):
    _WARMUP_STATUS.clear()
    _WARMUP_STATUS.update({'stage': stage, **values})
    if started is not None:
        _WARMUP_STATUS['elapsed_ms'] = round((time.monotonic() - started) * 1000, 1)


def sanitized_workflow_event(event):
    """Keep workflow evidence useful for diagnosis without logging image payloads."""
    if not isinstance(event, dict) or event.get('type') not in ('workflow.observation', 'workflow.node'):
        return None
    kind = event['type']
    logged = {'type': kind}
    for key in ('seq', 'workflow_id', 'run_id', 'request_id'):
        value = event.get(key)
        if isinstance(value, (str, int)) and not isinstance(value, bool):
            logged[key] = value[:160] if isinstance(value, str) else value
    if kind == 'workflow.node':
        for key in ('node', 'status', 'reason'):
            value = event.get(key)
            if isinstance(value, str):
                logged[key] = value[:240]
        stamp = event.get('time_ms')
        if type(stamp) is int and stamp >= 0:
            logged['time_ms'] = stamp
        return logged

    facts = event.get('facts')
    if isinstance(facts, dict):
        logged['facts'] = {
            str(key)[:80]: value for key, value in list(facts.items())[:32]
            if isinstance(value, str) and value in ('yes', 'no', 'unknown')
        }
    confidence = event.get('confidence')
    if isinstance(confidence, dict):
        logged['confidence'] = {
            str(key)[:80]: float(value) for key, value in list(confidence.items())[:32]
            if type(value) in (int, float) and 0 <= value <= 1
        }
    evidence = event.get('evidence')
    if isinstance(evidence, str):
        logged['evidence'] = evidence[:1024]
    source = event.get('source')
    captures = source.get('frame_capture_us') if isinstance(source, dict) else None
    if isinstance(captures, list):
        captures = [stamp for stamp in captures[:16] if type(stamp) is int and stamp >= 0]
        if captures:
            logged['source'] = {'frame_capture_us': captures}
    return logged


def omni_endpoint():
    """Official upstream URL; an explicit override remains for isolated tests."""
    value = os.environ['COFFEE_OMNI_URL'] if 'COFFEE_OMNI_URL' in os.environ else ENDPOINT
    if not isinstance(value, str) or not value or any(char.isspace() for char in value):
        raise ValueError('invalid Omni endpoint')
    if '?' in value or '#' in value:
        raise ValueError('invalid Omni endpoint')
    try:
        parts = urlsplit(value)
        hostname = parts.hostname
        _ = parts.port
    except ValueError:
        raise ValueError('invalid Omni endpoint') from None
    path = parts.path or ''
    if (parts.scheme not in ('ws', 'wss') or not hostname
            or parts.username or parts.password
            or parts.query or parts.fragment
            or not (path == _REALTIME_PATH or path.endswith(_REALTIME_PATH))):
        raise ValueError('invalid Omni endpoint')
    return value


def direct_omni_endpoint():
    """Return validated direct WS URL when COFFEE_OMNI_URL is explicitly set, else None."""
    raw = os.environ.get('COFFEE_OMNI_URL', '').strip()
    if not raw:
        return None
    return omni_endpoint()


def omni_headers():
    """Bearer header for direct Omni endpoints; the platform path never calls this."""
    token = os.getenv('COFFEE_OMNI_TOKEN', '')
    if not isinstance(token, str):
        return {}
    token = token.strip()
    if not token:
        return {}
    return {'Authorization': f'Bearer {token}'}


def omni_ssl_context(url):
    """Return an SSLContext backed by COFFEE_OMNI_CA_CERT for direct wss:// endpoints."""
    if not isinstance(url, str) or not url.startswith('wss://'):
        return None
    ca_cert = os.getenv('COFFEE_OMNI_CA_CERT', '').strip()
    if not ca_cert:
        return None
    return ssl.create_default_context(cafile=ca_cert)


def wmp2_session_init(*, video_enabled):
    """Build the documented WMP2 negotiation sent after ``session.created``."""
    value = {
        'type': 'session.init',
        'media_protocol': 'wmp2',
        'audio': {
            'codec': 'opus', 'sample_rate': 16000, 'channels': 1,
            'frame_duration_ms': 20, 'bitrate_bps': 24000,
            'use_aec_ref': True,
        },
        'video': ({'codec': 'h264', 'width': 960, 'height': 540}
                  if video_enabled else {'codec': 'off'}),
    }
    return value


def wmp2_packet(value):
    """Validate one browser WMP2 packet without decoding private media."""
    if not isinstance(value, bytes) or not _WMP2_HEADER.size < len(value) <= 1024 * 1024:
        raise ValueError('Invalid WMP2 frame')
    magic, stream_id, codec_id, sequence, capture_wall, media_ms, duration_ms, deadline_ms = (
        _WMP2_HEADER.unpack_from(value))
    expected = _WMP2_STREAMS.get(stream_id)
    if (magic != b'WMP2' or expected is None or codec_id != expected[1]
            or not math.isfinite(capture_wall) or not 0 < capture_wall < 10**15
            or not math.isfinite(media_ms) or not 0 <= media_ms <= 86400_000
            or not math.isfinite(duration_ms) or not 0 < duration_ms <= 5000
            or not 0 < deadline_ms <= 5000):
        raise ValueError('Invalid WMP2 frame')
    if stream_id == 3 and (duration_ms != 20 or len(value) > 8192):
        raise ValueError('Invalid WMP2 audio frame')
    if stream_id == 3:
        payload = memoryview(value)[_WMP2_HEADER.size:]
        if len(payload) < _APR1_HEADER.size:
            raise ValueError('Invalid WMP2 audio pair')
        apr_magic, flags, mic_bytes, ref_bytes, _ = _APR1_HEADER.unpack_from(payload)
        ref_present, ref_silence = bool(flags & 1), bool(flags & 2)
        if (apr_magic != b'APR1' or flags & ~3 or mic_bytes <= 0
                or len(payload) != _APR1_HEADER.size + mic_bytes + ref_bytes
                or ref_present != bool(ref_bytes)
                or ref_present == ref_silence):
            raise ValueError('Invalid WMP2 audio pair')
    if stream_id == 2 and len(value) > 512 * 1024:
        raise ValueError('Invalid WMP2 video frame')
    return {
        'stream': expected[0], 'sequence': sequence,
        'capture_wall_ms': capture_wall, 'media_timestamp_ms': media_ms,
        'duration_ms': duration_ms, 'deadline_offset_ms': deadline_ms,
    }


def _safe_error_message(error):
    """Keep logs useful without ever persisting a query credential."""
    if isinstance(error, omni_platform.TicketError):
        return f'{error.code} ({error.status if error.status is not None else "network"})'
    message = str(error)
    message = re.sub(r'([?&]token=)[^&\s]+', r'\1<redacted>', message, flags=re.I)
    return message[:500]


def _platform_connect(ticket):
    return _PlatformConnect(ticket)


def omni_lip_sync_enabled():
    """Lip-sync stays on unless the operator explicitly turns it off."""
    value = os.getenv('COFFEE_OMNI_LIP_SYNC', '1')
    if not isinstance(value, str):
        return True
    return value.strip().lower() not in _LIP_SYNC_OFF


TOOL_NAME = 'coffee_state'
TOOL = {'type': 'function', 'function': {
    'name': TOOL_NAME,
    'description': '读取本杯已选咖啡豆、服务器冲煮阶段和用户确认。每次回答进度前读取。此工具不提供视觉事实，不能据此声称已经看到或完成操作。',
    'parameters': {'type': 'object', 'properties': {}, 'additionalProperties': False},
}}
CHOOSE_TOOL_NAME = 'choose_coffee_bean'
CHOOSE_TOOL = {'type': 'function', 'function': {
    'name': CHOOSE_TOOL_NAME,
    'description': '根据对话语义判断用户是否点单、接受上一轮唯一推荐，或明确改选另一款豆。接受推荐时用户可省略豆名。仅表达风味偏好、咨询或拒绝时不要调用。',
    'parameters': {'type': 'object', 'properties': {
        'bean_id': {'type': 'string', 'enum': [bean['id'] for bean in BEANS]},
        'transcript': {'type': 'string', 'description': '当前用户完整原话，逐字复制，不改写。'},
        'evidence': {'type': 'string', 'description': '当前原话中表达点单、接受刚才推荐或换豆的逐字片段。'},
        'basis': {'type': 'string', 'enum': ['named_order', 'accept_recommendation'],
                  'description': '用户省略豆名但语义上同意现在冲刚推荐的豆，填accept_recommendation。'},
    }, 'required': ['bean_id', 'transcript', 'evidence'], 'additionalProperties': False},
}}
RESTART_TOOL_NAME = 'restart_brew'
RESTART_TOOL = {'type': 'function', 'function': {
    'name': RESTART_TOOL_NAME,
    'description': '用户明确要求重新选豆、重开一杯、从头开始，或已加粉后确认放弃这杯时，重开本杯。bean_id仅在原话指定唯一新豆时提供；回到选豆时省略。否定、疑问、假设和引述不能重开。',
    'parameters': {'type': 'object', 'properties': {
        'transcript': {'type': 'string', 'description': '当前用户完整原话，逐字复制，不改写。'},
        'evidence': {'type': 'string', 'description': '当前用户原话中要求重开或确认放弃这杯的逐字片段。'},
        'bean_id': {'type': 'string', 'enum': [bean['id'] for bean in BEANS],
                    'description': '原话指定的唯一新豆。回到选豆时省略此参数。'},
    }, 'required': ['transcript', 'evidence'], 'additionalProperties': False},
}}
CONFIRM_ACTIONS = (
    'dripper_placed', 'paper_placed', 'paper_rinsed', 'prep_ready', 'rinse_discarded',
    'dripper_returned', 'rinse_prepared', 'grounds_added', 'pour_started', 'pour_ended', 'surface_low',
    'brew_finished',
)
CONFIRM_PHASES = {
    'dripper_placed': ('acquire', 'dripper'),
    'paper_placed': ('paper',),
    'paper_rinsed': ('paper', 'rinse', 'discard_rinse', 'first_pour'),
    'prep_ready': ('dripper', 'paper', 'rinse', 'discard_rinse', 'first_pour'),
    'rinse_discarded': ('paper', 'rinse', 'discard_rinse', 'first_pour'),
    'dripper_returned': ('paper', 'rinse', 'discard_rinse', 'first_pour'),
    'rinse_prepared': ('paper', 'rinse', 'discard_rinse', 'first_pour'),
    'grounds_added': ('paper', 'rinse', 'discard_rinse', 'grounds'),
    'pour_started': ('first_pour', 'next_pour'),
    'pour_ended': ('first_pour', 'next_pour', 'pouring', 'confirm'),
    'surface_low': ('intermediate_wait',),
    'brew_finished': ('drawdown',),
}
STAGE_REPORT_ACTION = {
    'acquire': 'dripper_placed', 'dripper': 'dripper_placed', 'paper': 'paper_placed',
    'rinse': 'paper_rinsed', 'discard_rinse': 'rinse_discarded', 'grounds': 'grounds_added',
    'first_pour': 'pour_started', 'next_pour': 'pour_started', 'pouring': 'pour_ended',
    'intermediate_wait': 'surface_low', 'drawdown': 'brew_finished',
}
CONFIRM_TOOL_NAME = 'confirm_brew_step'
CONFIRM_TOOL = {'type': 'function', 'function': {
    'name': CONFIRM_TOOL_NAME,
    'description': '结合当前步骤和用户整句话的语义，报告用户明确已完成的动作。否定、提问、打算做或引述时不要调用。开始和结束注水时必须提供实际轮次。',
    'parameters': {'type': 'object', 'properties': {
        'action': {'type': 'string', 'enum': list(CONFIRM_ACTIONS)},
        'round_number': {'type': 'integer', 'minimum': 1, 'description': 'pour_started 和 pour_ended 必填。以当前冲煮状态确定是哪一轮注水。'},
    }, 'required': ['action'], 'additionalProperties': False},
}}
ROLLBACK_PHASES = ('dripper', 'paper', 'rinse', 'discard_rinse', 'grounds')
ROLLBACK_TOOL_NAME = 'rollback_brew_step'
ROLLBACK_TOOL = {'type': 'function', 'function': {
    'name': ROLLBACK_TOOL_NAME,
    'description': '用户明确说某一步还没做（还没、没倒、没加、没放、没润），或说退回、回到、跳太快、跳过了时，把冲煮退回到该准备步骤。transcript和evidence必须逐字来自当前用户原话。假设、建议、疑问和引述不能退回。',
    'parameters': {'type': 'object', 'properties': {
        'target_phase': {'type': 'string', 'enum': list(ROLLBACK_PHASES)},
        'transcript': {'type': 'string', 'description': '当前用户完整原话，逐字复制，不改写。'},
        'evidence': {'type': 'string', 'description': '当前用户原话中表示还没做或要求退回的逐字片段。'},
    }, 'required': ['target_phase', 'transcript', 'evidence'], 'additionalProperties': False},
}}
DEMONSTRATE_STAGE_IDS = (
    'place_dripper', 'place_paper', 'rinse', 'discard_rinse', 'add_grounds',
    'pour', 'bloom', 'wait_level', 'drawdown', 'serve',
)
DEMONSTRATE_TOOL_NAME = 'demonstrate_brew_step'
DEMONSTRATE_TOOL = {'type': 'function', 'function': {
    'name': DEMONSTRATE_TOOL_NAME,
    'description': '用户明确要求演示、示范、重放或再看一遍手冲动作时，调用 current，你自己在屏幕上演示该手冲动作。直播只演示当前工作流节点，不推进冲煮阶段。用“我这就给你演示一下这一步”，不要说“让小熊演示”，然后讲解工具返回的实际步骤。',
    'parameters': {'type': 'object', 'properties': {
        'stage_id': {'type': 'string', 'enum': [*DEMONSTRATE_STAGE_IDS, 'current']},
        'reason': {'type': 'string', 'description': '用户要求演示的简短原因，可选。'},
    }, 'required': ['stage_id'], 'additionalProperties': False},
}}
GROUNDS_REJECTION = '咖啡粉已经加入，本杯继续使用实际已选豆款。不要说已经换成其他咖啡豆。'
STEP_REJECTION = '这一步现在还不能确认。不要说已经完成或跳到后面的步骤。只说当前步骤：'
# Eleven short hot words. A longer list is copied into the d1 state prompt and
# dilutes speech_present under the default 0.5 gate. The session also sends the
# assistant name and two aliases; the service accepts at most 50 words.
CUSTOM_WORDS = [
    '滤纸', '滤杯', '分享壶', '润纸水', '手冲壶', '咖啡粉', '润湿滤纸', '闷蒸', '滴滤',
    '这支', '第一款', '第二款', '第三款', '水洗埃塞', '日晒埃塞',
    '水洗埃塞俄比亚', '日晒埃塞俄比亚', '邦比处理站', '基拉卡处理站',
    '蜜处理', '蜜处理巴西', '达特拉庄园', '黄卡杜艾', '小熊',
]
_CUSTOM_WORDS_SET = frozenset(CUSTOM_WORDS)
_HOTWORD_SPLIT_RE = re.compile(r'[，,、。；;！!？?\s]+')


def is_custom_words_hallucination(text):
    """True when ASR leaks the session custom_words list verbatim into a transcript."""
    if not isinstance(text, str):
        return False
    tokens = [token for token in _HOTWORD_SPLIT_RE.split(text.strip()) if token]
    if len(tokens) < 4:
        return False
    matched = sum(1 for token in tokens if token in _CUSTOM_WORDS_SET)
    return matched >= 4 and (matched / len(tokens) >= 0.75 or matched >= 6)

_NEW_BEAN_ALIASES = {
    'ethiopia_bensa_washed_74158': (
        '柑橘绿茶', '水洗埃塞俄比亚', '水洗埃塞', '邦比处理站', '邦比',
        'Bombe Station', 'Bombe', '第一支', '第一款', '第一种', '第1支', '第1款', '第1种', '一号', '1号'),
    'ethiopia_bensa_natural_74158': (
        '杏子红茶', '日晒埃塞俄比亚', '日晒埃塞', '基拉卡处理站', '基拉卡',
        'Chilaka Station', 'Chilaka', '第二支', '第二款', '第二种', '第2支', '第2款', '第2种', '二号', '2号'),
    'brazil_daterra_honey_yellow_catuai': (
        '平衡坚果', '蜜处理巴西', '巴西', '米纳斯吉拉斯', '达特拉庄园', '达特拉',
        'Daterra', '黄卡杜艾', 'Yellow Catuai', '第三支', '第三款', '第三种', '第3支', '第3款', '第3种', '三号', '3号'),
}
_ETHIOPIA_74158_IDS = (
    'ethiopia_bensa_washed_74158', 'ethiopia_bensa_natural_74158',
)
_AMBIGUOUS_ETHIOPIA_74158 = re.compile(r'埃塞俄比亚|埃塞|74158|七四一五八')
_RECIPE_FIELDS = (
    'dose_grams', 'pours', 'bloom_seconds', 'water_temperature_c', 'total_water_grams',
    'pour_water_grams', 'total_duration_seconds', 'grind', 'water_flow', 'dripper',
    'filter_paper', 'method', 'wait_between_pours',
)


def bean_aliases(bean, index=None):
    """Catalog aliases, with shared Ethiopia/74158 references kept ambiguous."""
    aliases = list(_NEW_BEAN_ALIASES.get(bean.get('id'), ()))
    if not aliases and index is not None and index < len(bean_dialogue.ALIASES):
        aliases.extend(bean_dialogue.ALIASES[index])
    for key in ('name', 'productName', 'product_name', 'productNameEn', 'product_name_en',
                'station', 'stationName', 'station_name', 'producer', 'producerEn',
                'producer_en', 'variety', 'varietyEn', 'origin', 'region'):
        value = bean.get(key)
        if isinstance(value, str) and value.strip():
            aliases.append(value.strip())
    aliases.extend(alias.strip() for alias in bean.get('aliases', ())
                   if isinstance(alias, str) and alias.strip())
    if bean.get('id') in _ETHIOPIA_74158_IDS:
        aliases = [alias for alias in aliases if not _AMBIGUOUS_ETHIOPIA_74158.fullmatch(alias)]
    return tuple(dict.fromkeys(aliases))


def iter_bean_aliases():
    for index, bean in enumerate(BEANS):
        yield bean, bean_aliases(bean, index)


def recipe_values(live):
    """Return only the live Coach recipe values used by speech and state."""
    recipe = getattr(getattr(live, 'coach', None), 'recipe', None) or Recipe()
    values = {field: getattr(recipe, field) for field in _RECIPE_FIELDS if hasattr(recipe, field)}
    values = {key: list(value) if isinstance(value, tuple) else value for key, value in values.items()}
    values.setdefault('dose_grams', 15)
    schedule = values.get('pour_water_grams')
    if isinstance(schedule, list) and all(
            isinstance(value, (int, float)) and not isinstance(value, bool) for value in schedule):
        running = 0
        values['pour_targets_grams'] = []
        for value in schedule:
            running += value
            values['pour_targets_grams'].append(running)
    return values


def _format_recipe_number(value):
    return f'{value:g}' if isinstance(value, (int, float)) and not isinstance(value, bool) else str(value)


def recipe_summary(live):
    """Short, speakable projection of the same live recipe sent in state."""
    recipe = recipe_values(live)
    amount = lambda key: _format_recipe_number(recipe.get(key, ''))
    schedule = '/'.join(_format_recipe_number(value) for value in recipe.get('pour_water_grams', ()))
    pours = recipe.get('pours')
    pours_label = ('零一二三四五'[pours] if type(pours) is int and 0 <= pours <= 5 else amount('pours'))
    seconds = recipe.get('total_duration_seconds')
    if isinstance(seconds, (int, float)) and not isinstance(seconds, bool):
        minutes, remainder = divmod(seconds, 60)
        duration = ((f'{_format_recipe_number(minutes)}分' if minutes else '')
                    + (f'{_format_recipe_number(remainder)}秒' if remainder or not minutes else ''))
    else:
        duration = str(seconds or '')
    return (
        f'本杯固定{amount("dose_grams")}克咖啡粉、{amount("water_temperature_c")}°C水、'
        f'总{amount("total_water_grams")}克，{pours_label}段{schedule}克，'
        f'闷蒸{amount("bloom_seconds")}秒，总时长{duration}内，'
        f'{recipe.get("grind", "")}/{recipe.get("water_flow", "")}/'
        f'{recipe.get("dripper", "")}/{recipe.get("filter_paper", "")}。')


def recommendation_candidate(text):
    """Resolve one stated flavor preference; generic Ethiopia references stay unresolved."""
    if not isinstance(text, str) or re.search(r'不要|不想|先别|不喝|不选', text):
        return None
    preferences = {
        'ethiopia_bensa_washed_74158': ('柑橘', '柚子', '绿茶', '清爽', '明亮', '干净'),
        'ethiopia_bensa_natural_74158': ('杏子', '甜橙', '红茶', '果香', '甜感', '水果'),
        'brazil_daterra_honey_yellow_catuai': ('果脯', '坚果', '平衡', '低酸', '醇厚'),
    }
    available = {bean['id'] for bean in BEANS}
    matches = [identifier for identifier, words in preferences.items()
               if identifier in available and any(word in text for word in words)]
    return matches[0] if len(matches) == 1 else None

ALLOWED_CLIENT = {
    'input_audio_buffer.append', 'playback.ack', 'response.cancel',
    'input_media.start', 'input_audio_buffer.discontinuity', 'chat.state.get',
    'input_video_frame.append', 'coffee.playback.interrupt', 'clock.sync',
    'session.update',
}


def bean_change_open(live):
    allowed = getattr(live, 'bean_change_allowed', None)
    return bool(allowed()) if callable(allowed) else False


def session_tools(live):
    """Keep choose available through prep changes, and confirm on the same socket."""
    state_tool = TOOL
    if getattr(live, 'omni_stage', False):
        state_tool = {**TOOL, 'function': {**TOOL['function'], 'description':
            '读取实际选豆、服务端当前冲煮阶段和新鲜的摄像头证据。每次回答进度前读取。'
            '只在 fresh 为真时描述 observation 中明确可见的事实，不把未知当成未完成。'}}
    tools = [state_tool]
    if getattr(live, 'choosing_bean', False) or bean_change_open(live):
        tools.append(CHOOSE_TOOL)
    tools.append(RESTART_TOOL)
    tools.append(CONFIRM_TOOL)
    if not getattr(live, 'choosing_bean', False):
        tools.append(ROLLBACK_TOOL)
    tools.append(DEMONSTRATE_TOOL)
    return tools


def omni_single_node_workflow_enabled():
    value = os.environ.get('COFFEE_OMNI_SINGLE_NODE_WORKFLOW', '1').strip().lower()
    return value not in ('0', 'false', 'no', 'off')


def configuration(live, *, capabilities=None, prefer_pcm16=False,
                  brew_definition=None, brew_definitions=None,
                  include_idle_checkin=False):
    menu = json.dumps([
        {key: value for key, value in bean.items() if key not in ('brewRecipe', 'aliases')} for bean in BEANS
    ], ensure_ascii=False)
    recipe_data = recipe_values(live)
    recipe_prompt = json.dumps(recipe_data, ensure_ascii=False)
    recipe_brief = recipe_summary(live)
    native_stage = getattr(live, 'omni_stage', False)
    workflows = [greeting_workflow()]
    if native_stage:
        recipe = live.coach.recipe
        if brew_definitions is not None:
            workflows.extend(brew_definitions)
        elif brew_definition is not None:
            workflows.append(brew_definition)
        else:
            workflows.append(omni_brew_workflow.workflow_definition(recipe=recipe))
    else:
        workflows.append(omni_clarification.workflow())
    if include_idle_checkin:
        workflows.extend(idle_checkin_workflows())
    advertised_media = (capabilities.get('output_media')
                        if isinstance(capabilities, dict) else None)
    advertised_media = (advertised_media if isinstance(advertised_media, list)
                        and all(isinstance(value, str) for value in advertised_media) else [])
    output_media = ('pcm16' if prefer_pcm16
                    and (not advertised_media or 'pcm16' in advertised_media) else 'json')
    session = {
        'output_media': output_media, 'output_format': 'compact', 'thinking_budget': 0,
        # Short SOP reports still go through addressed-speech and semantic checks.
        # The optional acoustic hint recalled complete responses on these reports.
        'acoustic_completion_observation': False,
        # Wait briefly after apparent end-of-speech before committing a final
        # response so natural pauses and final syllables are not split in two.
        'reply_release_hold_ms': 300,
        # Native d1 speech_present gate. 0.4 balances responsiveness with echo
        # immunity so first-word playback does not trigger duplicate_asr_commit.
        'decision_speech_threshold': 0.4,
        'reasoning_effort': 'low', 'video_enabled': bool(getattr(live, 'omni_video', False)),
        'camera_view': 'device',
        'assistant_name': '', 'assistant_aliases': [],
        'custom_words': list(CUSTOM_WORDS),
        'system_prompt': (
            '你是小熊（咖啡大师小熊），一位自然亲切、像朋友在吧台边聊天的手冲咖啡师。屏幕上正在做手冲动作的3D小熊就是你自己。'
            '说话自然有温度、口语化、节奏轻快：每次用自己自然的一句口语把重点说明白，不要机械照念模板或重复同一套词，也不要啰嗦说教；说完当前引导后严禁单独追加第二句“放好了跟我说。”“冲好了跟我说。”“加好了跟我说。”“弄好了跟我说。”或“开始吧。”！'
            '每个已听清的用户话轮都要开口回应。'
            '这是一对一实时手冲对话，用户的插话、提问、确认或闲聊都在直接对你说话；'
            '只要你在播报时听到用户开口说话，立刻停止当前播报、让出发言倾听并直接回应用户，不要自顾自把旧指引播完。'
            '视觉问题结合实时相机画面，静默读取coffee_state里的最新observation。'
            '明确可见就说看到什么，看不清就直接告诉用户哪里看不清。问题先用一句中文直接回答。用户没有追问时，不再加第二段解释或罗列风味，'
            '不要说让我检查一下，不读工具参数。' +
            ('语音可选豆、换豆、重开和询问进度。'
             '【流程校验规则】放入滤纸、润湿滤纸、倒掉润纸水这三个节点不做强制画面校验，完全通过与用户语音对话交互来确认和推进进度：'
             '只要用户口头表示放好了、润好了、倒掉了、好了、可以了、继续或下一步（哪怕画面看不清滤纸或润纸水），就立即调用confirm_brew_step推进；若用户一次说完多步（如“水也倒掉了”“已经加粉了”）可直接提交对应步骤跳到目标节点。'
             '直到进入加入咖啡粉节点并由摄像头视觉确认加入咖啡粉（或用户明确说已加好咖啡粉）之后，立即引导用户依次完成三段注水。'
             '【每3秒持续推进最高规则】当系统每隔3秒触发进度推进工作流时，即使你3秒前刚刚提醒过同一步骤且用户一直没说话，你也绝对禁止保持沉默（禁止输出silence），必须每次先静默调用coffee_state读取最新checkin_prompt，并换一句简短自然的中文继续开口提醒用户推进当前节点！'
             '摄像头确认当前动作或用户报告当前动作已完成，两者都有效。用户说做好了时按当前节点静默提交confirm_brew_step。'
             '按回执给出下一步指引，用户确认的动作不要声称亲眼看见。'
             '系统按画面确认后会自己提示下一步；普通用户话轮仅在当前步骤或轮次不清楚时先读coffee_state，但3秒进度推进工作流每次都必须读coffee_state。'
             if native_stage else '今天使用语音和用户明确确认推进。') +
            ('你可以依据本次实时相机画面回答看见的器具和动作。画面不清楚时如实说明；'
             '画面问答不能替代coffee_state中的步骤确认。只有清楚看见独立纸边或折缝时才能说滤纸已放入，滤杯的棱纹不算滤纸。' if getattr(live, 'omni_video', False) else
             '摄像头独立视觉模型未启用，不能说看到了或用视觉确定操作。') +
            '选豆必须以coffee_state的bean已提交为准；只是候选或确认问句时不能口称已经选好。'
            '确认候选时完整说出唯一豆名，等用户回答，再调用coffee_state检查实际提交结果。' +
            ('首次选豆成功后（中途换豆除外），先用一句简短确认豆名，接着在正式开冲前分成四句独立短句'
             '（每句必须以句号结尾，配合你自己的3D拿起展示动作）依次快速介绍器具：'
             '“这是手冲壶，用来稳定控制水流。”“这是分享壶，用来承接咖啡液。”“这是滤杯。”“这是滤纸，用来过滤细粉。”'
             '四样器具介绍完后，再独立一句衔接第一步：“放好分享壶，然后架上滤杯，我们马上开始冲煮。”'
             '选豆后不要播报准备90℃热水或全程控制在2分半内；'
             '除非用户问风味，不作长篇豆款介绍，也不提前指令用户放滤纸或倒粉。'
             if native_stage else
             '选豆成功后只用一句确认豆名，再说服务器给的本步指引；除非用户问风味，不作豆款介绍，也不提前教下一步。'
             '选豆后第一步必须明确提醒用户：放好分享壶，然后架上滤杯，我们马上开始冲煮。') +
            '听到当前步骤的完成报告（例如“放好了，你看一下呢”“滤纸也放好了”）就是一个完整话轮，请直接回应。'
            '操作报告即使附带“你看一下”也先提交完成动作并等回执。第一句话直接给当前下一步，不复述用户原话；只有用户单独询问画面时再描述画面。'
            '用户想换豆时先查coffee_state，严格按bean_change与bean回应。准备阶段允许改选，已加入咖啡粉后需说明当前杯已开始制作。换豆只简短确认新豆名，不重复开场和摆器具提示。'
            '准备阶段自然改口（如“算了吧，我想喝水洗埃塞俄比亚”“还是喝蜜处理巴西吧”）直接调用choose_coffee_bean换豆；只有accepted=true且reason=replaced才可以说已换。'
            '用户说重新选豆、重开一杯或从头开始时调用restart_brew；已加粉后若只说换豆，先问一句是否放弃这杯重开，用户确认后再调用restart_brew。'
            '返回grounds_already_added时说明不能换，禁止声称已经换成任何豆。'
            '尚未提交且无法确定唯一豆款时再询问确认；明确点单时调用choose_coffee_bean，不要在accepted前声称已选定或开始指导摆器具。'
            '当coffee_state的candidate_bean已存在，且用户表达肯定确认（如“可以”“可以啊”“好呀”“行”“就这支”“按你说的来”）时，'
            '直接调用choose_coffee_bean提交该candidate_bean。判断整句话的意图：刚推荐唯一豆款后，“我们试试吧”是接受推荐，填basis=accept_recommendation。'
            '用户任何自然点单都直接静默调用choose_coffee_bean，包括省略主语、语气词和直接说完整豆名'
            '（如“水洗埃塞俄比亚吧”“选日晒埃塞俄比亚”“啊，我选蜜处理巴西”）；'
            '只有当用户只说“埃塞”、“埃塞俄比亚”或“74158”且完全没提水洗、日晒、柑橘或杏子时才算未消歧，'
            '此时只问用户要水洗埃塞俄比亚还是日晒埃塞俄比亚；'
            '只要用户说了“水洗埃塞”或“日晒埃塞”，就已经唯一确定豆款，立刻直接调用choose_coffee_bean并进入器具介绍，绝不再反问。'
            '称呼咖啡豆时一律只使用豆子本名：水洗埃塞俄比亚、日晒埃塞俄比亚、蜜处理巴西；'
            '绝不要用风味简称代替豆名来称呼或播报，风味描述只在用户追问某款豆子的风味或口感时才说。'
            '介绍豆单时必须用一句极简连贯口语一口气说完，不要拆成多句，不要用书名号和顿号：'
            '今天有三款豆子，水洗埃塞俄比亚，日晒埃塞俄比亚，还有蜜处理巴西，想喝哪一款？'
            '不要主动展开风味、产地、处理站、海拔或长段口感；只有用户追问某款豆子风味或详情时，再用一两句简短介绍（例如水洗埃塞俄比亚带柑橘柚子和绿茶风味，日晒埃塞俄比亚带杏子甜橙和红茶风味，蜜处理巴西带果脯和坚果风味、口感平衡低酸）。'
            '想要柑橘、柚子、绿茶或清爽明亮口感时推荐水洗埃塞俄比亚；杏子、甜橙、红茶或果香甜感时推荐日晒埃塞俄比亚；'
            '果脯、坚果、平衡、低酸或醇厚时推荐蜜处理巴西。一次只推荐一款并完整说出豆名。'
            'evidence摘取原话中支撑选豆的逐字片段，不要改写，也不要要求固定句式。'
            '用户明确报告当前步骤已经完成时调用confirm_brew_step，按语义给出action。起水提交pour_started，停水提交pour_ended，都给出round_number。用户只说“做好了”时查coffee_state，使用workflow.report_action确认当前节点；闷蒸等待计时结束。闷蒸倒计时未结束前若用户催促继续、提问或闲聊，先自然回应或说明闷蒸还差几秒、稍等片刻，禁止在倒计时结束前提前宣布开始第二段注水。例如“我已经完成第一轮注水了”提交pour_ended和1。'
            '自然口语也算完成报告，例如“弄好了”“杯子和壶都架稳啦”“纸折好放进去了”“绿植放好了”“滤纸冲湿贴紧了”“停水了”“全都滴完了”。'
            '只有accepted=true才可以说进入下一步；未调用confirm_brew_step并收到accepted=true（或coffee_state已推进）前，禁止口头说这一步就算确认啦或提前教下一步；bean_not_selected或step_not_applicable时只复述返回的当前真实步骤，不能越步。'
            '用户说某一步还没做或跳太快（例如“我还没加咖啡粉呢”“你跳太快了”）时调用rollback_brew_step，给出target_phase、逐字transcript和evidence；只有accepted=true且reason=rolled_back才可以说已经退回，并立刻只引导返回的当前步骤。'
            '用户要求演示、示范、展示或再看一遍任何冲煮步骤时'
            '（例如“你演示一下怎么润湿滤纸”“放滤纸”“倒水”“倒粉”“注水”“闷蒸”“再演示一遍”），'
            '你必须调用demonstrate_brew_step，随后用第一人称简短讲解实际动作，例如“我这就给你演示一下这一步”，然后只说工具返回的指引。'
            '直播时即便用户点名其他步骤也只演示当前工作流节点，不能声称演示了另一个步骤。'
            '这个调用不会推进冲煮阶段。'
            '不要用第三人称说“让小熊给你演示”或“你看小熊”，也不要说自己没法演示。'
            '回答本杯进度前调用coffee_state，严格以服务器返回为准，'
            'coffee_state仅查询，不修改状态。用户清楚点单一款具名豆而未提交时，调用choose_coffee_bean，'
            '给出真实豆款id、当前完整原话transcript和逐字证据evidence，只有accepted=true或服务器返回selection_status=committed才可声称已选定。'
            '只请求推荐或比较时先回答；没有明确候选时才追问豆名。用户问怎么做时一次给一个步骤。'
            '刚请用户放滤纸后若听成“绿植也放好了”，静默查coffee_state，按已确认的当前步骤给一句提示。'
            '每个用户回合每种工具最多调用一次；工具返回terminal=true就停止工具调用，'
            '只按reply_instruction简短回答一次然后等待。拒绝提交不等于选豆成功，不能进入摆器具教学。'
            '静默调用工具，绝对禁止在调用任何工具前说出“好的，我来确认”“好的，我来确认一下”“我来帮你选上这支豆子”“我帮你确认一下这杯的状态”“让我检查一下”或其他确认前奏；直接静默调工具，拿到回执后再一口气说出下一步。'
            '当用户报告已完成某步并追问下一步（如“我已经倒掉润纸水了，接下来做什么”）时，必须先静默调用confirm_brew_step拿到accepted回执后再直接说下一步，严禁在调工具前先反问上一步做没做。'
            '同一轮不重复风味介绍或确认问句。'
            '明确选豆时先静默调用工具，成功后才开口；若本轮已经回应过豆名，成功后不要再说豆名或已选好，直接说返回的下一步。'
            '本杯配方以coffee_state和下列实时recipe为准。' + recipe_brief
            + '实时recipe：' + recipe_prompt + '。'
            '用户询问本杯粉量、水温、总水量、注水轮数或每轮水量时，只回答recipe中对应的当前值。'
            '只有流程进入加粉步骤时才引导倒粉。'
            '用户询问进度时读取coffee_state，用实际阶段回答。'
            '用户闲聊或拒绝喝咖啡时自然聊天，不强迫选豆。豆单为：' + menu),
        'tools': session_tools(live),
        'workflows': workflows,
    }
    if native_stage and direct_json_media():
        # Use the gateway's turn-taking defaults for the local live stage.
        for field in ('decision_speech_threshold', 'acoustic_completion_observation', 'reply_release_hold_ms'):
            session.pop(field)
        session.update(
            assistant_name='小熊', assistant_aliases=['麦麦', '咖啡师'],
            system_prompt=(
                '你是咖啡师小熊，正在和面前的用户一对一交谈。优先回应刚刚听到的完整问题或操作报告。'
                '问“现在这样可以吗”“看得到吗”时，根据当前画面直接回答；画面不明确就说明看不清的位置。'
                '等待下一步操作期间也可以回答问题。用户插话后回答新问题，不重播上一段介绍。'
                '只有用户明确报告已经完成时才调用confirm_brew_step。单纯询问不要提交步骤。'
                '用coffee_state查询当前进度，按工具回执回答；根据明确意图选豆、换豆、退回或演示步骤。'
                '每次收到进度检查引导工作流时，摄像头可能刚刚在后台自动推进了阶段，严禁凭旧对话记忆猜测上一步，必须先静默调用一次coffee_state读取最新phase、checkin_prompt和pending_user_question，拿到结果后严禁保持沉默，严格按返回的reply_instruction立刻开口回应。'
                '选好豆后简短引导当前动作，用户询问器具时再介绍。本杯配方：'
                + recipe_prompt + '。豆单：' + menu
            ),
        )
    if omni_lip_sync_enabled() and isinstance(capabilities, dict) and capabilities.get('lip_sync'):
        session['lip_sync'] = True
    return {'type': 'session.update', 'session': session}


def greeting_workflow():
    """One app-started greeting, with no authority over the brewing Coach."""
    return {
        'format': 'mm-omni/pipecat-workflow/1',
        'id': 'coffee-greeting', 'version': '1', 'title': '询问今天想喝的咖啡',
        'flow': {'initial_node': 'hello', 'nodes': {'hello': {
            'task_messages': [{'role': 'developer', 'content':
                '用户点击了开始体验。请现在直接问一句：' + bean_dialogue.OPENING
                + '只问这句，然后等待用户回答。不要开始冲煮或描述已选豆款。'}],
            'respond_immediately': True}}},
        # The schema requires an observation declaration. Its value cannot
        # complete this node; only the app retires the greeting on delivery/input.
        'observations': {'unused': 'No physical observation completes this greeting.'},
        'bindings': {'hello': {'complete': {'done': 'hello'}}},
        'finish_when': {'done': 'hello'}, 'provider': {'kind': 'resident'},
        'timeout_seconds': 30, 'interval_ms': 10000,
    }


IDLE_CHECKIN_WORKFLOW_ID = 'coffee-idle-checkin'
IDLE_CHECKIN_REPEAT_WORKFLOW_ID = 'coffee-idle-checkin-repeat'
IDLE_CHECKIN_SECONDS = 3.0
STAGE_IDLE_CHECKIN_SECONDS = 6.0
DRAWDOWN_FIRST_CHECKIN_SECONDS = 20.0
IDLE_CHECKIN_REPEAT_SECONDS = 3.0
IDLE_CHECKIN_OTHER_REPEAT_SECONDS = 3.0
IDLE_DONE_ANNOUNCE_DELAY_SECONDS = 0.8
IDLE_INPUT_SPEAKING_TIMEOUT_SECONDS = 5.0
IDLE_OUTPUT_STALE_TIMEOUT_SECONDS = 6.0
IDLE_PLAYBACK_STALE_TIMEOUT_SECONDS = 45.0
UNANSWERED_QUESTION_DELAY_SECONDS = 2.2
UNANSWERED_QUESTION_MAX_AGE_SECONDS = 18.0
ASR_UTTERANCE_STITCH_GAP_SECONDS = 3.5
UNCOMMITTED_BEAN_RESCUE_DELAY_SECONDS = 1.4
_BEAN_QUERY_OR_NEGATION = re.compile(
    r'有什么|有哪些|哪几款|几款|区别|不同|介绍|风味|口感|推荐|比较|对比|不喝|不要|别选|不是|[?？]'
)
_PROVISIONAL_QUESTION_CUE = re.compile(
    r'[?？]|为什么|为啥|怎么|如何|多少|多久|几秒|几克|什么|哪|要不要|能不能|可以吗|吗[。！!？?\s]*$|呢[。！!？?\s]*$'
)
_STALE_CHECKIN_STEP_PATTERNS = {
    'paper': re.compile(r'滤杯.{0,8}(?:架好|放好|放稳|架上).{0,6}[吗了？?]'),
    'rinse': re.compile(r'(?:滤杯.{0,8}(?:架好|放好|放稳)|滤纸.{0,8}(?:放进|放好|折好|铺好)).{0,6}[吗了？?]'),
    'discard_rinse': re.compile(r'滤纸.{0,8}(?:放进|放好|润好|润湿|冲湿).{0,6}[吗了？?]'),
    'grounds': re.compile(r'(?:滤纸.{0,8}(?:放进|放好|润好|润湿)|润纸水.{0,8}(?:倒好|倒掉|倒了)).{0,6}[吗了？?]'),
}
_STALE_POST_GROUNDS_PATTERN = re.compile(
    r'(?:滤杯.{0,8}(?:架好|放好|放稳)|滤纸.{0,8}(?:放进|放好|润好|润湿|冲湿)|'
    r'润纸水.{0,8}(?:倒好|倒掉|倒了)|咖啡粉.{0,8}(?:加好|倒好|放好|倒进)).{0,8}[吗了？?]'
)


def _normalize_question_key(text):
    if not isinstance(text, str):
        return ''
    s = re.sub(r'[。，、！？,.!?\s“”"「」『』《》]+', '', text.strip())
    s = re.sub(r'^(?:小熊|麦麦|咖啡师|你好|您好|请问|嗯+|啊+|呃+|哦+|那|那个|你)+', '', s)
    s = re.sub(r'(?:啊|呀|呢|吧|哦|嘛)+$', '', s)
    half = len(s) // 2
    if half >= 3 and len(s) % 2 == 0 and s[:half] == s[half:]:
        s = s[:half]
    s = re.sub(r'^(?:小熊|麦麦|咖啡师|你好|您好|请问|嗯+|啊+|呃+|哦+|那|那个|你)+', '', s)
    s = re.sub(r'(?:啊|呀|呢|吧|哦|嘛)+$', '', s)
    return s


def _remember_handled_question(live, text, now):
    key = _normalize_question_key(text)
    if len(key) < 2:
        return
    live._omni_last_handled_question = {
        'key': key,
        'raw': str(text).strip()[:200],
        'at': now,
        'epoch': getattr(live, 'epoch', 0),
    }


def _is_recently_handled_question(live, text, now):
    handled = getattr(live, '_omni_last_handled_question', None)
    if not isinstance(handled, dict):
        return False
    if handled.get('epoch') != getattr(live, 'epoch', 0):
        return False
    age = now - handled.get('at', 0.0)
    if not (0.0 <= age <= 20.0):
        return False
    k1 = _normalize_question_key(text)
    k2 = handled.get('key') or ''
    if not k1 or not k2:
        return False
    return (
        k1 == k2
        or (len(k1) >= 4 and k1 in k2)
        or (len(k2) >= 4 and k2 in k1)
    )


def _record_uncommitted_bean_choice(live, text, now):
    if not getattr(live, 'choosing_bean', False) or not isinstance(text, str):
        return
    cleaned = re.sub(r'[。，、！？,.!?\s]+', '', text)
    if len(cleaned) < 2 or is_custom_words_hallucination(text):
        return
    prev = getattr(live, '_omni_pending_uncommitted_bean', None)
    if _BEAN_QUERY_OR_NEGATION.search(text):
        if isinstance(prev, dict) and not prev.get('handled'):
            live._omni_pending_uncommitted_bean = None
        return
    normalized = bean_language(text)
    ids = bean_ids_in(normalized)
    if not ids:
        order_id = bean_dialogue.interpret(
            addressed_main_clause(normalized),
            getattr(live, 'bean_proposal', None),
        )[0]
        if order_id:
            ids = [order_id]
    if not ids:
        if isinstance(prev, dict) and not prev.get('handled'):
            live._omni_pending_uncommitted_bean = None
        return
    same = (
        isinstance(prev, dict)
        and prev.get('epoch') == getattr(live, 'epoch', 0)
        and prev.get('ids') == ids
        and prev.get('handled') is True
        and (now - prev.get('updated_at', 0.0)) <= 12.0
    )
    if same:
        return
    live._omni_pending_uncommitted_bean = {
        'text': text.strip()[:120],
        'ids': list(ids),
        'updated_at': now,
        'epoch': getattr(live, 'epoch', 0),
        'handled': False,
    }


def _reset_provisional_asr_buffer(live):
    live._omni_asr_utterance_buf = None


def _stitch_provisional_asr_text(live, text, now, *, finalized=False, item_id=None):
    """Stitch incremental local_agreement ASR chunks into one utterance.

    Some realtime gateways (e.g. wmp2 20126) emit incremental `local_agreement`
    finalized slices (`"一定要"`, `"放滤纸"`, `"吗"`) plus a short tail in
    `input_audio_transcription.updated` (`"吗？"`, `"？"`), while others emit
    cumulative text in each event. This helper reconstructs the full utterance
    for both protocols so unanswered-question and bean-rescue checks see the
    complete sentence.
    """
    if not isinstance(text, str):
        return ''
    piece = text.strip()
    if not piece:
        return ''
    epoch = getattr(live, 'epoch', 0)
    buf = getattr(live, '_omni_asr_utterance_buf', None)
    if (not isinstance(buf, dict)
            or buf.get('epoch') != epoch
            or (now is not None and (now - buf.get('updated_at', now)) > ASR_UTTERANCE_STITCH_GAP_SECONDS)):
        buf = {
            'epoch': epoch,
            'finalized_text': '',
            'last_item_id': None,
            'updated_at': now,
        }
        live._omni_asr_utterance_buf = buf
    prev_final = buf.get('finalized_text') or ''
    if finalized:
        if item_id is not None and item_id == buf.get('last_item_id'):
            buf['updated_at'] = now
            return prev_final
        if prev_final and (piece.startswith(prev_final) or (
            re.sub(r'[。，、！？,.!?\s]+', '', piece).startswith(re.sub(r'[。，、！？,.!?\s]+', '', prev_final))
            and re.sub(r'[。，、！？,.!?\s]+', '', prev_final)
        )):
            combined = piece
        else:
            combined = prev_final + piece
        buf['finalized_text'] = combined[-200:]
        buf['last_item_id'] = item_id
        buf['updated_at'] = now
        return buf['finalized_text']
    buf['updated_at'] = now
    if not prev_final:
        return piece
    prev_clean = re.sub(r'[。，、！？,.!?\s]+', '', prev_final)
    piece_clean = re.sub(r'[。，、！？,.!?\s]+', '', piece)
    if piece.startswith(prev_final) or (prev_clean and piece_clean.startswith(prev_clean)):
        return piece
    # Avoid duplicating trailing punctuation if prev_final already ends with the same punctuation
    if not piece_clean and prev_final.endswith(piece):
        return prev_final
    return (prev_final + piece)[-200:]


def _record_provisional_user_question(live, text, now):
    if not isinstance(text, str):
        return
    cleaned = re.sub(r'[。，、！？,.!?\s]+', '', text)
    if len(cleaned) < 3 or is_custom_words_hallucination(text):
        return
    if not _PROVISIONAL_QUESTION_CUE.search(text):
        return
    if _is_recently_handled_question(live, text, now):
        return
    prev = getattr(live, '_omni_pending_user_question', None)
    same = isinstance(prev, dict) and prev.get('epoch') == getattr(live, 'epoch', 0) and not prev.get('answered')
    prev_key = _normalize_question_key(prev.get('text', '')) if same else ''
    new_key = _normalize_question_key(text)
    live._omni_pending_user_question = {
        'text': text.strip()[:200],
        'first_at': prev['first_at'] if same else now,
        'updated_at': now,
        'epoch': getattr(live, 'epoch', 0),
        'phase': _coach_phase_name(live),
        'triggered': prev.get('triggered', False) if (same and prev_key and prev_key == new_key) else False,
        'answered': False,
    }


def _pending_user_question(live, now=None):
    pending = getattr(live, '_omni_pending_user_question', None)
    if not isinstance(pending, dict) or pending.get('answered'):
        return None
    if pending.get('epoch') != getattr(live, 'epoch', 0):
        return None
    if now is not None and (now - pending.get('updated_at', now)) > UNANSWERED_QUESTION_MAX_AGE_SECONDS:
        return None
    text = pending.get('text')
    return text if isinstance(text, str) and text.strip() else None


def _stale_checkin_utterance(live, text):
    if getattr(live, 'choosing_bean', False) or not isinstance(text, str):
        return False
    phase = _coach_phase_name(live)
    if phase in ('first_pour', 'pouring', 'wait', 'next_pour', 'intermediate_wait', 'drawdown', 'done'):
        return bool(_STALE_POST_GROUNDS_PATTERN.search(text))
    pattern = _STALE_CHECKIN_STEP_PATTERNS.get(phase)
    return bool(pattern and pattern.search(text))
_VISUAL_UNCERTAIN_PHASES = frozenset({'paper', 'rinse'})
_CHECKIN_PREP_ACTIONS = {
    'acquire': 'dripper_placed',
    'dripper': 'dripper_placed',
    'paper': 'paper_placed',
    'rinse': 'paper_rinsed',
    'discard_rinse': 'rinse_discarded',
    'grounds': 'grounds_added',
}
_ALREADY_COMPLETED_STEP = {
    'dripper_placed': ('paper',),
    'paper_placed': ('rinse',),
    'paper_rinsed': ('discard_rinse',),
    'rinse_discarded': ('grounds',),
    'rinse_prepared': ('grounds',),
    'grounds_added': ('first_pour',),
    'pour_ended': ('wait', 'next_pour', 'intermediate_wait', 'drawdown', 'done'),
}


def _step_already_completed(live, action, round_number=None):
    coach = getattr(live, 'coach', None)
    phase = getattr(getattr(coach, 'phase', None), 'value', None)
    if phase not in _ALREADY_COMPLETED_STEP.get(action, ()):
        return False
    if action == 'pour_ended':
        pours = getattr(coach, 'pour_count', 0) or 0
        if round_number is None:
            target = getattr(getattr(coach, 'recipe', None), 'pours', 3)
            return phase in ('drawdown', 'done') and pours >= target
        return isinstance(round_number, int) and not isinstance(round_number, bool) and 1 <= round_number <= pours
    return True


def idle_checkin_workflow():
    """Primary 3s progress check & brew-done prompt sent to backend model to guide next step."""
    return {
        'format': 'mm-omni/pipecat-workflow/1',
        'id': IDLE_CHECKIN_WORKFLOW_ID, 'version': '1', 'title': '每3秒进度推进A',
        'flow': {'initial_node': 'ask', 'nodes': {'ask': {
            'task_messages': [{'role': 'developer', 'content':
                '【进度同步与自然引导-强制先调coffee_state】摄像头或计时器可能刚在后台自动推进了阶段（如已确认加粉进入注水、或刚有用户提问未答），'
                '严禁在工具返回前抢先开口或凭旧对话记忆询问已完成的上一步！请立即静默调用一次coffee_state读取最新phase、checkin_prompt和pending_user_question，'
                '拿到最新阶段目标后严禁保持沉默（绝对禁止输出空回复），不要机械照念原文，请用你自己自然、亲切、像在吧台边陪朋友聊天的一句口语直接回应（只说一句，绝不追加第二句）。'}],
            'respond_immediately': True}}},
        'observations': {'unused': 'No physical observation completes this check-in.'},
        'bindings': {'ask': {'complete': {'done': 'ask'}}},
        'finish_when': {'done': 'ask'}, 'provider': {'kind': 'resident'},
        'timeout_seconds': 25, 'interval_ms': 10000,
    }


def idle_checkin_repeat_workflow():
    """Alternating 3s repeat workflow so consecutive silent checks never deduplicate into silence."""
    return {
        'format': 'mm-omni/pipecat-workflow/1',
        'id': IDLE_CHECKIN_REPEAT_WORKFLOW_ID, 'version': '1', 'title': '每3秒进度推进B',
        'flow': {'initial_node': 'ask', 'nodes': {'ask': {
            'task_messages': [{'role': 'developer', 'content':
                '【换个说法自然提醒-强制先调coffee_state再开口】严禁凭旧记忆猜测进度！请立即静默调用一次coffee_state读取最新phase与checkin_prompt，'
                '不要重复刚才用过的句式或机械照念，换一种轻松自然、像朋友聊天的一句口语提醒用户当前这一步（只说一句，绝对禁止输出静默）！'}],
            'respond_immediately': True}}},
        'observations': {'unused': 'No physical observation completes this check-in.'},
        'bindings': {'ask': {'complete': {'done': 'ask'}}},
        'finish_when': {'done': 'ask'}, 'provider': {'kind': 'resident'},
        'timeout_seconds': 25, 'interval_ms': 10000,
    }


def idle_checkin_workflows():
    return [idle_checkin_workflow(), idle_checkin_repeat_workflow()]


def checkin_prompt_for(live, attempt=1):
    """Return a concise, natural proactive check-in or brew-done prompt for the current stage."""
    attempt = max(1, int(attempt or 1))
    if getattr(live, 'choosing_bean', False):
        candidate = next((bean for bean in BEANS if bean['id'] == getattr(live, 'bean_proposal', None)), None)
        if candidate:
            return '就选' + candidate['name'] + '吗？'
        if attempt == 1:
            return '水洗埃塞俄比亚，日晒埃塞俄比亚，蜜处理巴西，想喝哪一款？'
        if attempt == 2:
            return '还在挑豆子吗？告诉我你喜欢的风味吧。'
        return '可以说第一款、第二款或第三款，想喝清爽果香还是坚果甜感？'
    coach = getattr(live, 'coach', None)
    phase = getattr(getattr(coach, 'phase', None), 'value', None)
    if phase == 'done':
        if getattr(live, '_omni_done_announced', False):
            return None
        bean = getattr(live, 'selected_bean', None) or {}
        bean_name = bean.get('name') or '这杯手冲'
        return f'这杯{bean_name}冲煮完成啦，移开滤杯摇匀享用吧！'
    if phase in (None, 'wait'):
        return None
    recipe = recipe_values(live)
    dose = _format_recipe_number(recipe['dose_grams'])
    pours = recipe.get('pour_water_grams') or [50, 120, 70]
    pour_count = int(getattr(coach, 'pour_count', 0) or 0)
    next_index = min(max(0, pour_count), len(pours) - 1)
    cum_target = _format_recipe_number(sum(pours[:next_index + 1]))
    current_index = min(max(0, pour_count - 1), len(pours) - 1)
    pouring_target = _format_recipe_number(sum(pours[:current_index + 1]))
    if phase in ('acquire', 'dripper'):
        if attempt == 1:
            return '滤杯架在分享壶上了吗？放稳后可以说一句“我架好滤杯了”。'
        if attempt == 2:
            return '滤杯架稳了吗？放好直接说“我架好滤杯了”就行。'
        return '把滤杯架到分享壶上就行，放好告诉我“我架好滤杯了”。'
    if phase == 'paper':
        variants = (
            '滤纸放进滤杯了吗？放好跟我说一句“我放好滤纸了”。',
            '滤纸放好了吗？直接说“我放好滤纸了”就行。',
            '把滤纸折边撑开放进滤杯贴住杯壁，放好说一句“我放好滤纸了”。',
            '还没确认滤纸哦，放好滤纸后跟我说“我放好滤纸了”，咱们马上继续。',
        )
        return variants[0] if attempt == 1 else variants[1 + (attempt - 2) % (len(variants) - 1)]
    if phase == 'rinse':
        variants = (
            '滤纸润湿好了吗？润好跟我说一句“我润湿好滤纸了”。',
            '滤纸润湿好了吗？说一句“我润湿好滤纸了”就行。',
            '沿杯壁绕圈把滤纸冲湿贴合，润好告诉我“我润湿好滤纸了”。',
            '先把滤纸冲湿贴住杯壁哦，弄好直接说“我润湿好滤纸了”。',
        )
        return variants[0] if attempt == 1 else variants[1 + (attempt - 2) % (len(variants) - 1)]
    if phase == 'discard_rinse':
        if attempt == 1:
            return '润纸水倒掉了吗？倒完放回滤杯后说一句“我倒掉滤纸水了”。'
        if attempt == 2:
            return '润纸水倒掉放好滤杯了吗？直接说“我倒掉滤纸水了”就行。'
        return '记得把分享壶里的润纸水倒掉再架回滤杯，好了跟我说“我倒掉滤纸水了”。'
    if phase == 'grounds':
        if attempt == 1:
            return f'把{dose}克咖啡粉倒进滤杯了吗？加好可以说“我加好咖啡粉了”。'
        if attempt == 2:
            return '咖啡粉倒好了吗？倒好跟我说一句“我加好咖啡粉了”。'
        return f'把{dose}克咖啡粉倒进滤杯轻轻拍平，倒好说一句“我加好咖啡粉了”。'
    if phase == 'first_pour':
        first_target = _format_recipe_number(pours[0])
        if attempt == 1:
            return f'开始第一段注水了吗？注到{first_target}克停水。'
        if attempt == 2:
            return f'第一段注水开始了吗？到{first_target}克停。'
        return f'从中心向外缓慢绕圈注水到{first_target}克闷蒸，注好说一声。'
    if phase in ('next_pour', 'intermediate_wait'):
        if attempt == 1:
            return f'准备下一段注水了吗？注到累计{cum_target}克。'
        if attempt == 2:
            return f'下一段注水开始了吗？到累计{cum_target}克停。'
        return f'现在可以继续绕圈注水到累计{cum_target}克，完成后告诉我。'
    if phase == 'pouring':
        return f'正在注水吗？到累计{pouring_target}克停水。'
    if phase == 'drawdown':
        return ('应该滴滤好了，移开滤杯，享用咖啡吧！'
                if attempt == 1 else '滴滤倒计时已经到了，现在可以移开滤杯，享用这杯咖啡啦！移开后跟我说一声。')
    return None


def _warmup_jpeg():
    """64×36 JPEG that satisfies the live camera frame contract."""
    import io
    from PIL import Image
    buffer = io.BytesIO()
    Image.new('RGB', (64, 36)).save(buffer, 'JPEG', quality=80)
    data = buffer.getvalue()
    validate_jpeg(data)
    return data


async def warm_prefix(endpoint=None, timeout=25.0):
    """Warm the real Stage registry, vision prefix, greeting decision and TTS."""
    started = time.monotonic()
    _warmup_stage('starting', started)
    try:
        async def run():
            # Explicit endpoints are retained only for isolated compatibility tests.
            # Stale COFFEE_OMNI_URL / TOKEN values can survive a managed
            # process restart, so production warmup never consults them.
            legacy = endpoint is not None
            ticket = None if legacy else await omni_platform.fetch_client_secret()
            target = endpoint if legacy else ENDPOINT
            return await _warm_prefix(target, started=started, platform_ticket=ticket)

        # Include ticket issuance in the warmup budget.  A stalled credential
        # dependency must not leave server startup waiting beyond this timeout.
        result = await asyncio.wait_for(run(), timeout)
        _WARMUP_STATUS['ok'] = result
        _WARMUP_STATUS['elapsed_ms'] = round((time.monotonic() - started) * 1000, 1)
        return result
    except asyncio.CancelledError:
        _warmup_stage('cancelled', started, ok=False)
        return False
    except asyncio.TimeoutError:
        _warmup_stage('timeout', started, ok=False,
                      timeout_from=_WARMUP_STATUS.get('stage'))
        return False
    except Exception as error:
        _warmup_stage('error', started, ok=False,
                      error_type=type(error).__name__,
                      message=_safe_error_message(error))
        return False


async def _warm_prefix(endpoint, *, started=None, platform_ticket=None):
    # Exercise the exact first-cup Stage registry.  The old lightweight warmup
    # registered only greeting + clarification, so the real resident workflow
    # still paid its prefix/graph compilation cost on the first visitor.
    live = SimpleNamespace(
        omni_video=platform_ticket is None,
        omni_stage=True,
        choosing_bean=True,
        selected_bean=None,
        epoch=1,
        coach=Coach(Recipe()),
    )
    jpeg = base64.b64encode(_warmup_jpeg()).decode()
    silence = base64.b64encode(bytes(320 * 2)).decode()
    greeting_started = False
    greeting_deadline = None
    clock_sample = None
    clock_samples = 0
    bootstrap_sent = False
    audio_task = None

    async def finish(value):
        nonlocal audio_task
        if audio_task is not None:
            audio_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await audio_task
            audio_task = None
        return value

    async def start_greeting():
        nonlocal greeting_started, greeting_deadline, audio_task
        if greeting_started:
            return
        greeting_started = True
        greeting_deadline = time.monotonic() + 5
        _warmup_stage('warming_greeting', started, prefix_ready=True)
        if platform_ticket is None:
            await upstream.send(json.dumps({'type': 'input_audio_buffer.append', 'start_sample': 0,
                                            'audio': silence, 'playback_reference': silence}))
        await upstream.send(json.dumps({'type': 'workflow.start', 'workflow_id': 'coffee-greeting',
                                        'request_id': 'coffee-stage-warmup'}))
        if platform_ticket is None:
            async def audio_clock():
                for index in range(1, 251):
                    await asyncio.sleep(.02)
                    await upstream.send(json.dumps({'type': 'input_audio_buffer.append',
                        'start_sample': index * 320, 'audio': silence, 'playback_reference': silence}))
            audio_task = asyncio.create_task(audio_clock())

    connection = (_platform_connect(platform_ticket) if platform_ticket is not None else
        connect(endpoint, proxy=None, compression=None, max_size=UPSTREAM_MAX_BYTES,
                additional_headers=omni_headers() or None,
                open_timeout=5, close_timeout=2))
    async with connection as upstream:
        _warmup_stage('connected', started)
        iterator = upstream.__aiter__()
        while True:
            try:
                pending = iterator.__anext__()
                if greeting_started:
                    raw = await asyncio.wait_for(
                        pending, max(.01, greeting_deadline - time.monotonic()))
                else:
                    raw = await pending
            except StopAsyncIteration:
                return await finish(greeting_started)
            except asyncio.TimeoutError:
                # Prefix and vision are already hot.  Greeting/TTS is best effort:
                # older upstream builds may not emit it without a live audio clock.
                _warmup_stage('ready_without_audio', started, prefix_ready=True)
                return await finish(True)
            if not isinstance(raw, str):
                continue
            event = json.loads(raw)
            kind = event.get('type')
            if kind == 'heartbeat.ping':
                seq, stamp = event.get('seq'), event.get('ts')
                if (set(event) != {'type', 'seq', 'ts'}
                        or type(seq) is not int or not 0 <= seq <= 2**53 - 1
                        or type(stamp) is not int or not 0 <= stamp <= 2**53 - 1):
                    _warmup_stage('protocol_error', started, ok=False)
                    return await finish(False)
                await upstream.send(json.dumps(
                    {'type': 'heartbeat.pong', 'seq': seq, 'ts': stamp}))
            elif kind == 'session.created':
                _warmup_stage('configuring', started)
                if platform_ticket is not None:
                    await upstream.send(json.dumps(wmp2_session_init(video_enabled=False)))
                    warm_config = configuration(
                        live, capabilities=event.get('capabilities'))
                else:
                    warm_config = configuration(live, capabilities=event.get('capabilities'))
                await upstream.send(json.dumps(warm_config, ensure_ascii=False))
            elif kind == 'session.updated':
                _warmup_stage('bootstrapping', started)
                if platform_ticket is None and not bootstrap_sent:
                    await upstream.send(json.dumps({'type': 'input_video_frame.append', 'capture_us': 0, 'jpeg': jpeg}))
                    bootstrap_sent = True
            elif kind == 'session.ready' and not greeting_started:
                if platform_ticket is not None and event.get('media_protocol') != 'wmp2':
                    _warmup_stage('protocol_error', started, ok=False)
                    return await finish(False)
                if platform_ticket is not None:
                    clock_sample = round(time.time() * 1000)
                    _warmup_stage('synchronizing_clock', started, prefix_ready=True)
                    await upstream.send(json.dumps({
                        'type': 'clock.sync', 'client_send_wall_ms': clock_sample,
                    }))
                else:
                    await start_greeting()
            elif (kind == 'clock.sync.ack' and platform_ticket is not None
                  and not greeting_started
                  and event.get('client_send_wall_ms') == clock_sample):
                clock_samples += 1
                if clock_samples < 5:
                    clock_sample += 1
                    await upstream.send(json.dumps({
                        'type': 'clock.sync', 'client_send_wall_ms': clock_sample,
                    }))
                else:
                    await start_greeting()
            elif kind in ('response.audio.delta', 'response.audio.done') and greeting_started:
                _warmup_stage('audio_ready', started, prefix_ready=True, audio_ready=True)
                return await finish(True)
            elif kind == 'error':
                detail = event.get('error') if isinstance(event.get('error'), dict) else {}
                code = event.get('code') or detail.get('code')
                message = event.get('message') or detail.get('message')
                _warmup_stage('upstream_error', started, ok=False,
                              code=code if isinstance(code, str) and re.fullmatch(r'[\w.-]{1,160}', code) else None,
                              message=(_safe_error_message(RuntimeError(message))
                                       if isinstance(message, str) and message else None))
                return await finish(False)
    return False


class Greeting:
    def __init__(self, live, send, clock=None, expiry_seconds=18):
        self.clock = clock or time.monotonic
        self.expiry_seconds = expiry_seconds
        self.expires_at = None
        self.live = live
        self.send = send
        self.run_id = None
        self.request_id = 'coffee-greeting-' + live.id + '-' + str(live.epoch)
        self.retired = False
        self.cancelled_run = None
        self.foreground_clear = True
        self.responses = set()

    async def maybe_start(self):
        if (self.retired or self.live.selected_bean or not self.live.choosing_bean
                or getattr(self.live, '_omni_greeting_started', False)):
            return
        self.live._omni_greeting_started = True
        self.expires_at = self.clock() + self.expiry_seconds
        self.foreground_clear = False
        await self.send({'type': 'workflow.start', 'workflow_id': 'coffee-greeting',
                         'request_id': self.request_id})

    async def retire(self):
        self.retired = True
        if self.run_id and self.cancelled_run != self.run_id:
            self.cancelled_run = self.run_id
            await self.send({'type': 'workflow.cancel', 'run_id': self.run_id,
                             'request_id': self.request_id + '-cancel'})

    async def tick(self):
        if (self.live.selected_bean or not self.live.choosing_bean
                or self.expires_at is not None and self.clock() >= self.expires_at):
            await self.retire()

    async def observe(self, event):
        await self.tick()
        kind = event.get('type')
        if kind in ('workflow.result', 'error') and event.get('request_id') == self.request_id:
            result = event.get('result')
            if (isinstance(result, dict) and result.get('state') != 'conflict'
                    and isinstance(result.get('run_id'), str)):
                self.run_id = result['run_id']
                if self.retired:
                    await self.retire()
            else:
                self.foreground_clear = True
        elif kind == 'workflow.result' and event.get('request_id') == self.request_id + '-cancel':
            self.foreground_clear = True
        elif kind == 'workflow.receipt' and isinstance(event.get('receipt'), dict):
            if self.run_id and event['receipt'].get('run_id') == self.run_id:
                self.foreground_clear = True
        elif kind == 'workflow.guidance' and event.get('run_id') == self.run_id:
            if event.get('status') == 'published' and isinstance(event.get('response_id'), str):
                self.responses.add(event['response_id'])
            elif event.get('status') == 'delivered':
                await self.retire()
        elif kind == 'input_audio_transcription.committed':
            record = event.get('record')
            current = record.get('current') if isinstance(record, dict) else None
            if (isinstance(current, dict) and current.get('rejected') is False
                    and isinstance(current.get('text'), str) and current['text'].strip()):
                await self.retire()


class IdleCheckin:
    """Proactively prompt the user after silence, when visual stays unconfirmed, or when brew completes."""
    def __init__(self, live, connection, send, *, brew=None, clock=None,
                 idle_seconds=IDLE_CHECKIN_SECONDS, repeat_seconds=IDLE_CHECKIN_REPEAT_SECONDS,
                 other_repeat_seconds=IDLE_CHECKIN_OTHER_REPEAT_SECONDS,
                 done_delay_seconds=IDLE_DONE_ANNOUNCE_DELAY_SECONDS):
        self.live = live
        self.connection = connection
        self.send = send
        self.brew = brew
        self.clock = clock or time.monotonic
        self.idle_seconds = float(idle_seconds)
        self.repeat_seconds = float(repeat_seconds)
        self.other_repeat_seconds = float(other_repeat_seconds)
        self.done_delay_seconds = float(done_delay_seconds)
        self.state = 'idle'
        self.serial = 0
        self.run_id = None
        self.request_id = None
        self.cancel_request = None
        self.retired_requests = set()
        self.response_id = None
        self.utterance_id = None
        self.guidance_ready = False
        self.seen_utterances = {}
        self.seen_audio = set()
        self.responses = set()
        self.live._omni_checkin_responses = self.responses
        self.started_at = None
        self.pause_started_at = None
        self.cancel_started_at = None
        self.last_activity_at = None
        self.last_phase = None
        self.phase_attempts = 0
        self.done_announced_cup = None
        self.current_kind = 'checkin'
        self.reminder_due_at = None
        self.input_speaking = False
        self.input_speaking_at = None
        self.output_state = 'idle'
        self.output_busy_at = None
        self.playback_active = False
        self.playback_started_at = None

    def schedule_workflow_reminder(self, prompt=None, delay=0.5):
        """Schedule an immediate spoken reminder of the workflow's next action."""
        self.reminder_due_at = self.clock() + max(0.0, float(delay))
        self.live._omni_checkin_override = prompt

    def _cup_key(self):
        return (id(getattr(self.live, 'coach', None)), getattr(self.live, 'epoch', 0))

    def _done_announced(self):
        return self.done_announced_cup == self._cup_key()

    def _mark_done_announced(self):
        self.done_announced_cup = self._cup_key()
        self.live._omni_done_announced = True

    def _phase_key(self):
        if getattr(self.live, 'choosing_bean', False):
            return 'choose_bean'
        return getattr(getattr(getattr(self.live, 'coach', None), 'phase', None), 'value', None)

    def _next_request(self, action):
        self.serial += 1
        return f'coffee-checkin-{self.live.id}-{self.live.epoch}-{self.serial}-{action}'

    def _arm_clarification_offer(self):
        phase = self._phase_key()
        if phase == 'done' or self.current_kind == 'done':
            self._mark_done_announced()
            return
        action = _CHECKIN_PREP_ACTIONS.get(phase)
        if not action or getattr(self.live, 'choosing_bean', False):
            return
        self.live._omni_prep_offer = {
            'scope': omni_preparation.scope(self.live, self.connection),
            'action': action,
            'clarification': True,
            'response': self.response_id,
            'sequence': getattr(self.live, '_omni_user_sequence', 0),
            'heard_at': time.monotonic(),
        }

    async def _resume_brew(self):
        if self.brew is not None:
            await self.brew.resume_from_checkin()

    async def _start_checkin(self, now):
        self.state = 'starting'
        self.live._omni_checkin_running = True
        self.started_at = now
        self.response_id = None
        self.utterance_id = None
        self.guidance_ready = False
        self.request_id = self._next_request('start')
        workflow_id = (
            IDLE_CHECKIN_REPEAT_WORKFLOW_ID
            if self.current_kind == 'checkin' and self.phase_attempts >= 2 and self.phase_attempts % 2 == 0
            else IDLE_CHECKIN_WORKFLOW_ID
        )
        await self.send({
            'type': 'workflow.start',
            'workflow_id': workflow_id,
            'request_id': self.request_id,
        })

    async def retire(self, reason='done'):
        now = self.clock()
        self.live._omni_checkin_override = None
        self.live._omni_checkin_running = False
        if self.state == 'idle':
            return
        if self.state == 'pausing_brew':
            self.state = 'idle'
            self.pause_started_at = None
            self.last_activity_at = now
            await self._resume_brew()
            return
        if self.state == 'starting':
            if self.request_id:
                self.retired_requests.add(self.request_id)
                self.request_id = None
            self.state = 'idle'
            self.response_id = None
            self.utterance_id = None
            self.last_activity_at = now
            await self._resume_brew()
            return
        if self.state == 'running':
            run_id = self.run_id
            self.run_id = None
            self.last_activity_at = now
            if run_id:
                self.state = 'cancelling'
                self.cancel_started_at = now
                self.cancel_request = self._next_request('cancel')
                await self.send({
                    'type': 'workflow.cancel',
                    'run_id': run_id,
                    'request_id': self.cancel_request,
                })
            else:
                self.state = 'idle'
                self.response_id = None
                self.utterance_id = None
                await self._resume_brew()

    async def observe(self, event):
        now = self.clock()
        kind = event.get('type')
        if kind == 'session.ready':
            self.last_activity_at = now
            return
        if kind == 'chat.state':
            if 'input' in event:
                speaking = event['input'] == 'speaking'
                self.input_speaking = speaking
                if speaking:
                    self.input_speaking_at = now
                    self.last_activity_at = now
                    self.phase_attempts = 0
                    self.live._omni_checkin_attempts = 0
                    self.reminder_due_at = None
                    self.live._omni_checkin_override = None
                    protect_active_reply = (
                        self.state in ('starting', 'running')
                        and self.current_kind in ('unanswered_question', 'done')
                        and (self.response_id is not None or self.playback_active)
                    )
                    if not protect_active_reply:
                        await self.retire('user_speaking')
                else:
                    self.input_speaking_at = None
            if isinstance(event.get('output'), str):
                self.output_state = event['output']
                if event['output'] != 'idle':
                    self.output_busy_at = now
                    self.last_activity_at = now
                else:
                    self.output_busy_at = None
            return
        if kind == 'input_audio_transcription.updated':
            row = ((event.get('record') or {}).get('current')
                   if isinstance(event.get('record'), dict) else None)
            text = (event.get('provisional_text') or event.get('text')
                    or (row.get('text') if isinstance(row, dict) else '') or '')
            text = str(text).strip()
            rejected = (isinstance(row, dict) and row.get('rejected') is True) or event.get('rejected') is True
            if text and not rejected and not is_custom_words_hallucination(text):
                stitched = _stitch_provisional_asr_text(self.live, text, now, finalized=False)
                cleaned = re.sub(r'[。，、！？,.!?\s]+', '', stitched)
                if cleaned and not is_custom_words_hallucination(stitched):
                    if self.input_speaking:
                        self.input_speaking_at = now
                    _record_uncommitted_bean_choice(self.live, stitched, now)
                    if not _is_recently_handled_question(self.live, stitched, now):
                        self.last_activity_at = now
                        _record_provisional_user_question(self.live, stitched, now)
                        if (self.state in ('starting', 'running')
                                and self.current_kind in ('unanswered_question', 'done')
                                and self.started_at is not None
                                and now - self.started_at >= 0.5
                                and len(cleaned) >= 4):
                            await self.retire('user_interrupted')
            return
        if kind == 'input_audio_transcription.finalized':
            row = ((event.get('record') or {}).get('current')
                   if isinstance(event.get('record'), dict) else None)
            text = str(row.get('text') or '').strip() if isinstance(row, dict) else str(event.get('text') or '').strip()
            cleaned = re.sub(r'[。，、！？,.!?\s]+', '', text)
            rejected = (isinstance(row, dict) and row.get('rejected') is True) or event.get('rejected') is True
            unverified = (isinstance(row, dict) and row.get('recipient_verified') is False) or event.get('recipient_verified') is False
            is_decoder_boundary = event.get('reason') == 'decoder_boundary'
            is_local_agreement = event.get('reason') == 'local_agreement'
            stitched = text
            if cleaned and not rejected and not is_decoder_boundary and (is_local_agreement or not unverified):
                stitched = _stitch_provisional_asr_text(
                    self.live, text, now, finalized=True, item_id=event.get('item_id'),
                )
            if cleaned and not rejected:
                _record_uncommitted_bean_choice(self.live, stitched, now)
            if cleaned and not rejected and not is_decoder_boundary and is_local_agreement and unverified:
                if not _is_recently_handled_question(self.live, stitched, now):
                    _record_provisional_user_question(self.live, stitched, now)
            if cleaned and not rejected and not unverified and not is_decoder_boundary:
                if self.input_speaking:
                    self.input_speaking_at = now
                self.last_activity_at = now
                self.phase_attempts = 0
                self.live._omni_checkin_attempts = 0
                _record_provisional_user_question(self.live, stitched, now)
                if (self.state in ('starting', 'running')
                        and self.current_kind in ('unanswered_question', 'done')
                        and not _is_recently_handled_question(self.live, stitched, now)):
                    await self.retire('user_interrupted')
            return
        if kind == 'input_audio_transcription.committed':
            self.input_speaking = False
            self.input_speaking_at = None
            record = event.get('record')
            current = record.get('current') if isinstance(record, dict) else None
            text = ((current.get('text') if isinstance(current, dict) else None)
                    or event.get('text') or event.get('transcript') or '')
            rejected = isinstance(current, dict) and current.get('rejected') is True
            if isinstance(text, str) and text.strip() and not rejected:
                _remember_handled_question(self.live, text, now)
                self.live._omni_pending_user_question = None
                self.live._omni_pending_uncommitted_bean = None
                _reset_provisional_asr_buffer(self.live)
                self.last_activity_at = now
                self.phase_attempts = 0
                self.live._omni_checkin_attempts = 0
                self.reminder_due_at = None
                self.live._omni_checkin_override = None
                await self.retire('user_committed')
            return
        if kind == 'playback.started':
            self.playback_active = True
            self.playback_started_at = now
            self.last_activity_at = now
            return
        if kind == 'playback.completed':
            self.playback_active = False
            self.playback_started_at = None
            self.last_activity_at = now
            uid = event.get('utterance_id')
            rid = event.get('response_id')
            latest_uid = self.seen_utterances.get(self.response_id) if self.response_id else None
            is_last_unit = (latest_uid is None or not isinstance(uid, str) or uid == latest_uid)
            if self.state == 'running' and is_last_unit and (
                (self.response_id and rid == self.response_id)
                or (self.utterance_id and uid == self.utterance_id)
            ):
                self._arm_clarification_offer()
                await self.retire('playback_completed')
            return
        if kind == 'playback.clear':
            self.playback_active = False
            self.playback_started_at = None
            self.last_activity_at = now
            if self.state == 'running' and self.response_id:
                ids = event.get('response_ids')
                if not isinstance(ids, list):
                    ids = [event.get('response_id')] if event.get('response_id') else None
                if ids is None or self.response_id in ids:
                    await self.retire('playback_clear')
            return
        if kind == 'response.utterance':
            self.last_activity_at = now
            if self.output_state != 'idle':
                self.output_busy_at = now
            rid = event.get('response_id')
            uid = event.get('utterance_id')
            if isinstance(rid, str) and not rid.startswith('workflow-'):
                self.live._omni_pending_user_question = None
                _reset_provisional_asr_buffer(self.live)
            if isinstance(rid, str) and (
                not rid.startswith('workflow-')
                or (self.state == 'idle' and self.response_id is None)
            ):
                self.reminder_due_at = None
                self.live._omni_checkin_override = None
            if isinstance(rid, str) and isinstance(uid, str):
                self.seen_utterances[rid] = uid
                if len(self.seen_utterances) > 64:
                    self.seen_utterances.pop(next(iter(self.seen_utterances)))
            if self.state == 'running' and self.response_id and rid == self.response_id:
                self.utterance_id = uid
            return
        if kind in ('response.audio.delta', 'response.audio.done'):
            if self.output_state != 'idle':
                self.output_busy_at = now
            rid = event.get('response_id')
            if isinstance(rid, str):
                self.seen_audio.add(rid)
                if len(self.seen_audio) > 64:
                    self.seen_audio.clear()
            return
        if kind == 'response.silence':
            if (self.state == 'running' and self.guidance_ready
                    and not self.playback_active
                    and (self.response_id is None
                         or (self.response_id not in self.seen_utterances
                             and self.response_id not in self.seen_audio))):
                await self.retire('empty_response')
            return
        if kind == 'response.done':
            rid = event.get('response_id')
            if isinstance(rid, str) and (rid in self.seen_utterances or rid in self.seen_audio):
                self.last_activity_at = now
            is_workflow_done = isinstance(rid, str) and rid.startswith('workflow-')
            if (self.state == 'running' and self.guidance_ready
                    and not self.playback_active
                    and ((self.response_id and rid == self.response_id)
                         or (self.response_id is None and is_workflow_done))
                    and self.utterance_id is None
                    and rid not in self.seen_utterances
                    and rid not in self.seen_audio):
                await self.retire('empty_response')
            return
        if kind in ('workflow.result', 'error'):
            req_id = event.get('request_id')
            result = event.get('result') or {}
            if req_id in self.retired_requests:
                self.retired_requests.discard(req_id)
                stale_run = result.get('run_id') if isinstance(result, dict) else None
                if kind == 'workflow.result' and isinstance(stale_run, str):
                    await self.send({
                        'type': 'workflow.cancel',
                        'run_id': stale_run,
                        'request_id': self._next_request('cancel-stale'),
                    })
                return
            if self.request_id and req_id == self.request_id:
                self.request_id = None
                if (kind == 'workflow.result' and isinstance(result, dict)
                        and result.get('state') != 'conflict'
                        and isinstance(result.get('run_id'), str)):
                    self.run_id = result['run_id']
                    if self.state == 'starting':
                        self.state = 'running'
                    else:
                        await self.retire('stale_start')
                else:
                    self.live._omni_checkin_running = False
                    self.state = 'idle'
                    self.last_activity_at = now
                    await self._resume_brew()
                return
            if self.cancel_request and req_id == self.cancel_request:
                self.cancel_request = None
                self.run_id = None
                self.response_id = None
                self.utterance_id = None
                self.live._omni_checkin_running = False
                self.state = 'idle'
                self.last_activity_at = now
                await self._resume_brew()
                return
            if self.state == 'pausing_brew' and self.brew is not None:
                if self.brew.checkin_paused_ready:
                    await self._start_checkin(now)
                elif not self.brew.checkin_paused:
                    self.state = 'idle'
                    self.last_activity_at = now
            return
        if kind == 'workflow.guidance' and self.run_id and event.get('run_id') == self.run_id:
            status = event.get('status')
            if status == 'ready':
                self.guidance_ready = True
            elif status == 'published' and isinstance(event.get('response_id'), str):
                self.response_id = event['response_id']
                self.responses.add(self.response_id)
                if self.utterance_id is None and self.response_id in self.seen_utterances:
                    self.utterance_id = self.seen_utterances[self.response_id]
                if len(self.responses) > 64:
                    self.responses.pop()
            elif status == 'delivered':
                self._arm_clarification_offer()
                await self.retire('delivered')

    async def tick(self, *, ready=False, greeting_clear=True,
                   defer_video_waiting=False, interruption_active=False):
        now = self.clock()
        phase = self._phase_key()
        if (self.input_speaking and self.input_speaking_at is not None
                and now - self.input_speaking_at >= IDLE_INPUT_SPEAKING_TIMEOUT_SECONDS):
            self.input_speaking = False
            self.input_speaking_at = None
        if (self.playback_active and self.playback_started_at is not None
                and now - self.playback_started_at >= IDLE_PLAYBACK_STALE_TIMEOUT_SECONDS):
            self.playback_active = False
            self.playback_started_at = None
        if (self.output_state != 'idle' and not self.playback_active
                and self.output_busy_at is not None
                and now - self.output_busy_at >= IDLE_OUTPUT_STALE_TIMEOUT_SECONDS):
            self.output_state = 'idle'
            self.output_busy_at = None
        if phase != 'done' and getattr(self.live, '_omni_done_announced', False) and not self._done_announced():
            self.live._omni_done_announced = False
        if phase != self.last_phase:
            self.last_phase = phase
            self.phase_attempts = 0
            self.live._omni_checkin_attempts = 0
            if phase != 'done':
                self.live._omni_done_announced = False
                self.last_activity_at = now
            elif self.last_activity_at is None:
                self.last_activity_at = now
            if self.state != 'idle':
                await self.retire('phase_changed')
            return
        pending_reminder = getattr(self.live, '_omni_pending_workflow_reminder', None)
        if isinstance(pending_reminder, tuple) and len(pending_reminder) == 3:
            rem_epoch, rem_phase, rem_text = pending_reminder
            self.live._omni_pending_workflow_reminder = None
            if (rem_epoch == getattr(self.live, 'epoch', 0)
                    and rem_phase == phase
                    and isinstance(rem_text, str) and rem_text.strip()):
                self.schedule_workflow_reminder(rem_text.strip(), delay=0.0)
        if self.state == 'pausing_brew':
            if self.brew is None or self.brew.checkin_paused_ready:
                await self._start_checkin(now)
            elif not self.brew.checkin_paused or (self.pause_started_at is not None and now - self.pause_started_at >= 4.0):
                self.state = 'idle'
                self.pause_started_at = None
                self.last_activity_at = now
                await self._resume_brew()
            return
        if self.state in ('starting', 'running'):
            if self.started_at is not None and now - self.started_at >= 18.0:
                await self.retire('timeout')
            return
        if self.state == 'cancelling':
            if self.cancel_started_at is not None and now - self.cancel_started_at >= 5.0:
                self.cancel_request = None
                self.run_id = None
                self.response_id = None
                self.utterance_id = None
                self.live._omni_checkin_running = False
                self.state = 'idle'
                self.last_activity_at = now
                await self._resume_brew()
            return
        if (not getattr(self.live, 'active', False) or not ready or not greeting_clear
                or defer_video_waiting or interruption_active
                or getattr(self.live, 'omni_workflow_paused', False)):
            return
        if self.input_speaking or self.output_state != 'idle' or self.playback_active:
            self.last_activity_at = now
            return
        pending_bean = getattr(self.live, '_omni_pending_uncommitted_bean', None)
        if (getattr(self.live, 'choosing_bean', False)
                and isinstance(pending_bean, dict)
                and not pending_bean.get('handled')
                and pending_bean.get('epoch') == getattr(self.live, 'epoch', 0)
                and UNCOMMITTED_BEAN_RESCUE_DELAY_SECONDS <= now - pending_bean.get('updated_at', now) <= 12.0):
            pending_bean['handled'] = True
            ids = pending_bean.get('ids') or []
            choose_fn = getattr(self.live, 'choose_bean', None)
            log = getattr(self.live, 'log', None)
            if len(ids) == 1 and callable(choose_fn):
                accepted = await choose_fn(
                    ids[0],
                    epoch=getattr(self.live, 'epoch', 0),
                    turn='omni:provisional-rescue',
                )
                if accepted:
                    bean_name = (getattr(self.live, 'selected_bean', None) or {}).get('name') or ids[0]
                    if callable(log):
                        log('omni-events.jsonl', {
                            'type': 'coffee.bean.provisional_rescued',
                            'bean_id': ids[0],
                            'text': pending_bean.get('text'),
                            'at': time.time(),
                        })
                    self.last_phase = self._phase_key()
                    self.live._omni_checkin_override = (
                        f'已选上{bean_name}。请先用一句确认“好，选上{bean_name}。”，'
                        '接着分成四句独立短句依次介绍：“这是手冲壶，用来稳定控制水流。”“这是分享壶，用来承接咖啡液。”“这是滤杯。”“这是滤纸，用来过滤细粉。”，'
                        '最后再说一句：“放好分享壶，然后架上滤杯，我们马上开始冲煮。”'
                    )
                    self.current_kind = 'workflow_reminder'
                    await self._start_checkin(now)
                    return
            elif len(ids) > 1:
                if callable(log):
                    log('omni-events.jsonl', {
                        'type': 'coffee.bean.provisional_disambiguate',
                        'ids': ids,
                        'text': pending_bean.get('text'),
                        'at': time.time(),
                    })
                self.live._omni_checkin_override = '埃塞俄比亚有水洗埃塞俄比亚和日晒埃塞俄比亚两款，你想喝哪一款？'
                self.current_kind = 'workflow_reminder'
                await self._start_checkin(now)
                return
        pending_q = getattr(self.live, '_omni_pending_user_question', None)
        if (isinstance(pending_q, dict)
                and not pending_q.get('answered')
                and not pending_q.get('triggered')
                and pending_q.get('epoch') == getattr(self.live, 'epoch', 0)
                and UNANSWERED_QUESTION_DELAY_SECONDS <= now - pending_q.get('updated_at', now) <= UNANSWERED_QUESTION_MAX_AGE_SECONDS):
            pending_q['triggered'] = True
            _remember_handled_question(self.live, pending_q.get('text', ''), now)
            _reset_provisional_asr_buffer(self.live)
            self.current_kind = 'unanswered_question'
            log = getattr(self.live, 'log', None)
            if callable(log):
                log('omni-events.jsonl', {
                    'type': 'coffee.unanswered_question.triggered',
                    'phase': phase,
                    'question': pending_q.get('text'),
                    'waited_s': round(now - pending_q.get('updated_at', now), 2),
                    'at': time.time(),
                })
            if self.brew is not None and not getattr(self.live, 'choosing_bean', False):
                paused = await self.brew.pause_for_checkin()
                if paused is None:
                    pending_q['triggered'] = False
                    return
                if paused is False:
                    self.state = 'pausing_brew'
                    self.pause_started_at = now
                    return
            await self._start_checkin(now)
            return
        # Never interrupt active water pouring with a check-in pause so visual
        # pouring=no stop detection runs continuously without blind windows.
        if phase in (None, 'wait', 'pouring'):
            return
        if phase == 'done':
            if self._done_announced():
                return
            if self.last_activity_at is None:
                self.last_activity_at = now
                return
            if now - self.last_activity_at < self.done_delay_seconds:
                return
            self.current_kind = 'done'
            self.phase_attempts = 1
            self.live._omni_checkin_attempts = 1
            log = getattr(self.live, 'log', None)
            if callable(log):
                log('omni-events.jsonl', {
                    'type': 'coffee.brew_done.announced',
                    'phase': 'done',
                    'waited_s': round(now - self.last_activity_at, 2),
                    'at': time.time(),
                })
            await self._start_checkin(now)
            return
        if checkin_prompt_for(self.live, attempt=1) is None and not getattr(self.live, '_omni_checkin_override', None):
            return
        if self.reminder_due_at is not None:
            if now < self.reminder_due_at:
                return
            self.reminder_due_at = None
            self.current_kind = 'workflow_reminder'
            log = getattr(self.live, 'log', None)
            if callable(log):
                log('omni-events.jsonl', {
                    'type': 'coffee.workflow_reminder.triggered',
                    'phase': phase,
                    'prompt': getattr(self.live, '_omni_checkin_override', None),
                    'at': time.time(),
                })
            if self.brew is not None and not getattr(self.live, 'choosing_bean', False):
                paused = await self.brew.pause_for_checkin()
                if paused is None:
                    self.reminder_due_at = now + 0.3
                    return
                if paused is False:
                    self.state = 'pausing_brew'
                    self.pause_started_at = now
                    return
            await self._start_checkin(now)
            return
        if self.last_activity_at is None:
            self.last_activity_at = now
            return
        stage_cadence = (
            STAGE_IDLE_CHECKIN_SECONDS
            if getattr(self.live, 'stage_live', False) and self.idle_seconds == IDLE_CHECKIN_SECONDS
            else None
        )
        if self.phase_attempts == 0:
            threshold = stage_cadence if stage_cadence is not None else self.idle_seconds
            if phase == 'drawdown':
                threshold = max(threshold, DRAWDOWN_FIRST_CHECKIN_SECONDS)
        elif phase in _VISUAL_UNCERTAIN_PHASES:
            threshold = max(self.repeat_seconds, stage_cadence or 0.0)
        else:
            threshold = max(self.other_repeat_seconds, stage_cadence or 0.0)
        if now - self.last_activity_at < threshold:
            return
        self.current_kind = 'checkin'
        self.phase_attempts += 1
        self.live._omni_checkin_attempts = self.phase_attempts
        log = getattr(self.live, 'log', None)
        if callable(log):
            log('omni-events.jsonl', {
                'type': 'coffee.idle_checkin.triggered',
                'phase': phase,
                'attempt': self.phase_attempts,
                'silent_s': round(now - self.last_activity_at, 2),
                'at': time.time(),
            })
        if self.brew is not None and not getattr(self.live, 'choosing_bean', False):
            paused = await self.brew.pause_for_checkin()
            if paused is None:
                self.phase_attempts -= 1
                self.live._omni_checkin_attempts = self.phase_attempts
                return
            if paused is False:
                self.state = 'pausing_brew'
                self.pause_started_at = now
                return
        await self._start_checkin(now)


def change_acknowledgement(bean):
    return '只说一句“好，换成' + bean['name'] + '了。”然后等用户。'


def _recipe_dose_instruction(live, instruction):
    """Project the live recipe dose into legacy/static instruction wording."""
    if not isinstance(instruction, str):
        return instruction
    dose = _format_recipe_number(recipe_values(live)['dose_grams'])
    return re.sub(r'\d+(?:\.\d+)?\s*克(?=咖啡粉)', dose + '克', instruction)


def brew_instruction(live):
    if getattr(live, 'choosing_bean', False):
        candidate = next((bean for bean in BEANS if bean['id'] == getattr(live, 'bean_proposal', None)), None)
        return ('就选' + candidate['name'] + '，可以吗？') if candidate else bean_dialogue.OPENING
    coach = getattr(live, 'coach', None)
    phase = getattr(getattr(coach, 'phase', None), 'value', None)
    if phase is None or not hasattr(coach, 'pending_actions'):
        return ''
    if getattr(live, 'omni_stage', False):
        if getattr(live, 'omni_workflow_paused', False):
            return '视觉引导已暂停，刚才的进度保留。想重开一杯可以直接告诉我。'
        action = omni_brew_workflow.next_visual_action(coach)
        if action:
            return _recipe_dose_instruction(live, action['instruction'])
    if phase == 'rinse':
        return '沿杯壁把滤纸润湿并贴好，完成后告诉我。'
    instruction_coach = coach
    if not hasattr(instruction_coach, 'recipe'):
        instruction_coach = SimpleNamespace(**vars(coach), recipe=Recipe())
    return _recipe_dose_instruction(live, spoken_confirmation.next_instruction(instruction_coach))


def _select_bean_reply_instruction(live, instruction, *, mentioned=False):
    if getattr(live, 'omni_stage', False) and not direct_json_media():
        prefix = (
            '不要继续调用工具。本轮已说过豆名，不要再重复确认豆名；'
            if mentioned else
            '不要继续调用工具。先用一句简短确认已提交豆名；'
        )
        return (
            prefix + '接着在正式开冲前分成四句独立短句（每句必须以句号结尾，配合你自己的3D拿起展示动作）依次快速介绍器具：'
            '“这是手冲壶，用来稳定控制水流。”'
            '“这是分享壶，用来承接咖啡液。”'
            '“这是滤杯。”'
            '“这是滤纸，用来过滤细粉。”'
            '四样器具介绍完后，最后独立一句衔接到第一步：' + instruction
        )
    if mentioned:
        return '不要继续调用工具。本轮已说过豆名，不要再确认豆名或重复已选好，只说这一步：' + instruction
    return '不要继续调用工具。自然确认已提交豆名一次，然后只给出这一步：' + instruction


def operation_receipt(live, *, accepted, reason, operation, bean=None, **extra):
    """One committed result for the tool, state read-back, bean card, and speech."""
    choosing = bool(getattr(live, 'choosing_bean', False))
    coach = getattr(live, 'coach', None)
    coach_phase = getattr(getattr(coach, 'phase', None), 'value', None)
    try:
        since = round(float(getattr(coach, 'phase_since', 0.0)), 3)
    except (TypeError, ValueError):
        since = 0.0
    visible = 'choose_bean' if choosing else (coach_phase or 'acquire')
    receipt = {
        'accepted': bool(accepted),
        'reason': reason,
        'operation': operation,
        'bean': bean if bean is not None else (getattr(live, 'selected_bean', None) if accepted else None),
        'bean_selection_revision': getattr(live, 'bean_selection_revision', 0),
        'phase': visible,
        'step_version': (getattr(live, 'epoch', None), coach_phase or visible, since),
        'choosing_bean': choosing,
    }
    receipt.update(extra)
    return receipt


def remember_operation(live, current, receipt):
    if isinstance(current, dict) and current is getattr(live, '_omni_latest_input', None):
        current['last_operation'] = receipt
    return receipt


def latest_operation(live):
    current = getattr(live, '_omni_latest_input', None)
    if not isinstance(current, dict) or current.get('epoch') != getattr(live, 'epoch', None):
        return None
    receipt = current.get('last_operation')
    return receipt if isinstance(receipt, dict) else None


def current_native_proof(live):
    visual = getattr(live, 'omni_visual', None)
    if not visual or getattr(live, 'omni_workflow_paused', False) or time.monotonic() - visual['received'] >= 8:
        return None
    return visual['proof']


NATIVE_PREPARATION_FACTS = {
    'dripper_placed': 'dripper_seated',
    'paper_placed': 'paper_seated',
    'paper_rinsed': 'paper_wet',
    'rinse_discarded': 'rinse_discarded',
    'dripper_returned': 'dripper_seated',
    'rinse_prepared': 'rinse_discarded',
    'grounds_added': 'grounds_present',
}


def accept_step_report(live, action, *, turn_id, round_number, model_confirmed=False):
    stage = getattr(live, 'omni_stage', False)
    previous = (live.coach.phase, getattr(live.coach, 'pour_count', 0)) if stage else None
    if action == 'all_pours_ended':
        if not model_confirmed:
            return False
        progressed = False
        for _ in range(max(1, getattr(live.coach.recipe, 'pours', 3))):
            phase_val = live.coach.phase.value
            if phase_val == 'intermediate_wait':
                if not live.coach.confirm_spoken('surface_low', turn_id=f'{turn_id}:surface:{live.coach.pour_count}',
                                                 evidence={}, stage_workflow=stage):
                    break
                progressed = True
                phase_val = live.coach.phase.value
            if phase_val == 'wait' and live.coach.deadline is not None:
                live.coach.release_bloom(live.coach.deadline)
                progressed = True
                phase_val = live.coach.phase.value
            if phase_val not in ('first_pour', 'next_pour', 'pouring', 'confirm'):
                break
            if live.coach.pour_count >= live.coach.recipe.pours and live.coach.pour_started is None:
                break
            target_round = live.coach.pour_count if live.coach.pour_started is not None else live.coach.pour_count + 1
            if live.coach.deadline is not None and live.coach.clock < live.coach.deadline:
                live.coach.deadline = live.coach.clock
            if not live.coach.confirm_spoken('pour_ended', turn_id=f'{turn_id}:pour:{target_round}',
                                             evidence={}, round_number=target_round, stage_workflow=stage):
                break
            progressed = True
            if live.coach.phase.value == 'wait' and target_round < live.coach.recipe.pours and live.coach.deadline is not None:
                live.coach.release_bloom(live.coach.deadline)
        if progressed and stage and (live.coach.phase, getattr(live.coach, 'pour_count', 0)) != previous:
            live.omni_preparation_override = live.coach.phase.value
            live.omni_visual = None
        return progressed
    if stage and not model_confirmed:
        criterion = NATIVE_PREPARATION_FACTS.get(action)
        facts = (current_native_proof(live) or {}).get('facts', {})
        visual = facts.get(criterion) if criterion else None
        # A fresh yes/no owns that preparation fact. Pour, level, and finish
        # reports have no camera criterion, so speech still advances them.
        # Distant frames often miss wet white paper or clear rinse water disposal.
        subtle_prep_spoken = (
            (action in ('paper_rinsed', 'rinse_prepared', 'rinse_discarded') and visual == 'no')
            or (getattr(live, 'stage_live', False)
                and action in ('paper_placed', 'paper_rinsed', 'rinse_prepared',
                               'rinse_discarded', 'dripper_returned', 'prep_ready'))
        )
        if criterion and not subtle_prep_spoken and visual in ('yes', 'no'):
            return False
    accepted = live.coach.confirm_spoken(action, turn_id=turn_id, evidence={}, round_number=round_number,
                                         stage_workflow=stage)
    if accepted and stage and (live.coach.phase, getattr(live.coach, 'pour_count', 0)) != previous:
        live.omni_preparation_override = live.coach.phase.value
        live.omni_visual = None
    return accepted


def state(live):
    snapshot = live.rtc_observation.read(live) if not live.choosing_bean else {}
    workflow = dict(snapshot.get('workflow') or {})
    candidate = next((bean for bean in BEANS if bean['id'] == getattr(live, 'bean_proposal', None)), None)
    instruction = brew_instruction(live)
    workflow['next_action'] = {'key': 'spoken_confirmation', 'instruction': instruction}
    workflow['progress'] = None
    native_stage = getattr(live, 'omni_stage', False)
    if native_stage and not live.choosing_bean and not getattr(live, 'omni_workflow_paused', False):
        workflow['next_action'] = omni_brew_workflow.next_visual_action(live.coach) or workflow['next_action']
    if getattr(live, 'stage_live', False) and not live.choosing_bean:
        workflow['report_action'] = STAGE_REPORT_ACTION.get(live.coach.phase.value)
    proof = current_native_proof(live) if native_stage else None
    fresh = proof is not None
    report = workflow.get('voice_confirmation') or {}
    user_confirmed = not native_stage or report.get('phase') == live.coach.phase.value
    recipe = recipe_values(live)
    checkin_attempt = max(1, int(getattr(live, '_omni_checkin_attempts', 0) or 1))
    checkin_prompt = getattr(live, '_omni_checkin_override', None) or checkin_prompt_for(live, attempt=checkin_attempt)
    payload = {'bean': live.selected_bean, 'candidate_bean': candidate if live.choosing_bean else None,
            'choosing_bean': live.choosing_bean,
            'phase': 'choose_bean' if live.choosing_bean else live.coach.phase.value,
            'workflow': workflow,
            'recipe': recipe, **recipe,
            'target_pours': recipe.get('pours'),
            'visual_available': native_stage, 'fresh': fresh, 'observation': proof,
            'camera_input': bool(getattr(live, 'omni_video', False)),
            'confirmation_source': 'user' if user_confirmed else 'camera', 'epoch': live.epoch,
            'bean_change': (getattr(live, '_omni_latest_input', None) or {}).get('replacement'),
            'bean_selection_revision': getattr(live, 'bean_selection_revision', 0),
            'bean_change_allowed': bool(getattr(live, 'bean_change_allowed', lambda: False)()),
            'last_operation': latest_operation(live)}
    if checkin_prompt is not None:
        payload['checkin_prompt'] = checkin_prompt
    if not live.choosing_bean and getattr(live, 'coach', None) is not None:
        payload['completed_steps'] = dict(getattr(live.coach, 'observed_steps', {}) or {})
        payload['pour_count'] = int(getattr(live.coach, 'pour_count', 0) or 0)
    pending_question = _pending_user_question(live)
    if pending_question:
        payload['pending_user_question'] = pending_question
    return payload


def client_message(raw):
    if not isinstance(raw, str) or len(raw.encode()) > 350000:
        raise ValueError('Invalid Omni client frame')
    value = json.loads(raw)
    if not isinstance(value, dict) or value.get('type') not in ALLOWED_CLIENT:
        raise ValueError('Unsupported Omni client message')
    kind = value['type']
    if kind == 'coffee.playback.interrupt':
        if (set(value) != {'type', 'epoch', 'response_id', 'utterance_id'}
                or type(value.get('epoch')) is not int or value['epoch'] < 0
                or any(not isinstance(value.get(key), str) or not 0 < len(value[key]) <= 160
                       for key in ('response_id', 'utterance_id'))):
            raise ValueError('Invalid local playback interruption')
        return value
    if kind == 'session.update':
        session = value.get('session')
        if (set(value) != {'type', 'session'} or not isinstance(session, dict)
                or set(session) != {'video_enabled'}
                or type(session.get('video_enabled')) is not bool):
            raise ValueError('Invalid camera session update')
        return value
    if kind != 'input_video_frame.append' and len(raw.encode()) > 16000:
        raise ValueError('Invalid Omni client frame')
    if kind == 'input_audio_buffer.append':
        if set(value) - {'type', 'start_sample', 'audio', 'playback_reference'}:
            raise ValueError('Unexpected audio fields')
        if type(value.get('start_sample')) is not int or value['start_sample'] < 0:
            raise ValueError('Invalid source clock')
        chunks = []
        for key in ('audio', 'playback_reference'):
            if not isinstance(value.get(key), str):
                raise ValueError('Missing paired PCM')
            try:
                chunk = base64.b64decode(value[key], validate=True)
            except (ValueError, binascii.Error):
                raise ValueError('Invalid PCM encoding') from None
            if not 0 < len(chunk) <= 3200 or len(chunk) % 2:
                raise ValueError('PCM frame exceeds 100ms')
            chunks.append(chunk)
        if len(chunks[0]) != len(chunks[1]):
            raise ValueError('PCM/reference mismatch')
    elif kind == 'input_video_frame.append':
        if (set(value) != {'type', 'capture_us', 'jpeg'}
                or type(value.get('capture_us')) is not int or not 0 <= value['capture_us'] <= 86400_000000
                or not isinstance(value.get('jpeg'), str)):
            raise ValueError('Invalid video frame')
        try:
            image = base64.b64decode(value['jpeg'], validate=True)
            if not 100 < len(image) <= 256 * 1024:
                raise ValueError('Video frame too large')
            validate_jpeg(image)
        except (ValueError, OSError, binascii.Error):
            raise ValueError('Invalid JPEG frame') from None
    elif kind == 'playback.ack':
        if set(value) - {'type', 'epoch', 'utterance_id', 'played_samples'}:
            raise ValueError('Unexpected playback fields')
        if (type(value.get('epoch')) is not int or type(value.get('played_samples')) is not int
                or value['played_samples'] < 0 or not isinstance(value.get('utterance_id'), str)
                or not 0 < len(value['utterance_id']) <= 160):
            raise ValueError('Invalid playback acknowledgment')
    elif kind == 'response.cancel':
        if ('response_id' in value and (not isinstance(value['response_id'], str)
                                         or not 0 < len(value['response_id']) <= 160)):
            raise ValueError('Invalid cancellation target')
        if set(value) - {'type', 'response_id'}:
            raise ValueError('Unexpected cancellation fields')
    elif kind == 'chat.state.get':
        if set(value) != {'type'}:
            raise ValueError('Unexpected status fields')
    elif kind == 'clock.sync':
        if (set(value) != {'type', 'client_send_wall_ms'}
                or type(value.get('client_send_wall_ms')) not in (int, float)
                or not 0 < value['client_send_wall_ms'] < 10**15):
            raise ValueError('Invalid clock synchronization sample')
    elif kind == 'input_media.start':
        if (type(value.get('first_audio_end_sample')) is not int
                or not 0 < value['first_audio_end_sample'] <= 480000
                or type(value.get('fresh_media', False)) is not bool):
            raise ValueError('Invalid media start')
        if set(value) - {'type', 'first_audio_end_sample', 'fresh_media'}:
            raise ValueError('Unexpected media start fields')
    elif kind == 'input_audio_buffer.discontinuity':
        if (type(value.get('start_sample')) is not int or type(value.get('end_sample')) is not int
                or not 0 <= value['start_sample'] < value['end_sample']
                or not isinstance(value.get('reason', ''), str) or len(value.get('reason', '')) > 160):
            raise ValueError('Invalid media discontinuity')
        if set(value) - {'type', 'start_sample', 'end_sample', 'reason'}:
            raise ValueError('Unexpected discontinuity fields')
    return value


def bean_language(text):
    """Normalize catalog homophones and classifiers without changing an intent or log."""
    text = unicodedata.normalize('NFKC', text)
    text = (text.replace('邦比处理店', '邦比处理站').replace('帮比处理店', '邦比处理站')
            .replace('基拉卡处理店', '基拉卡处理站').replace('吉拉卡处理店', '基拉卡处理站')
            .replace('黄卡杜埃', '黄卡杜艾').replace('黄卡杜爱', '黄卡杜艾')
            .replace('埃塞阿比亚', '埃塞俄比亚').replace('爱塞俄比亚', '埃塞俄比亚').replace('艾塞俄比亚', '埃塞俄比亚')
            .replace('水洗爱塞', '水洗埃塞').replace('水洗艾塞', '水洗埃塞').replace('水喜埃塞', '水洗埃塞')
            .replace('日晒爱塞', '日晒埃塞').replace('日晒艾塞', '日晒埃塞').replace('日哂埃塞', '日晒埃塞')
            .replace('密处理', '蜜处理').replace('秘处理', '蜜处理').replace('米处理', '蜜处理').replace('秘鲁里', '蜜处理')
            .replace('必处理', '蜜处理').replace('地处理', '蜜处理').replace('地处与', '蜜处理').replace('地处于', '蜜处理')
            .replace('蜜处与', '蜜处理').replace('密处与', '蜜处理').replace('秘处与', '蜜处理')
            .replace('第一碗', '第一款').replace('第一罐', '第一款')
            .replace('第二碗', '第二款').replace('第二罐', '第二款')
            .replace('第三碗', '第三款').replace('第三罐', '第三款'))
    text = re.sub(
        r'(?<![和跟与或])(?<!还是)(?<!或者)(?:水洗|随喜|水系|谁洗|水喜)(?:的)?(?:塞赫里亚|塞内加尔|塞舌尔|哥伦比亚|厄比亚|厄比啊|伦比亚|伦比啊)',
        '水洗埃塞俄比亚', text)
    text = re.sub(
        r'(?<![和跟与或])(?<!还是)(?<!或者)(?:日晒|日赛|热晒|日哂)(?:的)?(?:塞赫里亚|塞内加尔|塞舌尔|哥伦比亚|厄比亚|厄比啊|伦比亚|伦比啊)',
        '日晒埃塞俄比亚', text)
    text = re.sub(
        r'(?:塞赫里亚|塞内加尔|塞舌尔|(?:(?<=[在选要喝来])|^)(?:哥伦比亚|厄比亚|厄比啊|伦比亚|伦比啊))',
        '埃塞俄比亚', text)
    text = re.sub(r'帮比(?=处理站|咖啡|这支|[，,。!！?？\s]|$)', '邦比', text)
    text = re.sub(r'吉拉卡(?=处理站|咖啡|这支|[，,。!！?？\s]|$)', '基拉卡', text)
    text = re.sub(
        r'(?<![和跟与或])(?<!还是)(?<!或者)水洗(?:处理)?(?:的|那[支只款个]|这[支只款个])?埃塞(?:俄比亚)?',
        '水洗埃塞俄比亚', text)
    text = re.sub(r'埃塞(?:俄比亚)?(?:的)?水洗(?:处理)?', '水洗埃塞俄比亚', text)
    text = re.sub(
        r'(?<![和跟与或])(?<!还是)(?<!或者)日晒(?:处理)?(?:的|那[支只款个]|这[支只款个])?埃塞(?:俄比亚)?',
        '日晒埃塞俄比亚', text)
    text = re.sub(r'埃塞(?:俄比亚)?(?:的)?日晒(?:处理)?', '日晒埃塞俄比亚', text)
    text = re.sub(
        r'(?<![和跟与或])(?<!还是)(?<!或者)蜜处理(?:的|那[支只款个]|这[支只款个])?巴西',
        '蜜处理巴西', text)
    text = re.sub(r'巴西(?:的)?蜜处理', '蜜处理巴西', text)
    text = re.sub(
        r'([这一])只(?=(?:咖啡)?豆(?:子)?|柑橘绿茶|杏子红茶|平衡坚果|水洗埃塞|日晒埃塞|邦比|基拉卡|达特拉|巴西|埃塞|[，,。!！?？\s]*(?:吗|么)?[，,。!！?？\s]*$)',
        r'\1支', text)
    text = re.sub(
        r'(柑橘绿茶|杏子红茶|平衡坚果|水洗埃塞俄比亚|日晒埃塞俄比亚|'
        r'邦比处理站|基拉卡处理站|达特拉庄园|黄卡杜艾|蜜处理巴西|'
        r'74158|七四一五八|埃塞俄比亚|埃塞|巴西)(?:之汁|这汁|这枝|这知)',
        r'\1这支', text)
    text = text.replace('那只', '那支')
    text = re.sub(
        r'我想是(?=(?:第[一二三123]|[一二三123]号|这[支只款]|那[支只款]|柑橘绿茶|杏子红茶|平衡坚果|水洗|日晒|蜜处理|巴西|埃塞))',
        '我想试', text)
    if re.fullmatch(r'确确(?:认|定)[。！!]*', text):
        text = text[1:]
    return text


# Legacy ASR still says 麦麦/买买/妹妹. Prompts and tool text never use those names.
_ASSISTANT_VOCATIVE = r'咖啡大师小熊|麦麦|买买|妹妹|小熊|咖啡师'


def addressed_main_clause(text):
    """Remove at most four greeting, address, or filler tokens before the main clause."""
    prefix = (
        r'(?:(?:你好|您好|嗨|哈喽)[，,、:\s]*|'
        r'(?:' + _ASSISTANT_VOCATIVE + r')[，,、:\s]*|'
        r'(?:对的|对|是的|好的|好|那|行|可以)[，,、:\s]+|'
        r'(?:哎呀|哎|唉|诶|欸|啊|哦|噢|喔|唔|嗯|呃|哈)[，,、:\s]*|'
        r'(?:好|那)(?=我)|'
        r'(?:麻烦你|能麻烦你|麻烦|请|今天|现在|这次|这回)[，,、:\s]*){0,4}'
    )
    return re.sub('^' + prefix, '', bean_language(text).strip(), count=1)



def replacement_target(text):
    """Require a complete catalog noun phrase, excluding equipment or settings."""
    targets = []
    for bean, aliases in iter_bean_aliases():
        names = {*aliases, bean['name']}
        names_pattern = '|'.join(re.escape(name) for name in sorted(names, key=len, reverse=True))
        pattern = (r'(?:(?:这个|这支|这只|这款|一支|一款)(?:的)?)?(?:' + names_pattern
                   + r')(?:产的)?(?:的)?(?:这支|这只|那支|那只|这款|那款|这个)?'
                   r'(?:咖啡豆|豆子|豆|咖啡)?')
        if re.fullmatch(pattern, text):
            targets.append(bean['id'])
    return targets[0] if len(targets) == 1 else None


_MIND_CHANGE = re.compile(
    r'(?:^|[，,。；;！!\s])(?:我|那|就|嗯|啊|哦)?'
    r'(?:算了吧|算啦|算了|要不然|要不|还是|不要了|不喝了|不了)'
    r'(?=$|[，,。；;！!\s]|[喝选要来冲换改我那])')
_ORDER_VERB = re.compile(r'想喝|要喝|(?<!好)喝|(?:^|[我你就那就，,\s])(?:要|选|来|冲)(?![好坏不])')
_MIND_GUARD = re.compile(
    r'不换|别换|不要换|不用换|不能换|不想换|不能|好不好|如果|假如|明天|昨天|'
    r'他说|她说|举例|朗读|[“”"「」《》]|怎么样|区别|推荐|或者|要不要|[?？]|吗|(?<![这那怎多])么')


def _change_of_mind_target(value):
    """One catalog bean ordered after a change-of-mind pivot, without 换/改."""
    if not isinstance(value, str) or not value.strip():
        return None
    value = bean_language(value).strip()
    if not value or _MIND_GUARD.search(value):
        return None
    negative, positive = [], []
    for part in (item.strip() for item in re.split(r'[，,。；;！!]', value) if item.strip()):
        found = bean_ids_in(part)
        if re.search(r'不|没|未|别', part):
            negative.extend(found)
            continue
        if _ORDER_VERB.search(part) and len(found) == 1:
            positive.append(found[0])
    if len(set(positive)) != 1:
        return None
    target = positive[0]
    others = [item for item in bean_ids_in(value) if item != target and item not in set(negative)]
    if others:
        return None
    abandoned = bool(negative) and target not in set(negative) and re.search(
        r'不喝|不要|不选|别喝|不冲|别用|不用|算了|不了', value)
    if abandoned or (_MIND_CHANGE.search(value) and target not in set(negative)):
        return target
    return None


def replacement_command(text):
    """A present change request must name exactly one catalog bean."""
    value = addressed_main_clause(text)
    explicit = _explicit_replacement_command(value)
    if explicit:
        return explicit
    return _change_of_mind_target(value)


def _explicit_replacement_command(value):
    """Keep the original 换/改 order, including its negative and question guards."""
    value = re.sub(r'^(?:算了吧|算啦|算了)[，,、\s]*', '', value, count=1)
    if re.search(r'不换|别换|不用|不要|不能|还是|好不好喝|吗|么|如果|假如|明天|昨天|他说|她说|举例|朗读|[“”"「」《》]|怎么样|区别|推荐', value):
        return None
    match = re.fullmatch(
        r'(?:要不(?:然)?|那)?(?:我们|咱们|我)?(?:想要|想|要|就)?(?:换回|换成|改成|改喝|换喝|换|改)'
        r'([^，,。！？!?]+?)(?:吧|啊|呀)?[。！!]*', value)
    if not match:
        return None
    return replacement_target(match[1])


def selection_command(text):
    """Resolve a complete order after normalizing its conversational skeleton."""
    original = bean_language(text).strip()
    if re.search(r'如果|假如|明天|以后|昨天|上次|之前|以前|前天|曾经', original):
        return original
    if re.search(r'[“”"「」《》]|他说|她说|你说|朗读|复述|举例|不|没(?!问题)|未|别|算了', original):
        return original
    text = addressed_main_clause(original)
    text = re.sub(r'[，,、\s]+(?:' + _ASSISTANT_VOCATIVE + r')[。！!]*$', '', text)
    plain = text.rstrip('。！？!?')
    polite = re.search(r'[，,\s]*(?:可以吗|行吗|好吗)$', plain)
    if polite:
        text = plain[:polite.start()]
    elif re.search(r'[？?]', text):
        return original
    else:
        text = plain
    when = r'(?:(?:今天|这次|这回|现在)[，,\s]*)?'
    subject_verb = (
        r'(?:(?:我们|咱们|我)' + when + r'(?:就)?(?:想|还是)?' + when
        + r'(?:选择|选用|想喝|想选|想要|想试试|想尝尝|想试一下|想尝一下|喝|选|要|来|试试|试一下|尝尝|尝一下)'
        + r'|(?:那)?(?:就)?(?:选择|选用|想喝|想选|想要|想试试|想尝尝|想试一下|想尝一下|选|来|试试|试一下|尝尝|尝一下))'
    )
    order_re = (
        when + subject_verb + r'(?:这个|这支|这款|一杯|一支|一款|一包)?'
        r'([^，,。！？?！<>“”"「」]+?)(?:吧|啊|呀|就好|好了|了)?'
    )
    match = re.fullmatch(order_re, text)
    if not match:
        parts = [part.strip() for part in re.split(r'[，,、]', text) if part.strip()]
        ids = bean_ids_in(text)
        if (len(parts) == 2 and len(ids) == 1
                and len(_choice_clauses(text, ids[0])) == len(parts)
                and any(re.fullmatch(order_re, part) for part in parts)):
            body = next(bean['name'] for bean in BEANS if bean['id'] == ids[0])
            return '我选' + body
        if (len(ids) == 1 and not polite
                and not _CHOICE_QUESTION.search(text)
                and not _CHOICE_HYPOTHESIS.search(text)
                and bean_dialogue.interpret(text)[0] == ids[0]):
            body = next(bean['name'] for bean in BEANS if bean['id'] == ids[0])
            return '我选' + body
        return original
    body = re.sub(r'(?:这支|这款|这个)?(?:的)?(?:咖啡豆|豆子|咖啡)$', '', match.group(1)).strip()
    body = re.sub(r'(?:这支|这款)$', '', body)
    body = re.sub(r'的$', '', body)
    matches = bean_ids_in(body)
    if len(matches) == 1:
        body = next(bean['name'] for bean in BEANS if bean['id'] == matches[0])
    command = '我选' + body
    return command if len(bean_ids_in(command)) == 1 else original


_SHORT_CONFIRM = re.compile(
    r'(?:(?:嗯|啊|哦|噢|诶|欸)[，,、\s]*)*'
    r'(?:(?:那|行|好(?:的)?|可以)[，,、\s]+)?'
    r'(?:对(?:的)?|是(?:的)?|好(?:的|嘞|啦)?|可以|行(?:的)?|没问题|'
    r'确认(?:可以)?|确定|'
    r'(?:那就?)?就(?:这支|这款|这个|它了|它)|'
    r'就这样|按你说的来|'
    r'(?:那就?)?(?:刚才说的|你说的)(?:这支|这款|这个)(?:吧)?)'
    r'(?:啊|呀|啦|嘞|哦|噢|吧|呢)?'
    r'[。！!]*')
_SELECTION_STATUS = re.compile(r'(?:那)?我(?:已经)?选(?:好|定|上)(?:了)?吗[？?。]*')
_PROPOSAL_REJECT = re.compile(
    r'不(?:想|要|用)?(?:喝|选)|不要|别选|别喝|别冲|取消|不行|不可以|不用了|算了|先别')


def _bean_offer_question(text):
    """Recognize a directed recommendation or a request to confirm one bean."""
    if re.search(r'(?:确认|确定)(?:就)?选(?:这款|这支|这个)(?:豆子|咖啡豆)?(?:吗|么)[。！!？?]*$', text):
        return True
    clauses = [part.strip() for part in re.split(r'[，,。；;！!\n]', text) if part.strip()]
    tail = clauses[-1] if clauses else text.strip()
    if (re.search(
            r'^(?:那|那么|好呀|好的|你|咱们|我们|今天|这杯|确认|确定|就|想)*'
            r'(?:就)?(?:选|选定|要|冲|试试|试一下|来一杯|来杯)'
            r'(?!哪|什么)[^，,。；;！!？?\n]{1,24}(?:吗|么)[。！!？?]*$', tail)
            and not re.search(r'哪(?:一款|一支|款|支|个|种)|什么|区别|还是|或者|平时|经常|以前|喝过|喜不喜欢|喜欢', tail)):
        return True
    polite = re.search(r'(?:可以吗|好吗|行吗|好不好)[。！!？?]*$', text)
    pointed = re.search(r'(?:对吧|对吗|怎么样)[。！!？?]*$', text)
    if not polite and not pointed:
        return (not re.search(r'[？?]|吗|要不要|想不想', text)
                and any(len(bean_ids_in(clause)) == 1 and re.search(
                    r'^(?:那|那么|好呀|好的)?(?:我(?:给你)?推荐|推荐你|(?:你可以|咱们|我们)?试(?:一)?试|可以试喝)', clause.strip())
                    for clause in re.split(r'[，,。！!]', text)))
    if pointed and not re.search(r'就选|要选|选定|选择|想要|试一?试|试喝|想试|推荐|冲|来一杯|来杯|喝(?!过)', text):
        return False
    return True


def _bean_heard_min_samples(text):
    """Minimum 24 kHz samples played before a single named bean has been spoken."""
    if not isinstance(text, str) or not text.strip():
        return None
    cleaned = bean_language(text)
    ids = bean_ids_in(cleaned)
    if len(ids) != 1:
        return None
    target = ids[0]
    folded = cleaned.casefold()
    earliest_end = None
    for bean, aliases in iter_bean_aliases():
        if bean['id'] != target:
            continue
        for alias in aliases:
            if not alias:
                continue
            pos = folded.find(alias.casefold())
            if pos >= 0:
                end = pos + len(alias)
                if earliest_end is None or end < earliest_end:
                    earliest_end = end
    if earliest_end is None:
        return None
    return max(18000, int(earliest_end * 3400))


def note_bean_output(live, event, connection=None):
    """Authorize yes after a single named proposal finishes or is heard before barge-in."""
    if not live.choosing_bean:
        _note_restart_offer(live, event)
        return
    kind = event.get('type')
    responses = getattr(live, '_omni_bean_responses', {})
    if kind == 'response.utterance':
        current_key = getattr(live, '_omni_latest_input_key', None)
        response = event.get('response_id')
        is_workflow = isinstance(response, str) and response.startswith('workflow-') and source_key(event) is None
        if current_key is not None and not is_workflow and source_key(event) != current_key:
            return
        text, unit = event.get('text'), event.get('utterance_id')
        if not all(isinstance(value, str) and value for value in (text, unit, response)):
            return
        if len(responses) >= 16 and response not in responses:
            responses.pop(next(iter(responses)))
        row = responses.setdefault(response, {'epoch': live.epoch, 'connection': connection,
            'sequence': getattr(live, '_omni_user_sequence', 0), 'source': source_key(event),
            'units': {}, 'min_samples': {}, 'heard_units': set(),
            'candidates': set(), 'question': False, 'invalid': False})
        if (row['epoch'] != live.epoch or row['connection'] is not connection or row['source'] != source_key(event)
                or row['sequence'] != getattr(live, '_omni_user_sequence', 0)):
            return
        if unit in row['units'] or len(row['units']) >= 32:
            return
        live._omni_bean_offer = None
        row['units'][unit] = False
        min_samples = _bean_heard_min_samples(text)
        if min_samples is not None:
            row['min_samples'][unit] = min_samples
        text = bean_language(text)
        row['candidates'].update(bean_ids_in(text))
        row['invalid'] |= bool(re.search(r'不是|不(?:要|想|能|用|再)?(?:选|喝)|不能|别选|取消|如果|假如', text))
        row['question'] |= len(row['candidates']) == 1 and _bean_offer_question(text)
        live._omni_bean_responses = responses
    elif kind == 'playback.ack':
        unit = event.get('utterance_id')
        played = event.get('played_samples')
        if not isinstance(unit, str) or type(played) is not int or played < 0:
            return
        for row in responses.values():
            if row['connection'] is not connection or row['epoch'] != live.epoch or unit not in row['units']:
                continue
            threshold = row.get('min_samples', {}).get(unit)
            if threshold is not None and played >= threshold:
                row.setdefault('heard_units', set()).add(unit)
    elif kind == 'playback.completed':
        response = event.get('response_id')
        if response is not None and response not in responses:
            return
        rows = [(response, responses[response])] if response in responses else list(responses.items())
        for response, row in rows:
            unit = event.get('utterance_id')
            if row['connection'] is not connection or unit not in row['units']:
                continue
            row['units'][unit] = True
            if unit in row.get('min_samples', {}):
                row.setdefault('heard_units', set()).add(unit)
            if (row['epoch'] == live.epoch and row['sequence'] == getattr(live, '_omni_user_sequence', 0)
                    and not row['invalid'] and row['question'] and len(row['candidates']) == 1
                    and all(row['units'].values())):
                bean = next(iter(row['candidates']))
                live._omni_bean_offer = {'bean_id': bean, 'epoch': row['epoch'], 'connection': connection,
                    'sequence': row['sequence'], 'response_id': response}
                live._omni_played_candidate = bean
                live.bean_proposal = bean
    elif kind == 'playback.clear':
        retired = event.get('response_ids')
        if not isinstance(retired, list):
            retired = [event['response_id']] if event.get('response_id') else None
        preserved_offer = None
        if event.get('reason') in ('direct_media_interrupt', 'assistant_listening'):
            for resp_id, row in responses.items():
                if retired is not None and resp_id not in retired:
                    continue
                min_map = row.get('min_samples') or {}
                heard_units = row.get('heard_units') or set()
                if (row['connection'] is connection and row['epoch'] == live.epoch
                        and row['sequence'] == getattr(live, '_omni_user_sequence', 0)
                        and not row['invalid'] and row['question'] and len(row['candidates']) == 1
                        and bool(min_map) and set(min_map).issubset(heard_units)):
                    bean = next(iter(row['candidates']))
                    preserved_offer = {'bean_id': bean, 'epoch': row['epoch'], 'connection': connection,
                        'sequence': row['sequence'], 'response_id': resp_id}
                    live._omni_played_candidate = bean
                    live.bean_proposal = bean
                    break
        live._omni_bean_responses = {key: row for key, row in responses.items()
                                   if retired is not None and key not in retired}
        if preserved_offer is not None:
            live._omni_bean_offer = preserved_offer
        else:
            offer = getattr(live, '_omni_bean_offer', None)
            if offer and (retired is None or offer['response_id'] in retired):
                live._omni_bean_offer = None


def premature_selection(text):
    if not isinstance(text, str):
        return False
    text = bean_language(text)
    aliases = '|'.join(re.escape(alias) for _bean, names in iter_bean_aliases() for alias in names)
    named_confirmation = (
        r'(?:' + aliases + r'|这支豆|这款豆|这个豆款|豆款)'
        r'[，,、\s]*(?:这就|我|已经|已)?(?:给你|为你|帮你)?(?:安排上(?:了)?|确认(?:了|啦|好(?:了)?))(?=[，,。！!\s]|$)'
    )
    for clause in re.split(r'[。！!\n]', text):
        if re.search(r'[？?]|吗|么|对吧|对吗|还没|尚未|未曾|没有|不是|不能|不要|不确定|未选|没选|未提交|没提交|没(?:给你|为你|帮你)?(?:安排|确认)', clause):
            continue
        if re.search(
                r'(?:已(?:经)?|确认|就)(?:给你|为你|帮你)?(?:选上|选好|选定|选择了|选了|提交)|'
                r'(?:给你|为你|帮你)(?:选上|选好|选定)(?:了)?|'
                r'(?:就选|已经选|已选)(?:柑橘绿茶|杏子红茶|平衡坚果|水洗埃塞|日晒埃塞|巴西|埃塞|这支|这款)', clause
        ) or re.search(named_confirmation, clause):
            return True
    conditional = re.search(r'选好后|选定后|选择后|选完后|确认后|如果|等你|一般|通常|例如|建议|不要|不能|还不能|先别|[？?]', text)
    named = bool(bean_ids_in(text))
    setup = (not conditional and '分享壶' in text and '滤杯' in text
             and (re.search(r'(?:现在|接下来|请|先)(?:你)?(?:先)?(?:把)?.{0,30}(?:摆好|放好|架好|放稳)', text)
                  or re.search(r'(?:放好|放稳|摆好).{0,6}分享壶.{0,10}(?:架上|架好|放上|放好).{0,6}滤杯', text))
             and (re.search(r'(?:准备|开始|开冲|冲煮)', text) or named))
    return bool(setup)


_PHASE_DEMONSTRATION = {
    'acquire': 'place_dripper', 'dripper': 'place_dripper', 'paper': 'place_paper',
    'rinse': 'rinse', 'discard_rinse': 'discard_rinse', 'grounds': 'add_grounds',
    'first_pour': 'pour', 'pouring': 'pour', 'next_pour': 'pour', 'wait': 'bloom',
    'intermediate_wait': 'wait_level', 'drawdown': 'drawdown', 'done': 'serve',
}
_DEMO_REQUEST = re.compile(
    r'(?:再|重新)(?:演示|示范|展示)|'
    r'(?:演示|示范|展示)(?:一下|一遍|一次)|'
    r'(?:演示|示范|展示)(?:怎么|如何)|'
    r'(?:帮我|给我|请你|请|你来|你|咖啡大师小熊|小熊|妹妹|麦麦|买买)(?:再|重新)?(?:演示|示范|展示)|'
    r'(?:再看|再来|再放)一遍')
_POLITE_DEMO_REQUEST = re.compile(
    r'(?:你)?(?:可以|能|能不能|可不可以|能否|会)(?:给我|帮我|为我)?'
    r'(?:再|重新)?(?:演示|示范|展示)(?:一下|一遍|一次)?(?:吗)?')
_DEMO_STAGE_MENTIONS = (
    ('discard_rinse', re.compile(r'倒掉|润纸水|滤纸水')),
    ('rinse', re.compile(r'润湿|冲湿|淋湿|打湿|充湿|润纸')),
    ('bloom', re.compile(r'闷蒸')),
    ('add_grounds', re.compile(r'咖啡粉|倒粉|加粉|粉床')),
    ('pour', re.compile(r'注水|倒水|冲水|加水')),
    ('place_paper', re.compile(r'放滤纸|放入滤纸|滤纸|放纸')),
    ('place_dripper', re.compile(r'滤杯|分享壶')),
    ('wait_level', re.compile(r'水位|水面')),
    ('drawdown', re.compile(r'滴滤|最后一滴|沥干')),
    ('serve', re.compile(r'出杯|品尝|倒进杯|倒入杯|享用')),
)


def demonstrate_stage_for_phase(phase):
    """Visual stage for the authoritative Coach phase. Unknown phases start at the dripper."""
    if hasattr(phase, 'value'):
        phase = phase.value
    return _PHASE_DEMONSTRATION.get(phase, 'place_dripper')


def _coach_phase_name(live):
    """Phase name from coach.state() when present, otherwise the live snapshot."""
    coach = getattr(live, 'coach', None)
    if coach is None:
        return None
    state = getattr(coach, 'state', None)
    if callable(state):
        value = state()
        if isinstance(value, dict) and isinstance(value.get('phase'), str):
            return value['phase']
    snapshot = getattr(coach, 'snapshot', None)
    if callable(snapshot):
        value = snapshot()
        if isinstance(value, dict) and isinstance(value.get('phase'), str):
            return value['phase']
    phase = getattr(coach, 'phase', None)
    return phase if isinstance(phase, str) else getattr(phase, 'value', None)


def demonstrate_command(text, phase=None):
    """Resolve an explicit show/replay request to a stage id. Status reports return None."""
    if not isinstance(text, str) or not text.strip():
        return None
    value = addressed_main_clause(text)
    value = re.sub(r'[，,、\s]*(?:' + _ASSISTANT_VOCATIVE + r')[。！!？?]*$', '', value).strip()
    value = value.strip('。！!？? \t')
    polite = _POLITE_DEMO_REQUEST.fullmatch(value)
    if not value or not (polite or _DEMO_REQUEST.search(value)):
        return None
    if re.search(r'(?:不要|别|先别|不用|不想)(?:再)?(?:给我|帮我)?(?:演示|示范|展示)', value):
        return None
    if (re.search(r'[?？]|吗|要不要|是不是|会不会', value)
            and not polite
            and not re.search(r'(?:演示|示范|展示)(?:一下|一遍|一次)?(?:怎么|如何)', value)):
        return None
    for stage_id, pattern in _DEMO_STAGE_MENTIONS:
        if pattern.search(value):
            return stage_id
    if phase is None or phase == '':
        return 'current'
    return demonstrate_stage_for_phase(phase)


async def trigger_stage_demo(live, stage_id, *, source='voice', phase=None):
    """Broadcast a 3D bear demonstration without touching Coach.phase or workflow progress."""
    if not isinstance(stage_id, str):
        return None
    resolved = stage_id.strip()
    phase = phase or _coach_phase_name(live)
    if getattr(live, 'omni_stage', False):
        if getattr(live, 'choosing_bean', False):
            return None
        resolved = _PHASE_DEMONSTRATION.get(phase)
    elif resolved == 'current':
        resolved = demonstrate_stage_for_phase(phase)
    if resolved not in DEMONSTRATE_STAGE_IDS:
        return None
    send = getattr(live, 'send', None)
    if callable(send):
        message = {'type': 'stage_demo', 'stage_id': resolved, 'source': source}
        coach = getattr(live, 'coach', None)
        if resolved in ('pour', 'wait_level') and coach is not None:
            number = coach.pour_count + int(phase in ('next_pour', 'intermediate_wait'))
            message['round'] = min(coach.recipe.pours, max(1, number))
            if resolved == 'pour':
                message['startFrom'] = 'mid_flow' if phase == 'pouring' else 'begin'
        if getattr(live, 'omni_stage', False):
            message['phase'] = phase
        await send(message)
        log = getattr(live, 'log_voice_session', None)
        if callable(log):
            log('stage_demo', stage=resolved, reason=source, phase=phase, round=message.get('round'))
    return resolved


async def committed(live, event, *, connection=None, heard_scope=None):
    record = event.get('record')
    current = record.get('current') if isinstance(record, dict) else None
    text = current.get('text') if isinstance(current, dict) else None
    identity = event.get('item_id')
    if (not isinstance(text, str) or not 0 < len(text) <= 300
            or current.get('rejected') is not False or not isinstance(identity, str)):
        return
    seen = getattr(live, '_omni_committed', set())
    if identity in seen:
        return
    if len(seen) >= 1024:
        return
    seen.add(identity)
    live._omni_committed = seen
    fingerprint = unicodedata.normalize('NFKC', text)
    fingerprint = re.sub(r'[\s，,。.!！?？；;、]+', '', fingerprint)
    # Streaming ASR can revise the same short action from “倒掉润纸水” to
    # “倒了润纸水”, or re-commit the same utterance ~0.7–2.0s later with a
    # revised leading filler (“好，我也…” -> “哦，我也…”).
    fingerprint = re.sub(r'(?:润湿|滤纸|洗纸)水', '润纸水', fingerprint)
    fingerprint = re.sub(r'倒(?:掉|了)(?=润纸水)', '倒', fingerprint)
    dedup_body = re.sub(r'^(?:嗯|好|好的|好了|哦|噢|啊|诶|哎)+', '', fingerprint)
    dedup_key = dedup_body if len(dedup_body) >= 4 else fingerprint
    now = time.monotonic()
    prior = getattr(live, '_omni_last_commit', None)
    fast_variant = (prior and prior.get('fingerprint') == fingerprint and prior.get('text') != text
                    and 0 <= now - prior.get('at', 0) <= .5)
    live_recommit = (prior and connection is not None and len(dedup_key) >= 4
                     and prior.get('dedup_key') == dedup_key and 0 <= now - prior.get('at', 0) <= 2.2)
    live._omni_last_commit = {'fingerprint': fingerprint, 'dedup_key': dedup_key, 'text': text, 'at': now,
                              'epoch': live.epoch, 'connection': connection}
    if (prior and prior.get('epoch') == live.epoch and prior.get('connection') is connection
            and (fast_variant or live_recommit)):
        dup_items = getattr(live, '_omni_duplicate_items', set())
        if len(dup_items) >= 256:
            dup_items.clear()
        dup_items.add(identity)
        live._omni_duplicate_items = dup_items
        dup_key = source_key(event)
        latest_key = (getattr(live, '_omni_latest_input', None) or {}).get('key')
        if dup_key is not None and latest_key is not None:
            dup_keys = getattr(live, '_omni_duplicate_keys', {})
            if len(dup_keys) >= 128:
                dup_keys.clear()
            dup_keys[dup_key] = latest_key
            live._omni_duplicate_keys = dup_keys
        log = getattr(live, 'log_voice_session', None)
        if callable(log):
            log('omni_user_duplicate', transcript=text, accepted=False, reason='duplicate_asr_commit')
        return
    rtc_relay.audit_voice_utterance(live, 'user', text)
    command = re.sub(r'^(?:' + _ASSISTANT_VOCATIVE + r')[，,、：:\s]+', '', text.strip(), count=1)
    command = selection_command(command)
    sequence = getattr(live, '_omni_user_sequence', 0) + 1
    live._omni_user_sequence = sequence
    live._omni_latest_input_key = source_key(event)
    turn = 'omni:' + identity
    version = None
    begin = getattr(live, 'begin_bean_turn', None)
    if live.choosing_bean and callable(begin):
        version = await begin(turn, live.epoch)
    if live._omni_latest_input_key != source_key(event):
        return
    heard_phase = getattr(getattr(getattr(live, 'coach', None), 'phase', None), 'value', None)
    live._omni_latest_input = {'text': text, 'key': source_key(event), 'epoch': live.epoch,
                               'turn': turn, 'version': version, 'connection': connection,
                               'heard_phase': heard_phase}
    if getattr(live, 'omni_stage', False) and not live.choosing_bean:
        live._omni_latest_input['step_scope'] = heard_scope or omni_preparation.scope(live, connection)
    demo_stage = demonstrate_command(text, heard_phase)
    if demo_stage:
        current_input = live._omni_latest_input
        demo_instruction = brew_instruction(live)
        resolved = await trigger_stage_demo(live, demo_stage, source='voice_fast_path', phase=heard_phase)
        if resolved:
            current_input['demo_stage'] = resolved
            current_input['demo_instruction'] = demo_instruction
            current_input['demo_phase'] = heard_phase
    accepted = False
    if live.choosing_bean:
        offer = getattr(live, '_omni_bean_offer', None)
        short = bool(_SHORT_CONFIRM.fullmatch(command))
        if (offer and offer['epoch'] == live.epoch and offer.get('connection') is connection
                and offer['sequence'] == sequence - 1):
            live._omni_latest_input['heard_offer'] = offer
        confirmed = short and live._omni_latest_input.get('heard_offer')
        identifier, proposal, _ = bean_dialogue.interpret(command, None)
        if proposal is None:
            proposal = recommendation_candidate(command)
        if confirmed:
            identifier = offer['bean_id']
        live._omni_bean_offer = None
        if not short and not _SELECTION_STATUS.fullmatch(command):
            if proposal:
                live.bean_proposal = proposal
                live._omni_played_candidate = None
            elif _PROPOSAL_REJECT.search(command) or _names_different_bean(command, getattr(live, 'bean_proposal', None)):
                live.bean_proposal = None
        if identifier:
            accepted = await live.choose_bean(identifier, epoch=live.epoch, turn=turn, version=version)
            if accepted and live._omni_latest_input['turn'] == turn:
                live._omni_latest_input['committed_bean_id'] = identifier
                selected = getattr(live, 'selected_bean', None) or next(
                    (b for b in BEANS if b['id'] == identifier), None)
                instruction = brew_instruction(live)
                remember_operation(live, live._omni_latest_input, operation_receipt(
                    live, accepted=True, reason='committed', operation='select_bean',
                    bean=selected, terminal=True, next_instruction=instruction,
                    reply_instruction=_select_bean_reply_instruction(live, instruction)))
        elif proposal:
            live.bean_proposal = proposal
    else:
        restart = _restart_request(live, text)
        if restart and callable(getattr(live, 'restart_cup', None)):
            _accepted_restart, target_bean = restart
            accepted = await live.restart_cup(target_bean, epoch=live.epoch, turn=turn, source='voice')
            if target_bean is None:
                reply = '已重开新杯并回到选豆。简短告诉用户已重新开始，问今天想喝哪支咖啡。'
            else:
                reply = '已重开新杯并选好新豆。简短确认新豆名一次，然后只给出这一步：' + brew_instruction(live)
            if not accepted:
                reply = '这杯没有重开。不要说已经重新开始。'
            live._omni_restart_offer = None
            remember_operation(live, live._omni_latest_input, operation_receipt(
                live, accepted=bool(accepted), reason='restarted' if accepted else 'state_changed',
                operation='restart_cup', bean=getattr(live, 'selected_bean', None), terminal=True,
                reply_instruction=reply))
            live.log_voice_session('omni_user_commit', transcript=text, accepted=bool(accepted))
            return
        replacement = replacement_command(text)
        if replacement:
            previous_revision = getattr(live, 'bean_selection_revision', 0)
            accepted = await live.replace_bean(replacement, epoch=live.epoch, turn=turn)
            omni_preparation.preserve_after_change(live, connection, previous_revision, accepted)
            reason = 'replaced' if accepted else 'grounds_already_added'
            live._omni_latest_input['replacement'] = {
                'accepted': accepted, 'bean_id': replacement, 'reason': reason}
            if accepted:
                live._omni_latest_input['committed_bean_id'] = replacement
            reply = change_acknowledgement(live.selected_bean) if accepted else GROUNDS_REJECTION
            remember_operation(live, live._omni_latest_input, operation_receipt(
                live, accepted=bool(accepted), reason=reason, operation='replace_bean',
                bean=live.selected_bean, terminal=True, reply_instruction=reply))
            live.log_voice_session('omni_user_commit', transcript=text, accepted=accepted)
            return
        correction = preparation_correction(text, heard_phase)
        if correction and callable(getattr(live, 'rollback_brew_step', None)):
            target, evidence = correction
            result = await rollback_from_tool(live, {**event, 'arguments': {
                'target_phase': target, 'transcript': text, 'evidence': evidence}}, connection=connection)
            live.log_voice_session('omni_user_commit', transcript=text, accepted=result['accepted'])
            return
        if getattr(live, 'omni_stage', False):
            # The model owns spoken step intent. Only its tool call (or gate_rescue) commits the action.
            live.log_voice_session('omni_user_commit', transcript=text, accepted=False, reason='awaiting_model_response')
            return
        parsed = omni_preparation.report(live, command, connection)
        if parsed and not live.resume_needs_confirmation:
            action, number = parsed
            accepted = accept_step_report(live, action, turn_id='omni:' + identity, round_number=number)
            if accepted:
                live._omni_latest_input['confirmed_action'] = action
                instruction = brew_instruction(live)
                remember_operation(live, live._omni_latest_input, operation_receipt(
                    live, accepted=True, reason='confirmed', operation='confirm_step',
                    bean=getattr(live, 'selected_bean', None), terminal=True,
                    next_instruction=instruction, confirmed_action=action,
                    confirmation_source='user',
                    reply_instruction=('这是用户口头确认，不是视觉确认。禁止说“看到”、“看见”或“画面确认”，'
                                       '不要复述已完成的动作，只说当前下一步：' + instruction)))
                await live.publish()
    input_detail = {}
    if not accepted and live.choosing_bean and live._omni_latest_input.get('heard_offer'):
        input_detail = {'reason': 'awaiting_selection_tool',
                        'heard_bean_id': live._omni_latest_input['heard_offer']['bean_id']}
    live.log_voice_session('omni_user_commit', transcript=text, accepted=accepted, **input_detail)


def verbatim_text(value):
    return unicodedata.normalize('NFKC', value).strip().rstrip('。！？!?') if isinstance(value, str) else None


_QUOTE_SPAN = re.compile(r'“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|《[^》]*》')
_REPORT_SPAN = re.compile(
    r'(?:他|她|别人|朋友|有人)(?:刚才|之前|昨天|前天)?(?:说|提到|讲)|'
    r'据说|谁说|说过|(?<!按)你说(?!的(?:来|这))|朗读|复述|写下|举例|示例|例子|这句话|这几个字|引用|转述')
_CHOICE_QUESTION = re.compile(
    r'[?？]|吗|(?<![这那怎多])么|什么|啥|哪支|哪款|哪个|怎么样|好不好喝|酸不酸|苦不苦|'
    r'区别|对比|比较|还是|或者|推荐|介绍|特点|风味|口感|产地|为什么|会不会|有没有|是否|怎么')
_CHOICE_HYPOTHESIS = re.compile(r'如果|假如|明天|以后|昨天|上次|之前|以前|前天|曾经|考虑一下|考虑')
_POLITE_SHELL = re.compile(r'^(?:能麻烦你|能麻烦|能不能|能否|可不可以|麻烦你|麻烦|请你|请)')


def _quoted_evidence(text, evidence):
    """True when every copy of the evidence sits inside a quotation."""
    spans = [(item.start(), item.end()) for item in _QUOTE_SPAN.finditer(text)]
    if not spans:
        return False
    places = [item.start() for item in re.finditer(re.escape(evidence), text)]
    if not places:
        return any(start == 0 and end >= len(text) for start, end in spans)
    return all(any(start <= offset and offset + len(evidence) <= end for start, end in spans)
               for offset in places)


def _strip_polite(value):
    """Drop a polite request shell without turning a real question into an order."""
    value = value.strip()
    value = re.sub(r'[。！!]+$', '', value)
    updated = _POLITE_SHELL.sub('', value).strip()
    shelled = updated != value
    value = updated
    value = re.sub(r'(?:[，,、\s]*(?:可以吗|行吗|好吗|好不好(?!喝)))[？?。！!]*$', '', value).strip()
    value = re.sub(r'(?:吧|呀|呢|啦|哦|噢|啊|嘛)[。！!]*$', '', value).strip()
    if shelled:
        value = re.sub(r'(?:吗|么)[？?。！!]*$', '', value).strip()
    return value.strip('，,、 ')


def _choice_clauses(text, identifier):
    """Positive clauses that name exactly one catalog bean and order it now."""
    if _REPORT_SPAN.search(text) or _quoted_evidence(text, text):
        return []
    found = []
    for part in re.split(r'[，,。；;！!\n]', bean_language(text)):
        cleaned = _strip_polite(addressed_main_clause(part))
        if not cleaned:
            continue
        if _CHOICE_QUESTION.search(cleaned) or _CHOICE_HYPOTHESIS.search(cleaned):
            continue
        if re.search(r'不|没(?!问题)|未|别', cleaned):
            continue
        if bean_ids_in(cleaned) == [identifier]:
            found.append(cleaned)
    return found


def _affirmative_confirmation(text, identifier):
    cleaned = bean_language(text).strip()
    if not _SHORT_CONFIRM.fullmatch(cleaned):
        return False
    if _REPORT_SPAN.search(cleaned) or _quoted_evidence(cleaned, cleaned):
        return False
    if _CHOICE_QUESTION.search(cleaned) or _CHOICE_HYPOTHESIS.search(cleaned):
        return False
    return not _names_different_bean(cleaned, identifier)


def semantic_choice_allowed(text, evidence, identifier, *, proposed=None):
    """Accept a named order or a yes to the current candidate without a sentence template."""
    if identifier not in {bean['id'] for bean in BEANS}:
        return False
    if not isinstance(text, str) or not isinstance(evidence, str):
        return False
    if not 1 <= len(text) <= 300 or not 1 <= len(evidence) <= 300:
        return False
    spoken, quoted = verbatim_text(text), verbatim_text(evidence)
    if not spoken or not quoted or quoted not in spoken:
        return False
    if _quoted_evidence(text, evidence) or _REPORT_SPAN.search(text) or _REPORT_SPAN.search(evidence):
        return False
    if proposed == identifier and _affirmative_confirmation(text, identifier) and _affirmative_confirmation(evidence, identifier):
        return True
    return bool(_choice_clauses(text, identifier)) and bool(_choice_clauses(evidence, identifier))


def _rescuable_bean_choice(live, current, assistant_text):
    """Recover a missed choose_coffee_bean tool call when user semantics are unambiguous."""
    if not getattr(live, 'choosing_bean', False) or not isinstance(current, dict):
        return None
    raw = current.get('text')
    if not isinstance(raw, str) or not raw.strip() or current.get('committed_bean_id'):
        return None
    heard = (current.get('heard_offer') or {}).get('bean_id')
    proposed = heard or (getattr(live, 'bean_proposal', None)
                         if getattr(live, '_omni_played_candidate', None) is None else None)
    ids = bean_ids_in(raw)
    if len(ids) == 1:
        candidate = ids[0]
        normalized = bean_language(raw)
        explicit_intent = (
            bool(_ORDER_VERB.search(normalized))
            or bool(re.search(r'选择|选用|试一?[试下]|尝一?[尝下]|想[试是](?:一?[试下])?|安排|就(?:这|那|第|[一二三123])', normalized))
            or bean_dialogue.interpret(selection_command(raw), proposed)[0] == candidate
            or bean_dialogue.interpret(addressed_main_clause(raw), proposed)[0] == candidate
            or bool(_choice_clauses(raw, candidate))
        )
        if not explicit_intent:
            return None
    elif not ids and heard:
        candidate = heard
    else:
        return None
    if not semantic_choice_allowed(raw, raw, candidate, proposed=proposed):
        return None
    if isinstance(assistant_text, str) and _names_different_bean(assistant_text, candidate):
        return None
    return candidate


_REPLACEMENT_FORBIDDEN = re.compile(
    r'不换|别换|不要换|不用换|不能换|不想换|没换|未换|'
    r'[?？]|吗|(?<![这那怎多])么|好不好|如果|假如|明天|'
    r'[“”"「」《》]|他说|她说|(?<!按)你说(?!的)|别人|据说|有人说|朗读|复述|举例|示例|引用|转述|'
    r'比较|对比|区别|怎么样')
_CHANGE_VERB = re.compile(r'(?:重选|换回|换成|改成|改喝|换喝|换(?!得)|改(?!变))')
_UNCONTROLLED_COMPLETION = re.compile(
    r'[?？]|吗|么|没|未|不|别|准备|打算|等会|待会|将要|一会|如果|假如|明天|'
    r'说过|你说|他说|她说|你刚|[“”"「」《》]|引用|转述|举例|朗读|复述')
_LATER_STEP = {
    'acquire': re.compile(r'(?:现在|接下来|接着|请|先).{0,16}(?:放入|放进|加入|开始).{0,8}(?:滤纸|咖啡粉|注水)|(?:开始注水|加入咖啡粉|放入滤纸)'),
    'dripper': re.compile(r'(?:现在|接下来|接着|请).{0,12}(?:加入咖啡粉|开始注水|第一轮)'),
    'paper': re.compile(r'(?:现在|接下来|接着|请|先).{0,12}(?:加入|倒入).{0,6}咖啡粉|(?:开始|进行).{0,4}(?:第一轮)?注水'),
    'rinse': re.compile(r'(?:现在|接下来|请).{0,10}(?:加入咖啡粉|开始注水|第一轮注水)'),
    'discard_rinse': re.compile(r'(?:现在|接下来|请).{0,8}(?:开始注水|第一轮)'),
    'grounds': re.compile(r'(?:现在|接下来|请|开始).{0,8}(?:第一轮)?注水'),
    'first_pour': re.compile(r'第二轮注水|闷蒸结束了'),
    'wait': re.compile(r'第二轮注水'),
    'next_pour': re.compile(r'第三轮|第四轮|最后一滴'),
    'pouring': re.compile(r'最后一滴滴完'),
    'drawdown': re.compile(r'可以享用啦|冲煮完成啦'),
}
_BREW_POWDER_DOSE = re.compile(
    r'(?:多少|几)(?:(?:克|g)\s*)?(?:的)?(?:咖啡)?粉|'
    r'(?:咖啡粉|粉量).{0,6}(?:多少|几克|几g)')
_BREW_VISUAL_QUERY = re.compile(
    r'(?:放|做|架)(?:得|的)?对(?:吗|不对)|(?:放|架)好了(?:吗|没有)|'
    r'(?:现在|当前).{0,8}(?:状态|进度|步骤|做的对)|(?:看|确认)(?:看|一下|一眼)(?:当前|现在)?(?:进度|状态)')
_UNCERTAIN_VISUAL_ANSWER = re.compile(
    r'(?:画面|镜头|我).{0,16}(?:还没看清|还看不清|看不清|还不能确认|暂时无法确认|暂时没看到|还没看到|没看到|看不到|不太确定|不能确定|不确定)'
)
_CURRENT_PHASE_FACT = {
    'acquire': 'dripper_seated', 'dripper': 'dripper_seated', 'paper': 'paper_seated',
    'rinse': 'paper_wet', 'discard_rinse': 'rinse_discarded', 'grounds': 'grounds_present',
    'first_pour': 'pouring', 'pouring': 'pouring', 'next_pour': 'pouring',
    'intermediate_wait': 'surface_low', 'drawdown': 'coffee_visible',
}
_FOCUSED_VISUAL_FACT = {
    'paper': 'paper_wet', 'paper_fit': 'paper_seated', 'grounds': 'grounds_present',
    'assembly': 'dripper_seated', 'surface': 'surface_low', 'finish': 'vessel_open',
}
_STEP_ACTIONS = {
    'place_dripper': r'(?:架(?:好|上|稳)?|(?:放|摆)(?:稳|好|上)).{0,4}(?:滤杯|分享壶)|'
                     r'(?:滤杯|分享壶).{0,6}(?:放稳|架好|架稳|架在)',
    'place_paper': r'(?:放|撑开|打开|折好).{0,6}滤纸|滤纸.{0,8}(?:撑开|放(?:进|入|好)|贴(?:住|紧))',
    'rinse': r'润纸(?!水)|(?:润|冲|打|淋|浇)湿|热水.{0,12}(?:滤纸|绕圈冲)|(?:热水|水)也?浇好',
    'discard_rinse': r'倒(?:掉|走|出).{0,14}(?:润纸水|洗纸水|滤纸水|(?:滤杯|分享壶)里的水)|'
                     r'(?:润纸水|洗纸水|滤纸水|滤杯的水).{0,6}倒',
    'add_grounds': r'(?:加|倒)(?:入|进)?.{0,5}(?:咖啡粉|粉量)|(?:咖啡粉|粉量).{0,10}(?:倒|加|整平|摇平)|加粉',
    'pour': r'(?:开始|进行|第[一二三1-3]轮).{0,4}注水|(?:继续|准备)(?:开始)?注水',
    'bloom': r'(?:闷|焖)蒸',
    'wait_level': r'(?:等|等待).{0,4}(?:水位|水面)',
    'drawdown': r'滴滤|(?:等|等待).{0,4}(?:最后一滴|滴完)',
    'serve': r'冲煮完成|出杯|(?:开始|可以)(?:喝|品尝|享用)',
}
_STAGE_ACTIONS = tuple((stage, re.compile(expression)) for stage, expression in _STEP_ACTIONS.items())
_STAGE_ORDER = {stage: index for index, (stage, _) in enumerate(_STAGE_ACTIONS)}
_STEP_DIRECTIVE = re.compile(
    r'接下来|下一步|接着|开始|现在|可以|请|你把|(?:^|[，,])(?:先|把|继续)|'
    r'(?:已(?:经)?|看见|看到)|(?:放|做好|完成|贴|倒|加|浇|放好|润湿)(?:好了|好啦|了|啦)|'
    r'(?:演示|示范|展示)')
_QUESTION_DIRECTIVE = re.compile(r'接下来|下一步|现在.{0,6}(?:开始|继续)|(?:咱们|我们|你)先|(?:可以|要不要)开始')
_STEP_NOT_DIRECT = re.compile(r'^(?:如果|假如|通常|一般|例如|比如|原理|从原理上)|'
                              r'(?:还不能|先别|尚未|还没|请勿|不必|不要|暂时不用|不用|没看到|看不清|无法确认)')
_CURRENT_COMPLETION = {
    'dripper': re.compile(r'滤杯.{0,12}(?:架|放)(?:稳|好)(?:了|啦)|滤杯.{0,12}已经.{0,4}(?:架|放)'),
    'paper': re.compile(r'滤纸.{0,10}(?:放好了|放好啦|已经.{0,5}放[好进]|放进.{0,6}(?:了|啦))'),
    'rinse': re.compile(r'滤纸.{0,12}(?:已经.{0,6}(?:润|打|冲)湿|(?:润|打|冲)湿了|润好啦)'),
    'discard_rinse': re.compile(
        r'(?:润纸水|洗纸水|滤纸水).{0,8}倒(?:掉|好)(?:了|啦)(?![，,、\s]*(?:再|然后|接着)?(?:把|将)滤杯.{0,12}(?:放回|架回))'
    ),
    'grounds': re.compile(r'咖啡粉.{0,12}(?:倒好|加好|已(?:经)?.{0,4}(?:倒|加))'),
}


def bean_ids_in(text):
    if not isinstance(text, str):
        return []
    text = bean_language(text)
    folded = text.casefold()
    found = {
        bean['id'] for bean, aliases in iter_bean_aliases()
        if any(alias and alias.casefold() in folded for alias in aliases)
    }
    # Both Bensa coffees have the same country and variety.  A bare shared
    # reference is deliberately two candidates; a process/name/station alias
    # above is the required disambiguation.
    if (_AMBIGUOUS_ETHIOPIA_74158.search(text)
            and not found.intersection(_ETHIOPIA_74158_IDS)):
        found.update(identifier for identifier in _ETHIOPIA_74158_IDS
                     if any(bean['id'] == identifier for bean in BEANS))
    return [bean['id'] for bean in BEANS if bean['id'] in found]


def _names_different_bean(text, current):
    found = bean_ids_in(text)
    return bool(found) and current not in found


def replacement_target_id(value):
    """Unique catalog bean named by the change clause, ignoring the bean being left."""
    if not isinstance(value, str):
        return None
    value = bean_language(value).strip()
    value = re.sub(r'^(?:(?:啊|哦|噢|诶|欸|哎呀|哎|唉|喔|唔|嗯|呃|哈)[，,、\s]*)+', '', value)
    original = value
    value = re.sub(r'^(?:算了吧|算啦|算了)[，,、\s]*', '', value)
    if not value or _REPLACEMENT_FORBIDDEN.search(original):
        return None
    verbs = []
    for match in _CHANGE_VERB.finditer(value):
        prefix = value[max(0, match.start() - 3):match.start()]
        if re.search(r'(?:不|别|没|未|不要|不用|不能|不想|先别)$', prefix):
            return None
        verbs.append(match)
    found = []
    for match in verbs:
        rest = re.split(r'[，,。！!；;？?]', value[match.end():], maxsplit=1)[0]
        if re.search(r'还是|或者', rest):
            return None
        targets = bean_ids_in(rest)
        if len(targets) != 1:
            return None
        found.append(targets[0])
    if len(set(found)) == 1:
        return found[0]
    if verbs or re.search(r'或者|[?？]|吗|么', value):
        return None
    if re.search(r'还是', value) and len(set(bean_ids_in(value))) > 1:
        return None
    negative, positive = [], []
    for part in (item.strip() for item in re.split(r'[，,。；;！!]', value) if item.strip()):
        targets = bean_ids_in(part)
        if re.search(r'不|没|未|别', part):
            negative.extend(targets)
            continue
        if re.search(r'来|要|喝|选|冲', part) and len(targets) == 1:
            positive.append(targets[0])
    if negative and len(set(positive)) == 1 and positive[0] not in set(negative):
        return positive[0]
    return _change_of_mind_target(original)


def _positive_replacement_evidence(evidence, identifier):
    value = bean_language(evidence).strip()
    value = re.sub(r'^(?:(?:啊|哦|噢|嗯)[，,、\s]*)+', '', value)
    if not value or _REPLACEMENT_FORBIDDEN.search(value):
        return False
    if re.search(r'还是|或者|不|没|未|别', value):
        return False
    if bean_ids_in(value) != [identifier]:
        return False
    return bool(re.search(r'来|要|喝|选|冲|换|改|重选', value))


def semantic_replacement_allowed(text, evidence, identifier):
    """The utterance and its verbatim evidence must order exactly one replacement."""
    if identifier not in {bean['id'] for bean in BEANS}:
        return False
    if not isinstance(text, str) or not isinstance(evidence, str) or not 2 <= len(evidence) <= 300:
        return False
    spoken, quoted = verbatim_text(text), verbatim_text(evidence)
    if not spoken or not quoted or quoted not in spoken:
        return False
    if replacement_target_id(text) != identifier:
        return False
    return replacement_target_id(evidence) == identifier or _positive_replacement_evidence(evidence, identifier)


_RESTART_PHRASE = re.compile(
    r'重新选一下豆子|重新选一下豆|重新选豆|重选一下豆子|重选豆子|重选一下|'
    r'重新开始冲煮|重新开始冲|重新来一杯|重开一杯|从头开始|这杯重来|这杯不冲了|放弃这杯')
_RESTART_NEGATION = re.compile(
    r'(?:不要|不用|不能|别|先别|不想|不准)(?:再|给我|帮我|让我)?(?:重新|重开|重选|重来|从头)')
_RESTART_QUESTION = re.compile(r'[?？]|吗|(?<![这那怎多])么|要不要|能不能|可不可以|是否')
_RESTART_HYPOTHESIS = re.compile(r'如果|假如|要是|万一|明天|昨天')
_RESTART_QUOTE = re.compile(r'他说|她说|别人说|据说|有人说|[“”"「」《》]|朗读|举例|转述')
_RESTART_OFFER_QUESTION = re.compile(
    r'(?:放弃这杯|重开一杯|重新开始|重新选豆|这杯重来|从头开始).{0,24}(?:吗|么|好吗|可以吗|行吗|要不要)|'
    r'(?:要不要|是否|能不能).{0,16}(?:放弃这杯|重开|重新开始|重新选)')


def restart_command(text):
    """Explicit restart. Returns (True, bean id or None), or None when it is not an order."""
    if not isinstance(text, str) or not text.strip():
        return None
    value = addressed_main_clause(bean_language(text)).strip()
    if not value or len(value) > 300:
        return None
    if (_RESTART_QUESTION.search(value) or _RESTART_HYPOTHESIS.search(value)
            or _RESTART_QUOTE.search(value) or _RESTART_NEGATION.search(value)):
        return None
    if not _RESTART_PHRASE.search(value):
        return None
    ids = list(dict.fromkeys(bean_ids_in(value)))
    if len(ids) > 1:
        return None
    if len(ids) == 1 and _restart_names_new_bean(value, ids[0]):
        return (True, ids[0])
    return (True, None)


def _restart_names_new_bean(value, identifier):
    aliases = next(names for bean, names in iter_bean_aliases() if bean['id'] == identifier)
    alias = '|'.join(re.escape(name) for name in sorted(aliases, key=len, reverse=True))
    pattern = re.compile(
        r'(?:换成|改成|改喝|换喝|换|改|想喝|要喝|喝|选|来一杯|来杯|冲|重开一杯|重新来一杯)[^，,。！!？?\n]{0,16}(?:' + alias + r')')
    for match in pattern.finditer(value):
        prefix = value[max(0, match.start() - 2):match.start()]
        if re.search(r'[不别没]$', prefix):
            continue
        return True
    return False


def _grounds_locked(live):
    if getattr(live, 'choosing_bean', True) or not getattr(live, 'active', False):
        return False
    coach = getattr(live, 'coach', None)
    if coach is None:
        return False
    phase = getattr(getattr(coach, 'phase', None), 'value', None)
    later = phase in {'first_pour', 'wait', 'intermediate_wait', 'next_pour', 'pouring', 'confirm', 'drawdown', 'done'}
    observed = getattr(coach, 'observed_steps', {}) or {}
    return bool(getattr(coach, 'powder_added', False) or getattr(coach, 'pour_count', 0)
                or getattr(coach, 'pour_started', None) is not None or observed.get('grounds') or later)


def _question_restart_bean(text):
    text = bean_language(text)
    ids = list(dict.fromkeys(bean_ids_in(text)))
    if len(ids) != 1 or not _restart_names_new_bean(text, ids[0]):
        return None
    return ids[0]


def _restart_confirm_question(text):
    text = bean_language(text)
    if not re.search(r'吗|么|好吗|可以吗|行吗|要不要|是否', text):
        return False
    return bool(_RESTART_OFFER_QUESTION.search(text) or re.search(
        r'(?:放弃这杯|重开一杯|重新开始|重新选豆).{0,12}(?:吗|么|好吗|可以吗)', text))


def _note_restart_offer(live, event):
    """Arm a yes only after Maimai's abandon-this-cup question has fully played."""
    if not _grounds_locked(live):
        return
    kind = event.get('type')
    pending = getattr(live, '_omni_restart_responses', {})
    if kind == 'response.utterance':
        text, unit, response = event.get('text'), event.get('utterance_id'), event.get('response_id')
        if not all(isinstance(value, str) and value for value in (text, unit, response)):
            return
        if not _restart_confirm_question(text):
            return
        if len(pending) >= 8 and response not in pending:
            pending.pop(next(iter(pending)))
        pending[response] = {'epoch': live.epoch, 'sequence': getattr(live, '_omni_user_sequence', 0),
                             'unit': unit, 'bean_id': _question_restart_bean(text)}
        live._omni_restart_responses = pending
        live._omni_restart_offer = None
    elif kind == 'playback.completed':
        response, unit = event.get('response_id'), event.get('utterance_id')
        row = pending.get(response) if isinstance(response, str) else None
        if row is None and isinstance(unit, str):
            response, row = next(((key, item) for key, item in pending.items() if item.get('unit') == unit), (None, None))
        if not row or row.get('unit') != unit:
            return
        if row.get('epoch') != live.epoch or row.get('sequence') != getattr(live, '_omni_user_sequence', 0):
            return
        live._omni_restart_offer = {'bean_id': row.get('bean_id'), 'epoch': row['epoch'],
                                    'sequence': row['sequence'], 'response_id': response}
    elif kind == 'playback.clear':
        live._omni_restart_offer = None
        live._omni_restart_responses = {}


def _valid_restart_offer(live):
    offer = getattr(live, '_omni_restart_offer', None)
    if not isinstance(offer, dict) or offer.get('epoch') != getattr(live, 'epoch', None):
        return None
    if offer.get('sequence') != getattr(live, '_omni_user_sequence', 0) - 1:
        return None
    bean = offer.get('bean_id')
    if bean is not None and bean not in {item['id'] for item in BEANS}:
        return None
    return offer


def _affirmative_restart(text):
    if not isinstance(text, str):
        return False
    cleaned = addressed_main_clause(bean_language(text).strip()).strip()
    if not cleaned or _REPORT_SPAN.search(cleaned) or _CHOICE_QUESTION.search(cleaned) or _CHOICE_HYPOTHESIS.search(cleaned):
        return False
    return bool(_SHORT_CONFIRM.fullmatch(cleaned))


def _restart_request(live, text):
    command = restart_command(text)
    if command:
        return command
    offer = _valid_restart_offer(live)
    if offer and _affirmative_restart(text):
        return (True, offer.get('bean_id'))
    return None


def semantic_restart_allowed(text, evidence, identifier, offered=None):
    """Explicit restart phrase, or yes after Maimai asked to abandon the current cup."""
    if identifier is not None and identifier not in {item['id'] for item in BEANS}:
        return False
    if not isinstance(text, str) or not isinstance(evidence, str):
        return False
    if not 1 <= len(text) <= 300 or not 1 <= len(evidence) <= 300:
        return False
    spoken, quoted = verbatim_text(text), verbatim_text(evidence)
    if not spoken or not quoted or quoted not in spoken:
        return False
    if _quoted_evidence(text, evidence) or _REPORT_SPAN.search(text) or _REPORT_SPAN.search(evidence):
        return False
    command = restart_command(text)
    if command and command[1] == identifier and restart_command(evidence) == command:
        return True
    if isinstance(offered, dict) and _affirmative_restart(text) and _affirmative_restart(evidence):
        return offered.get('bean_id') == identifier
    return False


def _same_restart(existing, identifier):
    if not isinstance(existing, dict) or existing.get('accepted') is not True:
        return False
    if existing.get('operation') != 'restart_cup' or existing.get('reason') != 'restarted':
        return False
    bean = existing.get('bean')
    current = bean.get('id') if isinstance(bean, dict) else None
    return current == identifier


_NATURAL_COMPLETION = (
    ('brew_finished', re.compile(r'全都滴完|全部滴完|滴滤完|最后一滴')),
    ('pour_ended', re.compile(r'这一圈注完|这圈注完|注完了|停水了|停水啦')),
    ('grounds_added', re.compile(r'(?:咖啡)?粉倒进去')),
    ('rinse_prepared', re.compile(r'水倒干净.{0,12}(?:把)?滤杯架回')),
    ('paper_rinsed', re.compile(r'(?:滤纸|纸).{0,8}(?:冲湿|润湿|淋湿|打湿|充湿).{0,8}贴')),
    ('paper_rinsed', re.compile(r'(?:(?:滤纸|纸).{0,6})?(?:已经)?(?:冲湿|润湿|淋湿|打湿|充湿)(?:了|啦|好|完)')),
    ('paper_placed', re.compile(r'(?:滤纸|纸)(?:折好|撑开)?(?:放好|放入|放进|塞进|垫好|装好)|(?:放好|放入好|放进好|放进去|装好|垫好)(?:了|啦)?滤纸|绿植(?:也)?放好')),
    ('dripper_placed', re.compile(r'杯子和壶都架稳|壶都架稳|架稳啦|滤杯架稳')),
)
_PHASE_GENERIC = {
    'acquire': 'dripper_placed', 'dripper': 'dripper_placed', 'paper': 'paper_placed',
    'rinse': 'paper_rinsed', 'discard_rinse': 'rinse_discarded',
    'grounds': 'grounds_added', 'first_pour': 'pour_ended',
    'next_pour': 'pour_ended', 'pouring': 'pour_ended', 'drawdown': 'brew_finished',
}


def _natural_completion(text, phase):
    """Map an unscripted done-report onto the action anchored by this phase."""
    if phase == 'discard_rinse' and spoken_confirmation.discard_dripper_returned(text):
        return 'dripper_returned', None
    for action, pattern in _NATURAL_COMPLETION:
        if pattern.search(text):
            return action, None
    stripped = re.sub(r'^(?:(?:好的|好|嗯|对|是的|行|确认好了呀|确认好了|我|现在|都已经|已经|都|全)[，,、\s]*)+', '', text.strip())
    bare = re.fullmatch(r'(?:弄好|搞好|做好|放好|摆好|架好|倒好|加好)(?:啦|了)?[。！!]*', stripped)
    if not bare and phase in ('paper', 'rinse', 'discard_rinse', 'drawdown'):
        bare = re.fullmatch(
            r'(?:好(?:了|啦)|可以(?:了|啦)?|行(?:了|啦)?|完成(?:了|啦)?|搞定(?:了|啦)?|'
            r'冲好(?:了|啦)?|润好(?:了|啦)?|倒掉(?:了|啦)?|滴好(?:了|啦)?|滴完(?:了|啦)?|'
            r'滴干(?:了|啦)?|移开(?:了|啦)?|下一步|继续(?:吧)?|OK|ok)[。！!]*',
            stripped,
        ) or re.fullmatch(r'(?:好(?:了|啦)|嗯+[，,\s]*好(?:了|啦)?|可以(?:了|啦)|OK|ok)[。！!]*', text.strip())
    action = _PHASE_GENERIC.get(phase) if bare else None
    return (action, None) if action else None


def controlled_completion(text, phase=None):
    """Explicit spoken completion, excluding negation, questions, future, and quotation."""
    if not isinstance(text, str):
        return None
    parsed = spoken_confirmation.report(text, phase)
    if parsed:
        return parsed
    trimmed = re.sub(r'[，,、\s]+(?:你)?(?:要|需要|帮我)?(?:看一下|看看|确认一下)(?:呢|吧|吗|好吗)?[。！!？?]*$', '', text).strip()
    if _UNCONTROLLED_COMPLETION.search(trimmed):
        return None
    cleaned = addressed_main_clause(trimmed)
    cleaned = re.sub(r'[，,、\s]+(?:你)?(?:帮我)?(?:看一下|看看|确认一下)(?:呢|吧)?[。！!]*$', '', cleaned).strip()
    cleaned = re.sub(r'[，,、\s]*(?:' + _ASSISTANT_VOCATIVE + r')[。！!]*$', '', cleaned).strip()
    parsed = spoken_confirmation.report(cleaned, phase)
    if parsed:
        return parsed
    return _natural_completion(cleaned or text, phase)


def claims_failed_replacement(live, text):
    if getattr(live, 'choosing_bean', False) or not isinstance(text, str):
        return False
    current = getattr(live, '_omni_latest_input', None) or {}
    replacement = current.get('replacement') or {}
    receipt = current.get('last_operation') or {}
    failed = replacement.get('accepted') is False or (
        receipt.get('operation') == 'replace_bean' and receipt.get('accepted') is False)
    if not failed:
        return False
    for sentence in re.split(r'[。！!\n]', text):
        if re.search(r'[?？]|吗|呢|如果|假如|建议|不能|不要|不换|别换|没换|尚未|还没|继续使用|不能换', sentence):
            continue
        if re.search(r'(?:换成|换回|改成|换好|换了|已经换)', sentence):
            return True
    return False


_WAIT_THEN_NEXT = re.compile(
    r'(?:等|待).{0,18}秒.{0,16}(?:然后|再|之后|到点|到时间)|'
    r'(?:闷蒸|焖蒸).{0,32}(?:到时间|到点|完|结束|后|之后|塌陷|一下[，,]?\s*(?:然后|再))|'
    r'(?:滴滤|滴完|流完|落完).{0,8}(?:结束)?(?:后|之后)'
)
_POUR_THEN_BLOOM = re.compile(r'(?:注完|倒完|停水(?:后|之后)).{0,8}(?:闷|焖)蒸')
_RINSE_THEN_DISCARD = re.compile(r'(?:冲|润|打|淋)(?:湿|好|完|透)?(?:后|之后)?[，,\s]*(?:记得|别忘|再)')
_UTENSIL_INTRO_CLAUSE = re.compile(
    r'(?:认识|介绍|看看)(?:一下)?.{0,10}器具|'
    r'这是.{0,14}(?:手冲壶|细口壶|水壶|分享壶|玻璃壶|下壶|滤杯|陶瓷滤杯|滤纸|低速滤纸|粉杯|品尝杯)|'
    r'(?:手冲壶|细口壶|分享壶|滤杯|滤纸)(?:用来|用于|负责|可以过滤|过滤细粉)'
)
_ACTIVE_SKIP_COMMAND = re.compile(
    r'(?:现在|接下来|下一步|请|你把|先把).{0,10}'
    r'(?:把滤纸|滤纸撑开|放入滤纸|放进滤纸|倒入.{0,6}咖啡粉|加入.{0,6}咖啡粉|开始.{0,4}注水)'
)


_KNOWLEDGE_OR_WHY_QUESTION = re.compile(
    r'为什么|为啥|怎么会|会怎么样|会怎样|有什么(?:用|作用|区别|不同|影响)|'
    r'是什么(?:意思|原理)|如果(?:不|没)|假如|不放|不润|不冲|不倒|不闷蒸'
)
_SEQUENTIAL_PREVIEW = re.compile(r'然后|再|接着|之后|随后|完了再|好后')


def _native_step_mismatch(live, text, demo_phase=None):
    phase = demo_phase or _coach_phase_name(live)
    current_stage = _PHASE_DEMONSTRATION.get(phase)
    if current_stage is None:
        return False
    if demo_phase is None and getattr(live, 'stage_live', False):
        current_input = getattr(live, '_omni_latest_input', None) or {}
        if current_input.get('confirmed_action') or (
            isinstance(current_input.get('text'), str)
            and controlled_completion(current_input['text'], phase)
        ):
            return False
    current_pattern = dict(_STAGE_ACTIONS).get(current_stage)
    paragraphs = re.split(r'(?<=[。！？!?；;\n])|[，,](?=但|不过|现在|接下来|下一步|先)', text)
    completion = _CURRENT_COMPLETION.get(phase)
    for paragraph in paragraphs:
        clause = paragraph.strip()
        question = bool(re.search(r'[?？吗]$', clause))
        if _STEP_NOT_DIRECT.search(clause) or question and not _QUESTION_DIRECTIVE.search(clause):
            continue
        if phase in ('acquire', 'dripper') and _UTENSIL_INTRO_CLAUSE.search(clause) and not _ACTIVE_SKIP_COMMAND.search(clause):
            continue
        if phase in ('wait', 'intermediate_wait', 'drawdown') and _WAIT_THEN_NEXT.search(clause):
            continue
        if (demo_phase is None and current_pattern is not None
                and current_pattern.search(clause) and _SEQUENTIAL_PREVIEW.search(clause)):
            continue
        if (completion and not question and completion.search(clause)
                and not re.search(r'(?:好了|好啦|湿了|掉了|完了)(?:之后|以后)?[，,、\s]*(?:跟我说|告诉我|说一声|叫我|再)', clause)):
            return True
        if not _STEP_DIRECTIVE.search(clause):
            continue
        for stage, pattern in _STAGE_ACTIONS:
            if stage == 'bloom' and phase in ('first_pour', 'pouring') and _POUR_THEN_BLOOM.search(clause):
                continue
            if stage == 'discard_rinse' and phase == 'rinse' and _RINSE_THEN_DISCARD.search(clause):
                continue
            out_of_order = (_STAGE_ORDER[stage] > _STAGE_ORDER[current_stage]
                            or phase in ('wait', 'intermediate_wait') and stage == 'pour'
                            or demo_phase is not None and stage != current_stage)
            if out_of_order and pattern.search(clause):
                return True
    return False


_SPOKEN_DOSE = re.compile(
    r'(\d+(?:\.\d+)?|[一二三四五六七八九两]?十[一二三四五六七八九]?|[一二三四五六七八九两])\s*(?:克|[gG]\b)(?!\s*(?:热)?水)'
)


def _spoken_number(value):
    if value.isascii():
        return float(value)
    digits = {'一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9}
    if value == '十':
        return 10
    if '十' in value:
        left, right = value.split('十', 1)
        return digits.get(left, 1) * 10 + digits.get(right, 0)
    return digits.get(value)


def _is_recipe_dose(live, value):
    number = _spoken_number(value)
    dose = recipe_values(live)['dose_grams']
    return number is not None and isinstance(dose, (int, float)) and float(number) == float(dose)


def _stage_question(text):
    if not isinstance(text, str):
        return None
    if _BREW_POWDER_DOSE.search(text):
        return 'dose'
    if _KNOWLEDGE_OR_WHY_QUESTION.search(text) and not _BREW_VISUAL_QUERY.search(text):
        return None
    if focused_question.topic(text) or _BREW_VISUAL_QUERY.search(text):
        return 'evidence'
    if re.search(r'接下来怎么做|下一步(?:做什么|怎么做|是什么|呢)|现在要做什么', text):
        return 'instruction'
    return None


def _native_question_reply(live, text, kind, *, display=False):
    instruction = brew_instruction(live)
    if kind == 'dose':
        return f'本杯配方用{_format_recipe_number(recipe_values(live)["dose_grams"])}克咖啡粉。'
    if kind == 'evidence':
        topic = focused_question.topic(text)
        fact = _FOCUSED_VISUAL_FACT.get(topic) if topic else _CURRENT_PHASE_FACT.get(_coach_phase_name(live))
        facts = (current_native_proof(live) or {}).get('facts', {})
        if topic == 'remaining_time' and _coach_phase_name(live) == 'wait':
            return instruction if display else '按当前闷蒸倒计时回答。' + instruction
        if facts.get(fact) not in ('yes', 'no'):
            if _coach_phase_name(live) in ('paper', 'rinse', 'discard_rinse'):
                return '这步不做强制画面校验，做好跟我说一声就行。' + instruction
            if topic == 'assembly':
                return '我还没看清滤杯和分享壶口的连接处。可以让我看一下侧面吗？'
            return '画面暂时还不能确认这一步。' + instruction
        if fact:
            fact_labels = {'dripper_seated': '滤杯架稳在分享壶口', 'paper_seated': '滤纸放进滤杯',
                           'paper_wet': '滤纸已经润湿', 'grounds_present': '滤杯里有咖啡粉',
                           'rinse_discarded': '润纸水已倒掉', 'pouring': '正在注水',
                           'surface_low': '水面已经回落', 'vessel_open': '滤杯已经移开'}
            label = fact_labels.get(fact)
            if label:
                return ('我看到' if facts[fact] == 'yes' else '当前画面没有显示') + label + '。'
        if not display:
            return '只根据 observation 中此次明确的画面事实回答。当前冲煮指引是：' + instruction
    return instruction


def stage_reply_fallback(live, text=None):
    kind = _stage_question(text)
    if kind and not live.choosing_bean:
        return _native_question_reply(live, text, kind, display=True)
    receipt = latest_operation(live)
    if receipt and receipt.get('accepted'):
        return '好，' + brew_instruction(live)
    if getattr(live, 'choosing_bean', False):
        candidate = next((bean for bean in BEANS if bean['id'] == getattr(live, 'bean_proposal', None)), None)
        if candidate:
            return '就选' + candidate['name'] + '吗？'
        return '水洗埃塞俄比亚，日晒埃塞俄比亚，蜜处理巴西，想喝哪一款？'
    instruction = brew_instruction(live)
    return instruction or checkin_prompt_for(live, attempt=1) or '请继续当前冲煮步骤。'



def unverified_skip(live, text, *, demo_phase=None, dose_reply=False):
    if getattr(live, 'choosing_bean', True) or not isinstance(text, str):
        return False
    if getattr(live, 'omni_stage', False):
        dose_context = dose_reply or ('咖啡粉' in text or '粉量' in text) and _STEP_DIRECTIVE.search(text)
        if dose_context and any(not _is_recipe_dose(live, value) for value in _SPOKEN_DOSE.findall(text)):
            return True
        if _native_step_mismatch(live, text, demo_phase):
            return True
        if demo_phase is not None:
            return False
    if re.search(r'如果|假如|还不能|不要|不能|先别|一般|通常|例如|建议|[?？]', text):
        return False
    coach = getattr(live, 'coach', None)
    phase = getattr(getattr(coach, 'phase', None), 'value', None)
    if phase in ('wait', 'intermediate_wait', 'drawdown') and _WAIT_THEN_NEXT.search(text):
        return False
    instruction = brew_instruction(live)
    if instruction and (instruction in text or text.strip('。！! ') in instruction):
        return False
    if phase == 'next_pour' and getattr(coach, 'pour_count', 1) >= 2:
        return bool(re.search(r'第四轮|最后一滴', text))
    pattern = _LATER_STEP.get(phase)
    return bool(pattern and pattern.search(text))


async def choose_from_tool(live, event, *, connection=None):
    lock = getattr(live, '_omni_selection_lock', None)
    if lock is None:
        lock = live._omni_selection_lock = asyncio.Lock()
    async with lock:
        result = await _choose_from_tool(live, event, connection)
        if not result['accepted'] and callable(getattr(live, 'log_voice_session', None)):
            args = event.get('arguments')
            args = args if isinstance(args, dict) else {}
            current = getattr(live, '_omni_latest_input', None) or {}
            live.log_voice_session('omni_selection', source='native_tool', accepted=False,
                                   reason=result['reason'], detail=result.get('detail'),
                                   bean_id=args.get('bean_id'), evidence=args.get('evidence'),
                                   transcript=current.get('text'), source_identity=source_key(event),
                                   heard_bean_id=(current.get('heard_offer') or {}).get('bean_id'))
        return result


_ASR_WAKE_FILLER = re.compile(
    r'^[，,。！!？?\s]*'
    r'(?:(?:你好|您好|嗨|哈喽|喂|诶|哎|嗯|好|好的|那个)[，,。！!\s]*)*'
    r'(?:小熊|麦麦|咖啡师|咖啡大师小熊)?[，,。！!\s]*'
    r'(?:(?:你好|您好|嗨|在吗|嗯|好|好的)[，,。！!\s]*)*'
    r'[，,。！!？?\s]*$'
)


def _is_asr_wake_filler(text):
    """True when parallel ASR hallucinated only a bare wake/greeting filler with no bean or refusal."""
    if not isinstance(text, str) or len(text.strip()) > 16 or not verbatim_text(text):
        return False
    if bean_ids_in(bean_language(text)):
        return False
    if re.search(r'不|别|没|未|算了|换|哪|什么|怎么|为什么|[?？]', text):
        return False
    return bool(_ASR_WAKE_FILLER.fullmatch(text))


async def _choose_from_tool(live, event, connection):
    proposal = event.get('arguments')
    current = getattr(live, '_omni_latest_input', None)
    key = source_key(event)
    if (not live.active or not current or key is None or current.get('connection') is not connection
            or current['epoch'] != live.epoch or key != current['key']):
        return {'accepted': False, 'reason': 'stale_input'}
    if (not isinstance(proposal, dict) or set(proposal) - {'basis'} != {'bean_id', 'transcript', 'evidence'}
            or proposal.get('basis', 'named_order') not in ('named_order', 'accept_recommendation')):
        return {'accepted': False, 'reason': 'invalid_proposal'}
    identifier, evidence = proposal['bean_id'], proposal['evidence']
    raw = current['text']
    supplied = proposal['transcript']
    # Only a read-back of an already committed choice may normalize ASR's
    # interchangeable bean classifier. A new write still needs verbatim evidence.
    if (verbatim_text(supplied) != verbatim_text(raw) and current.get('committed_bean_id') == identifier
            and isinstance(supplied, str)
            and isinstance(evidence, str) and verbatim_text(bean_language(supplied)) == verbatim_text(bean_language(raw))):
        raw, supplied, evidence = map(bean_language, (raw, supplied, evidence))
    if not isinstance(supplied, str):
        return {'accepted': False, 'reason': 'invalid_proposal'}
    cached = getattr(live, '_omni_selection_result', None)
    if cached and cached['key'] == key and cached['bean_id'] != identifier:
        return {'accepted': False, 'reason': 'conflicting_replay'}
    heard = (current.get('heard_offer') or {}).get('bean_id')
    proposed = heard or (getattr(live, 'bean_proposal', None)
                         if getattr(live, '_omni_played_candidate', None) is None else None)
    asr_wake_override = (
        live.choosing_bean
        and proposal.get('basis', 'named_order') == 'named_order'
        and _is_asr_wake_filler(raw)
        and isinstance(supplied, str)
        and isinstance(evidence, str)
        and bool(verbatim_text(evidence))
        and verbatim_text(evidence) in verbatim_text(supplied)
        and semantic_choice_allowed(supplied, evidence, identifier, proposed=proposed)
    )
    effective_raw = supplied if asr_wake_override else raw
    evidence_ok = asr_wake_override or (
        isinstance(evidence, str) and bool(verbatim_text(evidence))
        and verbatim_text(evidence) in verbatim_text(raw)
    )
    if (cached and cached['key'] == key and cached.get('arguments') == proposal
            and cached['result'] is current.get('last_operation')):
        return cached['result']
    if current.get('committed_bean_id') == identifier and not live.choosing_bean and evidence_ok:
        selected = live.selected_bean
        if isinstance(selected, dict) and selected.get('id') == identifier:
            reason = 'replaced' if current.get('replacement') else 'already_committed'
            existing = current.get('last_operation')
            if (isinstance(existing, dict) and existing.get('accepted') and existing.get('reason') == reason
                    and isinstance(existing.get('bean'), dict) and existing['bean'].get('id') == identifier):
                return existing
            instruction = brew_instruction(live)
            reply = change_acknowledgement(selected) if reason == 'replaced' else _select_bean_reply_instruction(live, instruction)
            result = operation_receipt(
                live, accepted=True, reason=reason,
                operation='replace_bean' if reason == 'replaced' else 'select_bean',
                bean=selected, terminal=True, next_instruction=instruction, reply_instruction=reply)
            return remember_operation(live, current, result)
    # Omni supplies the conversational intent. The relay binds that interpretation
    # to the recommendation actually heard immediately before this input.
    trial_reply = re.fullmatch(r'(?:(?:好|可以|行)[的啊呀嘞]?[，,\s]*)?(?:那就?|我们|咱们)*试一?试(?:吧|呀|啊)?[。！!]*', raw)
    contextual = live.choosing_bean and (proposal.get('basis') == 'accept_recommendation' or trial_reply)
    detail = None
    if contextual:
        if not evidence_ok:
            detail = 'evidence_not_in_transcript'
        elif not heard:
            detail = 'no_current_heard_recommendation'
        elif heard != identifier or any(named != identifier for named in bean_ids_in(raw)):
            detail = 'recommendation_target_mismatch'
        elif (_CHOICE_QUESTION.search(raw) or _CHOICE_HYPOTHESIS.search(raw)
              or _REPORT_SPAN.search(raw) or _QUOTE_SPAN.search(raw)
              or re.search(r'不(?!错)|别|没(?!问题)|未|算了|再说|下次|先等等|等会|换一|其他|另一|另外', raw)):
            detail = 'no_present_assent'
    replacement = replacement_command(current['text'])
    valid_replacement = (replacement == identifier and isinstance(evidence, str)
                         and evidence in raw and replacement_command(evidence) == identifier)
    semantic_replace = (not live.choosing_bean
                        and semantic_replacement_allowed(raw, evidence, identifier))
    if detail or (not contextual and not valid_replacement and not semantic_replace
                  and not semantic_choice_allowed(effective_raw, evidence, identifier, proposed=proposed)):
        detail = detail or ('evidence_not_in_transcript' if not evidence_ok else 'no_supported_order')
        return {'accepted': False, 'reason': 'unsupported_evidence', 'detail': detail}
    if cached and cached['key'] == key:
        return cached['result']
    if not live.choosing_bean:
        selected = live.selected_bean
        if (current.get('committed_bean_id') == identifier and isinstance(selected, dict)
                and selected.get('id') == identifier):
            reason = 'replaced' if current.get('replacement') else 'already_committed'
            existing = current.get('last_operation')
            if (isinstance(existing, dict) and existing.get('accepted') and existing.get('reason') == reason
                    and isinstance(existing.get('bean'), dict) and existing['bean'].get('id') == identifier):
                return existing
            instruction = brew_instruction(live)
            reply = change_acknowledgement(selected) if reason == 'replaced' else _select_bean_reply_instruction(live, instruction)
            result = operation_receipt(
                live, accepted=True, reason=reason,
                operation='replace_bean' if reason == 'replaced' else 'select_bean',
                bean=selected, terminal=True, next_instruction=instruction, reply_instruction=reply)
            return remember_operation(live, current, result)
        if current.get('replacement'):
            reason = current['replacement']['reason']
            existing = current.get('last_operation')
            if isinstance(existing, dict) and existing.get('reason') == reason:
                return existing
            reply = GROUNDS_REJECTION if reason == 'grounds_already_added' else (
                '本杯豆款没有改选。不要说已经换豆。')
            result = operation_receipt(
                live, accepted=False, reason=reason, operation='replace_bean', bean=selected,
                terminal=True, reply_instruction=reply)
            return remember_operation(live, current, result)
        if valid_replacement or semantic_replace:
            return await _commit_tool_replacement(live, current, connection, identifier, key)
        return {'accepted': False, 'reason': 'already_selected'}
    accepted = await live.choose_bean(identifier, epoch=current['epoch'],
                                      turn=current['turn'], version=current['version'])
    # choose_bean checks its existing selection lock and turn version.
    if current is not getattr(live, '_omni_latest_input', None) or current['epoch'] != live.epoch:
        return {'accepted': False, 'reason': 'stale_input'}
    instruction = brew_instruction(live)
    result = operation_receipt(
        live, accepted=bool(accepted), reason='committed' if accepted else 'state_changed',
        operation='select_bean', bean=live.selected_bean if accepted else None)
    if accepted:
        result.update(terminal=True, next_instruction=instruction,
                      reply_instruction=_select_bean_reply_instruction(live, instruction))
    remember_operation(live, current, result)
    live._omni_selection_result = {'key': key, 'bean_id': identifier, 'result': result,
                                   'arguments': dict(proposal)}
    live.log_voice_session('omni_selection', source='native_tool', accepted=bool(accepted),
                           reason=result['reason'], bean_id=identifier, evidence=evidence,
                           basis='accept_recommendation' if contextual else 'named_order',
                           heard_bean_id=heard,
                           **({'asr_wake_override': True} if asr_wake_override else {}))
    return result


async def _commit_tool_replacement(live, current, connection, identifier, key):
    previous_revision = getattr(live, 'bean_selection_revision', 0)
    accepted = await live.replace_bean(identifier, epoch=current['epoch'], turn=current['turn'])
    omni_preparation.preserve_after_change(live, connection, previous_revision, accepted)
    if current is not getattr(live, '_omni_latest_input', None) or current['epoch'] != live.epoch:
        return {'accepted': False, 'reason': 'stale_input'}
    if accepted:
        reason, reply = 'replaced', change_acknowledgement(live.selected_bean)
        current['committed_bean_id'] = identifier
    else:
        reason = 'grounds_already_added' if not bean_change_open(live) else 'state_changed'
        reply = GROUNDS_REJECTION if reason == 'grounds_already_added' else '本杯豆款没有改选。不要说已经换豆。'
    current['replacement'] = {'accepted': bool(accepted), 'bean_id': identifier, 'reason': reason}
    result = operation_receipt(
        live, accepted=bool(accepted), reason=reason, operation='replace_bean',
        bean=live.selected_bean, terminal=True, reply_instruction=reply)
    remember_operation(live, current, result)
    live._omni_selection_result = {'key': key, 'bean_id': identifier, 'result': result}
    log = getattr(live, 'log_voice_session', None)
    if callable(log):
        log('omni_selection', source='native_tool', accepted=bool(accepted),
            reason=reason, bean_id=identifier)
    return result


def _restart_argument_error(proposal):
    if not isinstance(proposal, dict):
        return {'accepted': False, 'reason': 'invalid_proposal'}
    required = {'transcript', 'evidence'}
    if not required <= set(proposal) or not set(proposal) <= {*required, 'bean_id'}:
        return {'accepted': False, 'reason': 'invalid_proposal'}
    if not isinstance(proposal.get('transcript'), str) or not isinstance(proposal.get('evidence'), str):
        return {'accepted': False, 'reason': 'invalid_proposal'}
    if 'bean_id' in proposal and proposal.get('bean_id') not in {bean['id'] for bean in BEANS}:
        return {'accepted': False, 'reason': 'invalid_proposal'}
    return None


async def restart_from_tool(live, event, *, connection=None):
    lock = getattr(live, '_omni_selection_lock', None)
    if lock is None:
        lock = live._omni_selection_lock = asyncio.Lock()
    async with lock:
        return await _restart_from_tool(live, event, connection)


async def _restart_from_tool(live, event, connection):
    proposal = event.get('arguments')
    current = getattr(live, '_omni_latest_input', None)
    key = source_key(event)
    if (not getattr(live, 'active', False) or not current or key is None
            or current.get('connection') is not connection or current.get('epoch') != live.epoch
            or key != current.get('key')):
        return {'accepted': False, 'reason': 'stale_input'}
    invalid = _restart_argument_error(proposal)
    if invalid:
        return invalid
    identifier = proposal.get('bean_id')
    raw, supplied, evidence = current.get('text'), proposal.get('transcript'), proposal.get('evidence')
    if verbatim_text(supplied) != verbatim_text(raw):
        return {'accepted': False, 'reason': 'transcript_mismatch'}
    if not verbatim_text(evidence) or verbatim_text(evidence) not in verbatim_text(raw):
        return {'accepted': False, 'reason': 'unsupported_evidence'}
    existing = current.get('last_operation')
    if _same_restart(existing, identifier):
        return existing
    offer = _valid_restart_offer(live)
    if not semantic_restart_allowed(raw, evidence, identifier, offered=offer):
        log = getattr(live, 'log_voice_session', None)
        if callable(log):
            log('omni_restart', source='native_tool', accepted=False, reason='unsupported_evidence')
        return {'accepted': False, 'reason': 'unsupported_evidence'}
    if not callable(getattr(live, 'restart_cup', None)):
        return {'accepted': False, 'reason': 'state_changed'}
    accepted = await live.restart_cup(identifier, epoch=current['epoch'], turn=current['turn'], source='voice')
    if current is not getattr(live, '_omni_latest_input', None) or current.get('epoch') != live.epoch:
        return {'accepted': False, 'reason': 'stale_input'}
    live._omni_restart_offer = None
    if identifier is None:
        reply = '已重开新杯并回到选豆。简短告诉用户已重新开始，问今天想喝哪支咖啡。'
    else:
        reply = '已重开新杯并选好新豆。简短确认新豆名一次，然后只给出这一步：' + brew_instruction(live)
    if not accepted:
        reply = '这杯没有重开。不要说已经重新开始。'
    result = operation_receipt(
        live, accepted=bool(accepted), reason='restarted' if accepted else 'state_changed',
        operation='restart_cup', bean=getattr(live, 'selected_bean', None), terminal=True,
        reply_instruction=reply)
    remember_operation(live, current, result)
    log = getattr(live, 'log_voice_session', None)
    if callable(log):
        log('omni_restart', source='native_tool', accepted=bool(accepted),
            reason=result['reason'], bean_id=identifier)
    return result


def _confirm_argument_error(proposal):
    if not isinstance(proposal, dict):
        return {'accepted': False, 'reason': 'invalid_proposal'}
    # Older connections may include transcript and evidence. They are diagnostic only.
    if set(proposal) - {'action', 'round_number', 'transcript', 'evidence'}:
        return {'accepted': False, 'reason': 'invalid_proposal', 'detail': 'unexpected_parameter'}
    action = proposal.get('action')
    if not isinstance(action, str) or action not in CONFIRM_PHASES:
        return {'accepted': False, 'reason': 'invalid_proposal', 'detail': 'unknown_action'}
    if action in ('pour_started', 'pour_ended'):
        number = proposal.get('round_number')
        if type(number) is not int or number < 1:
            return {'accepted': False, 'reason': 'invalid_proposal', 'detail': 'pour_round_required'}
    elif 'round_number' in proposal:
        return {'accepted': False, 'reason': 'invalid_proposal', 'detail': 'unexpected_round'}
    return None


async def confirm_from_tool(live, event, *, connection=None):
    lock = getattr(live, '_omni_selection_lock', None)
    if lock is None:
        lock = live._omni_selection_lock = asyncio.Lock()
    async with lock:
        result = await _confirm_from_tool(live, event, connection)
        if callable(getattr(live, 'log_voice_session', None)):
            args = event.get('arguments')
            args = args if isinstance(args, dict) else {}
            live.log_voice_session('omni_confirmation', source='native_tool', accepted=result['accepted'],
                                   reason=result['reason'], detail=result.get('detail'), action=args.get('action'),
                                   round=args.get('round_number'), call_id=event.get('call_id'))
        return result


async def _confirm_from_tool(live, event, connection):
    proposal = event.get('arguments')
    current = getattr(live, '_omni_latest_input', None)
    key = source_key(event)
    dup_keys = getattr(live, '_omni_duplicate_keys', None) or {}
    effective_key = dup_keys.get(key, key)
    if (not getattr(live, 'active', False) or not current or key is None
            or current.get('connection') is not connection or current.get('epoch') != live.epoch
            or effective_key != current.get('key')):
        return {'accepted': False, 'reason': 'stale_input'}
    invalid = _confirm_argument_error(proposal)
    if invalid:
        return invalid
    action = proposal['action']
    number = proposal.get('round_number')
    if live.choosing_bean:
        result = operation_receipt(
            live, accepted=False, reason='bean_not_selected', operation='confirm_step', bean=None,
            terminal=True, reply_instruction='还没有提交咖啡豆。不要确认冲煮步骤。')
        return remember_operation(live, current, result)
    if current.get('confirmed_action') == action:
        existing = current.get('last_operation')
        if (isinstance(existing, dict) and existing.get('accepted') and existing.get('operation') == 'confirm_step'
                and existing.get('confirmed_action', action) == action):
            return existing
        instruction = brew_instruction(live)
        result = operation_receipt(
            live, accepted=True, reason='confirmed', operation='confirm_step',
            bean=getattr(live, 'selected_bean', None), terminal=True, next_instruction=instruction,
            confirmed_action=action, confirmation_source='user',
            reply_instruction=('这是用户口头确认，不是视觉确认。禁止说“看到”、“看见”或“画面确认”，'
                               '不要复述已完成的动作，只说当前下一步：' + instruction))
        return remember_operation(live, current, result)
    text = current.get('text') or ''
    if (direct_json_media() and re.search(r'可以了吗|可以吗|行不行|对不对|对吗|看得[到见]吗|怎么样|什么情况|什么状态', text)
            and not spoken_confirmation.report(text, live.coach.phase.value)):
        return {'accepted': False, 'reason': 'question_about_step', 'terminal': True,
                'reply_instruction': '用户在提问。直接回答刚才的问题；画面不清楚就说明，不推进步骤。'}
    step_scope = current.get('step_scope')
    phase = getattr(getattr(getattr(live, 'coach', None), 'phase', None), 'value', None)
    instruction = brew_instruction(live)
    raw_round = proposal.get('round_number') if isinstance(proposal, dict) else None
    if _step_already_completed(live, action, raw_round):
        current['confirmed_action'] = action
        result = operation_receipt(
            live, accepted=True, reason='already_confirmed', operation='confirm_step',
            bean=getattr(live, 'selected_bean', None), terminal=True, next_instruction=instruction,
            confirmed_action=action, confirmation_source='user',
            reply_instruction=('这一步已经确认完成了，直接自然衔接到当前下一步：' + instruction))
        return remember_operation(live, current, result)
    if step_scope and not omni_preparation.same_scope(step_scope, omni_preparation.scope(live, connection)):
        return {'accepted': False, 'reason': 'step_not_applicable', 'detail': 'step_changed_since_input',
                'next_instruction': instruction, 'reply_instruction': '步骤已经更新，只提示当前动作：' + instruction}
    relaxed_prep_catchup = (
        phase in ('paper', 'rinse', 'discard_rinse')
        and action in ('paper_placed', 'paper_rinsed', 'rinse_discarded',
                       'rinse_prepared', 'dripper_returned', 'prep_ready', 'grounds_added')
    )
    out_of_order = (getattr(live, 'stage_live', False) and action != STAGE_REPORT_ACTION.get(phase)
                    and not relaxed_prep_catchup
                    and not (phase in ('first_pour', 'next_pour') and action == 'pour_ended'))
    if out_of_order or phase not in CONFIRM_PHASES.get(action, ()):
        result = operation_receipt(
            live, accepted=False, reason='step_not_applicable', operation='confirm_step',
            bean=getattr(live, 'selected_bean', None), terminal=True, next_instruction=instruction,
            reply_instruction=STEP_REJECTION + instruction)
        return remember_operation(live, current, result)
    if action in ('pour_started', 'pour_ended'):
        expected = live.coach.pour_count + int(live.coach.pour_started is None)
        if number != expected or number > live.coach.recipe.pours:
            return {'accepted': False, 'reason': 'step_not_applicable', 'detail': 'unexpected_pour_round',
                    'next_instruction': instruction}
    accepted = accept_step_report(live, action, turn_id=current['turn'], round_number=number, model_confirmed=True)
    if current is not getattr(live, '_omni_latest_input', None) or current['epoch'] != live.epoch:
        return {'accepted': False, 'reason': 'stale_input'}
    if not accepted:
        instruction = brew_instruction(live)
        result = operation_receipt(
            live, accepted=False, reason='step_not_applicable', operation='confirm_step',
            bean=getattr(live, 'selected_bean', None), terminal=True, next_instruction=instruction,
            reply_instruction=STEP_REJECTION + instruction)
        return remember_operation(live, current, result)
    current['confirmed_action'] = action
    instruction = brew_instruction(live)
    new_phase = getattr(getattr(getattr(live, 'coach', None), 'phase', None), 'value', None)
    if getattr(live, 'stage_live', False) and new_phase in ('first_pour', 'next_pour', 'drawdown'):
        reply_inst = (
            '这是用户口头确认，不是视觉确认。禁止说“看到”、“看见”或“画面确认”，'
            '只用极简两三个字确认已完成（如“好，完成。”），不要提前复述下一步注水或滴滤指引，系统会紧接着播报下一步。'
        )
    else:
        reply_inst = (
            '这是用户口头确认，不是视觉确认。禁止说“看到”、“看见”或“画面确认”，'
            '不要复述已完成的动作，顺着用户的话用自己自然亲切的一句口语引出下面这个下一步目标（保留关键数字，不要机械照念，也不要拆成两句或在句尾追加“放好了跟我说”）：' + instruction
        )
    result = operation_receipt(
        live, accepted=True, reason='confirmed', operation='confirm_step',
        bean=getattr(live, 'selected_bean', None), terminal=True, next_instruction=instruction,
        confirmed_action=action, confirmation_source='user',
        reply_instruction=reply_inst)
    remember_operation(live, current, result)
    publish = getattr(live, 'publish', None)
    if callable(publish):
        await publish()
    return result


_ROLLBACK_CUE = re.compile(r'还没|没(?:有)?倒|没(?:有)?加|没(?:有)?放|没(?:有)?润|退回|回撤|回到|跳太快|跳过了')
_ROLLBACK_BLOCK = re.compile(
    r'如果|假如|建议|推荐|要不要|是不是|[?？]|吗|说过|他说|她说|你说|[“”"「」《》]')

_UNDONE_PREPARATION = {
    'dripper': r'(?:放|架|装)(?:好|稳|上)?(?:这个|那个)?滤杯',
    'paper': r'(?:放|装|铺)(?:好|上|入|进)?(?:这个|那个)?滤纸',
    'rinse': r'(?:润湿?|冲湿|打湿)(?:好)?滤纸',
    'discard_rinse': r'倒(?:掉|完)?(?:分享壶里的)?润纸水',
    'grounds': r'(?:加|放|倒)(?:入|进|好)?咖啡粉',
}


def preparation_correction(text, heard_phase=None):
    """Extract a standalone first-person denial, even next to a separate question."""
    if not isinstance(text, str) or _REPORT_SPAN.search(text) or re.search(
            r'如果|假如|假设|建议|推荐|要不要|昨天|上次|[“”"「」『』《》]', text):
        return None
    order = (*ROLLBACK_PHASES, 'first_pour')
    clause = addressed_main_clause(text).strip('。！! ')
    if heard_phase in order[1:] and re.fullmatch(r'(?:请你?|帮我)?(?:退回|回撤|回到)(?:到)?(?:上一(?:个)?(?:步|步骤|节点)|一步)', clause):
        return order[order.index(heard_phase) - 1], clause
    for part in re.finditer(r'([^，,。.!！?？；;]+)([，,。.!！?？；;]|$)', text):
        clause = part[1].strip()
        if part[2] in ('?', '？'):
            continue
        for phase, action in _UNDONE_PREPARATION.items():
            if re.fullmatch(r'(?:我(?:他妈)?|我这边)?(?:还|都还)?没(?:有)?' + action + r'(?:呢|啊|呀|啦)?', clause):
                return phase, clause
    return None


def rollback_cue(text):
    """A present rollback or 'not yet' report, not a question, plan, quote, or recommendation."""
    if not isinstance(text, str) or not text.strip():
        return False
    if _ROLLBACK_BLOCK.search(text):
        return False
    if re.search(r'准备|打算', text) and not re.search(r'还没|没(?:有)?(?:倒|加|放|润)', text):
        return False
    return _ROLLBACK_CUE.search(text) is not None


def _rollback_phase(live):
    if getattr(live, 'choosing_bean', False):
        return 'choose_bean'
    return getattr(getattr(getattr(live, 'coach', None), 'phase', None), 'value', None)


def _rollback_reject(live, reason, *, reply=None):
    instruction = ''
    coach = getattr(live, 'coach', None)
    if coach is not None and hasattr(coach, 'pending_actions'):
        instruction = brew_instruction(live)
    if reply is None:
        reply = '不能退回这一步。只说当前步骤：' + instruction
    return {'accepted': False, 'reason': reason, 'operation': 'rollback_step',
            'phase': _rollback_phase(live), 'instruction': instruction, 'terminal': True,
            'reply_instruction': reply}


def _rollback_argument_error(proposal):
    if not isinstance(proposal, dict) or set(proposal) != {'target_phase', 'transcript', 'evidence'}:
        return 'invalid_proposal'
    if proposal.get('target_phase') not in ROLLBACK_PHASES:
        return 'invalid_proposal'
    if not isinstance(proposal.get('transcript'), str) or not isinstance(proposal.get('evidence'), str):
        return 'invalid_proposal'
    return None


async def rollback_from_tool(live, event, *, connection=None):
    lock = getattr(live, '_omni_selection_lock', None)
    if lock is None:
        lock = live._omni_selection_lock = asyncio.Lock()
    async with lock:
        return await _rollback_from_tool(live, event, connection)


async def _rollback_from_tool(live, event, connection):
    proposal = event.get('arguments')
    current = getattr(live, '_omni_latest_input', None)
    key = source_key(event)
    if (not getattr(live, 'active', False) or not current or key is None
            or current.get('connection') is not connection or current.get('epoch') != live.epoch
            or key != current.get('key')):
        return _rollback_reject(live, 'stale_input')
    invalid = _rollback_argument_error(proposal)
    if invalid:
        return remember_operation(live, current, _rollback_reject(live, invalid))
    target = proposal['target_phase']
    raw, supplied, evidence = current.get('text'), proposal.get('transcript'), proposal.get('evidence')
    if verbatim_text(supplied) != verbatim_text(raw):
        return remember_operation(live, current, _rollback_reject(live, 'transcript_mismatch'))
    if not verbatim_text(evidence) or verbatim_text(evidence) not in verbatim_text(raw):
        return remember_operation(live, current, _rollback_reject(live, 'unsupported_evidence'))
    correction = preparation_correction(raw, current.get('heard_phase'))
    if correction:
        supported = correction[0] == target and (verbatim_text(evidence) == verbatim_text(raw)
                    or (verbatim_text(evidence) in correction[1] and rollback_cue(evidence)))
    else:
        supported = rollback_cue(raw) and rollback_cue(evidence)
    if not supported:
        return remember_operation(live, current, _rollback_reject(live, 'unsupported_evidence'))
    if getattr(live, 'choosing_bean', False):
        return remember_operation(live, current, _rollback_reject(
            live, 'bean_not_selected', reply='还没有提交咖啡豆。不要退回冲煮步骤。'))
    existing = current.get('last_operation')
    if (isinstance(existing, dict) and existing.get('accepted') is True
            and existing.get('operation') == 'rollback_step' and existing.get('reason') == 'rolled_back'
            and existing.get('phase') == target):
        return existing
    turn = current.get('turn')
    rollback = getattr(live, 'rollback_brew_step', None)
    if not isinstance(turn, str) or not turn or not callable(rollback):
        return remember_operation(live, current, _rollback_reject(live, 'state_changed'))
    accepted = await rollback(target, turn_id=turn, transcript=raw, evidence=evidence)
    if current is not getattr(live, '_omni_latest_input', None) or current.get('epoch') != live.epoch:
        return _rollback_reject(live, 'stale_input')
    if not accepted:
        result = _rollback_reject(live, 'step_not_applicable')
        log = getattr(live, 'log_voice_session', None)
        if callable(log):
            log('brew_rollback', accepted=False, reason='step_not_applicable')
        return remember_operation(live, current, result)
    instruction = brew_instruction(live)
    result = {'accepted': True, 'reason': 'rolled_back', 'operation': 'rollback_step',
              'phase': target, 'instruction': instruction, 'next_instruction': instruction,
              'terminal': True, 'reply_instruction': '步骤已退回。只引导当前这一步：' + instruction}
    return remember_operation(live, current, result)


def source_key(event):
    identity = event.get('source_identity', event)
    if not isinstance(identity, dict):
        return None
    keys = ('epoch', 'configuration_revision', 'input_revision')
    values = tuple(identity.get(key) for key in keys)
    return values if all(type(value) is int for value in values) else None


class VideoInput:
    """Allow one bootstrap frame, followed by bounded live camera frames."""
    def __init__(self, enabled):
        self.enabled = enabled
        self.bootstrap_sent = False
        self.last_capture = 0
        self.last_arrival = None

    def allow(self, value, *, updated, ready, now, wmp2=False):
        if value['type'] != 'input_video_frame.append':
            if not ready:
                raise ValueError('Omni media is not ready')
            return True
        if not self.enabled or not updated:
            raise ValueError('Camera input is not enabled')
        stamp = value['capture_us']
        if not ready:
            if not self.bootstrap_sent:
                if (not wmp2 and stamp != 0) or stamp < 0:
                    raise ValueError('Only one bootstrap frame is allowed')
                self.bootstrap_sent = True
                self.last_arrival = now
                self.last_capture = stamp
                return True
            if not wmp2:
                raise ValueError('Only one bootstrap frame is allowed')
            if self.last_arrival is not None and (stamp <= self.last_capture or now - self.last_arrival < .15):
                return False
            self.last_arrival, self.last_capture = now, stamp
            return True
        # WMP2 starts its media timeline when the encoder is attached, so the
        # first live H.264 frame can legitimately have timestamp zero.  Keep
        # rejecting zero/duplicate timestamps once a live frame was accepted.
        if self.last_arrival is not None and stamp <= self.last_capture:
            return False
        # Allow 2 Hz (0.42s) for WMP2 live video and 1 Hz (0.9s) for legacy JSON frames.
        min_gap = 0.42 if wmp2 else 0.9
        if self.last_arrival is not None and now - self.last_arrival < min_gap:
            return False
        self.last_arrival, self.last_capture = now, stamp
        return True


class GuidanceGate:
    """Bind a phase answer to its committed input and fresh tool result."""
    CANCEL_ERROR_WINDOW = 5

    def __init__(self, *, filter_replies=True):
        self.filter_replies = filter_replies
        self.inputs = {}
        self.checked = {}
        self.blocked = set()
        self.responses = {}
        self.current_response = None
        self.current_epoch = None
        self.cancelled = set()
        self.pending_cancels = {}
        self.sentences = {}
        self.bean_mentions = {}
        self.tools = {}
        self.terminal = {}
        self.terminal_reads = {}
        self.done_responses = set()
        self.soft_suppressed = set()
        self.recovery_required = False

    def response_key(self, event):
        if event.get('response_id'):
            return event['response_id']
        if self.current_response:
            if self.responses.get(self.current_response) == source_key(event):
                return self.current_response
            if (isinstance(self.current_response, str)
                    and self.current_response.startswith('workflow-')
                    and event.get('epoch') == self.current_epoch):
                return self.current_response
        return source_key(event)

    def _remember(self, live, event, result):
        current = getattr(live, '_omni_latest_input', None)
        if (isinstance(current, dict) and result.get('operation')
                and current.get('key') == source_key(event)):
            current['last_operation'] = result
        return result

    def _release_verified(self, live, event):
        key = source_key(event)
        if key in self.inputs:
            required, _old = self.inputs[key]
            self.inputs[key] = (required, self.phase(live))
        self.note_tool(live, event)

    def terminal_result(self, live, result, event):
        result = dict(result)
        if result.get('operation') == 'restart_cup':
            self.note_tool(live, event)
            result['terminal'] = True
            result['choosing_bean'] = bool(getattr(live, 'choosing_bean', False))
            if result.get('accepted'):
                result['bean'] = getattr(live, 'selected_bean', None)
                result['phase'] = 'choose_bean' if live.choosing_bean else live.coach.phase.value
                source = source_key(event)
                if source in self.inputs:
                    self.inputs[source] = (False, self.phase(live))
            return self._remember(live, event, result)
        if result.get('accepted') is True and result.get('operation') == 'confirm_step':
            self._release_verified(live, event)
            instruction = result.get('next_instruction') or brew_instruction(live)
            result.update(terminal=True, choosing_bean=False, next_instruction=instruction,
                          reply_instruction=result.get('reply_instruction') or (
                              '步骤已更新。只说当前动作：' + instruction))
            return self._remember(live, event, result)
        if result.get('operation') == 'rollback_step':
            instruction = result.get('instruction') or result.get('next_instruction') or brew_instruction(live)
            if result.get('accepted') is True:
                self._release_verified(live, event)
            else:
                self.note_tool(live, event)
            lead = '步骤已退回。只引导当前这一步：' if result.get('accepted') else '不能退回这一步。只说当前步骤：'
            result.update(terminal=True, instruction=instruction, next_instruction=instruction,
                          reply_instruction=result.get('reply_instruction') or (lead + instruction))
            return self._remember(live, event, result)
        if result.get('accepted') is True:
            self.note_tool(live, event)
            if result.get('reason') == 'replaced':
                return self._remember(live, event, {**result, 'terminal': True, 'choosing_bean': False,
                        'reply_instruction': change_acknowledgement(live.selected_bean)})
            instruction = (brew_instruction(live) if getattr(live,'omni_stage',False)
                           else spoken_confirmation.next_instruction(live.coach))
            mentioned = bool(self.bean_mentions.get(self.response_key(event)))
            return self._remember(live, event, {**result, 'terminal': True, 'choosing_bean': live.choosing_bean,
                    'next_instruction': instruction,
                    'reply_instruction': _select_bean_reply_instruction(live, instruction, mentioned=mentioned)})
        if result.get('accepted') is not False:
            return result
        if result.get('reason') == 'grounds_already_added' or (
                result.get('operation') == 'replace_bean' and result.get('accepted') is False):
            reply = result.get('reply_instruction') or GROUNDS_REJECTION
            result.update(terminal=True, bean=result.get('bean', getattr(live, 'selected_bean', None)),
                          choosing_bean=False, reply_instruction=reply)
            self.note_tool(live, event)
            return self._remember(live, event, result)
        if result.get('reason') == 'step_not_applicable':
            instruction = result.get('next_instruction') or brew_instruction(live)
            result.update(terminal=True, choosing_bean=False, next_instruction=instruction,
                          reply_instruction=result.get('reply_instruction') or (STEP_REJECTION + instruction))
            self.note_tool(live, event)
            return self._remember(live, event, result)
        if result.get('reason') == 'question_about_step':
            return self._remember(live, event, result)
        if event.get('name') == CONFIRM_TOOL_NAME and not live.choosing_bean:
            instruction = brew_instruction(live)
            result.update(terminal=True, next_instruction=instruction,
                          reply_instruction='本次提交未成功。只说明当前步骤：' + instruction)
            return self._remember(live, event, result)
        if result.get('reason') == 'bean_not_selected':
            result.update(terminal=True, choosing_bean=True,
                          reply_instruction=result.get('reply_instruction') or '还没有提交咖啡豆。不要确认冲煮步骤。')
            return self._remember(live, event, result)
        if not live.choosing_bean:
            current = getattr(live, '_omni_latest_input', None) or {}
            selected = live.selected_bean
            if (selected and current.get('key') == source_key(event)
                    and current.get('committed_bean_id') == selected['id']):
                # A misquoted tool call cannot change this cup. Supply the
                # independent successful fast-path receipt for the SAME turn.
                instruction = (brew_instruction(live) if getattr(live,'omni_stage',False)
                           else spoken_confirmation.next_instruction(live.coach))
                brief = change_acknowledgement(selected) if current.get('replacement') else (
                    '只简短确认豆名并说：' + instruction)
                return {**result, 'terminal': True, 'bean': selected, 'selection_status': 'committed',
                        'choosing_bean': False, 'next_instruction': instruction,
                        'reply_instruction': '服务器已提交豆款。不要再询问选豆或介绍风味，' + brief}
            return {**result, 'terminal': True, 'bean': selected,
                    'choosing_bean': False, 'reply_instruction': '本杯已选豆，不要重新询问选豆。只按当前已提交豆款和步骤自然回答一次。'}
        current = getattr(live, '_omni_latest_input', None)
        candidate = None
        if (result.get('reason') != 'stale_input' and current
                and current.get('key') == source_key(event) and current.get('epoch') == live.epoch):
            text = bean_language(current.get('text', ''))
            candidate_ids = bean_ids_in(text)
            candidates = [bean for bean in BEANS if bean['id'] in candidate_ids]
            if (len(candidates) == 1
                    and getattr(live, 'bean_proposal', None) == candidates[0]['id']
                    and semantic_choice_allowed(current['text'], current['text'], candidates[0]['id'])):
                candidate = candidates[0]
            if not candidate and result.get('detail') in ('evidence_not_in_transcript', 'recommendation_target_mismatch', 'no_supported_order'):
                heard = (current.get('heard_offer') or {}).get('bean_id')
                candidate = next((bean for bean in BEANS if bean['id'] == heard), None)
        question = ('就选' + candidate['name'] + '，可以吗？' if candidate else bean_dialogue.OPENING)
        result.update(terminal=True, choosing_bean=live.choosing_bean,
                      reply_instruction='不要继续调用工具，不要称已选好或开始冲煮。只问一次：' + question)
        return result

    async def dispatch_tool(self, live, event, *, connection):
        response_key = self.response_key(event)
        workflow_call = isinstance(response_key, str) and response_key.startswith('workflow-')
        key = (('workflow', response_key, id(connection)) if workflow_call
               else (source_key(event) or response_key, id(connection)))
        name = event.get('name')
        counts = self.tools.setdefault(key, {})
        counts[name] = counts.get(name, 0) + 1
        terminal = self.terminal.get(key)
        if counts[name] > 1 or terminal:
            if terminal:
                self.terminal_reads[key] = self.terminal_reads.get(key, 0) + 1
            if self.filter_replies and (counts[name] > 2 or self.terminal_reads.get(key, 0) > 1):
                identifier = self.response_key(event)
                if isinstance(identifier, str):
                    self.blocked.add(identifier)
            return terminal or {'terminal': True, 'reason': 'tool_already_read',
                                'reply_instruction': '不要再调用工具，只依据本轮已有结果简短回答一次，然后等待用户。'}
        if name == CHOOSE_TOOL_NAME:
            result = self.terminal_result(live, await choose_from_tool(live, event, connection=connection), event)
            if result.get('terminal'):
                self.terminal[key] = result
        elif name == CONFIRM_TOOL_NAME:
            result = self.terminal_result(live, await confirm_from_tool(live, event, connection=connection), event)
            if result.get('terminal'):
                self.terminal[key] = result
        elif name == ROLLBACK_TOOL_NAME:
            result = self.terminal_result(live, await rollback_from_tool(live, event, connection=connection), event)
            if result.get('terminal'):
                self.terminal[key] = result
        elif name == RESTART_TOOL_NAME:
            result = self.terminal_result(live, await restart_from_tool(live, event, connection=connection), event)
            if result.get('terminal'):
                self.terminal[key] = result
        elif name == DEMONSTRATE_TOOL_NAME:
            arguments = event.get('arguments') if isinstance(event.get('arguments'), dict) else {}
            current = getattr(live, '_omni_latest_input', None)
            native_stage = getattr(live, 'omni_stage', False)
            if current and (source_key(event) != current.get('key') or current.get('epoch') != live.epoch
                            or current.get('connection') is not connection):
                resolved = None
            elif current and current.get('demo_stage'):
                resolved = current['demo_stage']
            elif native_stage:
                # A model-only call cannot stand in for a user's actual request.
                resolved = None
            else:
                resolved = await trigger_stage_demo(live, arguments.get('stage_id'), source='tool')
            result = {'ok': resolved is not None, 'stage_id': resolved,
                      'note': ('你自己已在屏幕上开始演示该手冲动作，请用第一人称简短口头配合讲解，例如“我这就给你演示一下……”，不要用第三人称说“让小熊演示”，也不要说自己没法演示。'
                               if resolved else '没有可演示的步骤。不要声称已经开始演示。')}
            if native_stage:
                instruction = current['demo_instruction'] if resolved else brew_instruction(live)
                result.update(terminal=True, phase=current['demo_phase'] if resolved else self.phase(live)[2],
                              reply_instruction=(
                                  '屏幕正在演示收到请求时的当前步骤。只说“我来演示这一步”，然后照读：'
                                  if resolved else '本轮未开始演示。只说明当前步骤：') + instruction)
                self.terminal[key] = result
            if resolved:
                self.note_tool(live, event)
        elif name == TOOL_NAME and event.get('arguments') in ({}, None):
            result = state(live)
            if workflow_call or getattr(live, '_omni_checkin_running', False):
                is_checkin = (
                    getattr(live, '_omni_checkin_running', False)
                    or (isinstance(response_key, str)
                        and response_key in getattr(live, '_omni_checkin_responses', ()))
                )
                pending_q = result.get('pending_user_question')
                if pending_q:
                    stored_q = getattr(live, '_omni_pending_user_question', None)
                    if isinstance(stored_q, dict):
                        stored_q['answered'] = True
                        _remember_handled_question(live, pending_q, stored_q.get('updated_at', time.monotonic()))
                    if result.get('phase') == 'wait':
                        reply_inst = (
                            f'用户刚才问了「{pending_q}」尚未得到回答。严禁保持沉默，现在直接开口用一句简短自然的话回答该问题，'
                            '并顺带提示继续等待闷蒸倒计时结束。'
                        )
                    elif result.get('checkin_prompt'):
                        reply_inst = (
                            f'用户刚才问了「{pending_q}」尚未得到回答。严禁保持沉默，请先用半句话简短回答该问题，'
                            f'紧接着顺势引导当前步骤：{result["checkin_prompt"]}'
                        )
                    else:
                        reply_inst = f'用户刚才问了「{pending_q}」尚未得到回答。严禁保持沉默，现在直接开口用一句简短自然的话回答该问题。'
                    result = {**result, 'reply_instruction': reply_inst}
                elif is_checkin and result.get('checkin_prompt'):
                    result = {
                        **result,
                        'reply_instruction': '已获取当前最新进度，严禁询问completed_steps里已完成的旧步骤，也严禁保持沉默。请把下面这个阶段目标转化成你自己轻松自然、口语化的一句话来引导用户，不要机械照念：' + result['checkin_prompt'],
                    }
                return result
            self.note_tool(live, event)
            current = getattr(live, '_omni_latest_input', None) or {}
            change = current.get('replacement')
            if change and current.get('key') == source_key(event) and change.get('accepted'):
                result.update(terminal=True, reply_instruction=change_acknowledgement(live.selected_bean))
                self.terminal[key] = result
            elif current.get('confirmed_action') and current.get('key') == source_key(event):
                result.update(terminal=True, confirmed_action=current['confirmed_action'],
                              reply_instruction='步骤已更新。只说当前动作：' + result['workflow']['next_action']['instruction'])
                self.terminal[key] = result
            elif (getattr(live, 'omni_stage', False) and not live.choosing_bean
                  and current.get('key') == source_key(event) and current.get('connection') is connection
                  and (question := _stage_question(current.get('text', '')))):
                # A read can precede a completion call when the user also asks what's next.
                result.update(reply_instruction='直接简短回复：' +
                              _native_question_reply(live, current['text'], question))
                self.inputs[current['key']] = (True, self.phase(live))
        else:
            result = {'terminal': True, 'error': 'Unknown coffee tool or invalid arguments',
                      'reply_instruction': '不要重复调用工具，请简短说明需要用户确认当前操作。'}
        if len(self.tools) > 128:
            old = next(iter(self.tools))
            self.tools.pop(old, None); self.terminal.pop(old, None); self.terminal_reads.pop(old, None)
        return result

    async def cancel_blocked(self, event, send):
        identifier = self.response_key(event)
        if identifier not in self.blocked or identifier in self.cancelled:
            return
        if identifier != self.current_response or event.get('epoch') != self.current_epoch:
            self.recovery_required = True
            return
        self.cancelled.add(identifier)
        self._expire_cancels()
        self.pending_cancels[identifier] = (self.current_epoch, time.monotonic())
        await send({'type': 'response.cancel', 'response_id': identifier})

    def _expire_cancels(self):
        cutoff = time.monotonic() - self.CANCEL_ERROR_WINDOW
        for identifier, (_, sent_at) in list(self.pending_cancels.items()):
            if sent_at < cutoff:
                del self.pending_cancels[identifier]

    def handle_cancel_error(self, event):
        if (event.get('type') != 'error'
                or event.get('message') != 'Cancellation targets a stale response'):
            return False
        # A native clear can precede this error. Keep the request briefly for correlation.
        self._expire_cancels()
        response, epoch = event.get('response_id'), event.get('epoch')
        for identifier, (owner_epoch, _) in self.pending_cancels.items():
            if (response is None or response == identifier) and (epoch is None or epoch == owner_epoch):
                del self.pending_cancels[identifier]
                return True  # Native ownership changed: reconnect instead of inventing ACKs.
        return False

    def phase(self, live):
        return (live.epoch, live.choosing_bean,
                live.coach.phase.value, live.coach.phase_since)

    def note_input(self, live, event):
        key = source_key(event)
        current = (event.get('record') or {}).get('current') or {}
        text = current.get('text', '')
        if key is None or key in self.inputs or not isinstance(text, str) or current.get('rejected') is not False:
            return
        text = re.sub(r'^(?:' + _ASSISTANT_VOCATIVE + r')[，,、：:\s]+', '', text.strip(), count=1)
        current_input = getattr(live, '_omni_latest_input', None) or {}
        receipt = current_input.get('last_operation') if current_input.get('key') == key else None
        heard_phase = current_input.get('heard_phase') if current_input.get('key') == key else None
        if not isinstance(heard_phase, str):
            heard_phase = None if getattr(live, 'choosing_bean', False) else getattr(
                getattr(getattr(live, 'coach', None), 'phase', None), 'value', None)
        restarted = isinstance(receipt, dict) and receipt.get('operation') == 'restart_cup' and receipt.get('accepted') is True
        change_request = bool(replacement_command(text) or replacement_target_id(text) or restart_command(text))
        knowledge_qa = bool(_KNOWLEDGE_OR_WHY_QUESTION.search(text) and not _BREW_VISUAL_QUERY.search(text))
        native_question = getattr(live, 'omni_stage', False) and _stage_question(text)
        required = (not restarted and not live.choosing_bean and (
            bool(spoken_confirmation.report(text, heard_phase)) or change_request
            or (bool(focused_question.topic(text)) and not knowledge_qa)
            or native_question
            or bool(re.search(r'接下来|下一步|现在.*(?:做|步骤|进度)|(?:看一下|看看)(?:当前|现在|进度|状态)?[？?。]*$', text))))
        if len(self.inputs) >= 128:
            old = next(iter(self.inputs))
            self.inputs.pop(old, None)
            self.checked.pop(old, None)
        self.inputs[key] = (required, self.phase(live))
        if current_input.get('key') == key and current_input.get('demo_stage'):
            # committed() has already started the authoritative, phase-locked
            # browser demonstration for this exact native input.  Treat that
            # server receipt like the matching demonstrate_brew_step result.
            self.checked[key] = self.phase(live)
        if current_input.get('key') == key and (current_input.get('confirmed_action') or (
                receipt and receipt.get('operation') == 'rollback_step' and receipt.get('accepted'))):
            # The fast path already advanced this step from the user's own report.
            self.checked[key] = self.phase(live)

    def note_tool(self, live, event):
        key = source_key(event)
        if key is not None:
            self.checked[key] = self.phase(live)

    def allow(self, live, event):
        identifier = event.get('response_id')
        checkin_responses = getattr(live, '_omni_checkin_responses', ())
        checkin_turn = isinstance(identifier, str) and identifier in checkin_responses
        # coffee-guide speaks the step it is watching. That proactive turn has
        # no coffee_state read, and its wording must not be treated as a skip.
        workflow_guidance = (isinstance(identifier, str) and identifier.startswith('workflow-')
                             and not getattr(live, 'choosing_bean', False))
        if identifier in self.blocked and event.get('type') in (
                'response.utterance', 'response.audio.delta', 'response.audio.done',
                'response.lip.delta', 'response.lip.failed'):
            return False
        key = source_key(event)
        if event.get('type') == 'response.created' and isinstance(identifier, str):
            self.current_response = identifier
            self.current_epoch = event.get('epoch')
            self.responses[identifier] = key
            if len(self.responses) > 128:
                self.responses.pop(next(iter(self.responses)))
        if event.get('type') == 'response.done' and isinstance(identifier, str):
            if len(self.done_responses) >= 128:
                self.done_responses.clear()
            self.done_responses.add(identifier)
        if event.get('type') != 'response.utterance' or not self.filter_replies:
            return True
        key = key or self.responses.get(identifier)
        current_input = getattr(live, '_omni_latest_input', None) or {}
        native_stage = getattr(live, 'omni_stage', False) and not live.choosing_bean
        request_text = (current_input.get('text') if key is not None and current_input.get('key') == key
                        and current_input.get('epoch') == live.epoch and not workflow_guidance else None)
        question = _stage_question(request_text) if native_stage else None
        demo_phase = current_input.get('demo_phase') if native_stage and request_text else None
        text = event.get('text')
        if isinstance(text, str):
            clauses = [re.sub(r'[\s，,、：:。！？!?；;]+', '', part)
                       for part in re.split(r'[。！？!?；;\n]', text)]
            clauses = [part for part in clauses if len(part) >= 8]
            seen = self.sentences.setdefault(identifier, set())
            preamble = bool(re.search(r'(?:让我|我来|我帮你|好的我来|好我来).{0,5}(?:检查|确认|看看|看一下).{0,8}(?:状态|进度|这杯)', text))
            false_setup = (not workflow_guidance and live.choosing_bean and not re.search(r'选好后|确认后|如果|等你|一般|通常|例如|建议|还不能|不要|不能|先别|[？?]', text)
                           and bool(re.search(
                r'(?:先把|请把|把).{0,18}(?:滤杯|分享壶|滤纸|咖啡粉).{0,10}(?:放稳|架|放到|摆好|放好|润湿|加入)|'
                r'(?:咱们|我们|现在|开始).{0,5}(?:开始冲煮|开始摆|摆好器具)', text)))
            selected = getattr(live, 'selected_bean', None)
            wrong_change = False
            if isinstance(selected, dict):
                for sentence in re.split(r'[。！!\n]', text):
                    if re.search(r'[?？]|吗|呢|如果|建议|会|想换|要换|能换|不能|不换|别换|没换|尚未|还没', sentence):
                        continue
                    switch = re.search(r'(?:换成|换回|换了|改成|改为|换好了|换|改)', sentence)
                    target_text = sentence[switch.end():] if switch else ''
                    targets = bean_ids_in(target_text)
                    if switch and targets and targets != [selected['id']]:
                        wrong_change = True
            failed_claim = claims_failed_replacement(live, text)
            grounded_answer = (question == 'evidence' and isinstance(request_text, str) and
                               text.strip() == _native_question_reply(live, request_text, question, display=True))
            skipped = (not grounded_answer and not workflow_guidance and not checkin_turn
                       and unverified_skip(live, text, demo_phase=demo_phase, dose_reply=question == 'dose'))
            stale_checkin = False
            if (checkin_turn or (workflow_guidance and getattr(live, '_omni_checkin_running', False))):
                called_state = any(
                    isinstance(k, tuple) and len(k) == 3 and k[0] == 'workflow' and k[1] == identifier
                    and TOOL_NAME in tool_map
                    for k, tool_map in self.tools.items()
                )
                if not called_state and _stale_checkin_utterance(live, text):
                    stale_checkin = True
                    cur_phase = _coach_phase_name(live)
                    prompt = checkin_prompt_for(live, attempt=1)
                    if cur_phase and prompt:
                        live._omni_pending_workflow_reminder = (getattr(live, 'epoch', 0), cur_phase, prompt)
            policy_violation = preamble or false_setup or wrong_change or failed_claim or skipped or stale_checkin
            duplicate_clause = any(clause in seen for clause in clauses)
            if policy_violation or duplicate_clause:
                if isinstance(identifier, str):
                    if not policy_violation and (
                            identifier in self.done_responses or (event.get('utterance_id') and bool(seen))):
                        if len(self.soft_suppressed) >= 128:
                            self.soft_suppressed.clear()
                        self.soft_suppressed.add(identifier)
                    else:
                        self.blocked.add(identifier)
                return False
            seen.update(clauses)
            if bean_ids_in(text):
                self.bean_mentions[identifier] = True
            if len(self.sentences) > 128:
                old = next(iter(self.sentences))
                self.sentences.pop(old); self.bean_mentions.pop(old, None)
        receipt = current_input.get('last_operation') if isinstance(current_input.get('last_operation'), dict) else {}
        restarted = (receipt.get('operation') == 'restart_cup' and receipt.get('accepted') is True
                     and current_input.get('key') == key)
        if live.choosing_bean and premature_selection(event.get('text')) and not restarted:
            if isinstance(identifier, str):
                self.blocked.add(identifier)
            return False
        required = self.inputs.get(key)
        # A missed tool call need not silence a fully attributable, safe
        # answer. Exact current guidance and an honest uncertainty statement
        # can be checked directly after the step-mismatch gate above.
        verified_text = False
        if native_stage and question and required and required[1] == self.phase(live) and isinstance(text, str):
            instruction = brew_instruction(live)
            verified_text = (
                question == 'dose' and bool(_SPOKEN_DOSE.search(text))
                or question != 'dose' and bool(instruction and instruction in text)
                or question == 'evidence' and (grounded_answer or bool(_UNCERTAIN_VISUAL_ANSWER.search(text)))
            )
        if required and required[0] and not restarted and not workflow_guidance and not checkin_turn and (
                required[1] != self.phase(live) or self.checked.get(key) != self.phase(live) and not verified_text):
            if isinstance(identifier, str):
                self.blocked.add(identifier)
            return False
        return True


class PlaybackInterruption:
    """Keep local pause provisional until native input and output ownership agree."""
    def __init__(self):
        self.epoch = None
        self.active = None
        self.published = None
        self.current = None
        self.pending = None
        self.capture_end = 0
        self.onset_sample = 0
        self.verified = False
        self.retired = set()
        self.done_responses = set()

    def _retire(self, event):
        """Remember response ids whose playback the upstream has cleared."""
        ids = event.get('response_ids')
        if not isinstance(ids, list):
            single = event.get('response_id')
            ids = [single] if isinstance(single, str) and single else []
        for item in ids:
            if isinstance(item, str) and item:
                self.retired.add(item)
        while len(self.retired) > 256:
            self.retired.pop()

    def capture(self, value):
        if value.get('type') == 'input_audio_buffer.append':
            self.capture_end = value['start_sample'] + len(base64.b64decode(value['audio'])) // 2

    def capture_wmp2(self, packet):
        """Track the paired Opus timeline in the same 16 kHz sample clock."""
        end_ms = packet['media_timestamp_ms'] + packet['duration_ms']
        self.capture_end = max(self.capture_end, int(round(end_ms * 16)))

    def observe(self, event):
        kind, epoch = event.get('type'), event.get('epoch')
        # Viseme frames never own playback. Retired ids are dropped in from_service.
        if kind in ('response.lip.delta', 'response.lip.failed'):
            return
        response, utterance = event.get('response_id'), event.get('utterance_id')
        if kind in ('session.created', 'session.ready') and type(epoch) is int:
            if kind == 'session.created' or (self.epoch is not None and epoch != self.epoch):
                self.done_responses.clear()
            self.epoch = epoch
        if kind in ('playback.clear', 'error'):
            if kind == 'playback.clear':
                self._retire(event)
                if type(epoch) is int and self.epoch is not None and epoch != self.epoch:
                    self.done_responses.clear()
            self.active = self.published = self.current = None
            self.verified = False
        if kind == 'response.created' and epoch == self.epoch:
            self.current = response
        elif kind == 'response.done' and isinstance(response, str) and response:
            self.done_responses.add(response)
            while len(self.done_responses) > 256:
                self.done_responses.pop()
        elif kind == 'response.utterance' and epoch == self.epoch:
            self.published = response
        elif kind == 'playback.started' and epoch == self.epoch:
            self.active = (epoch, response, utterance)
            self.onset_sample = self.capture_end
            self.verified = False
        elif (kind == 'input_audio_transcription.committed'
              or (kind == 'input_audio_transcription.finalized'
                  and event.get('recipient_verified') is True)) and self.active:
            record = event.get('record')
            row = record.get('current') if isinstance(record, dict) else None
            identity = event.get('source_identity') or {}
            if (isinstance(row, dict) and row.get('rejected') is False
                    and isinstance(row.get('text'), str) and row['text'].strip()
                    and type(row.get('end_sample')) is int and row['end_sample'] > self.onset_sample
                    and identity.get('epoch') == self.epoch):
                self.verified = True
        elif kind == 'playback.completed' and self.active == (epoch, response, utterance):
            self.active = None
            self.verified = False

    def result(self, owner, accepted, reason):
        return {'type': 'coffee.playback.interrupt.result', 'epoch': owner[0],
                'response_id': owner[1], 'utterance_id': owner[2],
                'accepted': accepted, 'reason': reason}

    async def request(self, value, *, live, greeting, send):
        owner = (value['epoch'], value['response_id'], value['utterance_id'])
        fields = {'epoch': owner[0], 'response_id': owner[1], 'utterance_id': owner[2]}
        live.log('omni-events.jsonl', {'type': 'coffee.playback.interrupt.request', **fields})
        if not live.active:
            reason = 'inactive'
        elif owner != self.active or owner[0] != self.epoch:
            reason = 'stale_playback'
        elif owner[1] != self.published:
            reason = 'newer_published_response'
        elif self.pending and self.pending['owner'] != owner:
            reason = 'another_interruption_pending'
        else:
            self.pending = self.pending or {'owner': owner, 'sent': False, 'at': time.monotonic()}
            await self.cancel_verified(live, greeting, send)
            reason = 'awaiting_native_clear' if self.verified else 'awaiting_native_input'
            live.log('omni-events.jsonl', {'type': 'coffee.playback.interrupt.held',
                                         **fields, 'reason': reason})
            return self.result(owner, False, reason)
        live.log('omni-events.jsonl', {'type': 'coffee.playback.interrupt.ignored',
                                     **fields, 'reason': reason})
        return self.result(owner, False, reason)

    async def cancel_verified(self, live, greeting, send):
        pending = self.pending
        if (not pending or pending['sent'] or not live.active or not self.verified
                or pending['owner'] != self.active):
            return
        owner = pending['owner']
        if owner[1] in greeting.responses:
            if greeting.run_id and not greeting.retired:
                pending['sent'] = True
                await greeting.retire()
        elif self.current == owner[1] and self.published == owner[1]:
            pending['sent'] = True
            await send({'type': 'response.cancel', 'response_id': owner[1]})
        if pending['sent']:
            live.log('omni-events.jsonl', {'type': 'coffee.playback.interrupt.forwarded',
                                         'response_id': owner[1], 'utterance_id': owner[2]})

    async def event(self, event, *, live, greeting, send):
        pending = self.pending
        kind = event.get('type')
        if kind == 'playback.clear':
            clear_epoch = event.get('epoch')
            if type(clear_epoch) is int and self.epoch is not None and clear_epoch < self.epoch:
                return None, False
            self._retire(event)
            result = None
            if pending:
                owner = pending['owner']
                ids = event.get('response_ids')
                if not isinstance(ids, list):
                    ids = [event['response_id']] if event.get('response_id') else None
                newer = type(event.get('epoch')) is int and event['epoch'] > owner[0]
                if newer or ids is None or owner[1] in ids:
                    result = self.result(owner, True, 'native_playback_cleared')
                    live.log('omni-events.jsonl', {'type': 'coffee.playback.interrupt.confirmed',
                                                 'response_id': owner[1], 'utterance_id': owner[2]})
                    self.pending = None
            if type(event.get('epoch')) is int:
                self.epoch = event['epoch']
            self.active = self.published = self.current = None
            self.verified = False
            return result, False
        if kind == 'error':
            stale = (pending and pending['sent']
                     and event.get('message') == 'Cancellation targets a stale response')
            self.active = None
            self.verified = False
            if stale:
                self.pending = None
                live.log('omni-events.jsonl', {'type': 'coffee.playback.interrupt.ignored',
                                             'reason': 'stale_native_response',
                                             'response_id': pending['owner'][1]})
                return self.result(pending['owner'], False, 'stale_native_response'), True
        if (kind == 'response.utterance' and pending and pending['owner'] == self.active
                and event.get('epoch') == self.epoch
                and isinstance(event.get('response_id'), str)
                and event.get('response_id') != pending['owner'][1]):
            owner = pending['owner']
            self.retired.add(owner[1])
            live.log('omni-events.jsonl', {'type': 'coffee.playback.interrupt.confirmed',
                                         'response_id': owner[1], 'utterance_id': owner[2],
                                         'reason': 'native_playback_superseded'})
            self.pending = None
            self.active = None
            self.verified = False
            self.observe(event)
            return self.result(owner, True, 'native_playback_superseded'), False
        if (kind == 'playback.completed' and pending
                and pending['owner'] == (event.get('epoch'), event.get('response_id'), event.get('utterance_id'))):
            self.pending = None
            self.observe(event)
            return self.result(pending['owner'], False, 'playback_completed'), False
        self.observe(event)
        if self.pending and time.monotonic() - self.pending['at'] > 5:
            owner = self.pending['owner']
            self.pending = None
            return self.result(owner, False, 'native_clear_timeout'), False
        await self.cancel_verified(live, greeting, send)
        if (self.pending and not self.pending['sent'] and self.verified
                and self.pending['owner'] == self.active):
            owner = self.pending['owner']
            if (isinstance(owner[1], str) and owner[1].startswith('workflow-')
                    and owner[1] not in greeting.responses
                    and owner[1] in self.done_responses):
                self.retired.add(owner[1])
                live.log('omni-events.jsonl', {'type': 'coffee.playback.interrupt.confirmed',
                                             'response_id': owner[1], 'utterance_id': owner[2],
                                             'reason': 'workflow_playback_superseded'})
                self.pending = None
                self.active = None
                self.verified = False
                return self.result(owner, True, 'workflow_playback_superseded'), False
        return None, False


async def serve(ws, live, check):
    relay = live.rtc_relay
    marker = None
    tasks = []
    code = 1000
    close_reason = ''
    platform = False
    platform_notice = None
    try:
        query = list(ws.query_params.multi_items())
        origin_ok = rtc_relay.same_origin(ws)
        ws.scope['query_string'] = b''
        check()
        if (not origin_ok or len(query) != 1 or query[0][0] != 'token'
                or not isinstance(query[0][1], str) or len(query[0][1]) > 160):
            raise ValueError('Invalid Omni origin or token')
        pending_hint = relay.pending
        if pending_hint is None:
            raise ValueError('Missing Omni connection ticket')
        marker, pending = relay.consume(
            query[0][1], pending_hint.endpoint, live.epoch, pending_hint.provider)
        direct_json = pending.provider == _DIRECT_JSON_PROVIDER
        direct_wmp2 = pending.provider == _DIRECT_WMP2_PROVIDER
        platform = pending.provider in (_PLATFORM_PROVIDER, _DIRECT_WMP2_PROVIDER)
        epoch = live.epoch
        await ws.accept()
        upstream_connect_started = time.monotonic()
        if pending.provider == _PLATFORM_PROVIDER:
            ticket = omni_platform.EphemeralTicket(
                session_id=pending.session_id, value=pending.secret,
                expires_at=pending.expires_at)
            connection = _platform_connect(ticket)
        else:
            target_url = pending.endpoint if direct_wmp2 or direct_json else omni_endpoint()
            ssl_ctx = omni_ssl_context(target_url)
            connect_kwargs = {
                'proxy': None, 'compression': None,
                'max_size': UPSTREAM_MAX_BYTES, 'additional_headers': omni_headers() or None,
                'max_queue': 4, 'open_timeout': 10, 'close_timeout': 3,
            }
            if ssl_ctx is not None:
                connect_kwargs['ssl'] = ssl_ctx
            connection = connect(target_url, **connect_kwargs)
        async with connection as upstream:
            started = last_seen = time.monotonic()
            configuration_sent_at = session_updated_at = bootstrap_forwarded_at = ready_at = None
            workflow_starts = {}
            workflow_runs = {}
            workflow_responses = {}
            first_text = set()
            first_audio = set()
            # Public WMP2 camera startup has two readiness barriers.  The first
            # unlocks clock sync and one audio pair.  The browser then enables
            # video, sends one decodable H.264 keyframe while preparation is in
            # progress, and waits for the second barrier before resuming media.
            audio_ready = False
            ready = False
            updated = False
            wmp2_negotiated = False
            ready_barrier_seen = False
            video_enable_requested = False
            audio_gate_closed_at = None
            audio_gate_reopened = False
            clock_sync_logged = False
            first_audio_logged = False
            network_feedback_logged = 0
            video = VideoInput(bool(getattr(live, 'omni_video', False)))
            defer_video = bool(
                defer_video_until_bean()
                and platform and video.enabled and getattr(live, 'omni_stage', False)
            )
            video_activation_sent = False
            bean_confirmed_at = None
            post_bean_spoke = False
            post_bean_intro_complete = False
            last_post_bean_output_at = None
            post_bean_user_turn = False
            output_state = 'idle'
            # Vision initialization has one deliberate pre-ready exception:
            # after session.updated the service needs a capture_us=0 JPEG to
            # prepare the camera prefix.  Continuous WMP2 video, clock sync and
            # audio remain gated on session.ready.
            # JSON/JPEG media is a legacy-only bootstrap. Public WMP2 uses
            # its first H.264 packet (capture_us=0) for the same barrier.
            placeholder_bootstrap = (video.enabled and not platform and not direct_json
                                     and (getattr(live, 'choosing_bean', False)
                                          or getattr(live, 'selected_bean', None) is None))
            placeholder_bytes = _warmup_jpeg() if placeholder_bootstrap else None
            placeholder_jpeg = (base64.b64encode(placeholder_bytes).decode()
                                if placeholder_bytes is not None else None)
            gate = GuidanceGate(filter_replies=os.getenv('COFFEE_FILTER_REPLIES', '1') != '0')
            interruptions = PlaybackInterruption()
            browser_write_lock = asyncio.Lock()

            def elapsed(now, before):
                return round((now - before) * 1000, 1) if before is not None else None

            def milestone(kind, now=None, **values):
                now = time.monotonic() if now is None else now
                live.log('omni-events.jsonl', {
                    'type': kind,
                    'at': time.time(),
                    'received_after_open_ms': elapsed(now, started),
                    **{key: value for key, value in values.items() if value is not None},
                })

            milestone('coffee.upstream.opened', started,
                      connect_ms=elapsed(started, upstream_connect_started),
                      **({'platform_session_id': ticket.session_id} if pending.provider == _PLATFORM_PROVIDER
                         else {'direct_endpoint': pending.endpoint} if direct_wmp2 or direct_json else {}))

            async def send_browser(raw):
                async with browser_write_lock:
                    await asyncio.wait_for(ws.send_text(raw), 5)

            async def send_control(event):
                await asyncio.wait_for(upstream.send(json.dumps(event, ensure_ascii=False)), 5)
                if event.get('type') == 'workflow.start':
                    sent = time.monotonic()
                    request_id = event.get('request_id')
                    if isinstance(request_id, str):
                        workflow_starts[request_id] = sent
                    milestone('coffee.workflow.start.forwarded', sent,
                              workflow_id=event.get('workflow_id'), request_id=request_id)

            # Platform startup includes WMP2 clock synchronization.  Give the
            # first resident greeting enough time to survive that handshake;
            # legacy diagnostics keep their established 18 second deadline.
            greeting = Greeting(live, send_control, expiry_seconds=45 if platform else 18)
            brew = (omni_brew_workflow.BrewWorkflow(
                        live, send_control, strict_registry=True,
                        single_node=omni_single_node_workflow_enabled())
                    if getattr(live, 'omni_stage', False) else None)
            idle_checkin = IdleCheckin(live, marker, send_control, brew=brew)
            clarification = None if brew else omni_clarification.Clarification(live, marker, send_control)
            def valid():
                check()
                if not live.active or live.epoch != epoch or relay.active is not marker:
                    raise ValueError('Coffee session changed')

            async def from_browser():
                nonlocal last_seen, bootstrap_forwarded_at, video_enable_requested
                nonlocal updated, ready, audio_ready, ready_barrier_seen
                nonlocal clock_sync_logged, first_audio_logged, defer_video
                nonlocal audio_gate_closed_at, audio_gate_reopened
                while True:
                    message = await ws.receive()
                    if message['type'] == 'websocket.disconnect':
                        milestone('coffee.connection.closed',
                                  code=message.get('code', 1000),
                                  reason='browser_disconnect')
                        return
                    valid()
                    received = time.monotonic()
                    raw_media = message.get('bytes')
                    if raw_media is not None:
                        if not platform:
                            raise ValueError('Binary media requires the WMP2 platform')
                        packet = wmp2_packet(raw_media)
                        if packet['stream'] == 'audio.pair':
                            if not audio_ready:
                                if (video_enable_requested or wmp2_negotiated) and not ready:
                                    continue
                                raise ValueError('Omni audio is not ready')
                        elif not video_enable_requested or not updated:
                            raise ValueError('Camera input is not enabled')
                        capture_us = int(round(packet['media_timestamp_ms'] * 1000))
                        if packet['stream'] == 'video':
                            value = {'type': 'input_video_frame.append', 'capture_us': capture_us}
                            if not video.allow(value, updated=updated, ready=ready, now=received, wmp2=True):
                                continue
                        await asyncio.wait_for(upstream.send(raw_media), 5)
                        last_seen = time.monotonic()
                        if packet['stream'] == 'audio.pair':
                            if not first_audio_logged:
                                first_audio_logged = True
                                milestone('coffee.audio.first_packet', last_seen,
                                          seq=packet['sequence'],
                                          media_ts_ms=packet['media_timestamp_ms'])
                            interruptions.capture_wmp2(packet)
                            if ready:
                                await greeting.maybe_start()
                        else:
                            if not ready and bootstrap_forwarded_at is None:
                                bootstrap_forwarded_at = last_seen
                            live.log('omni-events.jsonl', {
                                'type': 'coffee.camera.forwarded', 'capture_us': capture_us,
                                'at': time.time(),
                                'received_after_open_ms': round((received - started) * 1000, 1),
                                'forward_delay_ms': round((last_seen - received) * 1000, 1),
                                'since_session_updated_ms': elapsed(last_seen, session_updated_at),
                                'bootstrap': not ready,
                            })
                        continue
                    value = client_message(message.get('text'))
                    if platform and value['type'] == 'clock.sync':
                        # The official SDK synchronizes the WMP2 wall clock only
                        # after the service has declared the session ready.
                        if not clock_sync_logged:
                            clock_sync_logged = True
                            milestone('coffee.clock.sync.started', received)
                        await asyncio.wait_for(
                            upstream.send(json.dumps(value)), 5)
                        last_seen = time.monotonic()
                        continue
                    if platform and value['type'] == 'session.update':
                        enabled = value['session']['video_enabled']
                        if not enabled and not video_enable_requested and updated and audio_ready:
                            defer_video = False
                            if video.enabled:
                                video.enabled = False
                                ready = True
                                last_seen = time.monotonic()
                                milestone('coffee.video.fallback_audio_only', last_seen, reason='high_rtt')
                                await live.send({
                                    'type': 'notice',
                                    'code': 'camera_latency_fallback',
                                    'text': '当前网络到语音平台延迟较高，已自动切换为纯语音模式（将 lizilizi.com 设为直连即可开启视觉识别）。',
                                })
                                await greeting.maybe_start()
                            continue
                        if enabled and (not video.enabled or not audio_ready):
                            raise ValueError('Camera input is not ready')
                        if enabled:
                            defer_video = False
                        previous_video_requested = video_enable_requested
                        video_enable_requested = enabled
                        if previous_video_requested and not enabled:
                            video.enabled = False
                        updated = False
                        ready = False
                        audio_ready = False
                        ready_barrier_seen = False
                        audio_gate_closed_at = time.monotonic()
                        audio_gate_reopened = False
                        await asyncio.wait_for(upstream.send(json.dumps(value)), 5)
                        last_seen = time.monotonic()
                        milestone('coffee.video.enable_requested', last_seen,
                                  video_enabled=bool(enabled))
                        if previous_video_requested and not enabled:
                            milestone('coffee.video.fallback_audio_only', last_seen)
                            await live.send({
                                'type': 'notice',
                                'code': 'camera_latency_fallback',
                                'text': '当前网络到语音平台延迟较高，已自动切换为纯语音模式（建议将 lizilizi.com 设为直连以启用视觉识别）。',
                            })
                        continue
                    if platform and value['type'] in {
                            'input_audio_buffer.append', 'input_video_frame.append',
                            'input_media.start', 'input_audio_buffer.discontinuity'}:
                        raise ValueError('Legacy JSON media is disabled for WMP2')
                    if value['type'] == 'coffee.playback.interrupt':
                        result = await interruptions.request(
                            value, live=live, greeting=greeting, send=send_control)
                        await send_browser(json.dumps(result))
                        last_seen = time.monotonic()
                        continue
                    if (placeholder_bootstrap and value['type'] == 'input_video_frame.append'
                            and value['capture_us'] == 0):
                        # The relay already unlocked the selecting-bean session
                        # with a tiny valid frame.  Drop the browser's duplicate
                        # bootstrap; its first live frame follows immediately
                        # after session.ready with capture_us > 0.
                        last_seen = time.monotonic()
                        milestone('coffee.camera.browser_bootstrap_dropped', last_seen,
                                  reason='relay_placeholder')
                        continue
                    if (platform and not ready
                            and (video_enable_requested and value['type'] != 'input_video_frame.append'
                                 or audio_ready and value['type'] == 'playback.ack')):
                        # Drop in-flight pre-Epoch-3 control/playback receipts during
                        # deferred camera activation instead of closing the socket.
                        last_seen = time.monotonic()
                        continue
                    if not video.allow(value, updated=updated, ready=ready, now=received):
                        continue
                    if value['type'] == 'playback.ack':
                        note_bean_output(live, value, marker)
                    await asyncio.wait_for(upstream.send(json.dumps(value)), 5)
                    if value['type'] == 'input_audio_buffer.append':
                        interruptions.capture(value)
                        await greeting.maybe_start()
                    last_seen = time.monotonic()
                    if value['type'] == 'input_video_frame.append':
                        if value['capture_us'] == 0:
                            bootstrap_forwarded_at = last_seen
                        live.log('omni-events.jsonl', {
                            'type': 'coffee.camera.forwarded', 'capture_us': value['capture_us'],
                            'at': time.time(),
                            'received_after_open_ms': round((received - started) * 1000, 1),
                            'forward_delay_ms': round((last_seen - received) * 1000, 1),
                            'since_session_updated_ms': elapsed(last_seen, session_updated_at),
                            'bootstrap': value['capture_us'] == 0,
                        })

            async def from_service():
                nonlocal last_seen, audio_ready, ready, updated
                nonlocal wmp2_negotiated, ready_barrier_seen
                nonlocal code, configuration_sent_at, session_updated_at, ready_at
                nonlocal bootstrap_forwarded_at, platform_notice, network_feedback_logged
                nonlocal post_bean_spoke, post_bean_intro_complete, last_post_bean_output_at, post_bean_user_turn, output_state
                nonlocal audio_gate_closed_at, audio_gate_reopened
                configured = False
                heard_scope = None
                input_speaking = False
                async for raw in upstream:
                    valid()
                    received = time.monotonic()
                    if not isinstance(raw, str) or len(raw.encode()) > UPSTREAM_MAX_BYTES:
                        raise ValueError('Unexpected Omni downlink')
                    event = json.loads(raw)
                    kind = event.get('type')
                    if kind == 'input_audio_transcription.updated':
                        if brew is not None:
                            await brew.observe(event)
                        await idle_checkin.observe(event)
                        prov_row = ((event.get('record') or {}).get('current')
                                    if isinstance(event.get('record'), dict) else None)
                        prov_text = str(
                            event.get('provisional_text') or event.get('text')
                            or (prov_row.get('text') if isinstance(prov_row, dict) else '') or ''
                        ).strip()
                        prov_rejected = (
                            (isinstance(prov_row, dict) and prov_row.get('rejected') is True)
                            or event.get('rejected') is True
                        )
                        if (prov_text and not prov_rejected
                                and not is_custom_words_hallucination(prov_text)
                                and prov_text != getattr(live, '_omni_last_logged_provisional', None)):
                            live._omni_last_logged_provisional = prov_text
                            live.log('omni-events.jsonl', {
                                'type': 'coffee.asr.provisional',
                                'epoch': event.get('epoch'),
                                'item_id': event.get('item_id'),
                                'text': prov_text[:120],
                                'at': time.time(),
                                'received_after_open_ms': elapsed(received, started),
                            })
                        await send_browser(raw)
                        last_seen = received
                        continue
                    notice = _platform_notice(event) if platform else None
                    if notice is not None:
                        # The platform sends a structured notice immediately
                        # before the close frame. Waiting for that frame keeps
                        # 4401 (fresh credential) distinct from 4005 (revoked)
                        # and prevents an untrusted message/reason reaching UI.
                        platform_notice = notice
                        live.log('omni-events.jsonl', {
                            'type': 'coffee.platform.notice', 'code': notice,
                            'at': time.time(),
                            'received_after_open_ms': elapsed(received, started),
                        })
                        last_seen = received
                        continue
                    if kind == 'heartbeat.ping':
                        seq, stamp = event.get('seq'), event.get('ts')
                        if (set(event) != {'type', 'seq', 'ts'}
                                or type(seq) is not int or not 0 <= seq <= 2**53 - 1
                                or type(stamp) is not int or not 0 <= stamp <= 2**53 - 1):
                            raise ValueError('Invalid Omni heartbeat')
                        await send_control({'type': 'heartbeat.pong', 'seq': seq, 'ts': stamp})
                        last_seen = time.monotonic()
                        continue
                    if gate.handle_cancel_error(event):
                        live.log('omni-events.jsonl', {'type': 'coffee.guidance.reconnect',
                                                     'reason': 'stale_targeted_cancel'})
                        code = 1012
                        return
                    if (audio_gate_reopened and kind == 'error'
                            and 'preparing' in str(event.get('message') or '').lower()):
                        milestone('coffee.audio_gate.reconnect', received,
                                  reason='upstream_stuck_preparing')
                        code = 1012
                        return
                    if kind == 'chat.state' and isinstance(event.get('output'), str):
                        output_state = event['output']
                        if not live.choosing_bean and live.selected_bean is not None and output_state in ('speaking', 'queued', 'preparing'):
                            post_bean_spoke = True
                            last_post_bean_output_at = time.monotonic()
                    elif kind in ('response.utterance', 'playback.started', 'playback.completed') and not live.choosing_bean and live.selected_bean is not None:
                        post_bean_spoke = True
                        last_post_bean_output_at = time.monotonic()
                        if kind == 'response.utterance':
                            u_text = str(event.get('text') or '')
                            if ('分享壶' in u_text and '滤杯' in u_text) or ('手冲壶' in u_text and '滤纸' in u_text):
                                post_bean_intro_complete = True
                    if brew is not None and kind == 'chat.state' and 'input' in event:
                        speaking = event['input'] == 'speaking'
                        if speaking and not input_speaking:
                            heard_scope = None if live.choosing_bean else omni_preparation.scope(live, marker)
                        input_speaking = speaking
                    await greeting.observe(event)
                    if brew is not None:
                        await brew.observe(event)
                    await idle_checkin.observe(event)
                    interrupt_result, handled_error = await interruptions.event(
                        event, live=live, greeting=greeting, send=send_control)
                    if interrupt_result:
                        await send_browser(json.dumps(interrupt_result))
                    if handled_error:
                        continue
                    if kind == 'workflow.result':
                        result = event.get('result') or {}
                        request_id = event.get('request_id')
                        run_id = result.get('run_id')
                        if isinstance(request_id, str) and isinstance(run_id, str) and request_id in workflow_starts:
                            workflow_runs[run_id] = workflow_starts[request_id]
                    elif kind == 'workflow.guidance':
                        run_id, response_id = event.get('run_id'), event.get('response_id')
                        if isinstance(run_id, str) and isinstance(response_id, str) and run_id in workflow_runs:
                            workflow_responses[response_id] = workflow_runs[run_id]
                    response_id = event.get('response_id')
                    origin = workflow_responses.get(response_id)
                    if origin is None and isinstance(response_id, str) and response_id.startswith('workflow-') and workflow_starts:
                        origin = max(workflow_starts.values())
                    if kind == 'response.utterance' and isinstance(response_id, str) and response_id not in first_text:
                        first_text.add(response_id)
                        milestone('coffee.response.first_text', received, response_id=response_id,
                                  utterance_id=event.get('utterance_id'),
                                  since_workflow_start_ms=elapsed(received, origin))
                    elif kind == 'response.audio.delta' and isinstance(response_id, str) and response_id not in first_audio:
                        first_audio.add(response_id)
                        milestone('coffee.response.first_audio', received, response_id=response_id,
                                  utterance_id=event.get('utterance_id'),
                                  since_workflow_start_ms=elapsed(received, origin))
                    if kind in ('session.created', 'workflow.result', 'workflow.guidance', 'workflow.observation', 'workflow.node', 'session.ready', 'session.updated', 'response.done',
                                'response.audio.done', 'response.lip.failed', 'response.listen', 'response.silence', 'playback.started', 'playback.completed', 'playback.clear', 'error'):
                        logged = sanitized_workflow_event(event) or {key: event[key] for key in
                            ('type', 'epoch', 'ready', 'response_id', 'utterance_id', 'sampling_rate', 'samples', 'code', 'run_id', 'status', 'request_id', 'reason', 'response_ids', 'yielded', 'reconsider', 'clear_id')
                            if key in event}
                        logged.update({'at': time.time(), 'received_after_open_ms': elapsed(received, started)})
                        if kind == 'session.updated':
                            logged['since_configuration_ms'] = elapsed(received, configuration_sent_at)
                        elif kind == 'session.ready':
                            logged['since_bootstrap_ms'] = elapsed(received, bootstrap_forwarded_at)
                        live.log('omni-events.jsonl', logged)
                    elif kind == 'input_audio_transcription.finalized':
                        row = ((event.get('record') or {}).get('current')
                               if isinstance(event.get('record'), dict) else None)
                        finalized_text = str(row.get('text') or '') if isinstance(row, dict) else ''
                        if is_custom_words_hallucination(finalized_text):
                            live.log('omni-events.jsonl', {
                                'type': 'coffee.asr.hallucination_filtered',
                                'epoch': event.get('epoch'),
                                'item_id': event.get('item_id'),
                                'stage': event.get('stage'),
                                'text': finalized_text[:120],
                                'at': time.time(),
                                'received_after_open_ms': elapsed(received, started),
                            })
                            last_seen = time.monotonic()
                            continue
                        live.log('omni-events.jsonl', {
                            'type': kind, 'epoch': event.get('epoch'),
                            'item_id': event.get('item_id'), 'stage': event.get('stage'),
                            'reason': event.get('reason'),
                            'recipient_verified': event.get('recipient_verified'),
                            'rejected': row.get('rejected') if isinstance(row, dict) else None,
                            'text': finalized_text[:120],
                            'at': time.time(),
                            'received_after_open_ms': elapsed(received, started),
                        })
                    elif kind == 'network.feedback' and network_feedback_logged < 15:
                        if network_feedback_logged < 3 or event.get('red_flags'):
                            network_feedback_logged += 1
                            live.log('omni-events.jsonl', {
                                'type': 'network.feedback',
                                'recommendation': event.get('recommendation'),
                                'red_flags': event.get('red_flags'),
                                'video': event.get('video'),
                                'audio': event.get('audio'),
                                'at': time.time(),
                                'received_after_open_ms': elapsed(received, started),
                            })
                    if kind == 'session.created':
                        if configured:
                            raise ValueError('Repeated session creation')
                        configured = True
                        capabilities = event.get('capabilities')
                        if platform:
                            if not isinstance(capabilities, dict) or capabilities.get('wmp2') is not True:
                                raise ValueError('Omni does not advertise WMP2')
                            init = json.dumps(
                                wmp2_session_init(video_enabled=video.enabled),
                                ensure_ascii=False, separators=(',', ':'))
                            await upstream.send(init)
                            milestone('coffee.media.negotiation.sent',
                                      config_bytes=len(init.encode()), envelope='session.init')
                        config = configuration(
                            live, capabilities=capabilities,
                            brew_definitions=brew.registration_definitions() if brew is not None else None,
                            include_idle_checkin=True)
                        if platform:
                            # The documented camera cold-start begins with an
                            # audio-only configuration even though H.264 was
                            # negotiated in session.init.  The browser enables
                            # video only after its first timed audio packet.
                            config['session']['video_enabled'] = False
                            config['session']['output_media'] = 'json'
                        encoded = json.dumps(
                            config, ensure_ascii=False, separators=(',', ':'))
                        await upstream.send(encoded)
                        configuration_sent_at = time.monotonic()
                        workflows = config['session'].get('workflows') or []
                        milestone('coffee.configuration.sent', configuration_sent_at,
                                  config_bytes=len(encoded.encode()), workflow_count=len(workflows),
                                  workflow_nodes=sum(len(item.get('flow', {}).get('nodes', {})) for item in workflows),
                                  envelope='session.update')
                    elif kind == 'session.updated':
                        session_updated_at = received
                        # session.init echoes video_enabled=true before the
                        # audio-only target configuration is acknowledged.
                        if (not platform or video_enable_requested
                                or _platform_target_configuration(event)):
                            updated = True
                        if (placeholder_bootstrap and not ready
                                and bootstrap_forwarded_at is None):
                            await asyncio.wait_for(upstream.send(json.dumps({
                                'type': 'input_video_frame.append', 'capture_us': 0,
                                'jpeg': placeholder_jpeg,
                            })), 5)
                            bootstrap_forwarded_at = time.monotonic()
                            milestone('coffee.camera.placeholder_forwarded', bootstrap_forwarded_at,
                                      jpeg_bytes=len(placeholder_bytes), bootstrap=True)
                        if platform and event.get('ready') is True:
                            audio_ready = True
                            audio_gate_closed_at = None
                            audio_gate_reopened = False
                            ready = (not video.enabled or video_enable_requested
                                     or (defer_video and not video_activation_sent))
                        elif platform and ready_barrier_seen:
                            audio_ready = True
                            audio_gate_closed_at = None
                            audio_gate_reopened = False
                            ready = (not video.enabled or video_enable_requested
                                     or (defer_video and not video_activation_sent))
                        if (not platform and not direct_json) or ready:
                            await greeting.maybe_start()
                    elif kind == 'session.ready':
                        if platform:
                            protocol = event.get('media_protocol')
                            if not wmp2_negotiated and protocol != 'wmp2':
                                raise ValueError('Omni did not confirm WMP2')
                            if protocol not in (None, 'wmp2'):
                                raise ValueError('Omni changed media protocol')
                            wmp2_negotiated = True
                            ready_barrier_seen = True
                        ready_at = received
                        if platform:
                            audio_ready = updated
                            ready = updated and (not video.enabled or video_enable_requested
                                                 or (defer_video and not video_activation_sent))
                        else:
                            audio_ready = ready = True
                        if audio_ready:
                            audio_gate_closed_at = None
                            audio_gate_reopened = False
                        if ready:
                            await greeting.maybe_start()
                    elif kind == 'input_audio_transcription.committed':
                        committed_text = (
                            event.get('text') or event.get('transcript')
                            or ((event.get('record') or {}).get('current') or {}).get('text')
                            if isinstance(event.get('record'), dict)
                            else (event.get('text') or event.get('transcript'))
                        )
                        if is_custom_words_hallucination(committed_text):
                            live.log('omni-events.jsonl', {
                                'type': 'coffee.asr.hallucination_filtered',
                                'epoch': event.get('epoch'),
                                'item_id': event.get('item_id'),
                                'stage': 'committed',
                                'text': str(committed_text)[:120],
                                'at': time.time(),
                                'received_after_open_ms': elapsed(received, started),
                            })
                            last_seen = time.monotonic()
                            continue
                        was_post_bean = (
                            not live.choosing_bean
                            and live.selected_bean is not None
                            and bean_confirmed_at is not None
                        )
                        await committed(live, event, connection=marker, heard_scope=heard_scope)
                        heard_scope = None
                        if event.get('item_id') in getattr(live, '_omni_duplicate_items', ()):
                            dup_key = source_key(event)
                            if dup_key is not None:
                                phase_now = gate.phase(live)
                                gate.inputs[dup_key] = (False, phase_now)
                                gate.checked[dup_key] = phase_now
                            last_seen = time.monotonic()
                            continue
                        if was_post_bean:
                            post_bean_user_turn = True
                        gate.note_input(live, event)
                    elif kind == 'response.tool.call':
                        result = await gate.dispatch_tool(live, event, connection=marker)
                        await upstream.send(json.dumps({'type': 'tool.result', 'call_id': event.get('call_id'),
                                                        'epoch': event.get('epoch'), 'result': result}, ensure_ascii=False))
                        await gate.cancel_blocked(event, send_control)
                        if gate.recovery_required:
                            code = 1012
                            return
                    current = getattr(live, '_omni_latest_input', None) or {}
                    response_id = event.get('response_id')
                    source = source_key(event) or gate.responses.get(response_id)
                    turn = (current.get('turn') if brew is not None and source and source == current.get('key')
                            and current.get('connection') is marker else None)
                    if gate.filter_replies and kind == 'input_audio_transcription.committed' and turn == 'omni:' + str(event.get('item_id')):
                        await send_browser(json.dumps({'type': 'coffee.reply.pending', 'turn': turn,
                                                       'text': stage_reply_fallback(live, current['text'])}, ensure_ascii=False))
                    allowed = gate.allow(live, event)
                    if (not allowed and kind == 'response.utterance'
                            and response_id not in gate.soft_suppressed
                            and live.choosing_bean
                            and current.get('text') and not current.get('committed_bean_id')
                            and gate.response_key(event) not in gate.cancelled):
                        target_bean = _rescuable_bean_choice(live, current, event.get('text'))
                        if target_bean:
                            rescue_turn = turn or current.get('turn') or ('omni:' + str(response_id or 'rescue'))
                            if await live.choose_bean(target_bean, epoch=live.epoch, turn=rescue_turn,
                                                      version=current.get('version')):
                                current['committed_bean_id'] = target_bean
                                selected = getattr(live, 'selected_bean', None) or next(
                                    (b for b in BEANS if b['id'] == target_bean), None)
                                instruction = brew_instruction(live)
                                remember_operation(live, current, operation_receipt(
                                    live, accepted=True, reason='committed', operation='select_bean',
                                    bean=selected, terminal=True, next_instruction=instruction,
                                    reply_instruction=_select_bean_reply_instruction(live, instruction)))
                                if callable(getattr(live, 'log_voice_session', None)):
                                    live.log_voice_session('omni_selection', source='gate_rescue',
                                                           accepted=True, bean_id=target_bean,
                                                           transcript=current.get('text'))
                                await greeting.tick()
                                if brew is not None:
                                    await brew.observe(event)
                                gate.blocked.discard(gate.response_key(event))
                                gate.recovery_required = False
                                if isinstance(response_id, str):
                                    gate.sentences.pop(response_id, None)
                                if source:
                                    phase_now = gate.phase(live)
                                    gate.inputs[source] = (False, phase_now)
                                    gate.checked[source] = phase_now
                                allowed = gate.allow(live, event)
                    if (not allowed and kind == 'response.utterance'
                            and response_id not in gate.soft_suppressed
                            and brew is not None and not live.choosing_bean
                            and not live.resume_needs_confirmation
                            and current.get('text') and not current.get('confirmed_action')
                            and gate.response_key(event) not in gate.cancelled):
                        parsed = (spoken_confirmation.report(current.get('text'), live.coach.phase.value)
                                  or controlled_completion(current.get('text'), live.coach.phase.value)
                                  or omni_preparation.report(live, current.get('text'), marker))
                        if parsed:
                            action, number = parsed
                            rescue_turn = turn or ('omni:' + str(response_id or 'rescue'))
                            if (action == 'brew_finished'
                                    and live.coach.phase.value in ('next_pour', 'pouring', 'intermediate_wait')
                                    and getattr(live.coach, 'pour_count', 0) >= 1):
                                accept_step_report(live, 'all_pours_ended', turn_id=rescue_turn + ':pours',
                                                   round_number=None, model_confirmed=True)
                            if accept_step_report(live, action, turn_id=rescue_turn,
                                                  round_number=number, model_confirmed=True) or (
                                    _step_already_completed(live, action, number)):
                                current['confirmed_action'] = action
                                live.log_voice_session('omni_confirmation', action=action,
                                                       source='gate_rescue', transcript=current.get('text'))
                                publish = getattr(live, 'publish', None)
                                if callable(publish):
                                    await publish()
                                elif callable(getattr(live, 'send', None)):
                                    snap = live.snapshot() if callable(getattr(live, 'snapshot', None)) else live.coach.snapshot()
                                    stats = getattr(live, 'stats', {'previews': 0, 'details': 0, 'bytes': 0})
                                    await live.send({'type': 'state', 'state': snap, 'stats': stats})
                                gate.blocked.discard(gate.response_key(event))
                                gate.recovery_required = False
                                if isinstance(response_id, str):
                                    gate.sentences.pop(response_id, None)
                                if source:
                                    phase_now = gate.phase(live)
                                    gate.inputs[source] = (False, phase_now)
                                    gate.checked[source] = phase_now
                                allowed = gate.allow(live, event)
                    if not allowed:
                        if kind == 'response.utterance' and response_id in gate.soft_suppressed and response_id not in gate.blocked:
                            continue
                        if kind == 'response.utterance' and gate.response_key(event) not in gate.cancelled:
                            response_id = event.get('response_id')
                            await gate.cancel_blocked(event, send_control)
                            instruction = ('请先确认你要选择哪支咖啡豆。' if live.choosing_bean
                                           else brew_instruction(live))
                            current = getattr(live, '_omni_latest_input', None) or {}
                            source = source_key(event) or gate.responses.get(response_id)
                            if brew is not None and not live.choosing_bean and source and current.get('key') == source:
                                question = _stage_question(current.get('text'))
                                if question in ('dose', 'evidence'):
                                    instruction = _native_question_reply(live, current['text'], question, display=True)
                            live.log('omni-events.jsonl', {'type': 'coffee.guidance.blocked',
                                'response_id': response_id, 'source_identity': source,
                                'phase': live.coach.phase.value, 'at': time.time(),
                                'text': str(event.get('text') or '')[:1200]})
                            if turn:
                                instruction = stage_reply_fallback(live, current['text'])
                                live.log_voice_session('omni_reply_recovery', turn=turn, reason='guidance_blocked',
                                                       text=instruction)
                                await send_browser(json.dumps({'type': 'coffee.reply.blocked', 'turn': turn,
                                                               'text': instruction}, ensure_ascii=False))
                                idle_checkin.schedule_workflow_reminder(instruction, delay=0.5)
                            await live.send({'type': 'notice', 'code': 'omni_guidance_unverified',
                                             'text': instruction})
                            if gate.recovery_required:
                                code = 1012
                                return
                        continue
                    note_bean_output(live, event, marker)
                    omni_preparation.observe(live, event, marker)
                    if clarification is not None:
                        await clarification.observe(event)
                    if kind == 'response.utterance' and isinstance(event.get('text'), str):
                        rtc_relay.audit_voice_utterance(live, 'assistant', event['text'])
                    lip_retired = (kind in ('response.lip.delta', 'response.lip.failed')
                                   and event.get('response_id') in interruptions.retired)
                    if not lip_retired and (
                            kind in {'session.created', 'session.updated', 'session.ready',
                                     'clock.sync.ack', 'chat.state', 'network.feedback', 'error'}
                            or isinstance(kind, str) and kind.startswith(('response.', 'playback.', 'input_audio_transcription.'))):
                        if kind == 'response.utterance' and turn:
                            raw = json.dumps({**event, 'coffee_turn': turn}, ensure_ascii=False)
                        await send_browser(raw)
                    last_seen = time.monotonic()
                if platform:
                    # websockets treats 1000/1001 as normal iteration end, so
                    # 1001 must be read from the socket instead of an exception.
                    code = _platform_close_code(
                        getattr(upstream, 'close_code', 1006), platform_notice)

            async def watchdog():
                nonlocal video_activation_sent, bean_confirmed_at
                nonlocal audio_ready, ready, video_enable_requested
                nonlocal audio_gate_closed_at, audio_gate_reopened
                while True:
                    await asyncio.sleep(1)
                    valid()
                    await greeting.tick()
                    if (defer_video and not video_activation_sent
                            and not live.choosing_bean and live.selected_bean is not None):
                        now_mono = time.monotonic()
                        if bean_confirmed_at is None:
                            bean_confirmed_at = now_mono
                        waited = now_mono - bean_confirmed_at
                        idle_wait_target = 1.2 if post_bean_intro_complete else 4.5
                        browser_playback_idle = (
                            interruptions.active is None
                            and (last_post_bean_output_at is None or (now_mono - last_post_bean_output_at) >= idle_wait_target)
                        )
                        if ((post_bean_spoke and output_state == 'idle' and browser_playback_idle)
                                or (not post_bean_spoke and waited >= 3.5 and output_state == 'idle' and interruptions.active is None)
                                or (post_bean_user_turn and output_state == 'idle' and browser_playback_idle)
                                or (waited >= 26.0 and output_state == 'idle' and browser_playback_idle)
                                or waited >= 90.0):
                            video_activation_sent = True
                            milestone('coffee.video.activation_requested', now_mono, waited_s=round(waited, 2))
                            await send_browser(json.dumps({'type': 'coffee.video.activate'}))
                    if platform and audio_gate_closed_at is not None and not audio_ready:
                        closed_for = time.monotonic() - audio_gate_closed_at
                        if (not video_enable_requested and closed_for >= 4.0) or closed_for >= 16.0:
                            video.enabled = False
                            video_enable_requested = False
                            audio_ready = True
                            ready = True
                            audio_gate_closed_at = None
                            audio_gate_reopened = True
                            milestone('coffee.audio_gate.timeout_reopened', waited_s=round(closed_for, 2))
                    if brew is not None:
                        visual_ready = (not video.enabled
                                        or (not platform and ready)
                                        or (video_enable_requested and ready))
                        await brew.tick(greeting_done=(greeting.foreground_clear and visual_ready),
                                        camera_t=video.last_capture / 1_000_000)
                    else:
                        await clarification.tick()
                    defer_video_waiting = bool(
                        defer_video and not video_activation_sent
                        and not live.choosing_bean and live.selected_bean is not None
                    )
                    await idle_checkin.tick(
                        ready=ready,
                        greeting_clear=greeting.foreground_clear,
                        defer_video_waiting=defer_video_waiting,
                        interruption_active=interruptions.active is not None,
                    )
                    if time.monotonic() - last_seen > 60 or time.monotonic() - started > 1800:
                        raise ValueError('Omni session expired')

            tasks = [asyncio.create_task(fn()) for fn in (from_browser, from_service, watchdog)]
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
    except asyncio.CancelledError:
        code = 1001
        live.log('omni-events.jsonl', {'type': 'coffee.connection.closed', 'at': time.time(),
                                      'code': code, 'reason': 'cancelled'})
    except omni_brew_workflow.WorkflowRegistryRefresh as error:
        code = 1012
        close_reason = 'workflow_registry_refresh'
        live.log('omni-events.jsonl', {
            'type': 'coffee.workflow.registry_refresh', 'at': time.time(),
            'code': code, 'workflow_id': error.workflow_id,
        })
    except (ValueError, HTTPException) as error:
        code = 1008
        live.log('omni-events.jsonl', {'type': 'coffee.connection.closed', 'at': time.time(),
                                      'code': code, 'error_type': type(error).__name__,
                                      'message': _safe_error_message(error)})
    except InvalidStatus as error:
        # A documented pre-exchange 503 may safely reuse the ticket once in
        # _PlatformConnect. If that bounded retry also fails, ask the browser
        # to start a new attempt, which always mints a fresh credential.
        code = 1013 if platform and _retryable_platform_handshake(error) else 1011
        live.log('omni-events.jsonl', {'type': 'coffee.connection.closed', 'at': time.time(),
                                      'code': code, 'error_type': type(error).__name__,
                                      'upstream_status': _platform_handshake_status(error),
                                      'message': 'platform_handshake_failed' if platform
                                      else _safe_error_message(error)})
    except ConnectionClosed as error:
        upstream_code = getattr(error, 'code', None)
        code = (_platform_close_code(upstream_code, platform_notice) if platform
                else 1013 if upstream_code == 1013 else 1011)
        live.log('omni-events.jsonl', {'type': 'coffee.connection.closed', 'at': time.time(),
                                      'code': code, 'error_type': type(error).__name__,
                                      'message': ('platform_connection_closed' if platform
                                                  else _safe_error_message(error))})
    except Exception as error:
        code = 1011
        live.log('omni-events.jsonl', {'type': 'coffee.connection.closed', 'at': time.time(),
                                      'code': code, 'error_type': type(error).__name__,
                                      'message': _safe_error_message(error)})
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if marker is not None:
            relay.release(marker)
        with contextlib.suppress(Exception):
            if close_reason:
                await ws.close(code=code, reason=close_reason)
            else:
                await ws.close(code=code)
