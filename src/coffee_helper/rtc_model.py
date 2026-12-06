"""Optional per-session model callback used by the public RTC service."""
from __future__ import annotations

import asyncio
import hmac
import json
import os
import re
import secrets
import time
from urllib.parse import urlsplit

import httpx
from fastapi import HTTPException
from fastapi.responses import JSONResponse, StreamingResponse

from .auth import bounded_json
from . import spoken_confirmation, focused_question, bean_dialogue, bean_semantics, rtc_context
from .beans import BY_ID

PATH = re.compile(r'/internal/rtc-model/([a-f0-9]{32})/v1/chat/completions')
_INSPECT = re.compile(r'(?:请)?(?:你)?(?:帮我)?(?:看一下|看看|看一眼)(?:吧|好吗)?[。！？?!]*')
_ACK_WORD = r'(?:ok(?:ay)?|好(?:的|啊|嘞|吧)?|行(?:的|啊|吧)?|明白(?:了)?|没(?:有)?问题|没毛病)'
_ACKNOWLEDGMENT = re.compile(rf'{_ACK_WORD}(?:[\s,，。！!]*{_ACK_WORD}){{0,3}}[\s,，。！!]*', re.IGNORECASE)
_CONTEXT_LIMIT = re.compile(rb'context_length_exceeded|context length|maximum sequence length|max_req_input_len', re.I)


def binding(live):
    base = os.getenv('COFFEE_RTC_LLM_BASE_URL', '').rstrip('/')
    if not base:
        return None
    parsed = urlsplit(base)
    if parsed.scheme not in ('https', 'http') or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise HTTPException(503, '模型回调配置无效')
    # A new epoch receives a new credential. Neither credential is sent to UI.
    if getattr(live, '_model_epoch', None) != live.epoch:
        live._model_epoch = live.epoch
        live._model_secret = secrets.token_urlsafe(32)
    return {'base_url': base + '/internal/rtc-model/' + live.id + '/v1',
            'api_key': live._model_secret,
            'model': os.getenv('COFFEE_QWEN_MODEL', 'Qwen3.8-Flash-Next-NVFP4')}


def inspection(messages):
    text = spoken_confirmation.speech(messages)
    return bool(text and _INSPECT.fullmatch(text))


def answer(live):
    state = live.rtc_observation.read(live)
    coach = getattr(live, 'coach', None)
    facts = spoken_confirmation.reliable_evidence(live, state) if coach is not None else {}
    if facts.get('scene_issue') in ('overflow', 'tipped'):
        return '先停水并扶稳器具，确认没有溢出。'
    if facts.get('flow') == 'yes':
        return '当前仍在注水，请先停水，再确认刚完成的操作。'
    if coach is not None and getattr(coach, 'voice_preparation_pending', False):
        return spoken_confirmation.next_instruction(coach)
    if state.get('fresh'):
        instruction = state.get('workflow', {}).get('next_action', {}).get('instruction')
        if isinstance(instruction, str) and instruction.strip():
            return instruction.strip()
    if coach is not None:
        return spoken_confirmation.next_instruction(coach)
    return '画面暂时无法确认，请告诉我你刚完成了哪一步。'


def completion(text, model, stream, valid=lambda: True):
    # The provider parses utterance as speech and post_thinking as control.
    clean = text.replace('<', '＜').replace('>', '＞')
    content = '<emotion>\nNone\n</emotion>\n<utterance>\n' + clean + '\n</utterance>\n<post_thinking>\n结束\n</post_thinking>\n'
    ident = 'chatcmpl-' + secrets.token_hex(12)
    if not stream:
        return JSONResponse({'id': ident, 'object': 'chat.completion', 'model': model,
                             'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': content}, 'finish_reason': 'stop'}]})
    async def chunks():
        for delta, reason in [({'role': 'assistant', 'content': content}, None), ({}, 'stop')]:
            if not valid():
                return
            chunk = {'id': ident, 'object': 'chat.completion.chunk', 'model': model,
                     'choices': [{'index': 0, 'delta': delta, 'finish_reason': reason}]}
            yield 'data: ' + json.dumps(chunk, ensure_ascii=False) + '\n\n'
        if valid():
            yield 'data: [DONE]\n\n'
    return StreamingResponse(chunks(), media_type='text/event-stream', headers={'Cache-Control': 'no-store'})


