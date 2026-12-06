import asyncio
import json

import httpx
import pytest

from coffee_helper import bean_semantics
from coffee_helper.beans import BEANS


def response(result, *, finish='stop', refusal=None):
    content = result if isinstance(result, str) else json.dumps({
        'reply': '当然可以，不想喝就歇会儿。' if result.get('intent') in ('decline', 'conversation') else '',
        **result,
    }, ensure_ascii=False)
    return json.dumps({'choices': [{'finish_reason': finish,
        'message': {'content': content, 'refusal': refusal}}]}).encode()


@pytest.fixture
def model(monkeypatch):
    calls = []
    result = {}

    async def request(client, url, limit, **kwargs):
        calls.append((url, limit, kwargs['json']))
        if isinstance(result['value'], BaseException):
            raise result['value']
        return result['value']

    monkeypatch.setattr(bean_semantics, 'upstream', request)
    return calls, result


def classify(model, text, intent, bean, reference, evidence, proposed=None):
    model[1]['value'] = response(dict(intent=intent, bean_id=bean, reference=reference, evidence=evidence))
    return asyncio.run(bean_semantics.classify(text, proposed))


def test_polite_natural_order_uses_schema_and_full_utterance(model, monkeypatch):
    text = '能麻烦你给我冲一杯云南产的那款吗？'
    monkeypatch.setenv('COFFEE_QWEN_URL', 'http://model.test/v1/chat/completions')
    monkeypatch.setenv('COFFEE_QWEN_MODEL', 'test-qwen')
    assert classify(model, text, 'choose', BEANS[1]['id'], 'named', '云南产的那款') == ('choose', BEANS[1]['id'])
    url, limit, payload = model[0][0]
    assert url == 'http://model.test/v1/chat/completions'
    assert payload['model'] == 'test-qwen'
    assert payload['response_format']['type'] == 'json_schema'
    assert payload['response_format']['json_schema']['strict'] is True
    assert payload['chat_template_kwargs'] == {'enable_thinking': False}
    user = json.loads(payload['messages'][1]['content'])
    assert user == {'menu': BEANS, 'proposed': None, 'text': text, 'context': []}
    assert limit == 16384


@pytest.mark.parametrize('proposed,expected', [(BEANS[2]['id'], ('choose', BEANS[2]['id'])), (None, None), ('outside-menu', None)])
def test_deictic_acceptance_requires_server_proposal(model, proposed, expected):
    assert classify(model, '就按你刚才推荐的那支来吧', 'choose', BEANS[2]['id'],
                    'proposed', '按你刚才推荐的那支来吧', proposed) == expected


def test_proposal_must_match_selected_bean(model):
    assert classify(model, '就这支吧', 'choose', BEANS[0]['id'], 'proposed', '这支', BEANS[1]['id']) is None


def test_guessed_named_choice_requires_matching_catalog_reference(model):
    assert classify(model, '好的就喝一杯', 'choose', BEANS[1]['id'], 'named', '好的') == ('recommend', BEANS[1]['id'])
    assert classify(model, '云南那款', 'choose', BEANS[2]['id'], 'named', '云南那款') == ('recommend', BEANS[2]['id'])


def test_correction_can_select_an_explicit_later_clause(model):
    text = '不要云南，换成哥伦比亚那款就行'
    assert classify(model, text, 'choose', BEANS[2]['id'], 'named', '换成哥伦比亚那款就行') == ('choose', BEANS[2]['id'])


@pytest.mark.parametrize('text,evidence', [('他说“我选云南”', '我选云南'), ('"我选云南"', '云南'), ('「就按你推荐的这支」是什么意思', '就按你推荐的这支')])
def test_quoted_evidence_cannot_commit_even_if_model_mislabels(model, text, evidence):
    assert classify(model, text, 'choose', BEANS[1]['id'], 'named' if '云南' in evidence else 'proposed', evidence, BEANS[1]['id']) == ('unclear', None)


@pytest.mark.parametrize('text,evidence', [
    ('他说想喝云南', '云南'),
    ('朋友提到云南很好喝', '云南很好喝'),
    ('她刚才说想要云南，我还没决定', '想要云南'),
])
def test_unquoted_reported_choice_cannot_commit(model, text, evidence):
    assert classify(model, text, 'choose', BEANS[1]['id'], 'named', evidence) == ('unclear', None)


def test_own_later_choice_survives_an_unquoted_report(model):
    text = '他说要云南，我还是要哥伦比亚'
    assert classify(model, text, 'choose', BEANS[2]['id'], 'named', '我还是要哥伦比亚') == ('choose', BEANS[2]['id'])


@pytest.mark.parametrize('text', [
    '她刚才说想要云南，我还没决定',
    '她说“我要云南”，我还没决定',
])
def test_whole_sentence_evidence_does_not_release_a_reported_bean(model, text):
    assert classify(model, text, 'choose', BEANS[1]['id'], 'named', text) == ('unclear', None)


