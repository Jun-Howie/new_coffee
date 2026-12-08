"""Native visual workflow and its projection into the coffee presentation.

The resident workflow owns physical progress. This adapter accepts only events
from its current upstream run; animation and speech cannot complete a node.
"""
from __future__ import annotations

from copy import deepcopy
import json
from pathlib import Path
import math
import time

from .domain import SAY

WORKFLOW_ID = 'coffee-live-guide'
GENERIC_WAIT = 'Pending required input; review on new conversation or task evidence.'
PREPARATION_NODES = {
    # dripper re-enters the full setup graph. workflow_definitions() does not
    # register a second copy of WORKFLOW_ID for that entry.
    'dripper': 'setup',
    'paper': 'paper', 'rinse': 'rinse', 'discard_rinse': 'discard',
    'grounds': 'grounds', 'first_pour': 'start_pour_1',
}
PREPARATION_STEPS = {
    'setup': 'dripper', 'paper': 'paper', 'rinse': 'rinse',
    'discard': 'rinse_discarded', 'grounds': 'grounds',
}

_WORKFLOW = json.loads((Path(__file__).parent / 'static' / 'workflow.json').read_text(encoding='utf-8'))


def workflow_definition(rounds=3, bloom_seconds=30):
    """Load the resident graph and adapt the optional third pour and recipe timer."""
    if type(rounds) is not int or rounds not in (2, 3):
        raise ValueError('Coffee workflow supports two or three pours')
    if isinstance(bloom_seconds, bool) or not isinstance(bloom_seconds, (int, float)) or not math.isfinite(bloom_seconds) or not 0 < bloom_seconds <= 120:
        raise ValueError('Invalid bloom duration')
    graph = deepcopy(_WORKFLOW)
    nodes, bindings = graph['flow']['nodes'], graph['bindings']
    timer = bindings['bloom']['complete']['elapsed']
    message = nodes['bloom']['task_messages'][0]
    message['content'] = message['content'].replace(f"{timer['seconds']:g}秒", f'{bloom_seconds:g}秒')
    timer['seconds'] = bloom_seconds
    if rounds == 2:
        for name in ('low_3', 'start_pour_3', 'pour_3'):
            del nodes[name], bindings[name]
        nodes['pour_2']['functions'][0]['transition_to'] = 'finish'
        bindings['finish']['ready'] = {'done': 'pour_2'}
        bindings['finish']['enter']['all'][0] = {'done': 'pour_2'}
        graph['finish_when']['all'][0] = {'done': 'pour_2'}
    return graph


def next_visual_action(coach):
    """Resolve the actionable graph node, including the next numbered pour."""
    phase = coach.phase.value
    if phase == 'done':
        return {'key': 'done', 'instruction': SAY['done']}
    node = PREPARATION_NODES.get(phase)
    if phase == 'acquire':
        node = 'setup'
    elif phase == 'pouring':
        node = f'pour_{coach.pour_count}'
    elif phase == 'wait':
        node = 'bloom'
    elif phase == 'next_pour':
        node = f'start_pour_{coach.pour_count + 1}'
    elif phase == 'intermediate_wait':
        node = f'low_{coach.pour_count + 1}'
    elif phase == 'drawdown':
        node = 'finish'
    entry = _WORKFLOW['flow']['nodes'].get(node)
    if not entry:
        return None
    instruction = entry['task_messages'][0]['content']
    if node == 'bloom':
        default = _WORKFLOW['bindings']['bloom']['complete']['elapsed']['seconds']
        instruction = instruction.replace(f'{default:g}秒', f'{coach.recipe.bloom_seconds:g}秒')
    if node == 'discard' and coach.disposal_confirmed:
        instruction = '把滤杯放回分享壶口。'
    return {'key': node, 'instruction': instruction}


