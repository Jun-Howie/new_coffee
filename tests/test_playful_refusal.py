import asyncio

import pytest

from coffee_helper import bean_dialogue, bean_semantics
from test_rtc_voice import rtc_env
from test_voice_bean_experience import experience, begin, ask, speech


def refusal_reply(monkeypatch):
    async def classify(text, proposed=None, *, audit=None, context=()):
        audit.update(reason='classification_accepted', intent='decline', reply='当然可以，不喝也行。')
        return 'decline', None
    monkeypatch.setattr(bean_semantics, 'classify', classify)


def test_playful_second_refusal_once_and_no_selection(experience, monkeypatch):
    refusal_reply(monkeypatch)
    _, live = begin(experience)
    first = speech(ask(experience, live, '我不想喝咖啡，兄弟。'))
    assert '找茬' not in first
    second = speech(ask(experience, live, '哈哈，我还是不喝咖啡，兄弟。'))
    assert bean_dialogue.PLAYFUL_REFUSAL == '你他妈故意来找茬是不是？信不信我找一车牛来弄你丫的！'
    assert bean_dialogue.PLAYFUL_REFUSAL in second
    third = speech(ask(experience, live, '哈哈，咖啡我不喝，兄弟。'))
    assert '找茬' not in third
    assert live.bean_refusal_joke_used
    assert live.selected_bean is None and live.bean_proposal is None
    assert not live.coach.started


@pytest.mark.parametrize('previous,current', [
    ('我不喝咖啡。', '我还是不喝咖啡。'),
    ('我不喝咖啡。', '认真说，我不喝咖啡，兄弟。'),
    ('我不喝咖啡。', '我真的不喝咖啡，兄弟。'),
    ('我不喝咖啡。', '胃疼，不喝咖啡，兄弟。'),
    ('我不喝咖啡。', '别劝了，我不喝咖啡，哈哈。'),
    ('我不喝咖啡。', '身体不舒服，不喝咖啡，兄弟。'),
    ('我累了不喝咖啡。', '哈哈，不喝咖啡，兄弟。'),
    ('我不喝云南。', '哈哈，不喝咖啡，兄弟。'),
    ('我不喝咖啡。', '哈哈，不喝云南，兄弟。'),
])
def test_joke_does_not_override_neutral_boundary_or_single_bean(previous,current):
    context=[{'intent':'decline','user':previous,'assistant':'当然可以。'}]
    assert not bean_dialogue.playful_refusal(current,context)


def test_conversation_between_refusals_breaks_consecutive_requirement():
    context=[{'intent':'decline','user':'我不喝咖啡。'},
             {'intent':'conversation','user':'咱们聊会儿。'}]
    assert not bean_dialogue.playful_refusal('哈哈，不喝咖啡，兄弟。',context)


def test_stale_or_stopped_reply_does_not_consume_joke(experience):
    _, live = begin(experience)
    async def run():
        old=await live.begin_bean_turn('old',1)
        new=await live.begin_bean_turn('new',1)
        assert not await live.set_bean_proposal(None,bean_dialogue.PLAYFUL_REFUSAL,
            epoch=1,turn='old',version=old,transcript='哈哈，不喝咖啡，兄弟。',intent='decline',playful=True)
        assert not live.bean_refusal_joke_used
        live.active=False
        assert not await live.set_bean_proposal(None,bean_dialogue.PLAYFUL_REFUSAL,
            epoch=1,turn='new',version=new,transcript='哈哈，不喝咖啡，兄弟。',intent='decline',playful=True)
        assert not live.bean_refusal_joke_used
    asyncio.run(run())