def test_whole_sentence_evidence_keeps_an_independent_own_bean(model):
    text = '他说要云南，我还是要哥伦比亚'
    assert classify(model, text, 'choose', BEANS[2]['id'], 'named', text) == ('choose', BEANS[2]['id'])


def test_proposed_choice_evidence_must_be_independent_of_reported_speech(model):
    text = '她说就这支，我还没决定'
    assert classify(model, text, 'choose', BEANS[1]['id'], 'proposed', text, BEANS[1]['id']) == ('unclear', None)
    text = '她说还没决定，我就按你推荐的来'
    assert classify(model, text, 'choose', BEANS[1]['id'], 'proposed', '我就按你推荐的来', BEANS[1]['id']) == ('choose', BEANS[1]['id'])


@pytest.mark.parametrize('text,intent,bean,reference,evidence', [
    ('云南那支是什么味道啊', 'inform', BEANS[1]['id'], 'named', '云南那支是什么味道'),
    ('我想喝花香明显的', 'recommend', BEANS[1]['id'], 'preference', '花香明显'),
    ('云南和埃塞我还没想好选哪个', 'unclear', None, 'none', '还没想好'),
    ('算了先不选了', 'decline', None, 'none', '先不选'),
])
def test_noncommitting_semantic_results_remain_noncommitting(model, text, intent, bean, reference, evidence):
    assert classify(model, text, intent, bean, reference, evidence) == (intent, bean)


def test_tea_and_floral_preference_requests_a_menu_recommendation(model):
    text = '我想喝一杯有茶香和花香的，你能推荐一下吗？'
    assert classify(model, text, 'recommend', BEANS[1]['id'], 'preference', text) == ('recommend', BEANS[1]['id'])
    prompt = model[0][0][2]['messages'][0]['content']
    assert 'recommend必须返回这一支的合法bean_id，不能填null' in prompt
    assert '茶香加花香推荐云南孟连卡蒂姆' in prompt


@pytest.mark.parametrize('intent,bean,reference,evidence', [
    ('choose', 'geisha', 'named', '云南'),
    ('choose', None, 'none', '云南'),
    ('choose', BEANS[1]['id'], 'preference', '云南'),
    ('choose', BEANS[1]['id'], 'named', '不存在的原文'),
    ('choose', BEANS[1]['id'], 'named', ''),
    ('choose', BEANS[1]['id'], 'none', '云南'),
    ('decline', BEANS[1]['id'], 'named', '云南'),
    ('unclear', BEANS[1]['id'], 'named', '云南'),
    ('inform', None, 'named', '云南'),
    ('invented', None, 'none', '云南'),
])
def test_untrustworthy_model_decisions_are_rejected(model, intent, bean, reference, evidence):
    assert classify(model, '云南', intent, bean, reference, evidence) is None


@pytest.mark.parametrize('value', [
    b'not json',
    b'{"choices":[]}',
    response({'intent': 'choose', 'bean_id': BEANS[1]['id'], 'reference': 'named', 'evidence': '云南'}, finish='length'),
    response({'intent': 'choose', 'bean_id': BEANS[1]['id'], 'reference': 'named', 'evidence': '云南'}, refusal='refused'),
    response('{"intent":"choose","intent":"inform","bean_id":"yunnan_catimor","reference":"named","evidence":"云南"}'),
    response({'intent': 'choose', 'bean_id': BEANS[1]['id'], 'reference': 'named', 'evidence': '云南', 'extra': True}),
    httpx.ConnectError('offline'),
    asyncio.TimeoutError(),
])
def test_invalid_or_failed_response_returns_none(model, value):
    model[1]['value'] = value
    assert asyncio.run(bean_semantics.classify('云南')) is None


def test_total_timeout_is_bounded(monkeypatch):
    async def never_finishes(*args, **kwargs):
        await asyncio.sleep(10)

    monkeypatch.setattr(bean_semantics, 'upstream', never_finishes)
    monkeypatch.setattr(bean_semantics, 'TIMEOUT_SECONDS', .01)
    assert asyncio.run(bean_semantics.classify('云南')) is None


@pytest.mark.parametrize('text', [None, '', '   ', 'a'*301, {'text': '云南'}])
def test_invalid_input_never_requests_inference(model, text):
    assert asyncio.run(bean_semantics.classify(text)) is None
    assert model[0] == []


def test_parent_cancellation_propagates(monkeypatch):
    async def cancelled(*args, **kwargs):
        raise asyncio.CancelledError()

    monkeypatch.setattr(bean_semantics, 'upstream', cancelled)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(bean_semantics.classify('云南'))