def workflow_definitions(rounds=3, bloom_seconds=30):
    """Register resumable preparation entry points without invented evidence."""
    full = workflow_definition(rounds, bloom_seconds)
    definitions = [full]
    order = list(full['flow']['nodes'])

    def trim(expression, removed):
        key, value = next(iter(expression.items()))
        if key == 'done' and value in removed:
            return True
        if key in ('all', 'any'):
            children = [trim(child, removed) for child in value]
            if key == 'any' and True in children:
                return True
            children = [child for child in children if child is not True]
            if not children:
                return True
            return children[0] if len(children) == 1 else {key: children}
        if key == 'not':
            child = trim(value, removed)
            if child is True:
                raise ValueError('A continuation cannot require an uncompleted prior step')
            return {'not': child}
        return deepcopy(expression)

    for initial in order:
        if initial in ('setup', 'bloom'):
            continue
        definition = deepcopy(full)
        removed = set(order[:order.index(initial)])
        definition['id'] = WORKFLOW_ID + '-' + initial
        definition['flow']['initial_node'] = initial
        # After a spoken first stop, the server waits out the original timer
        # before starting the second-pour graph. Its first prompt is due then.
        definition['flow']['nodes'][initial]['respond_immediately'] = initial == 'start_pour_2'
        if initial.startswith('pour_'):
            # The start was already confirmed. Observe the stop even if the
            # first frame on this connection already shows the kettle away.
            definition['bindings'][initial].pop('enter', None)
        definition['flow']['nodes'] = {name: node for name, node in definition['flow']['nodes'].items() if name not in removed}
        definition['bindings'] = {name: binding for name, binding in definition['bindings'].items() if name not in removed}
        for binding in definition['bindings'].values():
            for field in ('ready', 'enter', 'complete', 'fail'):
                if field not in binding:
                    continue
                expression = trim(binding[field], removed)
                if expression is True:
                    del binding[field]
                else:
                    binding[field] = expression
        definition['finish_when'] = trim(definition['finish_when'], removed)
        definitions.append(definition)
    return definitions


