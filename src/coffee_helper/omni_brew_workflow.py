"""Native visual workflow and its projection into the coffee presentation.

The resident workflow owns physical progress. This adapter accepts only events
from its current upstream run; animation and speech cannot complete a node.
"""
from __future__ import annotations

from copy import deepcopy
import math
import time

WORKFLOW_ID = 'coffee-live-guide'
GENERIC_WAIT = 'Pending required input; review on new conversation or task evidence.'
PREPARATION_NODES = {
    # dripper re-enters the full setup graph. workflow_definitions() does not
    # register a second copy of WORKFLOW_ID for that entry.
    'dripper': 'setup',
    'paper': 'paper', 'rinse': 'rinse', 'discard_rinse': 'discard',
    'grounds': 'grounds', 'first_pour': 'start_pour_1',
}

OBSERVATIONS = {
    'dripper_seated': {
        'question': 'What object is sitting on the opening of the receiving jug or cup?',
        'yes': 'An open, funnel-shaped coffee dripper or cone-shaped paper filter.',
        'no': 'A grinder, closed metal cylinder, lid, or no object on the opening.',
        'unknown': 'The object or opening is not clear enough to identify.',
        'min_confidence': .8,
    },
    'paper_seated': {
        'question': 'Is an opened paper filter visibly seated inside the dripper?',
        'yes': 'An opened conical paper filter visibly lines the inside of the dripper.',
        'no': 'Bare empty dripper with no paper filter inside, or paper still folded outside.',
        'unknown': 'Not visible or uncertain.',
        'min_confidence': .65,
    },
    'rinsing': {
        'question': 'Is the kettle spout positioned over the EMPTY paper filter for rinsing, not over coffee grounds?',
        'yes': 'A water stream or kettle spout is actively pouring onto the EMPTY paper filter with no grounds.',
        'no': 'Kettle is away/resting, or pouring onto coffee grounds.',
        'unknown': 'Not visible or uncertain.',
        'min_confidence': .52,
    },
    'paper_wet': {
        'question': 'Is the empty paper filter visibly wet, with no coffee grounds yet?',
        'yes': 'The empty paper filter looks visibly darkened, wet, and clinging to the dripper wall with NO coffee grounds.',
        'no': 'Dry stiff paper or coffee grounds inside.',
        'unknown': 'Not visible or uncertain.',
        'min_confidence': .58,
    },
    'rinse_discarded': {
        'question': 'Has rinse water left the receiving jug, either by being poured out now or because the jug is already empty and the dripper is seated back on top?',
        'yes': 'Rinse water is actively being poured OUT of the receiving vessel, or the receiving jug or carafe is already empty of standing rinse water with the dripper seated back on top.',
        'no': 'Standing rinse water is still visible inside the jug, or water is being poured from a kettle INTO the dripper.',
        'unknown': 'The jug, rinse water, or dripper is not clear enough to tell.',
        'min_confidence': .55,
    },
    'grounds_present': {
        'question': 'At the end of the clip, is a distinct bed of dark-brown granular coffee grounds visibly sitting inside the paper filter?',
        'yes': 'Clearly visible dark-brown granular coffee grounds or a wet coffee bed filling the bottom of the paper filter.',
        'no': 'The paper filter is empty (white or translucent wet paper), or only shows shadows, paper creases, dark dripper walls, rinse water, or an empty cone without coffee grounds.',
        'unknown': 'The inside of the paper filter is obscured by a hand or kettle, too dark, or out of frame.',
        'min_confidence': .80,
    },
    'pouring': {
        'question': 'At the latest end of the clip, is water being dispensed onto the grounds inside the dripper? The kettle body may be outside the frame; inspect the spout and changes on the grounds.',
        'yes': 'Water is being dispensed: a stream is visible, or the spout is over the grounds with a wet or foamy patch actively spreading at the end.',
        'no': 'No water is being dispensed now: the spout has lifted away or pouring has stopped. Previously wet grounds alone do not mean pouring.',
        'unknown': 'The spout or grounds are obscured, or current dispensing cannot be distinguished from an already wet surface.',
    },
    'surface_low': {
        'question': 'At the end of the clip has the free water above the coffee bed drained down close to the grounds, with no deep standing pool?',
        'yes': 'The bed is visible with little or no free water above it.',
        'no': 'A deep standing pool remains above the coffee bed.',
        'unknown': 'The coffee bed or water surface cannot be seen clearly.',
        'min_confidence': .58,
    },
    'coffee_visible': {
        'question': 'What is inside the receiving jug or cup?',
        'yes': 'Dark liquid, such as brewed coffee.',
        'no': 'It is empty or holds only dry solids.',
        'unknown': 'The inside cannot be seen clearly enough.',
    },
    'vessel_open': {
        'question': 'What covers the top of the receiving coffee jug in the last frame?',
        'yes': 'Nothing covers it. The jug is open.',
        'no': 'A paper filter or coffee dripper covers the jug.',
        'unknown': 'The top is not clearly visible.',
    },
}


