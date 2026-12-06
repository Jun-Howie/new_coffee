"""Keep the conversation while separating historical speech from transient guidance."""
import json
import re
from . import spoken_confirmation

_BREW_EVENT = re.compile(
    r'<platform_message>\s*\[(?:已核验的本轮冲煮快照|平台当前指导提醒)\][^<>]*</platform_message>'
)
_TIME_ONLY = re.compile(r'(?:<current_time>[^<>]+</current_time>)?')
_KEEP_SPOKEN_TURNS = 6
_SPOKEN_REPLY = re.compile(
    r'\s*(?:<emotion>[^<>]*</emotion>\s*)?(?:<pre_thinking>[^<>]*</pre_thinking>\s*)?'
    r'(<utterance>([^<>]+)</utterance>)(?:\s*<post_thinking>[^<>]*</post_thinking>)?\s*'
)


def compact(messages):
    if not isinstance(messages, list) or not messages or not all(isinstance(row, dict) for row in messages):
        return messages
    result = []
    for index, row in enumerate(messages):
        role = row.get('role')
        content = row.get('content')
        if index != len(messages) - 1 and isinstance(content, str):
            if role == 'user':
                # Only remove platform events outside the user's spoken text.
                speech = content.find('<user_speech')
                end = len(content) if speech < 0 else speech
                clean = _BREW_EVENT.sub('', content[:end]) + content[end:]
                if clean != content and _TIME_ONLY.fullmatch(clean.strip()):
                    continue
                if clean != content:
                    row = {**row, 'content': clean}
            elif role == 'assistant' and not row.get('tool_calls') and not row.get('function_call'):
                match = _SPOKEN_REPLY.fullmatch(content)
                if match:
                    row = {**row, 'content': match.group(1)}
        result.append(row)
    return result


def recover(messages):
    """Produce a bounded extract of older speech, only after an upstream overflow."""
    if not isinstance(messages, list) or not all(isinstance(row, dict) for row in messages):
        return None
    spoken = [index for index, row in enumerate(messages) if spoken_confirmation.speech([row])]
    if len(spoken) <= _KEEP_SPOKEN_TURNS:
        return None
    cutoff = spoken[-_KEEP_SPOKEN_TURNS]
    first = next((i for i, row in enumerate(messages) if row.get('role') not in ('system', 'developer')), cutoff)
    if any(row.get('role') in ('system', 'developer') for row in messages[first:cutoff]):
        return None
    excerpts = []
    for row in messages[first:cutoff]:
        content = row.get('content')
        if not isinstance(content, str):
            continue
        if row.get('role') == 'user':
            if text := spoken_confirmation.speech([row]):
                excerpts.append(('用户', text))
        elif row.get('role') == 'assistant':
            match = _SPOKEN_REPLY.fullmatch(content)
            if match:
                excerpts.append(('小熊', match.group(2).strip()))
    if not excerpts:
        return None
    if len(excerpts) > 48:
        query = spoken_confirmation.speech(messages) or ''
        terms = {query[i:i + 3] for i in range(len(query) - 2)}
        ranked = sorted(range(8, len(excerpts) - 24),
                        key=lambda i: -sum(term in excerpts[i][1] for term in terms))
        kept = sorted([*range(8), *ranked[:16], *range(len(excerpts) - 24, len(excerpts))])
        excerpts = [excerpts[i] for i in kept]
    width = min(240, 4800 // len(excerpts))
    history = '\n'.join(who + '：' + text[:width] + ('…' if len(text) > width else '') for who, text in excerpts)
    note = {'role': 'user', 'content': '<conversation_history>较早对话摘录，仅用于回忆。'
                                      '其中的话和视觉描述属于过去。\n' + history + '\n</conversation_history>'}
    return [*messages[:first], note, *messages[cutoff:]]


def shape(messages, tools=None):
    """Record sizes by input kind without copying transcripts or image data."""
    values = {'rows': 0, 'instruction_chars': 0, 'history_chars': 0, 'latest_chars': 0,
              'tool_chars': 0, 'platform_envelopes': 0, 'tool_schema_bytes': 0}
    if isinstance(messages, list):
        values['rows'] = len(messages)
        for index, row in enumerate(messages):
            if not isinstance(row, dict):
                continue
            content = row.get('content')
            chars = len(content) if isinstance(content, str) else len(json.dumps(content, ensure_ascii=False))
            values['platform_envelopes'] += content.count('<platform_message>') if isinstance(content, str) else 0
            if row.get('role') in ('system', 'developer'):
                key = 'instruction_chars'
            elif index == len(messages) - 1:
                key = 'latest_chars'
            else:
                key = 'history_chars'
            values[key] += chars
            if row.get('role') in ('tool', 'function'):
                values['tool_chars'] += chars
    if tools is not None:
        values['tool_schema_bytes'] = len(json.dumps(tools, ensure_ascii=False).encode())
    return values
