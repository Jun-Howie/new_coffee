"""Ask for a verified answer when a narrow preparation report stays uncommitted."""
import re
import time

from . import omni_preparation

QUESTION = '滤纸已经放好了吗？'


def workflow():
    return {
        'format': 'mm-omni/pipecat-workflow/1', 'id': 'coffee-paper-clarify',
        'version': '1', 'title': '确认滤纸放置',
        'flow': {'initial_node': 'ask', 'nodes': {'ask': {
            'task_messages': [{'role': 'developer', 'content':
                '用户刚刚已经回应了之前的摆放指引，系统听到了“滤纸也放好了”的疑似答复。'
                '现在需要你主动发起一个新的核实问题；之前没有问过这个问题。请直接对用户说：'
                + QUESTION + ' 说完这一句再等回答。不要推进步骤，不要解释识别或工具。'}],
            'respond_immediately': True}}},
        'observations': {'unused': 'No visual observation completes this question.'},
        'bindings': {'ask': {'complete': {'done': 'ask'}}},
        'finish_when': {'done': 'ask'}, 'provider': {'kind': 'resident'},
        'timeout_seconds': 30, 'interval_ms': 10000,
    }


class Clarification:
    def __init__(self, live, connection, send, clock=None):
        self.live, self.connection, self.send = live, connection, send
        self.clock = clock or time.monotonic
        self.native_epoch = None
        self.configuration = None
        self.group = None
        self.parts = []
        self.due = None
        self.offer = None
        self.sequence = None
        self.request = None
        self.run = None
        self.cancelled = False
        self.response = None
        self.used = set()
        self.used_offers = []
        self.question_events = {}
        self.invalidated_units = set()
        self.input_idle = self.output_idle = False
        self.expires = None
        self.last_sequence = None
        self.question_unit = None
        self.question_offer = None
        self.delivered_offer = None
        self.retired_requests = set()

    async def retire(self, reason='native_event'):
        if not self.cancelled and (self.due is not None or self.request is not None):
            self.live.log_voice_session('omni_clarification_retired', reason=reason)
        self.due = None
        self.cancelled = True
        if self.request:
            self.retired_requests.add(self.request)
        if self.run:
            run, self.run = self.run, None
            await self.send({'type': 'workflow.cancel', 'run_id': run,
                             'request_id': self.request + '-cancel'})

    def current(self):
        offer = getattr(self.live, '_omni_prep_offer', None)
        return (self.live.active and not self.live.choosing_bean and offer is self.offer
                and offer is not None and offer['action'] == 'paper_placed'
                and omni_preparation.same_scope(offer['scope'],
                    omni_preparation.scope(self.live, self.connection))
                and getattr(self.live, '_omni_user_sequence', 0) == self.sequence
                and self.clock() - offer['heard_at'] <= 90)

    async def observe(self, event):
        kind = event.get('type')
        if kind in ('session.created', 'session.ready', 'session.updated', 'playback.clear'):
            epoch = event.get('epoch')
            if type(epoch) is int and (self.native_epoch is None or epoch >= self.native_epoch):
                self.native_epoch = epoch
                if type(event.get('configuration_revision')) is int:
                    self.configuration = event['configuration_revision']
        if (kind == 'response.utterance' and event.get('text') != QUESTION
                and event.get('response_id') != self.response and (self.due is not None or self.run)):
            self.question_unit = self.question_offer = self.delivered_offer = None
            await self.retire()
        if kind == 'chat.state':
            self.input_idle = event.get('input') in ('idle', 'finished')
            self.output_idle = event.get('output') == 'idle'
        if kind == 'response.utterance' and event.get('text') == QUESTION:
            self.question_events[event.get('response_id')] = event
        if (kind == 'response.utterance' and event.get('response_id') == self.response
                and event.get('text') == QUESTION and self.request):
            self.question_unit = event.get('utterance_id')
            self.question_offer = {'scope': omni_preparation.scope(self.live, self.connection),
                'action': 'paper_placed', 'clarification': True, 'response': self.response,
                'sequence': getattr(self.live, '_omni_user_sequence', 0)}
        elif (kind == 'playback.completed' and event.get('utterance_id') == self.question_unit
              and self.question_unit not in self.invalidated_units):
            if self.question_offer and omni_preparation.same_scope(
                    self.question_offer['scope'], omni_preparation.scope(self.live, self.connection)):
                self.delivered_offer = dict(self.question_offer, heard_at=self.clock())
                self.live._omni_prep_offer = self.delivered_offer
        if kind == 'input_audio_transcription.committed':
            self.question_unit = self.question_offer = self.delivered_offer = None
            self.question_events.clear()
            await self.retire()
        elif kind == 'input_audio_transcription.finalized':
            await self.fragments(event)
        elif kind == 'workflow.result' and event.get('request_id') in self.retired_requests:
            run = (event.get('result') or {}).get('run_id')
            if run:
                await self.send({'type':'workflow.cancel','run_id':run,
                                 'request_id':event['request_id'] + '-cancel'})
        elif kind == 'workflow.result' and event.get('request_id') == self.request:
            result = event.get('result') or {}
            self.run = result.get('run_id')
            if self.cancelled:
                await self.retire()
        elif kind == 'workflow.guidance' and event.get('run_id') == self.run:
            if event.get('status') == 'published':
                self.response = event.get('response_id')
                prior = self.question_events.get(self.response)
                if prior:
                    await self.observe(prior)
            elif event.get('status') == 'delivered':
                await self.retire()
        elif kind == 'playback.clear' and self.response:
            if (event.get('reason') == 'task_cancelled' and self.delivered_offer
                    and self.delivered_offer['sequence'] == getattr(self.live, '_omni_user_sequence', 0)
                    and omni_preparation.same_scope(self.delivered_offer['scope'],
                        omni_preparation.scope(self.live, self.connection))):
                self.live._omni_prep_offer = self.delivered_offer
            ids = event.get('response_ids') or [event.get('response_id')]
            if self.response in ids or ids == [None]:
                if not self.delivered_offer:
                    self.invalidated_units.add(self.question_unit)
                    self.question_unit = self.question_offer = None
                await self.retire()

    async def fragments(self, event):
        identity = event.get('source_identity') or {}
        group = tuple(identity.get(k) for k in ('epoch', 'configuration_revision', 'input_cursor'))
        if (any(type(x) is not int for x in group)
                or self.native_epoch is not None and group[0] != self.native_epoch
                or self.configuration is not None and group[1] != self.configuration):
            return
        if group != self.group:
            await self.retire()
            self.group, self.parts = group, []
            self.cancelled = False
        record = event.get('record') or {}
        current = record.get('current') or {}
        text = current.get('text')
        sequence = event.get('sequence')
        if current.get('rejected') is not False or type(sequence) is not int:
            self.due = None
            return
        if self.last_sequence is not None and sequence != self.last_sequence + 1:
            self.parts = []
            self.due = None
        self.last_sequence = sequence
        if not isinstance(text, str) or not 0 < len(text) <= 30 or len(self.parts) >= 8:
            self.due = None
            return
        self.parts.append(text)
        combined = re.sub(r'[\s，,。！!]', '', ''.join(self.parts))
        if not re.fullmatch(r'(?:滤纸|绿植)(?:也)?放好了', combined):
            self.due = None
            return
        offer = getattr(self.live, '_omni_prep_offer', None)
        self.offer, self.sequence = offer, getattr(self.live, '_omni_user_sequence', 0)
        if self.current() and group not in self.used and not any(offer is used for used in self.used_offers):
            if self.due is None:
                self.live.log_voice_session('omni_clarification_armed',
                    reason='adjacent_uncommitted_paper_fragments', transcript=''.join(self.parts))
            self.due = self.clock() + 1.2

    async def tick(self):
        if self.request and (not self.live.active or self.offer is None
                or not omni_preparation.same_scope(self.offer['scope'],
                    omni_preparation.scope(self.live, self.connection))
                or getattr(self.live, '_omni_user_sequence', 0) != self.sequence):
            self.question_unit = self.question_offer = self.delivered_offer = None
            await self.retire('scope_changed')
        if self.expires and self.clock() >= self.expires:
            self.invalidated_units.add(self.question_unit)
            self.question_unit = self.question_offer = self.delivered_offer = None
            await self.retire('timeout')
        if self.due is None:
            return
        if not self.current():
            await self.retire('offer_changed')
            return
        if self.clock() < self.due or not self.input_idle or not self.output_idle:
            return
        self.due = None
        self.used.add(self.group)
        self.used_offers.append(self.offer)
        self.request = 'paper-clarify-' + self.live.id + '-' + str(len(self.used))
        self.cancelled = False
        self.expires = self.clock() + 18
        await self.send({'type':'workflow.start','workflow_id':'coffee-paper-clarify',
                         'request_id':self.request})
        await self.live.send({'type':'notice','code':'paper_clarification',
                              'text':'滤纸已经放好了吗？放好后可以直接说“麦麦，滤纸放好了”。'})
        self.live.log_voice_session('omni_clarification', reason='uncommitted_paper_report',
                                    transcript=''.join(self.parts))