@pytest.mark.parametrize('value,expected', [
    (b'not json', 'bad_schema'),
    (httpx.ConnectError('private endpoint'), 'upstream_http_error'),
    (asyncio.TimeoutError(), 'timeout'),
    (httpx.ReadTimeout('private endpoint'), 'timeout'),
    (response({'intent': 'choose', 'bean_id': BEANS[1]['id'], 'reference': 'named', 'evidence': 'unspoken'}), 'unverified_evidence'),
    (response({'intent': 'choose', 'bean_id': 'unknown', 'reference': 'named', 'evidence': '云南'}), 'unknown_bean'),
    (response({'intent': 'choose', 'bean_id': BEANS[1]['id'], 'reference': 'named', 'evidence': '云南'}, finish='length'), 'incomplete_classification'),
])
def test_failure_audit_contains_only_safe_reason(model, value, expected):
    model[1]['value'] = value
    audit = {'reason': 'old', 'intent': 'old', 'bean_id': 'old', 'reference': 'old'}
    assert asyncio.run(bean_semantics.classify('云南', audit=audit)) is None
    assert audit == {'reason': expected}


@pytest.mark.parametrize('text,reference,evidence,expected,reason', [
    ('我想喝云南', 'named', '云南', ('choose', BEANS[1]['id']), 'classification_accepted'),
    ('好呀', 'named', '好呀', ('recommend', BEANS[1]['id']), 'named_bean_unclear'),
    ('“我想喝云南”', 'named', '云南', ('unclear', None), 'quoted_choice'),
])
def test_audit_distinguishes_accepted_intent_and_downgrade(model, text, reference, evidence, expected, reason):
    model[1]['value'] = response({'intent': 'choose', 'bean_id': BEANS[1]['id'], 'reference': reference, 'evidence': evidence})
    audit = {}
    assert asyncio.run(bean_semantics.classify(text, audit=audit)) == expected
    assert audit == {'reason': reason, 'intent': expected[0], 'bean_id': expected[1],
                     'reference': 'none' if reason == 'quoted_choice' else reference}
    assert 'text' not in audit and 'evidence' not in audit


def test_invalid_input_audit_is_recorded_without_upstream(model):
    audit = {}
    assert asyncio.run(bean_semantics.classify(None, audit=audit)) is None
    assert audit == {'reason': 'unusable_transcript'}
    assert model[0] == []


@pytest.mark.parametrize('text,intent,reply', [
    ('我可以不喝咖啡吗，兄弟？', 'decline', '当然可以呀，不想喝就不喝。咱坐会儿也行。'),
    ('今天好累，只想被哄一下。', 'conversation', '今天辛苦了，先歇会儿吧。'),
    ('那陪我聊会儿。', 'conversation', '好啊，我在呢。'),
    ('我也想来一杯香草丝绒。', 'conversation', '听着就软乎乎、甜甜的，很适合慢慢喝。'),
])
def test_human_reply_stays_in_audit_and_never_selects_a_bean(model, text, intent, reply):
    model[1]['value'] = response(dict(intent=intent, bean_id=None, reference='none', evidence=text, reply=reply))
    audit = {}
    assert asyncio.run(bean_semantics.classify(text, BEANS[1]['id'], audit=audit)) == (intent, None)
    assert audit['reply'] == reply
    assert audit['bean_id'] is None


def test_short_context_is_bounded_and_current_utterance_is_separate(model):
    text = '那陪我聊会儿'
    model[1]['value'] = response(dict(intent='conversation', bean_id=None, reference='none', evidence=text, reply='好啊，我在呢。'))
    context = [dict(user='旧话', assistant='旧答'), dict(user='我不喝咖啡了', assistant='当然可以'),
               dict(user='今天好累' * 100, assistant='先歇会儿' * 100)]
    asyncio.run(bean_semantics.classify(text, context=context))
    sent = json.loads(model[0][0][2]['messages'][1]['content'])
    assert len(sent['context']) == 2
    assert sent['context'][0] == context[1]
    assert len(sent['context'][1]['user']) == 300
    assert len(sent['context'][1]['assistant']) == 300
    assert sent['text'] == text


@pytest.mark.parametrize('intent,bean,reference,reply,reason', [
    ('choose', BEANS[1]['id'], 'named', '我给你下单了', 'unexpected_reply'),
    ('recommend', BEANS[1]['id'], 'preference', '我替你选好了', 'unexpected_reply'),
    ('conversation', BEANS[1]['id'], 'named', '坐会儿吧', 'inconsistent_intent'),
    ('decline', None, 'none', '', 'missing_reply'),
    ('conversation', None, 'none', '<utterance>好</utterance>', 'invalid_reply'),
    ('conversation', None, 'none', '好' * 181, 'invalid_reply'),
])
def test_reply_cannot_cross_selection_or_protocol_boundaries(model, intent, bean, reference, reply, reason):
    model[1]['value'] = response(dict(intent=intent, bean_id=bean, reference=reference, evidence='云南', reply=reply))
    audit = {}
    assert asyncio.run(bean_semantics.classify('云南', audit=audit)) is None
    assert audit == {'reason': reason}


def test_audit_drops_a_previous_reply_when_next_result_fails(model):
    model[1]['value'] = b'bad-json'
    audit = {'reply': '旧回复'}
    assert asyncio.run(bean_semantics.classify('你好', audit=audit)) is None
    assert audit == {'reason': 'bad_schema'}
