"""Per-connection adapter from the bundled SDK wire to the pinned public RTC wire.

Media and playback acknowledgements remain owned by the browser SDK. This
adapter never fetches an MCP target or invents transcript/audio correlation IDs.
"""
from __future__ import annotations

import json
import math

import msgpack

from .rtc_voice import PROTOCOL_ID as SDK_PROTOCOL_ID

PROTOCOL_ID = 'rt-261120-e6d88b3d8dd3'
MAX_TEXT = 256 * 1024
MAX_TRANSCRIPT = 32768
CAPTION_EVENT = 'coffee.caption'


class ProtocolError(ValueError):
    """Invalid or unsupported peer contract (safe to report without payload)."""


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def decode(value):
    try:
        if isinstance(value, bytes):
            if len(value) > 1024 * 1024:
                raise ProtocolError()
            result = msgpack.unpackb(value, raw=False, strict_map_key=True,
                                     max_str_len=MAX_TEXT, max_bin_len=1024 * 1024,
                                     max_array_len=4096, max_map_len=256, max_ext_len=0)
        else:
            if len(value.encode('utf-8')) > MAX_TEXT:
                raise ProtocolError()
            result = json.loads(value, parse_constant=lambda _: (_ for _ in ()).throw(ProtocolError()))
        if not isinstance(result, dict):
            raise ProtocolError()
        return result
    except (ValueError, TypeError, RecursionError, msgpack.UnpackException) as exc:
        raise ProtocolError('Invalid RTC message') from exc


def rpc_id(value):
    return (isinstance(value, str) and len(value) <= 256 or
            type(value) in (int, float) and math.isfinite(value))


