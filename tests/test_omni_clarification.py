import asyncio
from types import SimpleNamespace

from coffee_helper import omni_clarification, omni_preparation
from coffee_helper.domain import Coach, Phase, Recipe


def setup():
    live = SimpleNamespace(id='cup', active=True, choosing_bean=False, epoch=1,
                           coach=Coach(Recipe()), _omni_user_sequence=1, bean_selection_revision=0)
    live.coach.phase = Phase.PAPER
    marker, sent, notices = object(), [], []
    async def send(value):
        sent.append(value)
    async def notice(value):
        notices.append(value)
    live.send, live.log_voice_session = notice, lambda *a, **k: None
    live._omni_prep_offer = {'scope':omni_preparation.scope(live, marker),
        'action':'paper_placed','sequence':1,'response':'paper','heard_at':10}
    now = [10]
    controller = omni_clarification.Clarification(live, marker, send, clock=lambda:now[0])
    return live, marker, controller, now, sent


def fragment(text, sequence, cursor=400):
    return {'type':'input_audio_transcription.finalized','sequence':sequence,
        'source_identity':{'epoch':1,'configuration_revision':1,'input_cursor':cursor},
        'record':{'current':{'text':text,'rejected':False}}}


def test_fragments_only_ask_after_grace_never_advance():
    live, marker, c, now, sent = setup()
    async def run():
        await c.observe(fragment('绿植',18))
        await c.observe(fragment('也放好了',19))
        await c.observe({'type':'chat.state','input':'finished','output':'idle'})
        await c.tick()
        assert not sent and live.coach.phase == Phase.PAPER
        now[0] += 1.3
        await c.tick()
        assert len(sent)==1 and sent[0]['type']=='workflow.start'
        await c.tick()
        assert len(sent)==1 and live.coach.phase == Phase.PAPER
    asyncio.run(run())


def test_commit_cancels_pending_and_scope_change_never_asks():
    live, marker, c, now, sent = setup()
    async def run():
        await c.observe(fragment('绿植',18))
        await c.observe(fragment('也放好了',19))
        await c.observe({'type':'input_audio_transcription.committed'})
        now[0]+=2
        await c.tick()
        assert not sent
        await c.observe(fragment('滤纸放好了',20,401))
        live.coach.phase = Phase.RINSE
        now[0]+=2
        await c.tick()
        assert not sent
    asyncio.run(run())


def test_nonadjacent_fragment_group_cannot_trigger():
    live, marker, c, now, sent = setup()
    async def run():
        await c.observe(fragment('绿植',18))
        await c.observe(fragment('也放好了',20))
        now[0]+=2
        await c.observe({'type':'chat.state','input':'idle','output':'idle'})
        await c.tick()
        assert not sent
    asyncio.run(run())


def test_only_actually_played_clarification_can_authorize_yes(monkeypatch):
    live, marker, c, now, sent = setup()
    monkeypatch.setattr(omni_preparation.time, 'monotonic', lambda: now[0])
    c.request = 'test-clarification'
    c.response = 'clarify-response'
    question = {'type':'response.utterance','text':omni_clarification.QUESTION,
                'response_id':c.response,'utterance_id':'question-unit'}
    async def run():
        omni_preparation.observe(live, question, marker)
        await c.observe(question)
        live._omni_user_sequence += 1
        assert omni_preparation.report(live, '是的。', marker) is None
        live._omni_user_sequence -= 1
        completed = {**question,'type':'playback.completed'}
        await c.observe(completed)
        clear = {'type':'playback.clear','response_ids':[c.response],'reason':'task_cancelled'}
        omni_preparation.observe(live, clear, marker)
        await c.observe(clear)
        live._omni_user_sequence += 1
        assert omni_preparation.report(live, '是的。', marker) == ('paper_placed',None)
    asyncio.run(run())


def test_new_fragment_group_cannot_repeat_question_for_same_heard_offer():
    live, marker, c, now, sent = setup()
    async def run():
        await c.observe(fragment('绿植也放好了',18))
        await c.observe({'type':'chat.state','input':'idle','output':'idle'})
        now[0]+=2
        await c.tick()
        assert len(sent)==1
        await c.observe(fragment('绿植也放好了',19,401))
        now[0]+=2
        await c.tick()
        assert len([e for e in sent if e['type']=='workflow.start']) == 1
    asyncio.run(run())


def test_late_completion_after_interruption_cannot_authorize_yes(monkeypatch):
    live, marker, c, now, sent = setup()
    monkeypatch.setattr(omni_preparation.time, 'monotonic', lambda: now[0])
    c.request, c.response = 'req', 'clarify'
    question = {'type':'response.utterance','response_id':'clarify',
                'utterance_id':'u','text':omni_clarification.QUESTION}
    async def run():
        await c.observe(question)
        await c.observe({'type':'playback.clear','response_ids':['clarify'],'reason':'direct_media_interrupt'})
        await c.observe({**question,'type':'playback.completed'})
        live._omni_user_sequence += 1
        assert omni_preparation.report(live, '是的。', marker) is None
    asyncio.run(run())
