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

from .domain import Recipe, SAY

WORKFLOW_ID = 'coffee-live-guide'
GENERIC_WAIT = 'Pending required input; review on new conversation or task evidence.'


class WorkflowRegistryRefresh(RuntimeError):
    """The next phase needs a different one-workflow registry."""

    def __init__(self, workflow_id):
        super().__init__('workflow_registry_refresh')
        self.workflow_id = workflow_id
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


def _amount(value):
    value = float(value)
    return str(int(value)) if value.is_integer() else ('%.2f' % value).rstrip('0').rstrip('.')


def _duration(seconds):
    value = float(seconds)
    if value.is_integer() and value >= 60:
        minutes, remainder = divmod(int(value), 60)
        return f'{minutes}分{remainder}秒' if remainder else f'{minutes}分钟'
    return f'{_amount(value)}秒'


def _recipe(rounds, bloom_seconds, recipe):
    """Resolve the authoritative Recipe while preserving the old two-argument API."""
    if recipe is not None:
        if rounds is not None or bloom_seconds is not None:
            raise ValueError('Pass either recipe or legacy rounds/bloom_seconds, not both')
        if not isinstance(recipe, Recipe):
            raise TypeError('recipe must be a Recipe')
    else:
        if rounds is not None and (type(rounds) is not int or rounds not in (2, 3)):
            raise ValueError('Coffee workflow supports two or three pours')
        if bloom_seconds is not None and (isinstance(bloom_seconds, bool)
                or not isinstance(bloom_seconds, (int, float))
                or not math.isfinite(bloom_seconds) or not 0 < bloom_seconds <= 120):
            raise ValueError('Invalid bloom duration')
        options = {}
        if rounds is not None:
            options['pours'] = rounds
        if bloom_seconds is not None:
            options['bloom_seconds'] = bloom_seconds
        recipe = Recipe(**options)
    if type(recipe.pours) is not int or recipe.pours not in (2, 3):
        raise ValueError('Coffee workflow supports two or three pours')
    if (isinstance(recipe.bloom_seconds, bool)
            or not isinstance(recipe.bloom_seconds, (int, float))
            or not math.isfinite(recipe.bloom_seconds) or not 0 < recipe.bloom_seconds <= 120):
        raise ValueError('Invalid bloom duration')
    return recipe


def workflow_definition(rounds=None, bloom_seconds=None, *, recipe=None):
    """Render the resident graph from Recipe; old rounds/bloom calls still work."""
    recipe = _recipe(rounds, bloom_seconds, recipe)
    rounds = recipe.pours
    graph = deepcopy(_WORKFLOW)
    nodes, bindings = graph['flow']['nodes'], graph['bindings']
    pours = tuple(recipe.pour_water_grams)
    targets = tuple(sum(pours[:index + 1]) for index in range(rounds))
    dose = _amount(recipe.dose_grams)
    temperature = _amount(recipe.water_temperature_c)
    flow = recipe.water_flow.strip()
    grind = recipe.grind.strip()
    nodes['setup']['task_messages'][0]['content'] = (
        '放好分享壶，然后架上滤杯，我们马上开始冲煮。')
    nodes['grounds']['task_messages'][0]['content'] = (
        f'倒入称好的{dose}克咖啡粉（{grind}），轻晃滤杯整理平整。')
    first_target = _amount(targets[0])
    nodes['start_pour_1']['task_messages'][0]['content'] = (
        f'开始第一段注水，用{flow}快速注水，让水快速接触并均匀润湿粉床，'
        f'电子秤累计到{first_target}克时停水。')
    nodes['pour_1']['task_messages'][0]['content'] = (
        f'保持{flow}快速均匀注水，电子秤累计到{first_target}克时停水。')
    timer = bindings['bloom']['complete']['elapsed']
    nodes['bloom']['task_messages'][0]['content'] = (
        f'先放下水壶，闷蒸{_amount(recipe.bloom_seconds)}秒，到点继续。计时从观察到停水开始。')
    timer['seconds'] = recipe.bloom_seconds
    second_amount, second_target = _amount(pours[1]), _amount(targets[1])
    nodes['start_pour_2']['task_messages'][0]['content'] = (
        f'开始第二段注水，用{flow}均匀注入{second_amount}克水，'
        f'电子秤累计到{second_target}克时停水。')
    nodes['pour_2']['task_messages'][0]['content'] = (
        f'保持{flow}均匀注水，电子秤累计到{second_target}克时停水。')
    if rounds == 3:
        third_amount, third_target = _amount(pours[2]), _amount(targets[2])
        nodes['start_pour_3']['task_messages'][0]['content'] = (
            '第二段停水后直接开始第三段注水，用比第二段更大、更快的水流'
            f'注入{third_amount}克水，以减少苦涩。')
        nodes['pour_3']['task_messages'][0]['content'] = (
            f'继续用更大、更快的水流注水，电子秤累计到{third_target}克时停水。')
    if rounds == 2:
        for name in ('start_pour_3', 'pour_3'):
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
        node = f'start_pour_{coach.pour_count + 1}'
    elif phase == 'drawdown':
        node = 'finish'
    entry = workflow_definition(recipe=coach.recipe)['flow']['nodes'].get(node)
    if not entry:
        return None
    instruction = entry['task_messages'][0]['content']
    if node == 'discard' and coach.disposal_confirmed:
        instruction = '把滤杯放回分享壶口。'
    return {'key': node, 'instruction': instruction}


def _referenced_observations(value, found):
    if isinstance(value, dict):
        seen = value.get('seen')
        if isinstance(seen, str):
            found.add(seen)
        for child in value.values():
            _referenced_observations(child, found)
    elif isinstance(value, list):
        for child in value:
            _referenced_observations(child, found)