def emotion_prefix(text):
    """Whether text can still become an empty or emotion-only response."""
    text = text.strip()
    if not text or '<emotion>'.startswith(text):
        return True
    if not text.startswith('<emotion>'):
        return False
    end = text.find('</emotion>')
    if end < 0:
        body = text[len('<emotion>'):]
        closing = body.find('<')
        return closing < 0 or '</emotion>'.startswith(body[closing:])
    return not text[end + len('</emotion>'):].strip()


def retry_empty_stop(text, finish, payload):
    limit = payload.get('max_completion_tokens', payload.get('max_tokens'))
    prefill = isinstance(limit, (int, float)) and limit <= 1
    return finish == 'stop' and bool(re.fullmatch(r'\s*(?:<emotion>[^<>]*</emotion>)?\s*', text)) and not prefill


def with_system_context(messages, text):
    """Add trusted context without creating a second leading system message."""
    result = list(messages) if isinstance(messages, list) else []
    if result and isinstance(result[0], dict) and result[0].get('role') == 'system':
        first = dict(result[0])
        content = first.get('content')
        if isinstance(content, list):
            first['content'] = [*content, {'type': 'text', 'text': text}]
        elif isinstance(content, str):
            first['content'] = content + '\n' + text
        else:
            first['content'] = text
        result[0] = first
    else:
        result.insert(0, {'role': 'system', 'content': text})
    return result


def progress_snapshot(messages):
    """Recognize only a standalone app reminder, never a user's spoken turn."""
    if not isinstance(messages, list) or not messages:
        return False, None
    row = messages[-1]
    if not isinstance(row, dict) or row.get('role') != 'user':
        return False, None
    content = row.get('content')
    if not isinstance(content, str):
        return False, None
    # The RTC context manager coalesces consecutive user-role platform messages.
    # Accept only complete platform envelopes and use the last one, never an
    # older snapshot or a mixed user-speech turn.
    match = re.fullmatch(r'\s*(?:<current_time>[^<>]{1,160}</current_time>\s*)?'
                         r'((?:<platform_message>[^<>]*</platform_message>\s*)+)', content, re.S)
    if not match:
        return False, None
    latest = re.findall(r'<platform_message>([^<>]*)</platform_message>', match.group(1), re.S)[-1].strip()
    if not latest.startswith('[已核验的本轮冲煮快照]'):
        return False, None
    try:
        raw = latest.split('快照数据：', 1)[1]
        snapshot = json.loads(raw)
        return True, snapshot if isinstance(snapshot, dict) else None
    except (ValueError, IndexError):
        return True, None


def current_progress(live, snapshot):
    """Bind the reminder to the current server action, not client-supplied facts."""
    if not isinstance(snapshot, dict) or getattr(live, 'resume_needs_confirmation', False):
        return None
    state = live.rtc_observation.read(live)
    workflow = state.get('workflow') or {}
    marker = workflow.get('progress') or {}
    action = workflow.get('next_action') or {}
    supplied_workflow = snapshot.get('workflow')
    if not isinstance(supplied_workflow, dict):
        return None
    supplied_action = supplied_workflow.get('next_action')
    if not isinstance(supplied_action, dict):
        return None
    instruction = action.get('instruction')
    if (not state.get('fresh') or not marker.get('fresh')
            or not marker.get('id') or not action.get('key')
            or snapshot.get('fresh') is not True
            or state.get('epoch') != live.epoch or snapshot.get('epoch') != live.epoch
            or marker.get('epoch') != live.epoch
            or snapshot.get('phase') != state.get('phase')
            or snapshot.get('phase') != marker.get('phase')
            or snapshot.get('progress_id') != marker.get('id')
            or snapshot.get('phase_since') != marker.get('phase_since')
            or supplied_action.get('key') != action.get('key')
            or not isinstance(instruction, str) or not 0 < len(instruction.strip()) <= 240):
        return None
    return state


