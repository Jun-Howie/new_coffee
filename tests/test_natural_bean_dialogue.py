import asyncio

import pytest

from coffee_helper import bean_semantics, bean_dialogue
from coffee_helper.beans import BEANS
from test_rtc_voice import rtc_env
from test_voice_bean_experience import experience, begin, ask, speech


def model_answer(monkeypatch, intent, reply):
    async def classify(text, proposed=None, *, audit=None, context=()):
        audit.update(reason='classification_accepted', intent=intent, reply=reply)
        return intent, None
    monkeypatch.setattr(bean_semantics, 'classify', classify)


def test_decline_releases_previous_recommendation_and_keeps_conversation(experience, monkeypatch):
    _, live = begin(experience)
    live.bean_proposal=BEANS[1]['id']
    model_answer(monkeypatch, 'decline', '当然可以呀，不想喝就不喝。咱们坐会儿也行。')
    reply=speech(ask(experience, live, '我可以不喝咖啡吗，兄弟？'))
    assert '当然可以' in reply and '果香' not in reply
    assert live.bean_proposal is None and live.selected_bean is None
    contexts=[]
    async def classify(text, proposed=None, *, audit=None, context=()):
        contexts.append(context)
        audit['reply']='我在呢，慢慢聊。'
        return 'conversation', None
    monkeypatch.setattr(bean_semantics, 'classify', classify)
    reply=speech(ask(experience, live, '好的'))
    assert '慢慢聊' in reply and live.selected_bean is None
    assert contexts[0][-1]['user']=='我可以不喝咖啡吗，兄弟？'
    assert len(live.bean_dialogue_context)==2
    assert not live.coach.started


def test_tired_then_chat_retains_only_two_accepted_turns(experience,monkeypatch):
    _,live=begin(experience)
    contexts=[]
    async def classify(text, proposed=None, *, audit=None, context=()):
        contexts.append(context)
        audit['reply']='我在，愿意听你说说。'
        return 'conversation',None
    monkeypatch.setattr(bean_semantics,'classify',classify)
    for text in ('我今天很累，只想被哄一下','那陪我聊会儿','今天事情好多'):
        assert '愿意听' in speech(ask(experience,live,text))
    assert contexts[1][0]['user']=='我今天很累，只想被哄一下'
    assert len(live.bean_dialogue_context)==2
    assert live.bean_proposal is None
    assert live.choosing_bean
    # Returning to a clear choice still takes the existing authoritative path.
    assert '云南' in speech(ask(experience,live,'我选云南'))
    assert live.selected_bean==BEANS[1]


@pytest.mark.parametrize('text', ['我可以不喝咖啡吗，兄弟？','太累了，想歇一会儿','我今天也需要一杯香草丝绒'])
def test_failed_model_does_not_restart_menu(experience,monkeypatch,text):
    _,live=begin(experience)
    live.bean_proposal=BEANS[1]['id']
    async def unavailable(*args,**kwargs):return None
    monkeypatch.setattr(bean_semantics,'classify',unavailable)
    answer=speech(ask(experience,live,text))
    assert '今天有三支' not in answer and '果香、花香' not in answer
    assert live.bean_proposal is None and live.selected_bean is None


def test_fabricated_order_reply_is_replaced(experience,monkeypatch):
    _,live=begin(experience)
    model_answer(monkeypatch,'conversation','已经给你下单一杯香草丝绒。')
    answer=speech(ask(experience,live,'我今天也需要一杯香草丝绒'))
    assert '已经给你下单' not in answer
    assert '做不了' in answer and live.selected_bean is None


def test_stale_result_never_enters_dialogue_context(experience):
    _,live=begin(experience)
    async def run():
        old=await live.begin_bean_turn('old',1)
        new=await live.begin_bean_turn('new',1)
        assert await live.set_bean_proposal(None,'新回复',epoch=1,turn='new',version=new,transcript='新话语')
        assert not await live.set_bean_proposal(None,'旧回复',epoch=1,turn='old',version=old,transcript='旧话语')
    asyncio.run(run())
    assert list(live.bean_dialogue_context)==[{'turn':'new','user':'新话语','assistant':'新回复'}]


def test_invalid_reply_fallback_is_short_and_no_order():
    for value in ('', '<utterance>你好</utterance>', '马上给你冲好香草丝绒。'):
        reply=bean_dialogue.conversation_reply(value,'我可以不喝咖啡吗？')
        assert '当然可以' in reply


def test_outage_preserves_specific_coffee_recommendation(experience,monkeypatch):
    _,live=begin(experience)
    async def unavailable(*args,**kwargs):return None
    monkeypatch.setattr(bean_semantics,'classify',unavailable)
    answer=speech(ask(experience,live,'推荐一支有花香的咖啡'))
    assert '云南' in answer
    assert live.bean_proposal==BEANS[1]['id'] and live.selected_bean is None


@pytest.mark.parametrize('candidate', ['香草丝绒有售。','我给你调一杯香草丝绒。','我给你点一杯香草丝绒。'])
def test_unavailable_drink_promises_are_not_spoken(candidate):
    answer=bean_dialogue.conversation_reply(candidate,'我也想要香草丝绒')
    assert answer!=candidate and '做不了' in answer



def test_negated_tiredness_fallback_does_not_claim_user_is_tired():
    reply=bean_dialogue.fallback('我不累，就想聊会儿', [{'user':'你好','assistant':'我在。'}])
    assert '累' not in reply and '聊' in reply


def test_menu_outside_availability_and_serving_promise_is_not_spoken():
    candidate='香草丝绒当然有，我帮你端过来。'
    reply=bean_dialogue.conversation_reply(candidate,'我今天也需要一杯香草丝绒')
    assert reply!=candidate and '做不了' in reply