def _prune_observations(definition):
    """Keep only observations referenced by this definition's bindings/finish_when."""
    used = set()
    _referenced_observations(definition.get('bindings'), used)
    _referenced_observations(definition.get('finish_when'), used)
    observations = definition.get('observations') or {}
    definition['observations'] = {name: value for name, value in observations.items() if name in used}


def _trim_expression(expression, completed, *, uncompleted=()):
    key, value = next(iter(expression.items()))
    if key == 'done':
        if value in completed:
            return True
        if value in uncompleted:
            return False
        return deepcopy(expression)
    if key in ('all', 'any'):
        children = [_trim_expression(child, completed, uncompleted=uncompleted) for child in value]
        if key == 'any' and True in children:
            return True
        if key == 'all' and False in children:
            return False
        children = [child for child in children if child is not (True if key == 'all' else False)]
        if not children:
            return key == 'all'
        return children[0] if len(children) == 1 else {key: children}
    if key == 'not':
        child = _trim_expression(value, completed, uncompleted=uncompleted)
        if child is True:
            raise ValueError('A continuation cannot require an uncompleted prior step')
        if child is False:
            return True
        return {'not': child}
    return deepcopy(expression)


def workflow_definitions(rounds=None, bloom_seconds=None, *, recipe=None):
    """Register resumable preparation entry points without invented evidence."""
    full = workflow_definition(rounds, bloom_seconds, recipe=recipe)
    definitions = [full]
    order = list(full['flow']['nodes'])

    for initial in order:
        if initial in ('setup', 'bloom'):
            continue
        definition = deepcopy(full)
        removed = set(order[:order.index(initial)])
        definition['id'] = WORKFLOW_ID + '-' + initial
        definition['flow']['initial_node'] = initial
        # A resumed pour-start graph must issue its target immediately. The first
        # start still waits for the preparation graph to reach the grounds node.
        definition['flow']['nodes'][initial]['respond_immediately'] = initial.startswith('start_pour_')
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
                expression = _trim_expression(binding[field], removed)
                if expression is True:
                    del binding[field]
                else:
                    binding[field] = expression
        definition['finish_when'] = _trim_expression(definition['finish_when'], removed)
        _prune_observations(definition)
        definitions.append(definition)
    return definitions


SINGLE_NODE_MIN_CONFIDENCE = {
    'dripper_seated': 0.72,
    'paper_seated': 0.90,
    'rinsing': 0.50,
    'paper_wet': 0.50,
    'rinse_discarded': 0.56,
    'grounds_present': 0.80,
    'coffee_visible': 0.58,
    'vessel_open': 0.58,
}

SINGLE_NODE_OBSERVATION_HINTS = {
    'dripper_seated': {
        'yes': (
            'A rigid funnel-shaped V60/coffee dripper is seated on top of the receiving coffee server. '
            'In an overhead or high-angle top-down view, a white or clear ribbed conical dripper '
            'centered over the glass server/jug (even when the wide cone hides most of the server rim '
            'or only the server handle, base, or dark glass outline peeks out beneath it) counts as yes.'
        ),
        'no': (
            'The glass server opening is clearly bare and uncovered (open circular jug mouth visible), '
            'or the dripper is visibly set aside separately on the table next to the uncovered server.'
        ),
    },
    'paper_seated': {
        'yes': (
            'A separate paper filter cone is clearly seated inside the dripper, showing a distinct '
            'paper rim/edge rising above or separate from the ceramic rim, or a visible folded paper '
            'seam covering the inner spiral ribs.'
        ),
        'no': (
            'An empty white, clear, translucent, or ceramic dripper showing bare spiral ribs, '
            'glossy white inner ceramic walls, or the open bottom hole without a separate protruding '
            'paper edge or folded paper seam.'
        ),
    },
    'rinsing': {
        'yes': (
            'A water stream or kettle spout is actively pouring onto the EMPTY paper filter '
            'with no grounds, or clear rinse water is visibly dripping into the server below.'
        ),
    },
    'paper_wet': {
        'yes': (
            'The empty paper filter looks visibly darkened, wet, or clinging smoothly to the '
            'dripper wall with NO coffee grounds, or clear rinse water is visible in the server.'
        ),
    },
    'rinse_discarded': {
        'question': (
            'Has the rinse water been discarded, or is the user actively lifting/tilting '
            'the server to empty rinse water?'
        ),
        'yes': (
            'Rinse water is poured OUT of the tilted receiving server, OR the user is '
            'actively lifting and tilting the open glass server (with the dripper removed) '
            'to dump rinse water.'
        ),
        'no': (
            'Standing rinse water is still clearly visible pooling at the bottom of the server, '
            'or water is actively being poured from a kettle into the dripper.'
        ),
        'unknown': (
            'The receiving server is obscured or stationary so it is unclear from this clip '
            'alone whether rinse water was already emptied.'
        ),
    },
    'vessel_open': {
        'yes': (
            'The coffee dripper has been lifted off the receiving server so the jug opening '
            'is now uncovered and open.'
        ),
        'no': (
            'The coffee dripper or paper filter is still sitting on top of the receiving server.'
        ),
    },
}


SINGLE_NODE_TITLES = {
    'setup': '把滤杯稳稳架在分享壶上',
    'paper': '放入滤纸',
    'rinse': '润湿滤纸',
    'discard': '倒掉润纸水',
    'grounds': '加入咖啡粉',
    'start_pour_1': '开始第一段注水',
    'pour_1': '第一段注水',
    'start_pour_2': '开始第二段注水',
    'pour_2': '第二段注水',
    'start_pour_3': '开始第三段注水',
    'pour_3': '第三段注水',
    'finish': '等待滴滤完成出杯',
}

