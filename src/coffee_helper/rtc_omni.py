"""Authenticated local relay for the original Lizi Omni duplex service."""
from __future__ import annotations

import asyncio
import base64
import binascii
import contextlib
import io
import json
import os
import re
import time
import unicodedata
from urllib.parse import urlsplit

from fastapi import HTTPException
from PIL import Image
from websockets.asyncio.client import connect

from . import bean_dialogue, rtc_relay, spoken_confirmation, focused_question, omni_preparation, omni_clarification
from .beans import BEANS
from .domain import COFFEE_DOSE_GRAMS, SAY
from . import omni_brew_workflow

def validate_jpeg(data: bytes):
    if not 100<len(data)<=2*1024*1024:raise ValueError('invalid frame size')
    with Image.open(io.BytesIO(data)) as image:
        if image.format!='JPEG' or image.width*image.height>4096*2160:raise ValueError('invalid image')
        image.verify()


ENDPOINT = 'ws://127.0.0.1:30015/v1/realtime'
# Lip frames and camera JSON can exceed the previous 512 KiB downlink cap.
UPSTREAM_MAX_BYTES = 2 * 1024 * 1024
_LIP_SYNC_OFF = frozenset({'0', 'false', 'no', 'off'})
_REALTIME_PATH = '/v1/realtime'


def omni_endpoint():
    """Upstream realtime URL. ``COFFEE_OMNI_URL`` overrides the local default."""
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


def omni_headers():
    """Bearer header for the upstream. An empty token sends no Authorization."""
    token = os.getenv('COFFEE_OMNI_TOKEN', '')
    if not isinstance(token, str):
        return {}
    token = token.strip()
    if not token:
        return {}
    return {'Authorization': f'Bearer {token}'}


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
    'dripper_returned': ('discard_rinse', 'first_pour'),
    'rinse_prepared': ('discard_rinse', 'first_pour'),
    'grounds_added': ('grounds', 'rinse', 'discard_rinse'),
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
    '滤纸', '滤杯', '分享壶', '闷蒸', '这支', '埃塞', '耶加雪啡',
    '云南', '卡蒂姆', '哥伦比亚', '卡杜拉',
]