class Adapter:
    def __init__(self, observation_url, *, on_transcript=None, on_assistant=None, on_first_audio=None):
        self.observation_url = observation_url
        self.on_transcript = on_transcript
        self.on_assistant = on_assistant
        self.on_first_audio = on_first_audio
        self.audio_started = False
        self.started = self.ready = False
        self.tools = False
        self.pending = set()
        self.transcript = None
        self.audio_ended = self.turn_closed = False
        self.caption_turn = self.caption_sequence = 0
        self.caption_role = None
        self.caption_speaker = ''
        self.caption_content = ''
        self.caption_segment = ''
        self.caption_closed = True

    def captions(self, messages, snapshot=False):
        """Emit display snapshots without changing legacy transcript timing."""
        result = []
        for item in messages:
            role, content = item.get('role'), item.get('content')
            speaker = item.get('speaker_id', '')
            if role not in ('user', 'assistant') or not isinstance(content, str) or not content:
                continue
            if role == 'assistant' and self.turn_closed:
                continue
            speaker_changed = speaker != self.caption_speaker
            if self.caption_closed or role == 'user' and (self.caption_role == 'assistant' or speaker_changed):
                self.caption_turn += 1
                self.caption_role = None
                self.caption_closed = False
            if role != self.caption_role or speaker_changed:
                self.caption_role, self.caption_content = role, ''
                self.caption_speaker = speaker
                self.caption_segment = ''
            addition = content
            if snapshot:
                if content.startswith(self.caption_segment):
                    addition = content[len(self.caption_segment):]
                elif self.caption_segment.startswith(content) or self.caption_content.endswith(content):
                    addition = ''
                self.caption_segment = content
            else:
                self.caption_segment = ''
            combined = self.caption_content + addition
            combined = combined.encode('utf-8')[:MAX_TRANSCRIPT].decode('utf-8', errors='ignore')
            if combined == self.caption_content:
                continue
            self.caption_content = combined
            self.caption_sequence += 1
            result.append(encode({'type': CAPTION_EVENT, 'data': {
                'sequence': self.caption_sequence, 'turn': self.caption_turn,
                'role': role, 'content': combined}}))
        return result

    def flush(self):
        if self.transcript is None:
            return []
        value, self.transcript = self.transcript, None
        if value['role'] == 'user' and value['content'] and self.on_transcript is not None:
            try:
                self.on_transcript(value['content'])
            except Exception:
                # Recording failures must not interrupt the media or text path.
                pass
        elif value['role'] == 'assistant' and value['content'] and self.on_assistant is not None:
            try:
                self.on_assistant(value['content'])
            except Exception:
                pass
        return [encode({'type': 'chat', 'data': [value]})]

    def chat(self, messages):
        if not isinstance(messages, list) or len(messages) > 256:
            raise ProtocolError('Invalid transcript')
        result = []
        for item in messages:
            if (not isinstance(item, dict) or item.get('role') not in ('assistant', 'user')
                    or not isinstance(item.get('content'), str)
                    or not isinstance(item.get('speaker_id', ''), str)):
                raise ProtocolError('Invalid transcript')
            if item['role'] == 'user':
                self.turn_closed = False
            elif self.turn_closed:
                # Text arriving after the completed turn's idle boundary cannot
                # own the next turn's audio or progress acknowledgement.
                continue
            # A speaker/role transition ends the previous utterance. In particular
            # the user's complete text must arrive before the answer/tool call.
            if self.transcript is not None and (self.transcript['role'], self.transcript.get('speaker_id', '')) != (item['role'], item.get('speaker_id', '')):
                result.extend(self.flush())
            if self.transcript is None:
                self.transcript = {'role': item['role'], 'speaker_id': item.get('speaker_id', ''), 'content': ''}
            content = self.transcript['content'] + item['content']
            if len(content.encode('utf-8')) > MAX_TRANSCRIPT:
                raise ProtocolError('Transcript limit exceeded')
            self.transcript['content'] = content
            result.extend(self.captions([item]))
        return result

    def browser(self, value):
        if isinstance(value, bytes):
            if not self.ready or len(value) < 28 or not value.startswith(b'WMP2'):
                raise ProtocolError('Media before ready or invalid framing')
            return [value]
        message = decode(value)
        kind = message.get('type')
        if kind == 'session.init':
            if self.started or message.get('protocol_id') != SDK_PROTOCOL_ID or message.get('media_protocol') != 'wmp2':
                raise ProtocolError('Invalid SDK handshake')
            settings = message.get('session_config', {})
            if not isinstance(settings, dict):
                raise ProtocolError('Invalid session config')
            configs = settings.get('mcp_servers', [])
            if not isinstance(configs, list) or len(configs) > 1:
                raise ProtocolError('Invalid local tools')
            if configs:
                tool = configs[0]
                if (not isinstance(tool, dict) or tool.get('server_id') != 'coffee_vision' or tool.get('namespace') != 'coffee_vision'
                        or tool.get('transport') != 'client'
                        or tool.get('target') != {'transport': 'streamable_http', 'url': self.observation_url}
                        or tool.get('include_tools') != ['judge_brew_step']):
                    raise ProtocolError('Invalid local tools')
                self.tools = True
            message['protocol_id'] = PROTOCOL_ID
            self.started = True
        elif not self.ready:
            raise ProtocolError('Control before ready')
        elif kind == 'mcp':
            envelope = message.get('data', {})
            if not isinstance(envelope, dict) or not isinstance(envelope.get('data'), dict):
                raise ProtocolError('Invalid tool envelope')
            rpc = envelope['data']
            identifier = rpc.get('id')
            key = (type(identifier).__name__, identifier) if rpc_id(identifier) else None
            if envelope.get('server') != 'coffee_vision' or rpc.get('jsonrpc') != '2.0' or key not in self.pending:
                raise ProtocolError('Unsolicited tool response')
            self.pending.remove(key)
            message = {'type': 'mcp.response', 'data': {'server': 'coffee_vision', 'data': rpc}}
        elif kind == 'init_audio_play_done':
            message = {'type': 'init_done'}
        elif kind in ('platform', 'speak'):
            self.turn_closed = self.audio_ended = False
            self.caption_closed = True
        elif kind == 'avatar_control':
            if message.get('status') not in ('active', 'sleep'):
                raise ProtocolError('Invalid avatar mode')
            message = {'type': 'avatar.mode.set', 'mode': message['status']}
        return [encode(message)]

    def upstream(self, value):
        message = decode(value)
        original = message.copy()
        kind = message.get('type')
        prefix = []
        if kind == CAPTION_EVENT:
            raise ProtocolError('Reserved caption event')
        if kind == 'session.ready':
            if (not self.started or self.ready or message.get('protocol_id') != PROTOCOL_ID
                    or message.get('media_protocol') != 'wmp2'):
                raise ProtocolError('Incompatible upstream handshake')
            self.ready = True
            message['protocol_id'] = SDK_PROTOCOL_ID
        elif not self.ready:
            # Errors before the handshake must still reach the UI, but may not
            # masquerade as initialization or open the media gate.
            if kind != 'error':
                raise ProtocolError('Upstream message before ready')
        elif kind == 'chat':
            return self.chat(message.get('messages'))
        elif kind == 'mcp.request':
            envelope = message.get('data', {})
            if not isinstance(envelope, dict) or not isinstance(envelope.get('data'), dict):
                raise ProtocolError('Invalid tool envelope')
            rpc = envelope['data']
            params = rpc.get('params', {})
            identifier = rpc.get('id')
            if (not self.tools or envelope.get('server') != 'coffee_vision'
                    or envelope.get('target') != {'transport': 'streamable_http', 'url': self.observation_url}
                    or rpc.get('jsonrpc') != '2.0' or not rpc_id(identifier)
                    or rpc.get('method') not in ('tools/list', 'tools/call')
                    or not isinstance(params, dict)
                    or rpc.get('method') == 'tools/call' and (params.get('name') != 'judge_brew_step' or params.get('arguments', {}) != {})):
                raise ProtocolError('Unapproved tool request')
            key = (type(identifier).__name__, identifier)
            if key in self.pending or len(self.pending) >= 32:
                raise ProtocolError('Tool request limit exceeded')
            self.pending.add(key)
            if rpc.get('method') == 'tools/call':
                self.turn_closed = self.audio_ended = False
            prefix = self.flush()
            message = {'type': 'mcp', 'data': envelope}
        elif kind == 'status' and isinstance(message.get('data'), dict) and 'state' in message['data']:
            state = message['data']['state']
            if state in ('就绪', '待机') and self.audio_ended:
                if self.transcript is not None and self.transcript['role'] == 'assistant':
                    self.transcript = None
                self.turn_closed = True
                self.caption_closed = True
            elif state in ('正在倾听', '思考中', '动作中', '平台侧指令'):
                self.turn_closed = self.audio_ended = False
            if self.transcript is not None and self.transcript['role'] == 'user' and message['data']['state'] != '正在倾听':
                prefix = self.flush()
            message['data'] = {**message['data'], 'ai_status': message['data']['state']}
        elif kind in ('avatar.motion.play', 'avatar.expression.play'):
            params = message.get('parameters', {})
            name = params.get('action_name')
            if not isinstance(name, str) or len(name) > 160:
                raise ProtocolError('Invalid avatar action')
            message = {'type': 'vrma_play' if kind == 'avatar.motion.play' else 'expression_play',
                       'parameters': {**params, 'actionName': name}}
        if kind in ('sync_data', 'action_unit') and message.get('chat'):
            prefix.extend(self.flush())
            nested = message['chat']
            nested = nested.get('data', []) if isinstance(nested, dict) else nested
            if isinstance(nested, list):
                prefix.extend(self.captions([item for item in nested if isinstance(item, dict)], snapshot=True))
        # Flush text before the SDK receives the actual final audio frame, so
        # idless playback completion can settle the already-visible utterance.
        audio = message if kind == 'audio' else message.get('audio')
        if isinstance(audio, dict):
            payload = audio.get('data')
            if (audio.get('status') in (0, 1) and isinstance(payload, (bytes, str))
                    and payload and not self.audio_started):
                self.audio_started = True
                if self.on_first_audio is not None:
                    identifier = audio.get('utterance_id')
                    self.on_first_audio(identifier if isinstance(identifier, str) and len(identifier) <= 120 else None,
                                        len(payload))
            if audio.get('status') == 2:
                self.audio_started = False
            if audio.get('status') in (0, 1):
                self.turn_closed = self.audio_ended = False
            elif audio.get('status') == 2:
                self.audio_ended = True
        ended_by_control = kind in ('audio_control', 'action_unit_control') and message.get('action') == 2
        if ended_by_control:
            self.audio_started = False
        if isinstance(audio, dict) and audio.get('status') == 2 or ended_by_control:
            prefix.extend(self.flush())
        if isinstance(value, bytes) and message == original:
            return prefix + [value]
        return prefix + [encode(message)]
