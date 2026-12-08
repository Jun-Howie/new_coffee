"""Scope native generation guards to one response; never acknowledge dropped PCM."""
import asyncio
from types import SimpleNamespace

import pytest

from coffee_helper import rtc_omni


def live(choosing=True):
    return SimpleNamespace(epoch=1, choosing_bean=choosing, selected_bean=None,
        bean_proposal=rtc_omni.BEANS[0]['id'],
        coach=SimpleNamespace(phase=SimpleNamespace(value='paper'), phase_since=2))


def event(kind='response.utterance', text=None, response='r1', revision=7, **extra):
    value = {'type': kind, 'epoch': 1, 'configuration_revision': 1,
             'input_revision': revision, 'response_id': response, **extra}
    if text is not None:
        value['text'] = text
    return value


def test_rejected_choice_returns_one_actionable_question_without_reexecuting(monkeypatch):
    calls = []
    async def reject(*args, **kwargs):
        calls.append(args)
        return {'accepted': False, 'reason': 'unsupported_evidence'}
    monkeypatch.setattr(rtc_omni, 'choose_from_tool', reject)
    gate, session = rtc_omni.GuidanceGate(), live()
    proposal = event('response.tool.call', name=rtc_omni.CHOOSE_TOOL_NAME, arguments={})
    session._omni_latest_input = {'key': rtc_omni.source_key(proposal), 'epoch': 1,
                                 'text': '我想喝' + rtc_omni.BEANS[0]['name']}
    result = asyncio.run(gate.dispatch_tool(session, proposal, connection=None))
    assert result['terminal'] and not result['accepted']
    assert '就选' + rtc_omni.BEANS[0]['name'] + '，可以吗？' in result['reply_instruction']
    again = asyncio.run(gate.dispatch_tool(session, proposal, connection=None))
    assert again == result and len(calls) == 1
    assert 'r1' not in gate.blocked, 'first harmless recheck still allows the terminal reply'
    assert gate.allow(session, event(text='就选' + rtc_omni.BEANS[0]['name'] + '，可以吗？'))
    assert asyncio.run(gate.dispatch_tool(session, proposal, connection=None)) == result
    assert 'r1' in gate.blocked
    assert not gate.allow(session, event(text='先把滤杯放好。'))
    assert gate.allow(session, event(text='想喝偏果香的吗？', response='r2', revision=8))


def test_state_tool_is_read_once_and_does_not_cap_future_brewing_turns(monkeypatch):
    calls = []
    monkeypatch.setattr(rtc_omni, 'state', lambda _: calls.append(1) or {'phase': 'paper'})
    gate, session = rtc_omni.GuidanceGate(), live(False)
    query = event('response.tool.call', name=rtc_omni.TOOL_NAME, arguments={})
    assert asyncio.run(gate.dispatch_tool(session, query, connection=None)) == {'phase': 'paper'}
    assert asyncio.run(gate.dispatch_tool(session, query, connection=None))['terminal']
    assert calls == [1]
    next_query = {**query, 'response_id': 'r2', 'input_revision': 8}
    assert asyncio.run(gate.dispatch_tool(session, next_query, connection=None)) == {'phase': 'paper'}
    assert calls == [1, 1]


@pytest.mark.parametrize('text', ['我帮你确认一下这杯的状态。', '让我检查一下当前的状态。',
    '先把白色滤杯架在分享壶上。', '把玻璃分享壶放稳。'])
def test_uncommitted_setup_and_audible_preamble_are_blocked(text):
    gate, session = rtc_omni.GuidanceGate(), live()
    assert not gate.allow(session, event(text=text))
    assert not gate.allow(session, event('response.audio.delta'))
    assert gate.allow(session, event(text='你今天心情怎么样？', response='r2', revision=8))


def test_duplicate_flavor_is_scoped_to_same_response_even_after_fast_commit():
    gate, session = rtc_omni.GuidanceGate(), live(False)
    text = '这支豆子喝起来带有花香和柑橘。'
    assert gate.allow(session, event(text=text))
    assert not gate.allow(session, event(text=text))
    assert gate.allow(session, event(text=text, response='r2', revision=8))
    assert gate.allow(session, event(text='如果选好后，把滤杯放好就能开始。', response='r3'))


def test_safe_cancel_requires_current_owner_and_stale_error_requests_recovery():
    gate, session = rtc_omni.GuidanceGate(), live()
    gate.allow(session, event('response.created'))
    assert not gate.allow(session, event(text='我帮你确认一下这杯的状态。'))
    sent = []
    async def send(value):
        sent.append(value)
    asyncio.run(gate.cancel_blocked(event(), send))
    asyncio.run(gate.cancel_blocked(event(), send))
    assert sent == [{'type': 'response.cancel', 'response_id': 'r1'}]
    assert gate.handle_cancel_error({'type': 'error', 'message': 'Cancellation targets a stale response'})
    assert not gate.handle_cancel_error({'type': 'error', 'message': 'Cancellation targets a stale response'})
    gate.allow(session, event('response.created', response='r2', revision=8))
    gate.cancelled.clear()
    asyncio.run(gate.cancel_blocked(event(), send))
    assert len(sent) == 1, 'never cancel a newer response for an older suppressed one'