ALLOWED_CLIENT = {
    'input_audio_buffer.append', 'playback.ack', 'response.cancel',
    'input_media.start', 'input_audio_buffer.discontinuity', 'chat.state.get',
    'input_video_frame.append', 'coffee.playback.interrupt',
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


def configuration(live, *, capabilities=None):
    menu = json.dumps(BEANS, ensure_ascii=False)
    native_stage = getattr(live, 'omni_stage', False)
    workflows = [greeting_workflow()]
    if native_stage:
        recipe = live.coach.recipe
        workflows.extend(omni_brew_workflow.workflow_definitions(recipe.pours, recipe.bloom_seconds))
    else:
        workflows.append(omni_clarification.workflow())
    session = {
        'output_media': 'json', 'output_format': 'compact', 'thinking_budget': 0,
        # Short SOP reports still go through addressed-speech and semantic checks.
        # The optional acoustic hint recalled complete responses on these reports.
        'acoustic_completion_observation': False,
        # Once the native semantic and addressee checks have approved a turn,
        # don't wait for speech to remain audible after the speaker has stopped.
        'reply_release_hold_ms': 0,
        # Native d1 speech_present gate. Outer VAD, addressed_to_assistant and
        # surface_sentence_complete stay at the service defaults.
        'decision_speech_threshold': 0.3,
        'reasoning_effort': 'low', 'video_enabled': bool(getattr(live, 'omni_video', False)),
        'camera_view': 'device',
        'assistant_name': '小熊', 'assistant_aliases': ['咖啡大师小熊', '咖啡师'],
        'custom_words': list(CUSTOM_WORDS),
        'system_prompt': (
            '你是小熊（咖啡大师小熊），一位自然亲切的手冲咖啡师。屏幕上正在做手冲动作的3D小熊就是你自己。'
            '每个已听清的用户话轮都要开口回应。视觉问题结合实时相机画面，静默读取coffee_state里的最新observation。'
            '明确可见就说看到什么，看不清就直接告诉用户哪里看不清。问题先用一句中文直接回答。用户没有追问时，不再加第二段解释或罗列风味，'
            '不要说让我检查一下，不读工具参数。' +
            ('语音可选豆、换豆、重开和询问进度。实体操作由摄像头冲煮工作流判断。'
             '教每一步后静默等待摄像头证据，不要求用户逐步口头报告。'
             '摄像头确认当前动作或用户报告当前动作已完成，两者都有效。用户说做好了时按当前节点静默提交confirm_brew_step。'
             '按回执给出下一步指引，用户确认的动作不要声称亲眼看见。'
             '系统按画面确认后会自己提示下一步。仅在当前步骤或轮次不清楚时先读coffee_state。'
             if native_stage else '今天使用语音和用户明确确认推进。') +
            ('你可以依据本次实时相机画面回答看见的器具和动作。画面不清楚时如实说明；'
             '画面问答不能替代coffee_state中的步骤确认。只有清楚看见独立纸边或折缝时才能说滤纸已放入，滤杯的棱纹不算滤纸。' if getattr(live, 'omni_video', False) else
             '摄像头独立视觉模型未启用，不能说看到了或用视觉确定操作。') +
            '选豆必须以coffee_state的bean已提交为准；只是候选或确认问句时不能口称已经选好。'
            '确认候选时完整说出唯一豆名，等用户回答，再调用coffee_state检查实际提交结果。'
            '选豆成功后只用一句确认豆名，再说服务器给的本步指引；除非用户问风味，不作豆款介绍，也不提前教下一步。'
            '听到当前步骤的完成报告（例如“放好了，你看一下呢”“滤纸也放好了”）就是一个完整话轮，请直接回应。'
            '操作报告即使附带“你看一下”也先提交完成动作并等回执。第一句话直接给当前下一步，不复述用户原话；只有用户单独询问画面时再描述画面。'
            '用户想换豆时先查coffee_state，严格按bean_change与bean回应。准备阶段允许改选，已加入咖啡粉后需说明当前杯已开始制作。换豆只简短确认新豆名，不重复开场和摆器具提示。'
            '准备阶段自然改口（如“算了吧，我想喝埃塞这个”“还是喝哥伦比亚吧”）直接调用choose_coffee_bean换豆；只有accepted=true且reason=replaced才可以说已换。'
            '用户说重新选豆、重开一杯或从头开始时调用restart_brew；已加粉后若只说换豆，先问一句是否放弃这杯重开，用户确认后再调用restart_brew。'
            '返回grounds_already_added时说明不能换，禁止声称已经换成任何豆。'
            '尚未提交且无法确定唯一豆款时再询问确认；明确点单时调用choose_coffee_bean，不要在accepted前声称已选定或开始指导摆器具。'
            '当coffee_state的candidate_bean已存在，且用户表达肯定确认（如“可以”“可以啊”“好呀”“行”“就这支”“按你说的来”）时，'
            '直接调用choose_coffee_bean提交该candidate_bean。判断整句话的意图：刚推荐唯一豆款后，“我们试试吧”是接受推荐，填basis=accept_recommendation。'
            '用户任何自然点单都直接静默调用choose_coffee_bean，包括省略主语、语气词和直接说豆名'
            '（如“埃塞吧”“云南。”“选云南”“啊，我选云南”“今天我想喝埃塞”）；'
            'evidence摘取原话中支撑选豆的逐字片段，不要改写，也不要要求固定句式。'
            '用户明确报告当前步骤已经完成时调用confirm_brew_step，按语义给出action。起水提交pour_started，停水提交pour_ended，都给出round_number。用户只说“做好了”时查coffee_state，使用workflow.report_action确认当前节点；闷蒸等待计时结束。例如“我已经完成第一轮注水了”提交pour_ended和1。'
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
            '静默调用工具，禁止说我帮你确认一下这杯的状态、让我检查一下或其他检查前奏。'
            '同一轮不重复风味介绍或确认问句。'
            '明确选豆时先静默调用工具，成功后才开口；若本轮已经回应过豆名，成功后不要再说豆名或已选好，直接说返回的下一步。'
            f'本杯配方固定使用{COFFEE_DOSE_GRAMS}克咖啡粉，coffee_state的dose_grams给出同一粉量。'
            '用户询问本杯粉量时直接告知这个数值，只有流程进入加粉步骤时才引导倒粉。'
            '水温和注水量以coffee_state已知值为准。'
            '用户询问进度时读取coffee_state，用实际阶段回答。'
            '用户闲聊或拒绝喝咖啡时自然聊天，不强迫选豆。豆单为：' + menu),
        'tools': session_tools(live),
        'workflows': workflows,
    }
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
    """Warm the camera-session KV prefix without delaying server startup."""
    try:
        target = omni_endpoint() if endpoint is None else endpoint
        return await asyncio.wait_for(_warm_prefix(target), timeout)
    except asyncio.CancelledError:
        return False
    except Exception:
        return False


async def _warm_prefix(endpoint):
    live = type('WarmLive', (), {'omni_video': True, 'choosing_bean': True, 'epoch': 1})()
    jpeg = base64.b64encode(_warmup_jpeg()).decode()
    async with connect(endpoint, proxy=None, compression=None, max_size=UPSTREAM_MAX_BYTES,
                       additional_headers=omni_headers() or None,
                       open_timeout=5, close_timeout=2) as upstream:
        async for raw in upstream:
            if not isinstance(raw, str):
                continue
            event = json.loads(raw)
            kind = event.get('type')
            if kind == 'session.created':
                await upstream.send(json.dumps(
                    configuration(live, capabilities=event.get('capabilities')), ensure_ascii=False))
            elif kind == 'session.updated':
                await upstream.send(json.dumps({'type': 'input_video_frame.append', 'capture_us': 0, 'jpeg': jpeg}))
            elif kind in ('session.ready', 'error'):
                return True
    return False


class Greeting:
    def __init__(self, live, send, clock=None):
        self.clock = clock or time.monotonic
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
        self.expires_at = self.clock() + 18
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


def change_acknowledgement(bean):
    origin = bean.get('origin') or bean['name']
    return '只说一句“好，换成' + origin + '了。”然后等用户。'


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
            return action['instruction']
    if phase == 'rinse':
        return '沿杯壁把滤纸润湿并贴好，完成后告诉我。'
    return spoken_confirmation.next_instruction(coach)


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
    previous = live.coach.phase if stage else None
    if stage and not model_confirmed:
        criterion = NATIVE_PREPARATION_FACTS.get(action)
        facts = (current_native_proof(live) or {}).get('facts', {})
        visual = facts.get(criterion) if criterion else None
        # A fresh yes/no owns that preparation fact. Pour, level, and finish
        # reports have no camera criterion, so speech still advances them.
        # Distant frames often miss wet white paper or clear rinse water disposal.
        subtle_prep_spoken = action in ('paper_rinsed', 'rinse_prepared', 'rinse_discarded') and visual == 'no'
        if criterion and not subtle_prep_spoken and visual in ('yes', 'no'):
            return False
    accepted = live.coach.confirm_spoken(action, turn_id=turn_id, evidence={}, round_number=round_number,
                                         stage_workflow=stage)
    if accepted and stage and live.coach.phase != previous:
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
    return {'bean': live.selected_bean, 'candidate_bean': candidate if live.choosing_bean else None,
            'choosing_bean': live.choosing_bean,
            'phase': 'choose_bean' if live.choosing_bean else live.coach.phase.value,
            'workflow': workflow,
            'dose_grams': COFFEE_DOSE_GRAMS,
            'visual_available': native_stage, 'fresh': fresh, 'observation': proof,
            'camera_input': bool(getattr(live, 'omni_video', False)),
            'confirmation_source': 'user' if user_confirmed else 'camera', 'epoch': live.epoch,
            'bean_change': (getattr(live, '_omni_latest_input', None) or {}).get('replacement'),
            'bean_selection_revision': getattr(live, 'bean_selection_revision', 0),
            'bean_change_allowed': bool(getattr(live, 'bean_change_allowed', lambda: False)()),
            'last_operation': latest_operation(live)}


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
    text = text.replace('耶加雪菲', '耶加雪啡').replace('卡图拉', '卡杜拉')
    text = re.sub(r'梦莲|梦连|孟莲', '孟连', text)
    text = re.sub(
        r'([这一])只(?=(?:咖啡)?豆(?:子)?|云南|埃塞|哥伦比亚|孟连|耶加|卡蒂姆|卡杜拉|[，,。!！?？\s]*(?:吗|么)?[，,。!！?？\s]*$)',
        r'\1支', text)
    text = re.sub(
        r'(埃塞俄比亚|哥伦比亚圣洁庄园|云南孟连|耶加雪啡|圣洁庄园|卡蒂姆|卡杜拉|'
        r'74110|七四一一零|埃塞|耶加|云南|孟连|哥伦比亚|哥伦)(?:之汁|这汁|这枝|这知)',
        r'\1这支', text)
    text = text.replace('那只', '那支')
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
    for bean, aliases in zip(BEANS, bean_dialogue.ALIASES):
        names = {*aliases, bean['name']}
        if bean['id'] == 'ethiopia_74110':
            names.update(bean['name'] + suffix for suffix in ('74110', '七四一一零'))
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
    match = re.fullmatch(
        when + r'我' + when + r'(?:就)?(?:想|还是)?' + when
        + r'(?:选择|选用|喝|选|要)(?:这个|这支|这款|一杯|一支|一款|一包)?'
        r'([^，,。！？?！<>“”"「」]+?)(?:吧|啊|呀|就好)?', text)
    if not match:
        return original
    body = re.sub(r'(?:这支|这款|这个)?(?:的)?(?:咖啡豆|豆子|咖啡)$', '', match.group(1)).strip()
    body = re.sub(r'(?:这支|这款)$', '', body)
    body = re.sub(r'的$', '', body)
    regional = (
        ('yunnan_catimor', r'云南(?:的)?(?:孟连|梦莲|梦连|孟莲)?卡蒂姆'),
        ('ethiopia_74110', r'(?:埃塞俄比亚|埃塞)(?:的)?耶加雪啡(?:74110)?'),
        ('colombia_caturra', r'哥伦比亚(?:的)?(?:圣洁庄园)?卡杜拉'),
    )
    matches = [identifier for identifier, pattern in regional if re.fullmatch(pattern, body)]
    if len(matches) == 1:
        body = next(bean['name'] for bean in BEANS if bean['id'] == matches[0])
    command = '我选' + body
    identifier, _, _ = bean_dialogue.interpret(command)
    return command if identifier else original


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
    polite = re.search(r'(?:可以吗|好吗|行吗|好不好)[。！!？?]*$', text)
    pointed = re.search(r'(?:对吧|对吗)[。！!？?]*$', text)
    if not polite and not pointed:
        return (not re.search(r'[？?]|吗|要不要|想不想', text)
                and any(len(bean_ids_in(clause)) == 1 and re.search(
                    r'^(?:那|那么|好呀|好的)?(?:我(?:给你)?推荐|推荐你|(?:你可以|咱们|我们)?试(?:一)?试|可以试喝)', clause.strip())
                    for clause in re.split(r'[，,。！!]', text)))
    if pointed and not re.search(r'就选|要选|选定|选择|想要|试试|试喝|想试|冲|来一杯|来杯|喝(?!过)', text):
        return False
    return True


def note_bean_output(live, event, connection=None):
    """Authorize yes only after one response's named proposal is fully played."""
    if not live.choosing_bean:
        _note_restart_offer(live, event)
        return
    kind = event.get('type')
    responses = getattr(live, '_omni_bean_responses', {})
    if kind == 'response.utterance':
        current_key = getattr(live, '_omni_latest_input_key', None)
        if current_key is not None and source_key(event) != current_key:
            return
        text, unit, response = event.get('text'), event.get('utterance_id'), event.get('response_id')
        if not all(isinstance(value, str) and value for value in (text, unit, response)):
            return
        if len(responses) >= 16 and response not in responses:
            responses.pop(next(iter(responses)))
        row = responses.setdefault(response, {'epoch': live.epoch, 'connection': connection,
            'sequence': getattr(live, '_omni_user_sequence', 0), 'source': source_key(event),
            'units': {}, 'candidates': set(), 'question': False, 'invalid': False})
        if (row['epoch'] != live.epoch or row['connection'] is not connection or row['source'] != source_key(event)
                or row['sequence'] != getattr(live, '_omni_user_sequence', 0)):
            return
        if unit in row['units'] or len(row['units']) >= 32:
            return
        live._omni_bean_offer = None
        row['units'][unit] = False
        text = bean_language(text)
        row['candidates'].update(bean['id'] for bean, aliases in zip(BEANS, bean_dialogue.ALIASES)
                                 if any(alias in text for alias in aliases))
        row['invalid'] |= bool(re.search(r'不是|不(?:要|想|能|用|再)?(?:选|喝)|不能|别选|取消|如果|假如', text))
        row['question'] |= len(row['candidates']) == 1 and _bean_offer_question(text)
        live._omni_bean_responses = responses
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
        live._omni_bean_responses = {key: row for key, row in responses.items()
                                   if retired is not None and key not in retired}
        offer = getattr(live, '_omni_bean_offer', None)
        if offer and (retired is None or offer['response_id'] in retired):
            live._omni_bean_offer = None


def premature_selection(text):
    if not isinstance(text, str):
        return False
    text = bean_language(text)
    aliases = '|'.join(re.escape(alias) for names in bean_dialogue.ALIASES for alias in names)
    named_confirmation = (
        r'(?:' + aliases + r'|这支豆|这款豆|这个豆款|豆款)'
        r'[，,、\s]*(?:这就|我|已经|已)?(?:给你|为你|帮你)?(?:安排上(?:了)?|确认(?:了|啦|好(?:了)?))(?=[，,。！!\s]|$)'
    )
    for clause in re.split(r'[。！!\n]', text):
        if re.search(r'[？?]|吗|么|对吧|对吗|还没|尚未|未曾|没有|不是|不能|不要|不确定|未选|没选|未提交|没提交|没(?:给你|为你|帮你)?(?:安排|确认)', clause):
            continue
        if re.search(
                r'(?:已(?:经)?|确认|就)(?:给你|为你|帮你)?(?:选好|选定|选择了|选了|提交)|'
                r'(?:就选|已经选|已选)(?:云南|埃塞|哥伦|这支|这款)', clause
        ) or re.search(named_confirmation, clause):
            return True
    conditional = re.search(r'选好后|选定后|选择后|选完后|确认后|如果|等你|一般|通常|例如|建议|不要|不能|还不能|先别|[？?]', text)
    named = any(alias in text for names in bean_dialogue.ALIASES for alias in names)
    setup = (not conditional and '分享壶' in text and '滤杯' in text
             and re.search(r'(?:现在|接下来|请|先)(?:你)?(?:先)?(?:把)?.{0,30}(?:摆好|放好|架好|放稳)', text)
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
                    reply_instruction='不要继续调用工具。自然确认已提交豆名一次，然后只给出这一步：' + instruction))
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
            # The model owns spoken step intent. Only its tool call commits the action.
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
                    reply_instruction='步骤已更新。只说当前动作：' + instruction))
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
_UNCERTAIN_VISUAL_ANSWER = re.compile(r'(?:画面|镜头|我).{0,8}(?:还没看清|还看不清|看不清|还不能确认|暂时无法确认)')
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
    'discard_rinse': re.compile(r'(?:润纸水|洗纸水|滤纸水).{0,8}倒(?:掉|好)(?:了|啦)'),
    'grounds': re.compile(r'咖啡粉.{0,12}(?:倒好|加好|已(?:经)?.{0,4}(?:倒|加))'),
}