def workflow_definition(rounds=3, bloom_seconds=20):
    """Adapt the demo graph to the selected recipe without changing evidence rules."""
    if type(rounds) is not int or rounds not in (2, 3):
        raise ValueError('Coffee workflow supports two or three pours')
    if isinstance(bloom_seconds, bool) or not isinstance(bloom_seconds, (int, float)) or not math.isfinite(bloom_seconds) or not 0 < bloom_seconds <= 120:
        raise ValueError('Invalid bloom duration')
    nodes, bindings = {}, {}

    def add(name, text, complete, *, ready=None, enter=None):
        instruction = ('这是已启动冲煮流程的自动步骤提醒。视觉或计时已满足本步前提，现在直接用一句中文引导用户做下面的动作，然后等待实际操作。'
                       '无需等待新的用户发言，不要询问是否继续，不要说检查前奏：' + text)
        nodes[name] = {'task_messages': [{'role': 'developer', 'content': instruction}], 'respond_immediately': True}
        bindings[name] = {'complete': complete}
        if ready is not None:
            bindings[name]['ready'] = ready
        if enter is not None:
            bindings[name]['enter'] = enter

    def seen(name):
        return {'seen': name}

    def done(name):
        return {'done': name}

    def both(*items):
        return {'all': list(items)}

    add('setup', '先把分享壶放稳，再把滤杯稳稳架在壶口。', seen('dripper_seated'), enter=seen('dripper_seated'))
    add('paper', '把滤纸撑开放进滤杯，贴住杯壁。', seen('paper_seated'), ready=done('setup'), enter=seen('paper_seated'))
    add('rinse', '用细水流润湿空滤纸四周，贴合后停水。', {'any': [{'not': seen('rinsing')}, seen('rinse_discarded')]}, ready=done('paper'), enter=both(done('paper'), {'any': [seen('rinsing'), seen('paper_wet'), seen('rinse_discarded')]}, {'not': done('grounds')}))
    add('discard', '倒掉分享壶里的润纸水，再把滤杯放回去。', seen('rinse_discarded'),
        ready=done('rinse'), enter=both(done('rinse'), seen('rinse_discarded')))
    add('grounds', '把称好的咖啡粉加入滤纸，轻轻整平。', seen('grounds_present'),
        ready=done('discard'), enter=both(done('discard'), seen('grounds_present')))
    add('start_pour_1', '可以开始第一轮注水，细水流从中心慢慢画圈。', seen('pouring'), ready=done('grounds'), enter=both(done('grounds'), seen('pouring')))
    add('pour_1', '保持细水流，粉床均匀湿透后停水。', {'not': seen('pouring')}, ready=done('start_pour_1'), enter=both(done('start_pour_1'), seen('pouring')))
    add('bloom', f'先放下水壶，闷蒸{bloom_seconds:g}秒，到点继续。计时从观察到停水开始。', {'elapsed': {'node': 'pour_1', 'seconds': bloom_seconds}}, ready=done('pour_1'), enter=done('pour_1'))
    for number in range(2, rounds + 1):
        prior = 'bloom' if number == 2 else f'low_{number}'
        if number > 2:
            add(prior, '先等水面降到接近粉床，再继续注水。', both({'not': seen('pouring')}, seen('surface_low')), ready=done(f'pour_{number-1}'), enter=both(done(f'pour_{number-1}'), {'not': seen('pouring')}, seen('surface_low')))
        label = '第二' if number == 2 else '第三'
        add(f'start_pour_{number}', f'可以开始{label}轮注水，保持细水流，均匀画圈。', seen('pouring'), ready=done(prior), enter=both(done(prior), seen('pouring')))
        add(f'pour_{number}', '保持细水流，按配方注水，达到本轮水量后停水。', {'not': seen('pouring')}, ready=done(f'start_pour_{number}'), enter=both(done(f'start_pour_{number}'), seen('pouring')))
    finish = both(seen('coffee_visible'), seen('vessel_open'))
    add('finish', '等咖啡滴滤完成，再移开滤杯。看到完成后再确认出杯。', finish, ready=done(f'pour_{rounds}'), enter=both(done(f'pour_{rounds}'), finish))
    # The bean-selection reply already asks the user to place the dripper.
    # Keeping the initial target still prioritizes its visual criterion.
    nodes['setup']['respond_immediately'] = False
    order = list(nodes)
    for current, following in zip(order, order[1:]):
        nodes[current]['functions'] = [{'name': 'next_' + current, 'transition_only': True,
            'description': 'Continue when physical evidence permits.', 'transition_to': following}]
    return {'format': 'mm-omni/pipecat-workflow/1', 'id': WORKFLOW_ID, 'version': '2',
        'title': '小熊咖啡实时视觉引导', 'flow': {'initial_node': 'setup', 'nodes': nodes},
        'bindings': bindings, 'observations': {key: dict(value) if isinstance(value, dict) else value for key, value in OBSERVATIONS.items()},
        'provider': {'kind': 'resident'}, 'interval_ms': 1000, 'confirm_ms': 1000,
        'timeout_seconds': 900, 'finish_when': both(done(f'pour_{rounds}'), finish)}