async def progress_reply(live, snapshot, data, valid, log_turn, metrics):
    instruction = None
    def still_current():
        current = current_progress(live, snapshot) if valid() else None
        return current is not None and current['workflow']['next_action']['instruction'] == instruction
    state = current_progress(live, snapshot) if valid() else None
    if state is None:
        log_turn('progress_stale')
        return completion('', data.get('model', 'coffee'), data.get('stream') is True, still_current)
    action = state['workflow']['next_action']
    instruction = action['instruction']
    # Bound the whole request independently of the RTC vendor's growing history.
    facts = state.get('observation') or {}
    facts = {key: value for key, value in facts.items()
             if key in ('visible', 'apparatus', 'flow', 'surface', 'carafe_liquid', 'assembly', 'scene_issue')
             and isinstance(value, (str, bool, int, float)) and len(str(value)) <= 80}
    payload = {
        'model': os.getenv('COFFEE_QWEN_MODEL', 'Qwen3.8-Flash-Next-NVFP4'),
        'stream': False, 'max_tokens': 180, 'temperature': 0.3,
        'chat_template_kwargs': {'enable_thinking': False},
        'messages': [
            {'role': 'system', 'content': '你是自然亲切的手冲咖啡师。根据服务端已核验的当前步骤，直接给一句简短操作提醒。'
             '只输出要说的话，不要标签、工具调用、检查旁白或思考过程。不要说让我检查、我来确认或查询状态。'
             '不推断未确认操作，不朗读字段或剩余秒数，不改配方、不推进状态。'},
            {'role': 'user', 'content': json.dumps({'phase': state['phase'], 'next_action': {
                'key': action['key'], 'instruction': action['instruction']},
                                                   'observed': facts}, ensure_ascii=False)}],
    }
    started = time.monotonic()
    reply = ''
    outcome = 'ok'
    metrics['qwen'] = rtc_context.shape(payload['messages'])
    async def generate():
        async with httpx.AsyncClient(trust_env=False, timeout=httpx.Timeout(5, connect=2)) as client:
            response = await client.post(os.getenv('COFFEE_QWEN_URL', 'http://127.0.0.1:23040/v1/chat/completions'), json=payload)
            metrics['qwen_http_status'] = response.status_code
            response.raise_for_status()
            body = response.json()
            usage = body.get('usage') or {}
            metrics['qwen_prompt_tokens'] = usage.get('prompt_tokens')
            metrics['qwen_output_tokens'] = usage.get('completion_tokens')
            return body['choices'][0]['message']['content'].strip()
    try:
        reply = await asyncio.wait_for(generate(), timeout=6)
        if (not reply or len(reply) > 240 or '<' in reply
                or re.search(r'(?:让我|我来|先来|帮你)(?:先|再)?(?:检查|确认|查看|查询)'
                             r'|(?:检查|确认|查看|查询).{0,6}(?:状态|进度|画面)', reply)):
            outcome, reply = 'invalid_reply', ''
    except (httpx.HTTPError, TimeoutError, ValueError, KeyError, IndexError, TypeError, AttributeError) as error:
        outcome = type(error).__name__
    metrics['qwen_total_ms'] = round((time.monotonic() - started) * 1000)
    if not still_current():
        log_turn('progress_stale', elapsed_ms=round((time.monotonic()-started)*1000))
        return completion('', data.get('model', 'coffee'), data.get('stream') is True, still_current)
    if not reply:
        reply = action['instruction'].strip()
    log_turn('progress_compact_' + outcome, reply, action=action['key'], elapsed_ms=round((time.monotonic()-started)*1000))
    return completion(reply, data.get('model', 'coffee'), data.get('stream') is True, still_current)


