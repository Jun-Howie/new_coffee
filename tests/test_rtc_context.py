from coffee_helper import rtc_context, spoken_confirmation


def test_normal_context_keeps_earlier_spoken_turns_and_current_tools():
    settings = {'role': 'system', 'content': 'Return the RTC utterance and tool format.'}
    snapshot = '<platform_message>[已核验的本轮冲煮快照] ' + '视觉' * 600 + '</platform_message>'
    turns = [{'role': 'user', 'content': snapshot + f'<user_speech>第{n}句</user_speech>'}
             for n in range(8)]
    tool_call = {'role': 'assistant', 'content': '<func_call>judge_brew_step</func_call>'}
    result = {'role': 'tool', 'content': 'current result', 'tool_call_id': 'tip'}
    messages = [settings, *turns, tool_call, result]
    reduced = rtc_context.compact(messages)
    assert reduced[0] == settings
    assert reduced[-2:] == [tool_call, result]
    assert reduced[1]['content'] == '<user_speech>第0句</user_speech>'
    assert len(reduced) == len(messages)
    assert snapshot in messages[1]['content']
    assert rtc_context.shape(reduced)['history_chars'] < rtc_context.shape(messages)['history_chars']


def test_overflow_extracts_original_history_and_keeps_tool_exchange_together():
    system = {'role': 'system', 'content': 'Preserve RTC format.'}
    first = {'role': 'user', 'content': '<user_speech>我说的是花香，不是果香。</user_speech>'}
    reply = {'role': 'assistant', 'content': '<emotion>None</emotion><utterance>记住了，是花香。</utterance><post_thinking>结束</post_thinking>'}
    recent = [{'role': 'user', 'content': f'<user_speech>最近第{n}句</user_speech>'} for n in range(6)]
    tool = [{'role': 'assistant', 'content': '<func_call>judge_brew_step</func_call>'},
            {'role': 'tool', 'content': 'current result', 'tool_call_id': 'tip'}]
    history = [system, first, reply, *recent, *tool]
    normal = rtc_context.compact(history)
    assert normal[1] == first
    assert normal[2]['content'] == '<utterance>记住了，是花香。</utterance>'
    recovered = rtc_context.recover(normal)
    assert recovered[0] == system
    assert recovered[1]['role'] == 'user'
    assert '我说的是花香，不是果香。' in recovered[1]['content']
    assert '记住了，是花香。' in recovered[1]['content']
    assert recovered[2:] == recent + tool


def test_keeps_latest_legacy_guidance_and_never_replays_an_old_snapshot():
    old = {'role': 'user', 'content': '<current_time>现在</current_time>'
           '<platform_message>[已核验的本轮冲煮快照] 旧步骤</platform_message>'}
    current = {'role': 'user', 'content': '<platform_message>[平台当前指导提醒] 看滤纸边缘</platform_message>'}
    assert rtc_context.compact([old, current]) == [current]


def test_provider_coalesced_platform_rows_keep_real_speaker_on_local_route():
    wrapped = {'role': 'user', 'content': '<current_time>现在</current_time>'
               '<platform_message>旧通知A</platform_message><platform_message>旧通知B</platform_message>'
               '<user_speech speaker_id="speaker-1">滤纸湿了吗？</user_speech>'}
    assert spoken_confirmation.speech([wrapped]) == '滤纸湿了吗？'