def workflow_definitions(rounds=3, bloom_seconds=20):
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

    for initial in dict.fromkeys(PREPARATION_NODES.values()):
        if initial == 'setup':
            continue
        definition = deepcopy(full)
        removed = set(order[:order.index(initial)])
        definition['id'] = WORKFLOW_ID + '-' + initial
        definition['flow']['initial_node'] = initial
        definition['flow']['nodes'][initial]['respond_immediately'] = False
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

    def _choose_definition(self, phase):
        initial = PREPARATION_NODES.get(phase)
        self.paused = phase not in (None, 'acquire', 'dripper', *PREPARATION_NODES)
        self.live.omni_workflow_paused = self.paused
        self.pause_notified = False
        self.initial_phase = phase if initial else 'dripper'
        # 'dripper' maps to setup, which is already WORKFLOW_ID. A second id would
        # duplicate that graph in workflow_definitions().
        identifier = WORKFLOW_ID if initial in (None, 'setup') else WORKFLOW_ID + '-' + initial
        recipe = self.cup.recipe
        self.definition = next(definition for definition in workflow_definitions(recipe.pours, recipe.bloom_seconds)
                               if definition['id'] == identifier)

    async def _switch(self, phase):
        if self.request_id:
            self.retired_requests.add(self.request_id)
        if self.run_id:
            self.cancel_request = self._request('cancel')
            await self.send({'type': 'workflow.cancel', 'run_id': self.run_id, 'request_id': self.cancel_request})
        self.run_id = self.request_id = None
        self.nodes = {}
        self.proof = self.bloom_at = self.last_projection = None
        self.ready_node = self.ready_input = None
        self.guidance_status.clear()
        self.resumed_nodes.clear()
        self.last_source_t = -1.
        self._choose_definition(phase)

    def _preparation_override_restarts(self, override):
        """Restart when a rollback targets a preparation entry, including the one this run opened on."""
        if override not in PREPARATION_NODES:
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

    async def tick(self, *, greeting_done=False):
        if self.closed or not self.live.active:
            return
        override = getattr(self.live, 'omni_preparation_override', None)
        if self.live.coach is not self.cup:
            self.cup = self.live.coach
            phase = override or getattr(getattr(self.cup, 'phase', None), 'value', None)
            await self._switch(phase)
        elif self._preparation_override_restarts(override):
            await self._switch(override)
        if override in PREPARATION_NODES:
            self.live.omni_preparation_override = None
        if self.paused:
            notify = getattr(self.live, 'send', None)
            if not self.pause_notified and callable(notify):
                self.pause_notified = True
                await notify({'type': 'notice', 'code': 'stage_workflow_paused',
                              'text': '视觉引导已暂停，进度已保留。可以对小熊说重新开始。'})
            return
        if self.run_id:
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
                self.proof = {'source_t': max(stamps) / 1_000_000, 'facts': dict(event.get('facts') or {}),
                    'confidence': dict(event.get('confidence') or {}), 'evidence': str(event.get('evidence') or '')[:1024]}
        elif kind == 'workflow.node':
            node, status, stamp = event.get('node'), event.get('status'), event.get('time_ms')
            if node not in self.definition['flow']['nodes'] or status not in ('running', 'completed', 'failed', 'not_observed') or type(stamp) is not int or stamp < 0:
                return
            if stamp / 1000 < self.last_source_t:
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
                or not node or node in self.resumed_nodes
                or self.guidance_status.get(node) != 'ready'
                or self.nodes.get(node, {}).get('status', 'pending') not in ('pending', 'running')
                or not self.definition['flow']['nodes'][node]['respond_immediately']
                or getattr(self.live, '_omni_user_sequence', 0) != self.ready_input):
            return
        self.resumed_nodes.add(node)
        await self.send({'type': 'workflow.resume', 'run_id': self.run_id,
                         'request_id': self._request('resume-' + node)})

    def _snapshot_nodes(self, run):
        for name, node in (run.get('nodes') or {}).items():
            if name not in self.definition['flow']['nodes'] or not isinstance(node, dict):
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
        phase, pours, current_round, node = self.initial_phase, 0, None, self.definition['flow']['initial_node']
        status = 'pending'
        for name in self.definition['flow']['nodes']:
            value = self.nodes.get(name) or {}
            state = value.get('status')
            if state not in ('running', 'completed'):
                continue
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
        projection = {'phase': phase, 'pours': pours, 'round': current_round, 'node': node, 'status': status}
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