async def guarded_stream(client, upstream, payload, target, valid, on_first_content=lambda: None):
    """Hold only an empty control prefix; never replay already emitted bytes."""
    for attempt in range(2):
        held = bytearray()
        line_buffer = bytearray()
        content = ''
        finish = None
        limit = payload.get('max_completion_tokens', payload.get('max_tokens'))
        prefill = isinstance(limit, (int, float)) and limit <= 1
        buffering = payload.get('stream') is True and not prefill
        try:
            async for part in upstream.aiter_bytes():
                if not valid():
                    return
                if not buffering:
                    yield part
                    continue
                held.extend(part)
                line_buffer.extend(part)
                while b'\n' in line_buffer:
                    line, _, tail = line_buffer.partition(b'\n')
                    line_buffer = bytearray(tail)
                    if not line.startswith(b'data:'):
                        continue
                    value = line[5:].strip()
                    if value == b'[DONE]':
                        continue
                    try:
                        event = json.loads(value)
                        for choice in event.get('choices', []):
                            delta = choice.get('delta', {}).get('content')
                            if isinstance(delta, str):
                                if delta and not content:
                                    on_first_content()
                                content += delta
                            if choice.get('finish_reason') is not None:
                                finish = choice['finish_reason']
                    except (ValueError, TypeError, AttributeError):
                        buffering = False
                if not buffering or not emotion_prefix(content) or len(held) > 65536:
                    buffering = False
                    yield bytes(held)
                    held.clear()
            retry = buffering and attempt == 0 and retry_empty_stop(content, finish, payload)
            if not retry:
                if held and valid():
                    yield bytes(held)
                return
        finally:
            await upstream.aclose()
        if not valid():
            return
        payload = dict(payload)
        reminder = '上一条输出在情绪标签后结束，未完成响应格式。请根据完整上下文生成符合既定协议的完整回复，包含 utterance 和 post_thinking，或合法的 silence/func_call。不要只输出 emotion。'
        payload['messages'] = with_system_context(payload.get('messages'), reminder)
        upstream = await client.send(client.build_request('POST', target, json=payload), stream=True)
        if upstream.status_code != 200:
            await upstream.aclose()
            return


async def respond(request, live):
    token = request.headers.get('authorization', '')
    secret = getattr(live, '_model_secret', '') if live is not None else ''
    if (not secret or not live.active or getattr(live, '_model_epoch', None) != live.epoch
            or not hmac.compare_digest(token, 'Bearer ' + secret)):
        raise HTTPException(401, '模型会话无效')
    authorized_epoch = live.epoch
    def valid():
        return (live.active and live.epoch == authorized_epoch
                and live._model_epoch == authorized_epoch
                and hmac.compare_digest(live._model_secret, secret))
    started = time.monotonic()
    data = await bounded_json(request, 1024 * 1024)
    if not valid():
        raise HTTPException(401, '模型会话无效')
    metrics = {'epoch': authorized_epoch, 'callback_id': secrets.token_hex(6), 'at': time.time(),
               'provider': rtc_context.shape(data.get('messages'), data.get('tools')),
               'prefill': data.get('max_tokens') == 1 or data.get('max_completion_tokens') == 1}
    observation = getattr(getattr(live, 'rtc_observation', None), 'latest', None)
    if isinstance(observation, dict):
        metrics['visual_age_ms'] = round(max(0, time.monotonic() - observation['received']) * 1000)
        last_frame = observation['object']
        metrics['visual_inference_ms'] = round(last_frame.latency * 1000)
        if 'knowline' in last_frame.timings:
            metrics['knowline_ms'] = round(last_frame.timings['knowline'] * 1000)

    def record(event):
        log = getattr(live, 'log', None)
        if callable(log):
            try:
                log('rtc-context.jsonl', {**metrics, 'event': event})
            except OSError:
                pass

    try:
        return await respond_turn(live, data, valid, authorized_epoch, metrics, record)
    finally:
        metrics['callback_ms'] = round((time.monotonic() - started) * 1000)
        record('callback')