def bean_ids_in(text):
    if not isinstance(text, str):
        return []
    text = bean_language(text)
    found = []
    for bean, aliases in zip(BEANS, bean_dialogue.ALIASES):
        if any(alias and alias in text for alias in aliases):
            found.append(bean['id'])
    return found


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
    aliases = next(names for bean, names in zip(BEANS, bean_dialogue.ALIASES) if bean['id'] == identifier)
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
    ('paper_placed', re.compile(r'(?:滤纸|纸)折好放进|绿植(?:也)?放好')),
    ('dripper_placed', re.compile(r'杯子和壶都架稳|壶都架稳|架稳啦|滤杯架稳')),
)
_PHASE_GENERIC = {
    'acquire': 'dripper_placed', 'dripper': 'dripper_placed', 'paper': 'paper_placed',
    'rinse': 'paper_rinsed', 'grounds': 'grounds_added', 'first_pour': 'pour_ended',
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
    action = _PHASE_GENERIC.get(phase) if bare else None
    return (action, None) if action else None


def controlled_completion(text, phase=None):
    """Explicit spoken completion, excluding negation, questions, future, and quotation."""
    if not isinstance(text, str):
        return None
    parsed = spoken_confirmation.report(text, phase)
    if parsed:
        return parsed
    if _UNCONTROLLED_COMPLETION.search(text):
        return None
    cleaned = addressed_main_clause(text)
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


def _native_step_mismatch(live, text, demo_phase=None):
    phase = demo_phase or _coach_phase_name(live)
    current_stage = _PHASE_DEMONSTRATION.get(phase)
    if current_stage is None:
        return False
    paragraphs = re.split(r'(?<=[。！？!?；;\n])|[，,](?=但|不过|现在|接下来|下一步|先)', text)
    completion = _CURRENT_COMPLETION.get(phase)
    for paragraph in paragraphs:
        clause = paragraph.strip()
        question = bool(re.search(r'[?？吗]$', clause))
        if _STEP_NOT_DIRECT.search(clause) or question and not _QUESTION_DIRECTIVE.search(clause):
            continue
        if completion and not question and completion.search(clause):
            return True
        if not _STEP_DIRECTIVE.search(clause):
            continue
        for stage, pattern in _STAGE_ACTIONS:
            out_of_order = (_STAGE_ORDER[stage] > _STAGE_ORDER[current_stage]
                            or phase in ('wait', 'intermediate_wait') and stage == 'pour'
                            or demo_phase is not None and stage != current_stage)
            if out_of_order and pattern.search(clause):
                return True
    return False


_SPOKEN_DOSE = re.compile(r'(\d+(?:\.\d+)?|[一二三四五六七八九两]?十[一二三四五六七八九]?|[一二三四五六七八九两])\s*(?:克|[gG]\b)')


def _is_recipe_dose(value):
    return (value in ('二十', '两十') if not value.isascii()
            else float(value) == COFFEE_DOSE_GRAMS)


def _stage_question(text):
    if not isinstance(text, str):
        return None
    if _BREW_POWDER_DOSE.search(text):
        return 'dose'
    if focused_question.topic(text) or _BREW_VISUAL_QUERY.search(text):
        return 'evidence'
    if re.search(r'接下来怎么做|下一步(?:做什么|怎么做|是什么|呢)|现在要做什么', text):
        return 'instruction'
    return None


def _native_question_reply(live, text, kind, *, display=False):
    instruction = brew_instruction(live)
    if kind == 'dose':
        return f'本杯配方用{COFFEE_DOSE_GRAMS}克咖啡粉。'
    if kind == 'evidence':
        topic = focused_question.topic(text)
        fact = _FOCUSED_VISUAL_FACT.get(topic) if topic else _CURRENT_PHASE_FACT.get(_coach_phase_name(live))
        facts = (current_native_proof(live) or {}).get('facts', {})
        if topic == 'remaining_time' and _coach_phase_name(live) == 'wait':
            return instruction if display else '按当前闷蒸倒计时回答。' + instruction
        if facts.get(fact) not in ('yes', 'no'):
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


def stage_reply_fallback(live, text):
    kind = _stage_question(text)
    if kind and not live.choosing_bean:
        return _native_question_reply(live, text, kind, display=True)
    receipt = latest_operation(live)
    if receipt and receipt.get('accepted'):
        return '好，' + brew_instruction(live)
    return '我听到了，刚才的回答没能播出来。可以再说一遍吗？'



def unverified_skip(live, text, *, demo_phase=None, dose_reply=False):
    if getattr(live, 'choosing_bean', True) or not isinstance(text, str):
        return False
    if getattr(live, 'omni_stage', False):
        dose_context = dose_reply or ('咖啡粉' in text or '粉量' in text) and _STEP_DIRECTIVE.search(text)
        if dose_context and any(not _is_recipe_dose(value) for value in _SPOKEN_DOSE.findall(text)):
            return True
        if _native_step_mismatch(live, text, demo_phase):
            return True
        if demo_phase is not None:
            return False
    if re.search(r'如果|假如|还不能|不要|不能|先别|一般|通常|例如|建议|[?？]', text):
        return False
    coach = getattr(live, 'coach', None)
    phase = getattr(getattr(coach, 'phase', None), 'value', None)
    instruction = brew_instruction(live)
    if instruction and (instruction in text or text.strip('。！! ') in instruction):
        return False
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
    if verbatim_text(supplied) != verbatim_text(raw):
        return {'accepted': False, 'reason': 'transcript_mismatch'}
    cached = getattr(live, '_omni_selection_result', None)
    if cached and cached['key'] == key and cached['bean_id'] != identifier:
        return {'accepted': False, 'reason': 'conflicting_replay'}
    evidence_ok = (isinstance(evidence, str) and bool(verbatim_text(evidence))
                   and verbatim_text(evidence) in verbatim_text(raw))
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
            reply = change_acknowledgement(selected) if reason == 'replaced' else (
                '不要继续调用工具。自然确认已提交豆名一次，然后只给出这一步：' + instruction)
            result = operation_receipt(
                live, accepted=True, reason=reason,
                operation='replace_bean' if reason == 'replaced' else 'select_bean',
                bean=selected, terminal=True, next_instruction=instruction, reply_instruction=reply)
            return remember_operation(live, current, result)
    heard = (current.get('heard_offer') or {}).get('bean_id')
    proposed = heard or (getattr(live, 'bean_proposal', None)
                         if getattr(live, '_omni_played_candidate', None) is None else None)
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
                  and not semantic_choice_allowed(raw, evidence, identifier, proposed=proposed)):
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
            reply = change_acknowledgement(selected) if reason == 'replaced' else (
                '不要继续调用工具。自然确认已提交豆名一次，然后只给出这一步：' + instruction)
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
                      reply_instruction='不要继续调用工具。自然确认已提交豆名一次，然后只给出这一步：' + instruction)
    remember_operation(live, current, result)
    live._omni_selection_result = {'key': key, 'bean_id': identifier, 'result': result,
                                   'arguments': dict(proposal)}
    live.log_voice_session('omni_selection', source='native_tool', accepted=bool(accepted),
                           reason=result['reason'], bean_id=identifier, evidence=evidence,
                           basis='accept_recommendation' if contextual else 'named_order',
                           heard_bean_id=heard)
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
    if (not getattr(live, 'active', False) or not current or key is None
            or current.get('connection') is not connection or current.get('epoch') != live.epoch
            or key != current.get('key')):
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
            confirmed_action=action, reply_instruction='步骤已更新。只说当前动作：' + instruction)
        return remember_operation(live, current, result)
    step_scope = current.get('step_scope')
    if step_scope and not omni_preparation.same_scope(step_scope, omni_preparation.scope(live, connection)):
        instruction = brew_instruction(live)
        return {'accepted': False, 'reason': 'step_not_applicable', 'detail': 'step_changed_since_input',
                'next_instruction': instruction, 'reply_instruction': '步骤已经更新，只提示当前动作：' + instruction}
    phase = getattr(getattr(getattr(live, 'coach', None), 'phase', None), 'value', None)
    instruction = brew_instruction(live)
    out_of_order = (getattr(live, 'stage_live', False) and action != STAGE_REPORT_ACTION.get(phase)
                    and not (phase == 'discard_rinse' and action == 'rinse_prepared'))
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
    result = operation_receipt(
        live, accepted=True, reason='confirmed', operation='confirm_step',
        bean=getattr(live, 'selected_bean', None), terminal=True, next_instruction=instruction,
        confirmed_action=action, confirmation_source='user',
        reply_instruction='这是用户确认的完成动作。如果用户问是否看到了，说明按用户报告记录。接着说当前动作：' + instruction)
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

    def allow(self, value, *, updated, ready, now):
        if value['type'] != 'input_video_frame.append':
            if not ready:
                raise ValueError('Omni media is not ready')
            return True
        if not self.enabled or not updated:
            raise ValueError('Camera input is not enabled')
        stamp = value['capture_us']
        if not ready:
            if self.bootstrap_sent or stamp != 0:
                raise ValueError('Only one bootstrap frame is allowed')
            self.bootstrap_sent = True
            self.last_arrival = now
            return True
        if stamp <= self.last_capture:
            return False
        # A 1 Hz sender can arrive just before the wall-clock boundary because
        # encoding and transport delay change between frames. Keep a bounded
        # allowance instead of discarding every other otherwise fresh frame.
        if self.last_arrival is not None and now - self.last_arrival < .9:
            return False
        self.last_arrival, self.last_capture = now, stamp
        return True