def test_stale_cancel_error_still_recovers_after_native_playback_clear(monkeypatch):
    now = 100
    monkeypatch.setattr(rtc_omni.time, 'monotonic', lambda: now)
    gate, session = rtc_omni.GuidanceGate(), live()

    async def send(_):
        pass

    gate.allow(session, event('response.created'))
    assert not gate.allow(session, event(text='我帮你确认一下这杯的状态。'))
    asyncio.run(gate.cancel_blocked(event(), send))
    assert not gate.handle_cancel_error({'type': 'playback.clear', 'epoch': 1, 'response_ids': ['r1']})
    stale = {'type': 'error', 'message': 'Cancellation targets a stale response'}
    assert not gate.handle_cancel_error({**stale, 'response_id': 'r2'})
    assert not gate.handle_cancel_error({**stale, 'epoch': 2})
    assert gate.handle_cancel_error(stale)

    gate.allow(session, event('response.created', response='r2', revision=8))
    assert not gate.allow(session, event(response='r2', revision=8, text='我帮你确认一下这杯的状态。'))
    asyncio.run(gate.cancel_blocked(event(response='r2', revision=8), send))
    now += gate.CANCEL_ERROR_WINDOW + 1
    assert not gate.handle_cancel_error(stale)


def test_terminal_does_not_promote_untrusted_arguments_or_old_candidate():
    gate, session = rtc_omni.GuidanceGate(), live()
    proposal = event('response.tool.call', arguments={'bean_id': rtc_omni.BEANS[0]['id']})
    result = gate.terminal_result(session, {'accepted': False, 'reason': 'stale_input'}, proposal)
    assert rtc_omni.BEANS[0]['name'] not in result['reply_instruction']
    assert rtc_omni.bean_dialogue.OPENING in result['reply_instruction']
    session.choosing_bean = False
    session.selected_bean = rtc_omni.BEANS[1]
    result = gate.terminal_result(session, {'accepted': False, 'reason': 'already_selected'}, proposal)
    assert result['bean'] == rtc_omni.BEANS[1] and not result['choosing_bean']
    assert '不要重新询问选豆' in result['reply_instruction']


def test_success_is_terminal_across_phase_change_and_tool_without_response_id(monkeypatch):
    gate, session = rtc_omni.GuidanceGate(), live()
    gate.allow(session, event('response.created'))
    name = rtc_omni.BEANS[1]['name']
    assert gate.allow(session, event(text='好嘞，' + name + '。'))
    calls = []
    async def choose(*args, **kwargs):
        calls.append(1)
        session.choosing_bean = False
        session.selected_bean = rtc_omni.BEANS[1]
        session.coach.phase.value = 'acquire'
        return {'accepted': True, 'reason': 'already_committed', 'bean': session.selected_bean}
    monkeypatch.setattr(rtc_omni, 'choose_from_tool', choose)
    monkeypatch.setattr(rtc_omni.spoken_confirmation, 'next_instruction', lambda _: '先把滤杯稳稳架在分享壶上。')
    tool = event('response.tool.call', name=rtc_omni.CHOOSE_TOOL_NAME, arguments={})
    tool.pop('response_id')
    result = asyncio.run(gate.dispatch_tool(session, tool, connection=None))
    assert result['terminal'] and result['next_instruction'] == '先把滤杯稳稳架在分享壶上。'
    assert '不要再确认豆名' in result['reply_instruction']
    read = {**tool, 'name': rtc_omni.TOOL_NAME}
    assert asyncio.run(gate.dispatch_tool(session, read, connection=None)) == result
    assert len(calls) == 1
    assert 'r1' not in gate.blocked
    assert gate.allow(session, event(text=result['next_instruction']))
    assert asyncio.run(gate.dispatch_tool(session, read, connection=None)) == result
    assert 'r1' in gate.blocked
    assert gate.allow(session, event(text=name + '这杯先把滤杯稳稳架在分享壶上。',response='r2',revision=8))


@pytest.mark.parametrize('template', [
    '我不想喝{name}', '我不选{name}', '我朋友说他想喝{name}',
    '如果我想喝{name}会怎样', '{name}好喝吗', '你推荐{name}吗',
    '我刚才说的不是{name}', '假如选{name}呢',
])
def test_rejected_selection_never_leads_user_from_a_raw_mention(template):
    gate, session = rtc_omni.GuidanceGate(), live()
    proposal = event('response.tool.call', arguments={'bean_id': rtc_omni.BEANS[0]['id']})
    session._omni_latest_input = {'key': rtc_omni.source_key(proposal), 'epoch': 1,
                                 'text': template.format(name=rtc_omni.BEANS[0]['name'])}
    result = gate.terminal_result(session, {'accepted': False, 'reason': 'unsupported_evidence'}, proposal)
    assert rtc_omni.BEANS[0]['name'] not in result['reply_instruction']
    assert rtc_omni.bean_dialogue.OPENING in result['reply_instruction']