_VISUAL_TRANSITION_PREFIXES = {
    'paper': '我看到你架好滤杯了，接下来',
    'rinse': '我看到你放好滤纸了，接下来',
    'discard': '我看到你润湿滤纸了，接下来',
    'grounds': '我看到你倒掉润纸水、放回滤杯了，接下来',
    'start_pour_1': '我看到你加好咖啡粉了，接下来',
    'start_pour_2': '闷蒸时间到啦，接下来',
    'finish': '第三段注水完成啦，接下来',
}


def visual_transition_prompt(coach, phase):
    """Build a natural bridge prompt acknowledging the completed step before guiding the next."""
    node_key = PREPARATION_NODES.get(phase)
    if phase == 'acquire':
        node_key = 'setup'
    elif phase == 'pouring':
        node_key = f'pour_{max(1, getattr(coach, "pour_count", 1))}'
    elif phase == 'wait':
        node_key = 'bloom'
    elif phase in ('next_pour', 'intermediate_wait'):
        node_key = f'start_pour_{getattr(coach, "pour_count", 0) + 1}'
    elif phase == 'drawdown':
        node_key = 'finish'
    entry = workflow_definition(recipe=coach.recipe)['flow']['nodes'].get(node_key) if node_key else None
    if not entry:
        return None
    instruction = entry['task_messages'][0]['content'].strip()
    prefix = _VISUAL_TRANSITION_PREFIXES.get(node_key)
    if prefix and not instruction.startswith(prefix):
        return prefix + instruction
    return instruction


def single_node_workflow_definitions(rounds=None, bloom_seconds=None, *, recipe=None,
                                     interactive_prep=False):
    """Build calibrated single-node visual workflows bound 1:1 to the local state machine."""
    full = workflow_definition(rounds, bloom_seconds, recipe=recipe)
    order = list(full['flow']['nodes'])
    definitions = []
    for index, name in enumerate(order):
        if name == 'bloom':
            continue
        definition = deepcopy(full)
        completed = set(order[:index])
        uncompleted = set(order[index + 1:])
        definition['id'] = WORKFLOW_ID if name == 'setup' else f'{WORKFLOW_ID}-{name}'
        definition['title'] = SINGLE_NODE_TITLES.get(name, definition.get('title', '冲煮步骤'))
        definition['flow']['initial_node'] = name
        node = deepcopy(full['flow']['nodes'][name])
        node.pop('functions', None)
        transition_prefix = _VISUAL_TRANSITION_PREFIXES.get(name)
        if transition_prefix and node.get('task_messages'):
            base_content = node['task_messages'][0].get('content', '')
            if isinstance(base_content, str) and base_content and not base_content.startswith(transition_prefix):
                node['task_messages'][0]['content'] = transition_prefix + base_content
        if name.startswith('pour_'):
            # start_pour_* already announced the pour target; pour_* silently watches for stop.
            node['respond_immediately'] = False
        definition['flow']['nodes'] = {name: node}
        definition['finish_when'] = {'done': name}
        binding = deepcopy(full['bindings'][name])
        binding.pop('ready', None)
        if name.startswith('pour_'):
            binding.pop('enter', None)
        for field in ('enter', 'complete', 'fail'):
            if field not in binding:
                continue
            expression = _trim_expression(binding[field], completed, uncompleted=uncompleted)
            if expression is True:
                del binding[field]
            else:
                binding[field] = expression
        if interactive_prep and name in ('paper', 'rinse', 'discard'):
            # Enable multi-frame debounced visual confirmation for every prep step
            # (with 2fps video) while keeping conversational confirm_brew_step fallback.
            # Never bind grounds_present on paper/rinse/discard so single-frame shadows
            # cannot cascade-skip multiple steps.
            if name in ('rinse', 'discard'):
                # Conversational confirm_brew_step reply already announces rinse/discard.
                node['respond_immediately'] = False
            if name == 'paper':
                binding = {'enter': {'seen': 'paper_seated'}, 'complete': {'seen': 'paper_seated'}}
                definition['confirm_ms'] = 2000
            elif name == 'rinse':
                binding = {
                    'enter': {'seen': 'rinsing'},
                    'complete': {'any': [{'seen': 'paper_wet'}, {'not': {'seen': 'rinsing'}}]},
                }
                definition['confirm_ms'] = 1500
            elif name == 'discard':
                binding = {
                    'enter': {'any': [{'seen': 'rinse_discarded'}, {'seen': 'vessel_open'}]},
                    'complete': {'any': [
                        {'seen': 'rinse_discarded'},
                        {'all': [{'seen': 'dripper_seated'}, {'not': {'seen': 'vessel_open'}}]},
                    ]},
                }
                definition['confirm_ms'] = 1500
            definition['interval_ms'] = 500
        elif interactive_prep and name == 'grounds':
            # Conversational confirm_brew_step(rinse_discarded) reply already announces grounds;
            # silent visual monitoring watches grounds_present with 2s debounce before first pour.
            node['respond_immediately'] = False
            definition['confirm_ms'] = 2000
            definition['interval_ms'] = 500
        elif name == 'rinse':
            # Historical replay showed paper_wet contrast on white paper is often
            # unreadable; once rinsing/wetness enters running, lifting the kettle
            # (not seen rinsing) or visible paper_wet completes rinse cleanly.
            # Also bind grounds_present (100% historical recall) so if rinse and
            # off-camera discard were missed, adding grounds never stalls the cup.
            binding['enter'] = {'any': [{'seen': 'rinsing'}, {'seen': 'paper_wet'}, {'seen': 'grounds_present'}]}
            binding['complete'] = {'any': [{'seen': 'paper_wet'}, {'not': {'seen': 'rinsing'}}, {'seen': 'grounds_present'}]}
        elif name == 'discard':
            # Track both direct pouring-out AND the standard 2-phase off-ROI/off-camera
            # discard sequence (lift dripper/server off -> place server & dripper back),
            # plus forward grounds catch-up.
            binding['enter'] = {'any': [
                {'seen': 'rinse_discarded'},
                {'seen': 'vessel_open'},
                {'seen': 'grounds_present'},
            ]}
            binding['complete'] = {'any': [
                {'seen': 'rinse_discarded'},
                {'all': [{'seen': 'dripper_seated'}, {'not': {'seen': 'vessel_open'}}]},
                {'seen': 'grounds_present'},
            ]}
        elif name == 'setup':
            # Require 1.5 consecutive seconds of high-confidence dripper_seated=yes so
            # resting apparatus on the table never false-triggers during utensil intro.
            definition['confirm_ms'] = 1500
            definition['interval_ms'] = 500
        elif name == 'paper':
            # Require 2 consecutive seconds of high-confidence paper_seated=yes so an
            # empty white ceramic V60 dripper never false-triggers on a single frame.
            definition['confirm_ms'] = 2000
        elif name.startswith('pour_'):
            # Require 2 consecutive seconds of pouring=no to avoid single-frame
            # hand/kettle occlusion cutting a pour short into bloom.
            definition['confirm_ms'] = 2000
        elif name == 'finish':
            # Require the dripper to actually be lifted off the server (2-second confirmation
            # debounce); coffee_visible alone is already true throughout pouring/drawdown.
            binding['enter'] = {'seen': 'vessel_open'}
            binding['complete'] = {'seen': 'vessel_open'}
            definition['confirm_ms'] = 2000
        definition['bindings'] = {name: binding}
        _prune_observations(definition)
        if not definition.get('observations'):
            definition['observations'] = {'unused': 'No physical observation completes this conversational step.'}
        for obs_name, obs_spec in (definition.get('observations') or {}).items():
            if obs_name in SINGLE_NODE_MIN_CONFIDENCE:
                obs_spec['min_confidence'] = SINGLE_NODE_MIN_CONFIDENCE[obs_name]
            hints = SINGLE_NODE_OBSERVATION_HINTS.get(obs_name)
            if hints:
                obs_spec.update(hints)
        if name == 'discard':
            obs = definition.get('observations') or {}
            if 'vessel_open' in obs:
                obs['vessel_open'].update({
                    'question': (
                        'Has the dripper been lifted off the receiving server, or has the server '
                        'been lifted off its table spot to discard rinse water?'
                    ),
                    'yes': (
                        'The V60 dripper has been lifted off the glass server (leaving the bare '
                        'server opening uncovered or the dripper resting aside on the table), OR '
                        'the glass server itself has been lifted away from its resting spot on '
                        'the table to dump water.'
                    ),
                    'no': (
                        'The glass server is sitting on its table spot with the coffee dripper '
                        'resting on top of its opening.'
                    ),
                    'unknown': 'Too blurry or occluded to tell whether the dripper is on the server.',
                    'min_confidence': 0.58,
                })
            if 'dripper_seated' in obs:
                obs['dripper_seated'].update({
                    'no': (
                        'The server opening is bare with the dripper lifted off or placed aside '
                        'on the table, OR the server itself has been lifted away from its resting '
                        'spot on the table.'
                    ),
                    'min_confidence': 0.72,
                })
        definitions.append(definition)
    return definitions