async def respond_turn(live, data, valid, authorized_epoch, metrics, record):
    messages = data.get('messages')
    text = spoken_confirmation.speech(messages)
    metrics['input_kind'] = 'user' if text else 'platform_or_control'
    if text:
        metrics['message_turn'] = spoken_confirmation.turn_id(messages, authorized_epoch)
        notify = getattr(live, 'schedule_rtc_caption', None)
        if not metrics['prefill'] and callable(notify):
            notify(text, metrics['message_turn'])
    if text:
        # A real user turn supersedes a pending proactive model response.
        live._progress_callback_version = getattr(live, '_progress_callback_version', 0) + 1
    def log_turn(route, reply='', *, turn=None, action=None, accepted=None, elapsed_ms=None):
        metrics['route'] = route
        if elapsed_ms is not None:
            metrics['route_ms'] = elapsed_ms
        logger = getattr(live, 'log_voice_session', None)
        if callable(logger):
            logger('model_turn', route=route, turn=turn, transcript=text or '',
                   reply=reply or '', action=action, accepted=accepted, elapsed_ms=elapsed_ms)
    if getattr(live, 'experience', False):
        if getattr(live, 'choosing_bean', False) and (not text or (data.get('max_tokens') == 1 or data.get('max_completion_tokens') == 1)):
            live.log_bean_dialogue('callback_skipped',has_speech=bool(text),reason='prefill' if text else 'no_user_speech',source='model_callback')
            return completion('', data.get('model','coffee'), data.get('stream') is True, valid)
        if text and getattr(live, 'choosing_bean', False):
            turn=spoken_confirmation.turn_id(messages, authorized_epoch)
            live.log_bean_dialogue('user_turn',transcript=text,turn=turn,source='model_callback',has_speech=True)
            version=await live.begin_bean_turn(turn,authorized_epoch)
            if version is None:
                live.log_bean_dialogue('turn_result',turn=turn,reason='obsolete_turn',selected=False,reply='')
                return completion('',data.get('model','coffee'),data.get('stream') is True,valid)
            cached=live.bean_turn_replies.get(turn)
            if cached is not None:
                live.log_bean_dialogue('turn_result',turn=turn,reason='cached_turn',selected=False,reply=cached)
                return completion(cached,data.get('model','coffee'),data.get('stream') is True,
                    lambda: valid() and live.bean_turn_version==version and live.choosing_bean)
            context=[dict(row) for row in live.bean_dialogue_context]
            identifier, proposal, reply = bean_dialogue.interpret(text, live.bean_proposal)
            method='direct'
            audit={}
            intent='choose' if identifier else 'unclear'
            started=time.monotonic()
            if identifier is None:
                method='semantic'
                interpreted=await bean_semantics.classify(text,live.bean_proposal,audit=audit,context=context)
                if interpreted is not None:
                    intent, bean_id=interpreted
                    if intent=='choose' and bean_id in BY_ID:
                        identifier=bean_id
                    elif intent in ('inform','recommend') and bean_id in BY_ID:
                        bean=BY_ID[bean_id]
                        proposal=bean_id
                        reply=bean['name']+'有'+'、'.join(bean['tastingNotes'])+'风味。今天想试这支吗？'
                    elif intent in ('decline','conversation'):
                        proposal=None
                        reply=bean_dialogue.conversation_reply(audit.get('reply'),text,context)
                    else:
                        proposal=None
                        reply=bean_dialogue.fallback(text,context)
                else:
                    method='fallback'
                    if not bean_dialogue.safe_fallback_proposal(text,proposal):
                        proposal=None
                        reply=bean_dialogue.fallback(text,context)
            if not valid():
                live.log_bean_dialogue('turn_result',turn=turn,method=method,reason='session_changed',selected=False,reply='')
                raise HTTPException(401, '模型会话无效')
            if live.bean_turn_version!=version:
                live.log_bean_dialogue('turn_result',turn=turn,method=method,reason='superseded_turn',selected=False,reply='')
                return completion('',data.get('model','coffee'),data.get('stream') is True,valid)
            playful=(intent=='decline' and bean_dialogue.playful_refusal(
                text,context,live.bean_refusal_joke_used))
            if playful:reply=bean_dialogue.PLAYFUL_REFUSAL
            if identifier:
                accepted=await live.choose_bean(identifier,epoch=authorized_epoch,turn=turn,version=version)
                if accepted:
                    reply=live.bean_opening
                else:
                    reply=''
            elif not await live.set_bean_proposal(proposal,reply,epoch=authorized_epoch,turn=turn,version=version,transcript=text,intent=intent,playful=playful):
                reply=''
            selected=bool(identifier and live.selected_bean and live.selected_bean['id']==identifier)
            reason=('committed' if selected else 'awaiting_confirmation' if proposal else
                    'declined' if intent=='decline' else 'conversation' if intent=='conversation' else 'no_confident_choice')
            if not reply:
                reason='selection_state_changed'
            live.log_bean_dialogue('turn_result',turn=turn,method=method,intent=intent,bean_id=identifier or audit.get('bean_id'),
                proposal_id=proposal,selected=selected,reason=reason,classifier_reason=audit.get('reason'),reply=reply,version=version,
                elapsed_ms=round((time.monotonic()-started)*1000),reference=audit.get('reference'))
            log_turn('bean_selection', reply, turn=turn, action=intent, accepted=selected,
                     elapsed_ms=round((time.monotonic()-started)*1000))
            live.log('selection.jsonl',{'event':'choice_interpreted','method':method,
                'elapsed_ms':round((time.monotonic()-started)*1000),'has_speech':True,
                'selected':bool(identifier and live.selected_bean and live.selected_bean['id']==identifier)})
            return completion(reply, data.get('model','coffee'), data.get('stream') is True,
                lambda: valid() and live.bean_turn_version==version
                and (bool(identifier and live.selected_bean and live.selected_bean['id']==identifier)
                     or not identifier and live.choosing_bean))
        if text:
            turn=spoken_confirmation.turn_id(messages, authorized_epoch)
            if turn in live.bean_selection_turns:
                reply=(live.bean_opening
                       if live.bean_selected_pending else '')
                return completion(reply,data.get('model','coffee'),data.get('stream') is True,valid)
    coach = getattr(live, 'coach', None)
    phase = getattr(getattr(coach, 'phase', None), 'value', None)
    parsed = spoken_confirmation.report(text, phase)
    if parsed and coach is not None and not getattr(live, 'preview_only', False):
        action, number = parsed
        identifier = None
        accepted = False
        if getattr(live, 'resume_needs_confirmation', False):
            reply = '连接恢复后请先确认离线期间的操作，再告诉我刚完成了哪一步。'
        else:
            state = live.rtc_observation.read(live)
            facts = spoken_confirmation.reliable_evidence(live, state)
            identifier = spoken_confirmation.turn_id(messages, authorized_epoch)
            accepted = coach.confirm_spoken(action, turn_id=identifier, evidence=facts, round_number=number)
            if accepted:
                await live.publish()
            already = identifier in getattr(coach, 'spoken_turns', set())
            if accepted or already:
                reply = answer(live)
            elif coach.spoken_visual_conflict(action, facts):
                reply = '当前可靠画面与这项确认不一致。' + answer(live)
            else:
                reply = answer(live)
        log_turn('spoken_confirmation', reply, turn=identifier, action=action, accepted=bool(accepted))
        return completion(reply, data.get('model', 'coffee'), data.get('stream') is True, valid)
    focus = focused_question.topic(text)
    if focus and coach is not None and not getattr(live, 'preview_only', False):
        reply = focused_question.answer(focus, live)
        log_turn('focused_question', reply, action=focus)
        return completion(reply, data.get('model', 'coffee'), data.get('stream') is True, valid)
    if (text and _ACKNOWLEDGMENT.fullmatch(text) and coach is not None
            and getattr(live, 'experience', False) and live.selected_bean
            and not getattr(live, 'preview_only', False)):
        reply = '好。' + answer(live)
        log_turn('acknowledgment', reply)
        return completion(reply, data.get('model', 'coffee'), data.get('stream') is True, valid)
    if text and re.fullmatch(r'(?:那)?(?:接下来|下一步|然后)(?:我)?(?:应该|该|要)?(?:做什么|怎么做|干什么)[？?。]?', text) and coach is not None:
        reply = answer(live)
        log_turn('next_step', reply)
        return completion(reply, data.get('model', 'coffee'), data.get('stream') is True, valid)
    if (data.get('max_tokens') == 1 or data.get('max_completion_tokens') == 1) and text == '你好':
        return completion('', data.get('model', 'coffee'), data.get('stream') is True, valid)
    if inspection(data.get('messages')):
        reply = answer(live)
        log_turn('inspection', reply)
        return completion(reply, data.get('model', 'coffee'), data.get('stream') is True, valid)
    if text and not (data.get('max_tokens') == 1 or data.get('max_completion_tokens') == 1):
        log_turn('qwen_passthrough')
    is_progress, snapshot = progress_snapshot(messages)
    if is_progress:
        if data.get('max_tokens') == 1 or data.get('max_completion_tokens') == 1:
            return completion('', data.get('model', 'coffee'), data.get('stream') is True, valid)
        version = getattr(live, '_progress_callback_version', 0) + 1
        live._progress_callback_version = version
        return await progress_reply(live, snapshot, data,
                                    lambda: valid() and live._progress_callback_version == version, log_turn, metrics)
    payload = dict(data)
    payload['model'] = os.getenv('COFFEE_QWEN_MODEL', 'Qwen3.8-Flash-Next-NVFP4')
    payload['messages'] = rtc_context.compact(messages)
    if getattr(live, 'experience', False) and live.selected_bean:
        context = '服务端已确认本次咖啡豆。只按以下目录事实回答，不能换豆、重置冲煮或补编价格、水温和烘焙度。'+json.dumps(live.selected_bean,ensure_ascii=False)
        payload['messages'] = with_system_context(payload.get('messages'), context)
    target = os.getenv('COFFEE_QWEN_URL', 'http://127.0.0.1:23040/v1/chat/completions')
    client = httpx.AsyncClient(trust_env=False, timeout=httpx.Timeout(60, connect=3))
    metrics.setdefault('route', 'qwen_passthrough')
    metrics['qwen'] = rtc_context.shape(payload.get('messages'), payload.get('tools'))
    started = time.monotonic()
    callback_version = getattr(live, '_progress_callback_version', 0)
    def current():
        return valid() and getattr(live, '_progress_callback_version', 0) == callback_version
    try:
        upstream = await client.send(client.build_request('POST', target, json=payload), stream=True)
        overflow = upstream.status_code in (400, 413) and _CONTEXT_LIMIT.search(await upstream.aread())
        if overflow and current():
            reduced = None if metrics['prefill'] else rtc_context.recover(payload.get('messages'))
            if reduced:
                await upstream.aclose()
                payload['messages'] = reduced
                metrics['context_retry'] = True
                metrics['qwen_retry'] = rtc_context.shape(reduced, payload.get('tools'))
                if current():
                    upstream = await client.send(client.build_request('POST', target, json=payload), stream=True)
            if not current() or upstream.status_code != 200:
                metrics['qwen_http_status'] = upstream.status_code
                await upstream.aclose()
                await client.aclose()
                reply = ('' if metrics['prefill'] or not current()
                         else '这段聊天有点长，我还记着当前这杯。你想接着刚才的哪一点聊？')
                return completion(reply, data.get('model', 'coffee'), data.get('stream') is True, current)
        metrics['qwen_http_status'] = upstream.status_code
        metrics['qwen_headers_ms'] = round((time.monotonic() - started) * 1000)
        if not valid():
            await upstream.aclose()
            raise HTTPException(401, '模型会话无效')
        if upstream.status_code != 200:
            await upstream.aclose()
            await client.aclose()
            raise HTTPException(502, '模型服务暂不可用')
    except BaseException as error:
        await client.aclose()
        if isinstance(error, httpx.ConnectError) and valid():
            return completion('当前知识问答服务暂不可用。' + (spoken_confirmation.next_instruction(coach) if coach is not None else '你可以继续确认冲煮步骤。'), data.get('model', 'coffee'), data.get('stream') is True, valid)
        if isinstance(error, httpx.HTTPError):
            raise HTTPException(502, '模型服务暂不可用') from None
        raise
    def first_content():
        metrics.setdefault('qwen_first_content_ms', round((time.monotonic() - started) * 1000))

    still_current = current if metrics.get('context_retry') else valid
    async def forward():
        try:
            async for part in guarded_stream(client, upstream, payload, target, still_current, first_content):
                metrics.setdefault('qwen_first_forwarded_ms', round((time.monotonic() - started) * 1000))
                yield part
        finally:
            metrics['qwen_total_ms'] = round((time.monotonic() - started) * 1000)
            record('qwen_stream_end')
            await upstream.aclose()
            await client.aclose()
    return StreamingResponse(forward(), media_type=upstream.headers.get('content-type', 'application/json'), headers={'Cache-Control': 'no-store'})