class GuidanceGate:
    """Bind a phase answer to its committed input and fresh tool result."""
    CANCEL_ERROR_WINDOW = 5

    def __init__(self):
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
        self.recovery_required = False

    def response_key(self, event):
        return event.get('response_id') or (self.current_response
            if self.current_response and self.responses.get(self.current_response) == source_key(event)
            else source_key(event))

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
                    'reply_instruction': ('不要继续调用工具。本轮已说过豆名，不要再确认豆名或重复已选好，只说这一步：'
                                          if mentioned else '不要继续调用工具。自然确认已提交豆名一次，然后只给出这一步：')
                    + instruction})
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
            candidates = [bean for bean, aliases in zip(BEANS, bean_dialogue.ALIASES)
                          if any(alias in text for alias in aliases)]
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
        key = (source_key(event) or self.response_key(event), id(connection))
        name = event.get('name')
        counts = self.tools.setdefault(key, {})
        counts[name] = counts.get(name, 0) + 1
        terminal = self.terminal.get(key)
        if counts[name] > 1 or terminal:
            if terminal:
                self.terminal_reads[key] = self.terminal_reads.get(key, 0) + 1
            if counts[name] > 2 or self.terminal_reads.get(key, 0) > 1:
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
        elif name == TOOL_NAME and event.get('arguments') == {}:
            result = state(live)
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
        native_question = getattr(live, 'omni_stage', False) and _stage_question(text)
        required = (not restarted and not live.choosing_bean and (
            bool(spoken_confirmation.report(text, heard_phase)) or change_request or bool(focused_question.topic(text))
            or native_question
            or bool(re.search(r'接下来|下一步|现在.*(?:做|步骤|进度)|(?:看一下|看看)(?:当前|现在|进度|状态)?[？?。]*$', text))))
        if len(self.inputs) >= 128:
            old = next(iter(self.inputs))
            self.inputs.pop(old, None)
            self.checked.pop(old, None)
        self.inputs[key] = (required, self.phase(live))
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
        if event.get('type') != 'response.utterance':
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
                    targets = [bean['id'] for bean, aliases in zip(BEANS, bean_dialogue.ALIASES)
                               if any(alias in target_text for alias in aliases)]
                    if switch and targets and targets != [selected['id']]:
                        wrong_change = True
            failed_claim = claims_failed_replacement(live, text)
            grounded_answer = (question == 'evidence' and isinstance(request_text, str) and
                               text.strip() == _native_question_reply(live, request_text, question, display=True))
            skipped = (not grounded_answer and (native_stage or not workflow_guidance)
                       and unverified_skip(live, text, demo_phase=demo_phase, dose_reply=question == 'dose'))
            if preamble or false_setup or wrong_change or failed_claim or skipped or any(clause in seen for clause in clauses):
                if isinstance(identifier, str):
                    self.blocked.add(identifier)
                return False
            seen.update(clauses)
            if any(alias in text for aliases in bean_dialogue.ALIASES for alias in aliases):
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
        if required and required[0] and not restarted and not workflow_guidance and (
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

    def observe(self, event):
        kind, epoch = event.get('type'), event.get('epoch')
        # Viseme frames never own playback. Retired ids are dropped in from_service.
        if kind in ('response.lip.delta', 'response.lip.failed'):
            return
        response, utterance = event.get('response_id'), event.get('utterance_id')
        if kind in ('session.created', 'session.ready') and type(epoch) is int:
            self.epoch = epoch
        if kind in ('playback.clear', 'error'):
            if kind == 'playback.clear':
                self._retire(event)
            self.active = self.published = self.current = None
            self.verified = False
        if kind == 'response.created' and epoch == self.epoch:
            self.current = response
        elif kind == 'response.utterance' and epoch == self.epoch:
            self.published = response
        elif kind == 'playback.started' and epoch == self.epoch:
            self.active = (epoch, response, utterance)
            self.onset_sample = self.capture_end
            self.verified = False
        elif kind == 'input_audio_transcription.committed' and self.active:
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
        return None, False


async def serve(ws, live, check):
    relay = live.rtc_relay
    marker = None
    tasks = []
    code = 1000
    try:
        query = list(ws.query_params.multi_items())
        origin_ok = rtc_relay.same_origin(ws)
        ws.scope['query_string'] = b''
        check()
        if (not origin_ok or len(query) != 1 or query[0][0] != 'token'
                or not isinstance(query[0][1], str) or len(query[0][1]) > 160):
            raise ValueError('Invalid Omni origin or token')
        marker, _ = relay.consume(query[0][1], 'https://localhost', live.epoch, 'omni')
        epoch = live.epoch
        await ws.accept()
        async with connect(omni_endpoint(), proxy=None, compression=None,
                           max_size=UPSTREAM_MAX_BYTES, additional_headers=omni_headers() or None,
                           max_queue=4, open_timeout=10, close_timeout=3) as upstream:
            started = last_seen = time.monotonic()
            ready = False
            updated = False
            video = VideoInput(bool(getattr(live, 'omni_video', False)))
            gate = GuidanceGate()
            interruptions = PlaybackInterruption()
            browser_write_lock = asyncio.Lock()

            async def send_browser(raw):
                async with browser_write_lock:
                    await asyncio.wait_for(ws.send_text(raw), 5)

            async def send_control(event):
                await asyncio.wait_for(upstream.send(json.dumps(event, ensure_ascii=False)), 5)

            greeting = Greeting(live, send_control)
            brew = (omni_brew_workflow.BrewWorkflow(live, send_control)
                    if getattr(live, 'omni_stage', False) else None)
            clarification = None if brew else omni_clarification.Clarification(live, marker, send_control)

            def valid():
                check()
                if not live.active or live.epoch != epoch or relay.active is not marker:
                    raise ValueError('Coffee session changed')

            async def from_browser():
                nonlocal last_seen
                while True:
                    message = await ws.receive()
                    if message['type'] == 'websocket.disconnect':
                        return
                    valid()
                    received = time.monotonic()
                    value = client_message(message.get('text'))
                    if value['type'] == 'coffee.playback.interrupt':
                        result = await interruptions.request(
                            value, live=live, greeting=greeting, send=send_control)
                        await send_browser(json.dumps(result))
                        last_seen = time.monotonic()
                        continue
                    if not video.allow(value, updated=updated, ready=ready, now=received):
                        continue
                    await asyncio.wait_for(upstream.send(json.dumps(value)), 5)
                    if value['type'] == 'input_audio_buffer.append':
                        interruptions.capture(value)
                        await greeting.maybe_start()
                    last_seen = time.monotonic()
                    if value['type'] == 'input_video_frame.append':
                        live.log('omni-events.jsonl', {
                            'type': 'coffee.camera.forwarded', 'capture_us': value['capture_us'],
                            'received_after_open_ms': round((received - started) * 1000, 1),
                            'forward_delay_ms': round((last_seen - received) * 1000, 1),
                            'bootstrap': value['capture_us'] == 0,
                        })

            async def from_service():
                nonlocal last_seen, ready, updated, code
                configured = False
                heard_scope = None
                input_speaking = False
                async for raw in upstream:
                    valid()
                    if not isinstance(raw, str) or len(raw.encode()) > UPSTREAM_MAX_BYTES:
                        raise ValueError('Unexpected Omni downlink')
                    event = json.loads(raw)
                    kind = event.get('type')
                    if gate.handle_cancel_error(event):
                        live.log('omni-events.jsonl', {'type': 'coffee.guidance.reconnect',
                                                     'reason': 'stale_targeted_cancel'})
                        code = 1012
                        return
                    if brew is not None and kind == 'chat.state' and 'input' in event:
                        speaking = event['input'] == 'speaking'
                        if speaking and not input_speaking:
                            heard_scope = None if live.choosing_bean else omni_preparation.scope(live, marker)
                        input_speaking = speaking
                    await greeting.observe(event)
                    if brew is not None:
                        await brew.observe(event)
                    interrupt_result, handled_error = await interruptions.event(
                        event, live=live, greeting=greeting, send=send_control)
                    if interrupt_result:
                        await send_browser(json.dumps(interrupt_result))
                    if handled_error:
                        continue
                    if kind in ('workflow.result', 'workflow.guidance', 'session.ready', 'session.updated', 'response.done',
                                'response.audio.done', 'response.lip.failed', 'playback.started', 'playback.completed', 'playback.clear', 'error'):
                        live.log('omni-events.jsonl', {key: event[key] for key in
                            ('type', 'epoch', 'response_id', 'utterance_id', 'sampling_rate', 'samples', 'code', 'run_id', 'status', 'request_id', 'reason', 'response_ids')
                            if key in event})
                    if kind == 'session.created':
                        if configured:
                            raise ValueError('Repeated session creation')
                        configured = True
                        await upstream.send(json.dumps(
                            configuration(live, capabilities=event.get('capabilities')), ensure_ascii=False))
                    elif kind == 'session.updated':
                        updated = True
                    elif kind == 'session.ready':
                        ready = True
                    elif kind == 'input_audio_transcription.committed':
                        await committed(live, event, connection=marker, heard_scope=heard_scope)
                        heard_scope = None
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
                    if kind == 'input_audio_transcription.committed' and turn == 'omni:' + str(event.get('item_id')):
                        await send_browser(json.dumps({'type': 'coffee.reply.pending', 'turn': turn,
                                                       'text': stage_reply_fallback(live, current['text'])}, ensure_ascii=False))
                    if not gate.allow(live, event):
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
                            kind in {'session.created', 'session.updated', 'session.ready', 'chat.state', 'error'}
                            or isinstance(kind, str) and kind.startswith(('response.', 'playback.', 'input_audio_transcription.'))):
                        if kind == 'response.utterance' and turn:
                            raw = json.dumps({**event, 'coffee_turn': turn}, ensure_ascii=False)
                        await send_browser(raw)
                    last_seen = time.monotonic()

            async def watchdog():
                while True:
                    await asyncio.sleep(1)
                    valid()
                    await greeting.tick()
                    if brew is not None:
                        await brew.tick(greeting_done=greeting.foreground_clear, camera_t=video.last_capture / 1_000_000)
                    else:
                        await clarification.tick()
                    if time.monotonic() - last_seen > 60 or time.monotonic() - started > 1800:
                        raise ValueError('Omni session expired')

            tasks = [asyncio.create_task(fn()) for fn in (from_browser, from_service, watchdog)]
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
    except asyncio.CancelledError:
        code = 1001
    except (ValueError, HTTPException):
        code = 1008
    except Exception:
        code = 1011
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if marker is not None:
            relay.release(marker)
        with contextlib.suppress(Exception):
            await ws.close(code=code)