class BrewWorkflow:
    """One native visual run, scoped to one selected cup and one connection."""
    def __init__(self, live, send, *, clock=time.monotonic, strict_registry=False, single_node=False):
        self.live, self.send, self.clock = live, send, clock
        self.strict_registry = strict_registry
        self.single_node = bool(single_node)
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
        self.registered_definition_id = self.definition['id']
        self.registered_definition_ids = (
            {item['id'] for item in self.registration_definitions()}
            if self.single_node else {self.registered_definition_id}
        )
        self.proof = None
        self.bloom_at = None
        self.last_projection = None
        self.ready_node = None
        self.ready_input = None
        self.guidance_status = {}
        self.resumed_nodes = set()
        self.guidance_resume_attempts = {}
        self.guidance_fallbacks = set()
        self.deferred_quiet_nodes = set()
        self.input_speaking = False
        self.input_speaking_at = None
        self.output_active = False
        self.playback_active = False
        self._setup_wait_started_at = None
        self.last_voice_busy_at = 0.0
        self.first_camera_t = None
        self.last_camera_t = None
        self._min_source_t = None
        self.recovered_phase = None
        self.native_paused = False
        self.checkin_paused = False
        self.checkin_paused_ready = False
        self.checkin_pause_request = None
        self.checkin_resume_request = None
        self.cancel_started_at = None
        self.request_started_at = None
        self._rinsing_seen = False
        self._discard_unseated_seen = False
        self._finish_yes_streak = 0

    def registration_definitions(self):
        recipe = self.cup.recipe
        if self.single_node:
            return single_node_workflow_definitions(
                recipe=recipe,
                interactive_prep=bool(getattr(self.live, 'stage_live', False)),
            )
        return [self.definition]

    def _choose_definition(self, phase):
        initial = PREPARATION_NODES.get(phase)
        count = self.cup.pour_count
        rounds = self.cup.recipe.pours
        if phase == 'pouring' and 1 <= count <= rounds:
            initial = f'pour_{count}'
        elif phase == 'next_pour' and 1 <= count < rounds:
            initial = f'start_pour_{count + 1}'
        elif phase == 'intermediate_wait' and count == 2 and rounds == 3:
            initial = 'start_pour_3'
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
        catalog = (single_node_workflow_definitions(
                       recipe=recipe,
                       interactive_prep=bool(getattr(self.live, 'stage_live', False)))
                   if self.single_node else workflow_definitions(recipe=recipe))
        self.definition = next(definition for definition in catalog
                               if definition['id'] == identifier)

    async def _switch(self, phase, *, cancel_remote=True, keep_bloom=False, visual_advance=False):
        if self.request_id:
            self.retired_requests.add(self.request_id)
        retired_run = self.run_id
        preserved_bloom = self.bloom_at if keep_bloom else None
        self.run_id = self.request_id = None
        self.nodes = {}
        self.proof = self.last_projection = None
        self.bloom_at = preserved_bloom
        self.ready_node = self.ready_input = None
        self.guidance_status.clear()
        self.resumed_nodes.clear()
        self.guidance_resume_attempts.clear()
        self.guidance_fallbacks.clear()
        self.deferred_quiet_nodes.clear()
        self.last_source_t = -1.
        self.last_seq = -1
        self.first_camera_t = None
        self._min_source_t = self.last_camera_t if self.single_node else None
        self.native_paused = False
        self.checkin_pause_request = None
        self.checkin_resume_request = None
        self.cancel_started_at = None
        self.request_started_at = None
        self._rinsing_seen = False
        self._discard_unseated_seen = False
        self._finish_yes_streak = 0
        self._choose_definition(phase)
        if (self.strict_registry
                and not self.hold
                and self.definition['id'] not in self.registered_definition_ids):
            raise WorkflowRegistryRefresh(self.definition['id'])
        if retired_run and cancel_remote:
            self.cancel_request = self._request('cancel')
            self.cancel_started_at = time.monotonic()
            await self.send({'type': 'workflow.cancel', 'run_id': retired_run, 'request_id': self.cancel_request})
        if (visual_advance and self.single_node
                and getattr(self.live, 'stage_live', False)
                and phase in ('rinse', 'discard_rinse', 'grounds')):
            prompt = visual_transition_prompt(self.cup, phase)
            if prompt:
                self.live._omni_pending_workflow_reminder = (
                    getattr(self.live, 'epoch', 0), phase, prompt,
                )

    def _preparation_override_restarts(self, override):
        """Restart when a rollback or pour-round advance targets a stage entry."""
        if override not in (*PREPARATION_NODES, 'pouring', 'wait', 'next_pour', 'intermediate_wait', 'drawdown', 'done'):
            return False
        if override != self.initial_phase or getattr(self.cup, 'pour_count', 0) != self.initial_pours:
            return True
        if self.nodes:
            return True
        phase = getattr(getattr(self.live, 'coach', None), 'phase', None)
        phase = getattr(phase, 'value', phase)
        return isinstance(phase, str) and phase not in (self.initial_phase, 'acquire')

    def _request(self, action):
        self.serial += 1
        return f'coffee-visual-{self.live.id}-{self.live.epoch}-{self.serial}-{action}'

    async def pause_for_checkin(self):
        """Pause any active visual run so a foreground check-in workflow can speak."""
        if self.closed:
            return False
        if self.checkin_paused:
            return self.checkin_paused_ready
        if self.request_id or self.cancel_request or self.checkin_resume_request:
            return None
        self.checkin_paused = True
        if self.run_id:
            self.checkin_paused_ready = False
            self.checkin_pause_request = self._request('checkin-pause')
            await self.send({'type': 'workflow.pause', 'run_id': self.run_id,
                             'request_id': self.checkin_pause_request})
            return False
        self.checkin_paused_ready = True
        return True

    async def resume_from_checkin(self):
        """Resume the paused visual run after a foreground check-in finishes."""
        was_paused = self.checkin_paused
        self.checkin_paused = False
        self.checkin_paused_ready = False
        self.checkin_pause_request = None
        if not was_paused or self.closed or not self.live.active:
            return
        override = getattr(self.live, 'omni_preparation_override', None)
        if self.live.coach is not self.cup or self._preparation_override_restarts(override):
            return
        if self.run_id and not self.hold and not self.paused and not self.cancel_request:
            self.checkin_resume_request = self._request('checkin-resume')
            await self.send({'type': 'workflow.resume', 'run_id': self.run_id,
                             'request_id': self.checkin_resume_request})

    async def tick(self, *, greeting_done=False, camera_t=None):
        if self.closed or not self.live.active:
            return
        if self.input_speaking and self.input_speaking_at is not None and (time.monotonic() - self.input_speaking_at) >= 5.0:
            self.input_speaking = False
            self.input_speaking_at = None
        now_guard = time.monotonic()
        if self.cancel_request and self.cancel_started_at is not None and (now_guard - self.cancel_started_at) >= 5.0:
            self.cancel_request = None
            self.cancel_started_at = None
        if self.request_id and self.request_started_at is not None and (now_guard - self.request_started_at) >= 8.0:
            self.request_id = None
            self.request_started_at = None
        if isinstance(camera_t, (int, float)) and math.isfinite(camera_t) and camera_t > 0:
            self.last_camera_t = max(self.last_camera_t or 0.0, float(camera_t))
        if self.checkin_paused:
            return
        override = getattr(self.live, 'omni_preparation_override', None)
        if override is not None:
            self.live.omni_preparation_override = None
        if self.live.coach is not self.cup:
            self.cup = self.live.coach
            self.recovered_phase = None
            self.guidance_resume_attempts.clear()
            self.guidance_fallbacks.clear()
            phase = override or getattr(getattr(self.cup, 'phase', None), 'value', None)
            await self._switch(phase)
        elif self._preparation_override_restarts(override):
            await self._switch(override)
        if self.hold:
            if self.initial_phase != 'wait':
                return
            elapsed = (self.bloom_at is not None
                       and self.clock() - self.bloom_at >= self.cup.recipe.bloom_seconds)
            if not elapsed and self.cup.phase.value != 'next_pour':
                return
            await self._switch('next_pour', cancel_remote=False)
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
            if self.ready_node and self.ready_node in self.deferred_quiet_nodes:
                node = self.ready_node
                if (self.guidance_status.get(node) != 'ready'
                        or self.nodes.get(node, {}).get('status', 'pending') not in ('pending', 'running')
                        or not self._predecessor_completed(node)):
                    self.deferred_quiet_nodes.discard(node)
                elif not self.input_speaking and (time.monotonic() - self.last_voice_busy_at) >= 1.3:
                    self.deferred_quiet_nodes.discard(node)
                    log = getattr(self.live, 'log', None)
                    if callable(log):
                        log('omni-events.jsonl', {'type': 'coffee.workflow.guidance.quiet_resume',
                            'run_id': self.run_id, 'node': node})
                    await self.send({'type': 'workflow.resume', 'run_id': self.run_id,
                                     'request_id': self._request('quiet-resume-' + node)})
            await self._publish()
            return
        if not self.ready or self.cancel_request or self.request_id or self.live.choosing_bean or not self.live.selected_bean or not greeting_done:
            return
        initial_node = self.definition['flow']['initial_node']
        now_mono = time.monotonic()
        if initial_node == 'setup' and getattr(self.live, 'stage_live', False):
            if self._setup_wait_started_at is None:
                self._setup_wait_started_at = now_mono
            waited = now_mono - self._setup_wait_started_at
            # Wait for Bearista's post-selection utensil intro to finish playing before
            # enabling setup visual confirmation so the 3D demo never jumps ahead mid-intro.
            if waited < 25.0 and (waited < 2.0 or self.output_active or self.playback_active):
                return
        if (self.input_speaking
                and self.definition['flow']['nodes'].get(initial_node, {}).get('respond_immediately')
                and (now_mono - self.last_voice_busy_at) < 2.0):
            return
        self.request_id = self._request('start')
        self.request_started_at = time.monotonic()
        await self.send({'type': 'workflow.start', 'workflow_id': self.definition['id'], 'request_id': self.request_id})

    async def observe(self, event):
        if self.closed or self.live.coach is not self.cup:
            return
        kind = event.get('type')
        if kind == 'chat.state':
            if 'input' in event:
                self.input_speaking = event['input'] == 'speaking'
                if self.input_speaking:
                    now_mono = time.monotonic()
                    self.input_speaking_at = now_mono
                    self.last_voice_busy_at = now_mono
                else:
                    self.input_speaking_at = None
            if isinstance(event.get('output'), str):
                self.output_active = event['output'] != 'idle'
            return
        if kind == 'playback.started':
            self.playback_active = True
            return
        if kind in ('playback.completed', 'playback.clear'):
            self.playback_active = False
            return
        if kind in ('input_audio_transcription.finalized', 'input_audio_transcription.updated'):
            text = (event.get('provisional_text') or event.get('text')
                    or ((event.get('record') or {}).get('current') or {}).get('text')
                    if isinstance(event.get('record'), dict)
                    else (event.get('provisional_text') or event.get('text')))
            rejected = event.get('rejected') is True or (
                isinstance(event.get('record'), dict)
                and (event['record'].get('current') or {}).get('rejected') is True
            )
            if isinstance(text, str) and text.strip() and not rejected:
                now_mono = time.monotonic()
                self.last_voice_busy_at = now_mono
                if self.input_speaking:
                    self.input_speaking_at = now_mono
            return
        if kind == 'input_audio_transcription.committed':
            self.input_speaking = False
            self.input_speaking_at = None
            return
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
            if result.get('status', result.get('state')) in ('cancelled', 'completed', 'incomplete', 'failed', 'not_found', 'not_observed'):
                self.cancel_request = None
            return
        if self.checkin_pause_request and event.get('request_id') == self.checkin_pause_request and kind in ('workflow.result', 'error'):
            self.checkin_pause_request = None
            result = event.get('result') or {}
            status = result.get('status', result.get('state'))
            if kind == 'workflow.result' and status in ('paused', 'cancelled', 'completed', 'incomplete'):
                self.checkin_paused_ready = True
                self.native_paused = status == 'paused'
                if status != 'paused':
                    self.run_id = None
            else:
                # If the upstream run already ended (e.g. observation_provider_error),
                # clear the stale run_id and let the progress check-in start immediately.
                self.run_id = None
                self.native_paused = False
                self.checkin_paused_ready = True
            return
        if self.checkin_resume_request and event.get('request_id') == self.checkin_resume_request and kind in ('workflow.result', 'error'):
            self.checkin_resume_request = None
            result = event.get('result') or {}
            status = result.get('status', result.get('state'))
            if kind == 'workflow.result' and status == 'running':
                if isinstance(result.get('run_id'), str):
                    self.run_id = result['run_id']
                self.native_paused = False
            else:
                self.run_id = None
                self.native_paused = False
            return
        if kind == 'workflow.result' and self.request_id and event.get('request_id') == self.request_id:
            result = event.get('result') or {}
            if result.get('workflow_id') == self.definition['id'] and isinstance(result.get('run_id'), str):
                self.run_id = result['run_id']
                logger = getattr(self.live, 'log', None)
                if callable(logger) and result.get('job_id'):
                    logger('omni-events.jsonl', {'type': 'coffee.workflow.job.started',
                           'workflow_id': self.definition['id'], 'run_id': self.run_id,
                           'job_id': result['job_id'], 'request_id': self.request_id, 'at': time.time()})
                self.request_id = None
                self.request_started_at = None
                await self._publish()
            else:
                self.request_id = None
                self.request_started_at = None
            return
        if (kind == 'response.done' and isinstance(event.get('response_id'), str)
                and event['response_id'].startswith('workflow-')
                and not self.checkin_paused):
            await self._recover_empty_guidance()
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
                elif status in ('published', 'delivered'):
                    self.deferred_quiet_nodes.discard(name)
        elif kind == 'workflow.observation':
            source = event.get('source') or {}
            stamps = source.get('frame_capture_us') or []
            if stamps and all(type(stamp) is int and stamp >= 0 for stamp in stamps):
                source_t = max(stamps) / 1_000_000
                if self.single_node and self._min_source_t is not None and source_t < self._min_source_t:
                    return
                if self.proof and source_t <= self.proof['source_t']:
                    return
                self.proof = {'source_t': source_t, 'facts': dict(event.get('facts') or {}),
                    'confidence': dict(event.get('confidence') or {}), 'evidence': str(event.get('evidence') or '')[:1024]}
                if self.first_camera_t is not None and self.proof['source_t'] >= self.first_camera_t:
                    self.recovered_phase = None
                self._apply_single_node_local_binding(self.proof)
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
        self.guidance_resume_attempts[node] = self.guidance_resume_attempts.get(node, 0) + 1
        await self.send({'type': 'workflow.resume', 'run_id': self.run_id,
                         'request_id': self._request('resume-' + node)})

    async def _recover_empty_guidance(self):
        """Retry one workflow prompt, then speak the authoritative instruction locally."""
        node = self.ready_node
        if (not node or node not in self.resumed_nodes or self.guidance_status.get(node) != 'ready'
                or node in self.guidance_fallbacks
                or getattr(self.live, '_omni_user_sequence', 0) != self.ready_input
                or not self.run_id or not self._predecessor_completed(node)):
            return
        attempts = self.guidance_resume_attempts.get(node, 0)
        if attempts < 2:
            self.guidance_resume_attempts[node] = attempts + 1
            log = getattr(self.live, 'log', None)
            if callable(log):
                log('omni-events.jsonl', {'type': 'coffee.workflow.guidance.retry',
                    'run_id': self.run_id, 'node': node, 'attempt': attempts + 1})
            await self.send({'type': 'workflow.resume', 'run_id': self.run_id,
                             'request_id': self._request('retry-' + node)})
            return
        action = next_visual_action(self.cup)
        if not action or not isinstance(action.get('instruction'), str):
            return
        self.guidance_fallbacks.add(node)
        if self.guidance_status.get(node) == 'ready' and self.input_speaking:
            self.deferred_quiet_nodes.add(node)
            self.last_voice_busy_at = time.monotonic()
        self.live._omni_pending_workflow_reminder = (
            getattr(self.live, 'epoch', 0),
            self.cup.phase.value,
            action['instruction'],
        )
        notify = getattr(self.live, 'send', None)
        if callable(notify):
            await notify({'type': 'workflow_voice_fallback',
                          'id': f'{self.run_id}:{node}', 'session': self.live.id, 'epoch': self.live.epoch,
                          'phase': self.cup.phase.value, 'text': action['instruction']})
        log = getattr(self.live, 'log', None)
        if callable(log):
            log('omni-events.jsonl', {'type': 'coffee.workflow.guidance.fallback',
                'run_id': self.run_id, 'node': node, 'attempts': attempts})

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

    def _apply_single_node_local_binding(self, proof):
        """Local state-machine safeguard for single-node visual transitions."""
        if not self.single_node or not isinstance(proof, dict):
            return
        active = self.definition['flow']['initial_node']
        if self.nodes.get(active, {}).get('status') == 'completed':
            return
        facts = proof.get('facts') or {}
        confs = proof.get('confidence') or {}
        stamp = proof.get('source_t')
        if active == 'paper':
            grounds_conf = confs.get('grounds_present')
            if facts.get('grounds_present') == 'yes' and (
                grounds_conf is None or (isinstance(grounds_conf, (int, float)) and grounds_conf >= 0.80)
            ):
                self.nodes['paper'] = {'status': 'completed', 'source_t': stamp, 'grounds_catchup': True, 'local_complete': True}
        elif active == 'rinse':
            grounds_conf = confs.get('grounds_present')
            if facts.get('grounds_present') == 'yes' and (
                grounds_conf is None or (isinstance(grounds_conf, (int, float)) and grounds_conf >= 0.80)
            ):
                self.nodes['rinse'] = {'status': 'completed', 'source_t': stamp, 'grounds_catchup': True, 'local_complete': True}
            elif facts.get('rinsing') == 'yes':
                self._rinsing_seen = True
                if self.nodes.get('rinse', {}).get('status') != 'running':
                    self.nodes['rinse'] = {'status': 'running', 'source_t': stamp}
            elif (self._rinsing_seen and facts.get('rinsing') == 'no') or facts.get('paper_wet') == 'yes':
                self.nodes['rinse'] = {'status': 'completed', 'source_t': stamp, 'local_complete': True}
        elif active == 'discard':
            grounds_conf = confs.get('grounds_present')
            if facts.get('grounds_present') == 'yes' and (
                grounds_conf is None or (isinstance(grounds_conf, (int, float)) and grounds_conf >= 0.80)
            ):
                self.nodes['discard'] = {'status': 'completed', 'source_t': stamp, 'grounds_catchup': True, 'local_complete': True}
            elif facts.get('rinse_discarded') == 'yes':
                self.nodes['discard'] = {'status': 'completed', 'source_t': stamp, 'local_complete': True}
            elif facts.get('vessel_open') == 'yes' or facts.get('dripper_seated') == 'no':
                self._discard_unseated_seen = True
                if self.nodes.get('discard', {}).get('status') != 'running':
                    self.nodes['discard'] = {'status': 'running', 'source_t': stamp}
            elif (self._discard_unseated_seen
                  and facts.get('dripper_seated') == 'yes'
                  and facts.get('vessel_open') != 'yes'):
                self.nodes['discard'] = {'status': 'completed', 'source_t': stamp, 'local_complete': True}
        elif active == 'finish':
            vessel_conf = confs.get('vessel_open')
            if facts.get('vessel_open') == 'yes' and (
                vessel_conf is None or (isinstance(vessel_conf, (int, float)) and vessel_conf >= 0.58)
            ):
                self._finish_yes_streak += 1
                if self._finish_yes_streak >= 2:
                    self.nodes['finish'] = {'status': 'completed', 'source_t': stamp, 'local_complete': True}
                elif self.nodes.get('finish', {}).get('status') != 'running':
                    self.nodes['finish'] = {'status': 'running', 'source_t': stamp}
            else:
                self._finish_yes_streak = 0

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
            elif name == 'paper':
                if state == 'completed' and (
                    value.get('grounds_catchup')
                    or (self.single_node and self.proof and (self.proof.get('facts') or {}).get('grounds_present') == 'yes')
                ):
                    phase = 'first_pour'
                    observed_steps['rinse'] = 'observed'
                    observed_steps['rinse_discarded'] = 'observed'
                    observed_steps['grounds'] = 'observed'
                else:
                    phase = 'rinse' if state == 'completed' else 'paper'
            elif name == 'rinse':
                if state == 'completed' and (
                    value.get('grounds_catchup')
                    or (self.single_node and self.proof and (self.proof.get('facts') or {}).get('grounds_present') == 'yes')
                ):
                    phase = 'first_pour'
                    observed_steps['rinse_discarded'] = 'observed'
                    observed_steps['grounds'] = 'observed'
                else:
                    phase = 'discard_rinse' if state == 'completed' else 'rinse'
            elif name == 'discard':
                if state == 'completed' and (
                    value.get('grounds_catchup')
                    or (self.single_node and self.proof and (self.proof.get('facts') or {}).get('grounds_present') == 'yes')
                ):
                    phase = 'first_pour'
                    observed_steps['grounds'] = 'observed'
                else:
                    phase = 'grounds' if state == 'completed' else 'discard_rinse'
            elif name == 'grounds': phase = 'first_pour' if state == 'completed' else 'grounds'
            elif name == 'bloom': phase = 'next_pour' if state == 'completed' else 'wait'; pours = 1
            elif name.startswith('low_'): phase = 'next_pour' if state == 'completed' else 'intermediate_wait'; pours = int(name.rsplit('_', 1)[1]) - 1
            elif name.startswith('start_pour_'):
                current_round = int(name.rsplit('_', 1)[1]); pours = current_round - 1
                phase = 'pouring' if state == 'completed' else ('first_pour' if current_round == 1 else 'next_pour')
            elif name.startswith('pour_'):
                current_round = int(name.rsplit('_', 1)[1]); pours = current_round if state == 'completed' else current_round - 1
                phase = 'pouring' if state == 'running' else ('wait' if current_round == 1 else 'drawdown' if current_round == rounds else 'next_pour')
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

    async def _advance_if_single_node_completed(self, projection):
        if not self.single_node or not self.run_id:
            return False
        active_node = self.definition['flow']['initial_node']
        node_state = self.nodes.get(active_node) or {}
        if node_state.get('status') != 'completed':
            return False
        local_complete = bool(node_state.get('local_complete'))
        next_phase = projection['phase']
        await self._switch(
            next_phase,
            cancel_remote=local_complete,
            keep_bloom=(next_phase == 'wait'),
            visual_advance=True,
        )
        next_node = self.definition['flow']['initial_node']
        user_busy = (self.input_speaking
                     and self.definition['flow']['nodes'].get(next_node, {}).get('respond_immediately')
                     and (time.monotonic() - self.last_voice_busy_at) < 2.0)
        if (not self.hold and not self.paused and not self.checkin_paused and self.ready
                and not user_busy
                and not self.cancel_request and not self.request_id
                and not self.live.choosing_bean and self.live.selected_bean):
            self.request_id = self._request('start')
            self.request_started_at = time.monotonic()
            await self.send({'type': 'workflow.start', 'workflow_id': self.definition['id'], 'request_id': self.request_id})
        return True

    async def _publish(self):
        override = getattr(self.live, 'omni_preparation_override', None)
        if self.live.coach is not self.cup or self._preparation_override_restarts(override):
            return
        projection = self._projection()
        if projection == self.last_projection:
            return
        self.last_projection = projection
        await self.live.apply_omni_visual_state(projection)
        await self._advance_if_single_node_completed(projection)

    async def close(self):
        self.closed = True
        if self.run_id:
            await self.send({'type': 'workflow.cancel', 'run_id': self.run_id, 'request_id': self._request('close')})
        self.run_id = None