class BrewWorkflow:
    """One native visual run, scoped to one selected cup and one connection."""
    def __init__(self, live, send, *, clock=time.monotonic):
        self.live, self.send, self.clock = live, send, clock
        self.cup = live.coach
        self.run_id = self.request_id = None
        self.cancel_request = None
        self.ready = False
        self.closed = False
        self.serial = 0
        self.last_seq = -1
        self.last_source_t = -1.
        self.nodes = {}
        self.retired_requests = set()
        phase = getattr(getattr(live.coach, 'phase', None), 'value', None)
        self._choose_definition(getattr(live, 'omni_preparation_override', None) or phase)
        self.proof = None
        self.bloom_at = None
        self.last_projection = None
        self.ready_node = None
        self.ready_input = None
        self.guidance_status = {}
        self.resumed_nodes = set()
        self.first_camera_t = None
        self.recovered_phase = None
        self.native_paused = False

    def _choose_definition(self, phase):
        initial = PREPARATION_NODES.get(phase)
        count = self.cup.pour_count
        rounds = self.cup.recipe.pours
        if phase == 'pouring' and 1 <= count <= rounds:
            initial = f'pour_{count}'
        elif phase == 'next_pour' and 1 <= count < rounds:
            initial = f'start_pour_{count + 1}'
        elif phase == 'intermediate_wait' and count == 2 and rounds == 3:
            initial = 'low_3'
        elif phase == 'drawdown' and count == rounds:
            initial = 'finish'
        self.hold = phase in ('wait', 'done')
        self.paused = not initial and phase not in (None, 'acquire') and not self.hold
        self.live.omni_workflow_paused = self.paused
        self.pause_notified = False
        self.initial_phase = phase if initial or self.hold else 'dripper'
        self.initial_pours = count
        # 'dripper' maps to setup, which is already WORKFLOW_ID. A second id would
        # duplicate that graph in workflow_definitions().
        identifier = WORKFLOW_ID if initial in (None, 'setup') else WORKFLOW_ID + '-' + initial
        recipe = self.cup.recipe
        self.definition = next(definition for definition in workflow_definitions(recipe.pours, recipe.bloom_seconds)
                               if definition['id'] == identifier)

    async def _switch(self, phase):
        if self.request_id:
            self.retired_requests.add(self.request_id)
        retired_run = self.run_id
        self.run_id = self.request_id = None
        self.nodes = {}
        self.proof = self.bloom_at = self.last_projection = None
        self.ready_node = self.ready_input = None
        self.guidance_status.clear()
        self.resumed_nodes.clear()
        self.last_source_t = -1.
        self.last_seq = -1
        self.first_camera_t = None
        self.native_paused = False
        self._choose_definition(phase)
        if retired_run:
            self.cancel_request = self._request('cancel')
            await self.send({'type': 'workflow.cancel', 'run_id': retired_run, 'request_id': self.cancel_request})

    def _preparation_override_restarts(self, override):
        """Restart when a rollback targets a preparation entry, including the one this run opened on."""
        if override not in (*PREPARATION_NODES, 'pouring', 'wait', 'next_pour', 'intermediate_wait', 'drawdown', 'done'):
            return False
        if override != self.initial_phase:
            return True
        if self.nodes:
            return True
        phase = getattr(getattr(self.live, 'coach', None), 'phase', None)
        phase = getattr(phase, 'value', phase)
        return isinstance(phase, str) and phase not in (self.initial_phase, 'acquire')

    def _request(self, action):
        self.serial += 1
        return f'coffee-visual-{self.live.id}-{self.live.epoch}-{self.serial}-{action}'

    async def tick(self, *, greeting_done=False, camera_t=None):
        if self.closed or not self.live.active:
            return
        override = getattr(self.live, 'omni_preparation_override', None)
        if override is not None:
            self.live.omni_preparation_override = None
        if self.live.coach is not self.cup:
            self.cup = self.live.coach
            self.recovered_phase = None
            phase = override or getattr(getattr(self.cup, 'phase', None), 'value', None)
            await self._switch(phase)
        elif self._preparation_override_restarts(override):
            await self._switch(override)
        if self.hold:
            if self.initial_phase == 'wait' and self.cup.phase.value == 'next_pour':
                await self._switch('next_pour')
            else:
                return
        if self.paused:
            notify = getattr(self.live, 'send', None)
            if not self.pause_notified and callable(notify):
                self.pause_notified = True
                await notify({'type': 'notice', 'code': 'stage_workflow_paused',
                              'text': '视觉引导已暂停，进度已保留。可以对小熊说重新开始。'})
            return
        if self.run_id:
            # Use advancing camera timestamps, not wall time: a muted camera
            # or a stopped client cannot trigger this restart.
            if camera_t is not None and camera_t > 0 and not self.native_paused:
                if self.first_camera_t is None:
                    self.first_camera_t = camera_t
                latest = max(self.first_camera_t, self.proof['source_t'] if self.proof else 0)
                phase = self.cup.phase.value
                if (camera_t - latest >= 15 and phase in PREPARATION_NODES
                        and self.recovered_phase != phase):
                    self.recovered_phase = phase
                    self.live.log('omni-events.jsonl', {'type': 'coffee.visual.recover', 'phase': phase,
                                  'run_id': self.run_id, 'camera_t': camera_t, 'last_evidence_t': latest})
                    await self._switch(phase)
                    return
            await self._publish()
            return
        if not self.ready or self.cancel_request or self.request_id or self.live.choosing_bean or not self.live.selected_bean or not greeting_done:
            return
        self.request_id = self._request('start')
        await self.send({'type': 'workflow.start', 'workflow_id': self.definition['id'], 'request_id': self.request_id})

    async def observe(self, event):
        if self.closed or self.live.coach is not self.cup:
            return
        kind = event.get('type')
        if kind == 'session.ready':
            self.ready = True
        if kind == 'workflow.result' and event.get('request_id') in self.retired_requests:
            result = event.get('result') or {}
            self.retired_requests.discard(event['request_id'])
            if isinstance(result.get('run_id'), str):
                self.cancel_request = self._request('cancel-stale')
                await self.send({'type': 'workflow.cancel', 'run_id': result['run_id'], 'request_id': self.cancel_request})
            return
        if kind == 'workflow.result' and self.cancel_request and event.get('request_id') == self.cancel_request:
            result = event.get('result') or {}
            if result.get('status', result.get('state')) in ('cancelled', 'completed', 'incomplete'):
                self.cancel_request = None
            return
        if kind == 'workflow.result' and self.request_id and event.get('request_id') == self.request_id:
            result = event.get('result') or {}
            if result.get('workflow_id') == self.definition['id'] and isinstance(result.get('run_id'), str):
                self.run_id = result['run_id']
                self.request_id = None
                await self._publish()
            return
        override = getattr(self.live, 'omni_preparation_override', None)
        if self._preparation_override_restarts(override):
            # Request/cancel acknowledgements above remain consumable while the
            # next tick retires the old run. Its late state must not rewind a report.
            return
        if kind == 'workflow.started':
            run = event.get('run') or {}
            if self.request_id and run.get('workflow_id') == self.definition['id'] and isinstance(run.get('run_id'), str):
                self.run_id = run['run_id']
                self._snapshot_nodes(run)
                if type(event.get('seq')) is int:
                    self.last_seq = max(self.last_seq, event['seq'])
                await self._publish()
            return
        if kind == 'workflow.snapshot' and self.run_id:
            sequence = event.get('seq')
            if type(sequence) is not int or sequence <= self.last_seq:
                return
            for run in event.get('runs', []):
                if run.get('run_id') == self.run_id and run.get('workflow_id') == self.definition['id']:
                    self.last_seq = sequence
                    self._snapshot_nodes(run)
                    await self._publish()
                    return
            return
        if kind == 'workflow.updated':
            run = event.get('run') or {}
            if run.get('run_id') == self.run_id and run.get('workflow_id') == self.definition['id']:
                sequence = event.get('seq')
                if type(sequence) is int and sequence > self.last_seq:
                    self.last_seq = sequence
                    self._snapshot_nodes(run)
                    await self._publish()
                    await self._resume_generic_wait(run)
            return
        if not self.run_id or event.get('run_id') != self.run_id or event.get('workflow_id') != self.definition['id']:
            return
        sequence = event.get('seq')
        if type(sequence) is not int or sequence <= self.last_seq:
            return
        self.last_seq = sequence
        if kind == 'workflow.guidance':
            name, status = event.get('node'), event.get('status')
            if name in self.definition['flow']['nodes'] and status in ('ready', 'published', 'delivered', 'interrupted'):
                self.guidance_status[name] = status
                if status == 'ready':
                    self.ready_node = name
                    self.ready_input = getattr(self.live, '_omni_user_sequence', 0)
        elif kind == 'workflow.observation':
            source = event.get('source') or {}
            stamps = source.get('frame_capture_us') or []
            if stamps and all(type(stamp) is int and stamp >= 0 for stamp in stamps):
                if self.proof and max(stamps) / 1_000_000 <= self.proof['source_t']:
                    return
                self.proof = {'source_t': max(stamps) / 1_000_000, 'facts': dict(event.get('facts') or {}),
                    'confidence': dict(event.get('confidence') or {}), 'evidence': str(event.get('evidence') or '')[:1024]}
                if self.first_camera_t is not None and self.proof['source_t'] >= self.first_camera_t:
                    self.recovered_phase = None
                await self._publish()
        elif kind == 'workflow.node':
            node, status, stamp = event.get('node'), event.get('status'), event.get('time_ms')
            if node not in self.definition['flow']['nodes'] or status not in ('running', 'completed', 'failed', 'not_observed') or type(stamp) is not int or stamp < 0:
                return
            if not self._predecessor_completed(node) or stamp / 1000 < self.last_source_t:
                return
            self.last_source_t = stamp / 1000
            old = self.nodes.get(node) or {}
            if old.get('status') in ('completed', 'failed', 'not_observed'):
                return
            self.nodes[node] = {'status': status, 'source_t': stamp / 1000}
            if (node == 'pour_1' and status == 'completed' or node == 'bloom' and status == 'running') and self.bloom_at is None:
                self.bloom_at = self.clock()
            await self._publish()

    async def _resume_generic_wait(self, run):
        # Recover only the native default wait produced without a new user turn.
        # Explicit questions, delivered prompts and stale steps keep their wait.
        node = self.ready_node
        if (run.get('status') != 'running' or run.get('wait_for') != GENERIC_WAIT
                or not node or node in self.resumed_nodes or not self._predecessor_completed(node)
                or self.guidance_status.get(node) != 'ready'
                or self.nodes.get(node, {}).get('status', 'pending') not in ('pending', 'running')
                or not self.definition['flow']['nodes'][node]['respond_immediately']
                or getattr(self.live, '_omni_user_sequence', 0) != self.ready_input):
            return
        self.resumed_nodes.add(node)
        await self.send({'type': 'workflow.resume', 'run_id': self.run_id,
                         'request_id': self._request('resume-' + node)})

    def _predecessor_completed(self, name):
        nodes = list(self.definition['flow']['nodes'])
        index = nodes.index(name)
        return index == 0 or self.nodes.get(nodes[index - 1], {}).get('status') == 'completed'

    def _snapshot_nodes(self, run):
        if run.get('status'):
            self.native_paused = (run['status'] in ('paused', 'cancelled', 'completed', 'incomplete')
                                  or run.get('wait_for') not in (None, '', GENERIC_WAIT))
        incoming = run.get('nodes') or {}
        for name in self.definition['flow']['nodes']:
            if not self._predecessor_completed(name):
                break
            node = incoming.get(name)
            if not isinstance(node, dict) or self.nodes.get(name, {}).get('status') == 'completed':
                continue
            status = node.get('status')
            if status not in ('pending', 'running', 'completed', 'failed', 'not_observed'):
                continue
            stamp = node.get('completed_at', node.get('entered_at'))
            self.nodes[name] = {'status': status}
            if type(stamp) in (int, float) and math.isfinite(stamp) and stamp >= 0:
                self.nodes[name]['source_t'] = stamp

    def _projection(self):
        recipe = self.cup.recipe
        rounds = recipe.pours
        phase, pours, current_round, node = self.initial_phase, self.initial_pours, None, self.definition['flow']['initial_node']
        if phase == 'pouring':
            current_round = pours
        status = 'pending'
        observed_steps = {}
        for name in self.definition['flow']['nodes']:
            value = self.nodes.get(name) or {}
            state = value.get('status')
            if state not in ('running', 'completed'):
                break
            node, status = name, state
            if name == 'setup': phase = 'paper' if state == 'completed' else 'dripper'
            elif name == 'paper': phase = 'rinse' if state == 'completed' else 'paper'
            elif name == 'rinse': phase = 'discard_rinse' if state == 'completed' else 'rinse'
            elif name == 'discard': phase = 'grounds' if state == 'completed' else 'discard_rinse'
            elif name == 'grounds': phase = 'first_pour' if state == 'completed' else 'grounds'
            elif name == 'bloom': phase = 'next_pour' if state == 'completed' else 'wait'; pours = 1
            elif name.startswith('low_'): phase = 'next_pour' if state == 'completed' else 'intermediate_wait'; pours = int(name.rsplit('_', 1)[1]) - 1
            elif name.startswith('start_pour_'):
                current_round = int(name.rsplit('_', 1)[1]); pours = current_round - 1
                phase = 'pouring' if state == 'completed' else ('first_pour' if current_round == 1 else 'next_pour')
            elif name.startswith('pour_'):
                current_round = int(name.rsplit('_', 1)[1]); pours = current_round if state == 'completed' else current_round - 1
                phase = 'pouring' if state == 'running' else ('wait' if current_round == 1 else 'drawdown' if current_round == rounds else 'intermediate_wait')
            elif name == 'finish': phase = 'done' if state == 'completed' else 'drawdown'; pours = rounds
            if state == 'running':
                break
            if name in PREPARATION_STEPS:
                observed_steps[PREPARATION_STEPS[name]] = 'observed'
        projection = {'phase': phase, 'pours': pours, 'round': current_round, 'node': node, 'status': status,
                      'observed_steps': observed_steps}
        value = self.nodes.get(node) or {}
        projection['source_t'] = value.get('source_t')
        if self.proof:
            projection['observation'] = self.proof
        if self.proof and (projection['source_t'] is None or abs(projection['source_t'] - self.proof['source_t']) <= 5):
            projection['proof'] = self.proof
        if phase == 'wait' and self.bloom_at is not None:
            projection['remaining'] = max(0, math.ceil(recipe.bloom_seconds - (self.clock() - self.bloom_at)))
        return projection

    async def _publish(self):
        override = getattr(self.live, 'omni_preparation_override', None)
        if self.live.coach is not self.cup or self._preparation_override_restarts(override):
            return
        projection = self._projection()
        if projection == self.last_projection:
            return
        self.last_projection = projection
        await self.live.apply_omni_visual_state(projection)

    async def close(self):
        self.closed = True
        if self.run_id:
            await self.send({'type': 'workflow.cancel', 'run_id': self.run_id, 'request_id': self._request('close')})
        self.run_id = None
