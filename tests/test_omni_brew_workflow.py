import asyncio
from types import SimpleNamespace

import pytest

from coffee_helper.domain import Coach, Phase, Recipe
from coffee_helper.omni_brew_workflow import (
    BrewWorkflow, WorkflowRegistryRefresh, WORKFLOW_ID, workflow_definition,
)


def setup():
    now = [10.]
    sent, updates = [], []
    live = SimpleNamespace(id='cup', epoch=1, active=True, choosing_bean=True,
                           selected_bean=None, coach=Coach(Recipe(pours=3, bloom_seconds=20)))
    async def send(message):
        sent.append(message)
    async def apply(state):
        updates.append(state)
    live.apply_omni_visual_state = apply
    return live, BrewWorkflow(live, send, clock=lambda: now[0]), sent, updates, now


async def start(live, flow, sent):
    await flow.observe({'type': 'session.ready'})
    live.choosing_bean = False
    live.selected_bean = {'id': 'ethiopia_bensa_washed_74158'}
    await flow.tick(greeting_done=True)
    request = sent[-1]['request_id']
    await flow.observe({'type': 'workflow.result', 'request_id': request,
                        'result': {'workflow_id': WORKFLOW_ID, 'run_id': 'native-run', 'state': 'running'}})


def node(name, status, seq, time_ms=1000, run_id='native-run'):
    return {'type': 'workflow.node', 'workflow_id': WORKFLOW_ID, 'run_id': run_id,
            'node': name, 'status': status, 'seq': seq, 'time_ms': time_ms}


def test_recipe_has_distinct_rounds_and_no_timer_from_setup():
    two, three = workflow_definition(2, 22), workflow_definition(3, 20)
    assert 'start_pour_3' not in two['flow']['nodes']
    assert two['bindings']['start_pour_2']['ready'] == {'done': 'bloom'}
    assert two['bindings']['start_pour_2']['enter'] == {'all': [{'done': 'bloom'}, {'seen': 'pouring'}]}
    assert three['bindings']['bloom']['complete'] == {'elapsed': {'node': 'pour_1', 'seconds': 20}}
    assert 'low_3' not in three['flow']['nodes']
    assert three['bindings']['start_pour_3']['ready'] == {'done': 'pour_2'}
    assert three['provider'] == {'kind': 'resident'}
    assert three['flow']['nodes']['setup']['respond_immediately'] is False
    for name, entry in three['flow']['nodes'].items():
        for edge in entry.get('functions', []):
            assert edge['transition_to'] in three['flow']['nodes']
    for bad in (True, 0, 4, 2.0):
        with pytest.raises(ValueError):
            workflow_definition(bad, 20)


def test_default_recipe_is_the_fixed_three_segment_240g_flow():
    flow = workflow_definition()
    nodes = flow['flow']['nodes']
    assert list(nodes) == [
        'setup', 'paper', 'rinse', 'discard', 'grounds',
        'start_pour_1', 'pour_1', 'bloom',
        'start_pour_2', 'pour_2', 'start_pour_3', 'pour_3', 'finish',
    ]
    assert 'timeout_seconds' not in flow
    assert nodes['setup']['task_messages'][0]['content'] == '放好分享壶，然后架上滤杯，我们马上开始冲煮。'
    assert '90℃' not in nodes['setup']['task_messages'][0]['content']
    assert '2分30秒' not in nodes['setup']['task_messages'][0]['content']
    assert '15克咖啡粉（细研磨）' in nodes['grounds']['task_messages'][0]['content']
    assert '大水流快速注水' in nodes['start_pour_1']['task_messages'][0]['content']
    assert '快速接触' in nodes['start_pour_1']['task_messages'][0]['content']
    assert '累计到50克' in nodes['start_pour_1']['task_messages'][0]['content']
    assert nodes['bloom']['task_messages'][0]['content'].count('20秒') == 1
    assert '大水流均匀注入120克' in nodes['start_pour_2']['task_messages'][0]['content']
    assert '累计到170克' in nodes['pour_2']['task_messages'][0]['content']
    assert '直接开始第三段' in nodes['start_pour_3']['task_messages'][0]['content']
    assert '更大、更快的水流注入70克' in nodes['start_pour_3']['task_messages'][0]['content']
    assert '减少苦涩' in nodes['start_pour_3']['task_messages'][0]['content']
    assert '累计到240克' in nodes['pour_3']['task_messages'][0]['content']
    assert all('细水流' not in nodes[name]['task_messages'][0]['content']
               for name in ('start_pour_1', 'pour_1', 'start_pour_2', 'pour_2',
                            'start_pour_3', 'pour_3'))
    assert nodes['pour_2']['functions'][0]['transition_to'] == 'start_pour_3'
    assert flow['bindings']['start_pour_3']['ready'] == {'done': 'pour_2'}


def test_authoritative_recipe_renders_measurements_and_keeps_legacy_api():
    recipe = Recipe(
        pours=3, dose_grams=18, water_temperature_c=92,
        total_water_grams=300, pour_water_grams=(60, 150, 90),
        bloom_seconds=25, total_duration_seconds=180,
        grind='中细研磨', water_flow='中大水流',
    )
    flow = workflow_definition(recipe=recipe)
    nodes = flow['flow']['nodes']
    assert 'timeout_seconds' not in flow
    assert nodes['setup']['task_messages'][0]['content'] == '放好分享壶，然后架上滤杯，我们马上开始冲煮。'
    assert '18克咖啡粉（中细研磨）' in nodes['grounds']['task_messages'][0]['content']
    assert '中大水流快速注水' in nodes['start_pour_1']['task_messages'][0]['content']
    assert '累计到60克' in nodes['pour_1']['task_messages'][0]['content']
    assert '闷蒸25秒' in nodes['bloom']['task_messages'][0]['content']
    assert '注入150克' in nodes['start_pour_2']['task_messages'][0]['content']
    assert '累计到210克' in nodes['pour_2']['task_messages'][0]['content']
    assert '注入90克' in nodes['start_pour_3']['task_messages'][0]['content']
    assert '累计到300克' in nodes['pour_3']['task_messages'][0]['content']
    assert workflow_definition(3, 25)['bindings']['bloom']['complete']['elapsed']['seconds'] == 25
    with pytest.raises(ValueError):
        workflow_definition(3, 25, recipe=recipe)


def test_first_pour_requires_visible_flow_before_stop():
    flow = workflow_definition()
    bindings = flow['bindings']
    observed = {'seen':'pouring'}
    assert bindings['start_pour_1']['enter'] == {'all': [{'done':'grounds'}, observed]}
    assert bindings['pour_1']['enter'] == {'all': [{'done':'start_pour_1'}, observed]}
    assert bindings['pour_1']['complete'] == {'not': {'seen':'pouring'}}
    assert bindings['start_pour_2']['complete'] == {'seen':'pouring'}


def test_start_requires_selected_bean_ready_and_retired_greeting():
    live, flow, sent, updates, _ = setup()
    async def run():
        await flow.tick(greeting_done=True)
        assert not sent
        await flow.observe({'type': 'session.ready'})
        await flow.tick(greeting_done=True)
        assert not sent
        live.choosing_bean, live.selected_bean = False, {
            'id': 'ethiopia_bensa_washed_74158'}
        await flow.tick(greeting_done=False)
        assert not sent
        await flow.tick(greeting_done=True)
        await flow.tick(greeting_done=True)
        assert len(sent) == 1
        assert sent[0]['type'] == 'workflow.start'
        assert not updates
    asyncio.run(run())


def test_native_nodes_advance_phase_and_ignore_foreign_or_stale_events():
    live, flow, sent, updates, _ = setup()
    async def run():
        await start(live, flow, sent)
        assert updates[-1]['phase'] == 'dripper'
        await flow.observe(node('setup', 'completed', 2))
        assert updates[-1]['phase'] == 'paper'
        count = len(updates)
        await flow.observe(node('grounds', 'completed', 3, run_id='old-run'))
        await flow.observe(node('grounds', 'completed', 1))
        await flow.observe(node('grounds', 'completed', 4, time_ms=500))
        assert len(updates) == count
        await flow.observe(node('paper', 'completed', 5, time_ms=2000))
        assert updates[-1]['phase'] == 'rinse'
    asyncio.run(run())


def test_each_pour_advances_directly_to_the_next_segment_in_projection():
    live, flow, sent, updates, now = setup()
    async def run():
        await start(live, flow, sent)
        seq = 0
        async def emit(name, status):
            nonlocal seq
            seq += 1
            await flow.observe(node(name, status, seq, seq * 1000))
        for name in ('setup', 'paper', 'rinse', 'discard', 'grounds', 'start_pour_1'):
            await emit(name, 'completed')
        await emit('pour_1', 'completed')
        assert updates[-1]['phase'] == 'wait'
        assert updates[-1]['pours'] == 1
        assert updates[-1]['remaining'] == 20
        now[0] += 6
        await flow.tick(greeting_done=True)
        assert updates[-1]['remaining'] == 14
        await emit('bloom', 'completed')
        assert updates[-1]['phase'] == 'next_pour'
        await emit('start_pour_2', 'completed')
        await emit('pour_2', 'completed')
        assert updates[-1]['phase'] == 'next_pour'
        assert updates[-1]['pours'] == 2
        await emit('start_pour_3', 'completed')
        await emit('pour_3', 'running')
        assert updates[-1]['round'] == 3 and updates[-1]['phase'] == 'pouring'
        await emit('pour_3', 'completed')
        assert updates[-1]['phase'] == 'drawdown' and updates[-1]['pours'] == 3
        await emit('finish', 'completed')
        assert updates[-1]['phase'] == 'done'
    asyncio.run(run())


def test_bounded_source_evidence_is_not_fabricated_from_speech():
    live, flow, sent, updates, _ = setup()
    async def run():
        await start(live, flow, sent)
        await flow.observe({'type': 'response.utterance', 'text': '滤杯已经放好了'})
        assert 'proof' not in updates[-1]
        await flow.observe({'type': 'workflow.observation', 'seq': 1, 'workflow_id': WORKFLOW_ID,
                            'run_id': 'native-run', 'source': {'frame_capture_us': [500000, 1000000]},
                            'facts': {'dripper_seated': 'yes'}, 'confidence': {'dripper_seated': .93},
                            'evidence': 'Native visual criteria'})
        await flow.observe(node('setup', 'completed', 2, 1000))
        assert updates[-1]['proof']['facts']['dripper_seated'] == 'yes'
        await flow.observe(node('paper', 'completed', 3, 8000))
        assert 'proof' not in updates[-1]
    asyncio.run(run())


def test_cup_restart_waits_for_cancel_receipt_and_ignores_old_nodes():
    live, flow, sent, updates, _ = setup()
    async def run():
        await start(live, flow, sent)
        live.coach = Coach(Recipe(pours=3))
        await flow.observe(node('finish', 'completed', 10))
        assert updates[-1]['phase'] != 'done'
        await flow.tick(greeting_done=True)
        cancel = sent[-1]
        assert cancel['type'] == 'workflow.cancel'
        await flow.tick(greeting_done=True)
        assert sent[-1] == cancel
        await flow.observe({'type': 'workflow.result', 'request_id': cancel['request_id'],
                            'result': {'status': 'cancelled'}})
        await flow.tick(greeting_done=True)
        assert sent[-1]['type'] == 'workflow.start'
    asyncio.run(run())


def test_snapshot_resync_preserves_completed_preparation_and_ignores_old_events():
    live, flow, sent, updates, _ = setup()
    async def run():
        await start(live, flow, sent)
        await flow.observe({'type': 'workflow.snapshot', 'seq': 3, 'runs': [
            {'run_id': 'native-run', 'workflow_id': WORKFLOW_ID, 'nodes': {
                'setup': {'status': 'completed'}, 'paper': {'status': 'completed'},
                'rinse': {'status': 'completed'}, 'discard': {'status': 'not_observed'},
                'grounds': {'status': 'completed'}}}]})
        assert updates[-1]['phase'] == 'discard_rinse'
        assert updates[-1]['observed_steps'] == {
            'dripper': 'observed', 'paper': 'observed', 'rinse': 'observed',
        }
        await flow.observe(node('paper', 'running', 2))
        assert updates[-1]['phase'] == 'discard_rinse'
        await flow.close()
        await flow.observe(node('finish', 'completed', 4))
        assert updates[-1]['phase'] == 'discard_rinse'
        assert sent[-1]['type'] == 'workflow.cancel'
    asyncio.run(run())


def guidance(name, status, seq):
    return {'type': 'workflow.guidance', 'workflow_id': WORKFLOW_ID,
            'run_id': 'native-run', 'node': name, 'status': status, 'seq': seq}


def waiting(seq, wait_for='Pending required input; review on new conversation or task evidence.', **extra):
    return {'type': 'workflow.updated', 'seq': seq, 'run': {
        'run_id': 'native-run', 'workflow_id': WORKFLOW_ID,
        'status': 'running', 'wait_for': wait_for, 'nodes': {}, **extra}}


def test_ready_step_recovers_default_unprompted_wait_only_once():
    live, flow, sent, updates, _ = setup()
    async def run():
        await start(live, flow, sent)
        await flow.observe(node('setup', 'completed', 1))
        await flow.observe(guidance('paper', 'ready', 2))
        await flow.observe(waiting(3))
        assert sent[-1]['type'] == 'workflow.resume'
        assert sent[-1]['run_id'] == 'native-run'
        count = len(sent)
        await flow.observe(waiting(4))
        await flow.observe(guidance('paper', 'ready', 5))
        await flow.observe(waiting(6))
        assert len(sent) == count
        assert updates[-1]['phase'] == 'paper'
    asyncio.run(run())


def test_empty_resumed_guidance_retries_then_falls_back_once():
    live, flow, sent, updates, _ = setup()
    notices, logs = [], []

    async def notify(message):
        notices.append(message)

    live.send = notify
    live.log = lambda _file, event: logs.append(event)

    async def run():
        await start(live, flow, sent)
        await flow.observe(node('setup', 'completed', 1))
        live.coach.phase = Phase.PAPER
        await flow.observe(guidance('paper', 'ready', 2))
        await flow.observe(waiting(3))
        assert sent[-1]['type'] == 'workflow.resume'

        await flow.observe({'type': 'response.done', 'response_id': 'workflow-empty-first'})
        assert sent[-1]['type'] == 'workflow.resume'
        assert 'retry-paper' in sent[-1]['request_id']
        assert notices == []

        await flow.observe({'type': 'response.done', 'response_id': 'workflow-empty-second'})
        assert notices == [{
            'type': 'workflow_voice_fallback',
            'id': 'native-run:paper', 'session':'cup', 'epoch':1, 'phase':'paper',
            'text': '把滤纸撑开，放进滤杯并贴住杯壁。',
        }]
        await flow.observe({'type': 'response.done', 'response_id': 'workflow-empty-third'})
        assert len(notices) == 1
        assert [entry['type'] for entry in logs] == [
            'coffee.workflow.guidance.retry', 'coffee.workflow.guidance.fallback']

    asyncio.run(run())


def test_published_guidance_never_uses_local_fallback():
    live, flow, sent, _, _ = setup()
    notices = []

    async def notify(message):
        notices.append(message)

    live.send = notify

    async def run():
        await start(live, flow, sent)
        await flow.observe(node('setup', 'completed', 1))
        await flow.observe(guidance('paper', 'ready', 2))
        await flow.observe(waiting(3))
        count = len(sent)
        await flow.observe(guidance('paper', 'published', 4))
        await flow.observe({'type': 'response.done', 'response_id': 'workflow-spoken'})
        assert len(sent) == count and notices == []

    asyncio.run(run())


@pytest.mark.parametrize('reason', ['explicit', 'published', 'delivered', 'completed', 'new_user', 'foreign', 'initial'])
def test_generic_wait_recovery_preserves_real_questions_and_scopes(reason):
    live, flow, sent, _, _ = setup()
    async def run():
        await start(live, flow, sent)
        name = 'setup' if reason == 'initial' else 'paper'
        if name == 'paper':
            await flow.observe(node('setup', 'completed', 0))
        await flow.observe(guidance(name, 'ready', 1))
        event = waiting(4)
        if reason == 'explicit':
            event['run']['wait_for'] = '请用户确认是否放弃这一杯'
        if reason in ('published', 'delivered'):
            await flow.observe(guidance(name, reason, 2))
        if reason == 'completed':
            await flow.observe(node(name, 'completed', 2))
        if reason == 'new_user':
            live._omni_user_sequence = 1
        if reason == 'foreign':
            event['run']['run_id'] = 'old-run'
        count = len(sent)
        await flow.observe(event)
        assert len(sent) == count
    asyncio.run(run())


def test_preparation_definitions_remove_satisfied_history_without_facts():
    from coffee_helper.omni_brew_workflow import workflow_definitions
    definitions = workflow_definitions(3, 20)
    assert len(definitions) == 12
    for definition in definitions:
        names = set(definition['flow']['nodes'])
        initial = definition['flow']['initial_node']
        used_observations = set()
        assert initial in names
        assert definition['flow']['nodes'][initial]['respond_immediately'] == initial.startswith('start_pour_')
        assert 'ready' not in definition['bindings'][initial]
        def check(expression):
            if isinstance(expression, dict):
                for key, value in expression.items():
                    if key == 'done':
                        assert value in names
                    elif key == 'seen':
                        used_observations.add(value)
                    elif key == 'elapsed':
                        assert value['node'] in names
                    else:
                        check(value)
            elif isinstance(expression, list):
                for child in expression:
                    check(child)
        check(definition['bindings'])
        assert 'facts' not in definition
        check(definition['finish_when'])
        assert set(definition['observations']) == used_observations
        if 'bloom' in names:
            assert definition['bindings']['bloom']['complete'] == {'elapsed': {'node': 'pour_1', 'seconds': 20}}


def test_preparation_override_cancels_old_run_then_starts_continuation():
    live, flow, sent, updates, _ = setup()
    async def run():
        await start(live, flow, sent)
        live.omni_preparation_override = 'rinse'
        await flow.tick(greeting_done=True)
        cancel = sent[-1]
        assert cancel['type'] == 'workflow.cancel'
        assert cancel['run_id'] == 'native-run'
        assert flow.definition['id'] == WORKFLOW_ID + '-rinse'
        assert live.omni_preparation_override is None
        await flow.observe(node('finish', 'completed', 99))
        await flow.tick(greeting_done=True)
        assert sent[-1] == cancel
        await flow.observe({'type': 'workflow.result', 'request_id': cancel['request_id'],
                            'result': {'status': 'cancelled'}})
        await flow.tick(greeting_done=True)
        request = sent[-1]
        assert request['type'] == 'workflow.start'
        assert request['workflow_id'] == WORKFLOW_ID + '-rinse'
        await flow.observe({'type': 'workflow.result', 'request_id': request['request_id'],
                            'result': {'run_id': 'continued', 'workflow_id': request['workflow_id'], 'state': 'running'}})
        assert updates[-1]['phase'] == 'rinse'
        assert 'proof' not in updates[-1]
        assert not flow.nodes
    asyncio.run(run())


def test_two_workflow_registry_reconnects_before_starting_unregistered_continuation():
    live, _, sent, _, now = setup()

    async def send(message):
        sent.append(message)

    flow = BrewWorkflow(
        live, send, clock=lambda: now[0], strict_registry=True)

    async def run():
        await start(live, flow, sent)
        live.omni_preparation_override = 'rinse'
        with pytest.raises(WorkflowRegistryRefresh) as raised:
            await flow.tick(greeting_done=True)
        assert raised.value.workflow_id == WORKFLOW_ID + '-rinse'
        assert not any(event['type'] == 'workflow.start'
                       and event.get('workflow_id') == WORKFLOW_ID + '-rinse'
                       for event in sent)

    asyncio.run(run())


def test_reconnect_in_preparation_selects_saved_phase_without_rewind():
    live, _, sent, updates, _ = setup()
    live.coach.phase = type(live.coach.phase).GROUNDS
    async def send(message):
        sent.append(message)
    flow = BrewWorkflow(live, send)
    async def run():
        await flow.observe({'type': 'session.ready'})
        live.choosing_bean = False
        live.selected_bean = {'id': 'ethiopia_bensa_washed_74158'}
        await flow.tick(greeting_done=True)
        assert sent[-1]['workflow_id'] == WORKFLOW_ID + '-grounds'
    asyncio.run(run())


def test_reconnect_after_pouring_keeps_voice_but_pauses_visual_until_new_cup():
    from coffee_helper.domain import Phase
    live, _, sent, updates, _ = setup()
    live.coach.phase = Phase.POURING
    notices = []
    async def notice(event):
        notices.append(event)
    async def send(event):
        sent.append(event)
    live.send = notice
    flow = BrewWorkflow(live, send)
    async def run():
        await flow.observe({'type': 'session.ready'})
        live.choosing_bean = False
        live.selected_bean = {'id': 'ethiopia_bensa_washed_74158'}
        await flow.tick(greeting_done=True)
        await flow.tick(greeting_done=True)
        assert not sent and len(notices) == 1
        assert live.omni_workflow_paused is True
        assert notices[0]['code'] == 'stage_workflow_paused'
        live.coach = Coach(Recipe(pours=3))
        await flow.tick(greeting_done=True)
        assert sent[-1]['workflow_id'] == WORKFLOW_ID
        assert live.omni_workflow_paused is False
    asyncio.run(run())


def test_pending_preparation_report_blocks_old_run_phase_publication():
    live, flow, sent, updates, _ = setup()
    async def run():
        await start(live, flow, sent)
        previous = list(updates)
        live.omni_preparation_override = 'first_pour'
        await flow.observe(node('paper', 'running', 8))
        assert updates == previous
        assert 'paper' not in flow.nodes
        await flow.tick(greeting_done=True)
        cancel = sent[-1]
        await flow.observe({'type': 'workflow.result', 'request_id': cancel['request_id'],
                            'result': {'status': 'cancelled'}})
        await flow.tick(greeting_done=True)
        assert sent[-1]['workflow_id'] == WORKFLOW_ID + '-start_pour_1'
    asyncio.run(run())


def test_visual_contrast_debounce_and_sequential_discard_before_grounds():
    definition = workflow_definition(3, 20)
    assert definition['confirm_ms'] == 1000
    dripper = definition['observations']['dripper_seated']
    assert dripper['min_confidence'] == .80
    assert 'wood collar can hide the jug rim' in dripper['yes']
    assert 'separate cup' in dripper['no']
    observation = definition['observations']['rinse_discarded']
    assert set(observation) == {'question', 'yes', 'no', 'unknown', 'min_confidence'}
    assert observation['min_confidence'] > .554
    assert 'poured OUT' in observation['yes'] and 'tilted' in observation['yes']
    assert 'Standing rinse water is still visible' in observation['no']
    assert 'kettle INTO the dripper' in observation['no']
    assert 'paper is visibly dry' in observation['no']
    assert 'An empty jug alone' in observation['unknown']
    grounds = definition['observations']['grounds_present']
    assert grounds['min_confidence'] == .80
    assert grounds['question'] == 'At the end of the clip, is a distinct bed of dark-brown granular coffee grounds visibly sitting inside the paper filter?'
    assert grounds['yes'] == 'Clearly visible dark-brown granular coffee grounds or a wet coffee bed filling the bottom of the paper filter.'
    assert 'empty cone without coffee grounds' in grounds['no']
    assert grounds['unknown'] == 'The inside of the paper filter is obscured by a hand or kettle, too dark, or out of frame.'
    paper = definition['observations']['paper_seated']
    assert paper['min_confidence'] > .757
    assert 'paper edge' in paper['yes']
    assert 'exposed glossy walls or ribs' in paper['no']
    assert 'wooden collar outside' in paper['no']
    assert 'outside the dripper' in paper['no']
    rinsing = definition['observations']['rinsing']
    assert rinsing['min_confidence'] == .52
    assert rinsing['yes'] == 'A water stream or kettle spout is actively pouring onto the EMPTY paper filter with no grounds.'
    assert rinsing['no'] == 'Kettle is away/resting, or pouring onto coffee grounds.'
    wet = definition['observations']['paper_wet']
    assert wet['min_confidence'] == .58
    assert 'NO coffee grounds' in wet['yes']
    assert wet['no'] == 'Dry stiff paper or coffee grounds inside.'
    bindings = definition['bindings']
    assert bindings['paper']['enter'] == {'all': [{'done': 'setup'}, {'seen': 'paper_seated'}]}
    assert bindings['rinse']['enter'] == {'all': [
        {'done': 'paper'},
        {'any': [{'seen': 'rinsing'}, {'seen': 'paper_wet'}]},
        {'not': {'done': 'grounds'}}]}
    assert bindings['rinse']['complete'] == {'all': [{'seen': 'paper_wet'}, {'not': {'seen': 'rinsing'}}]}
    assert bindings['discard']['complete'] == {'seen': 'rinse_discarded'}
    assert {'seen': 'grounds_present'} not in bindings['discard']['complete'].get('any', [])
    assert bindings['grounds']['complete'] == {'seen': 'grounds_present'}
    assert bindings['grounds']['ready'] == {'done': 'discard'}
    assert bindings['grounds']['enter'] == {'all': [{'done': 'discard'}, {'seen': 'grounds_present'}]}


def test_progressed_run_restarts_on_grounds_or_same_dripper_rollback():
    from coffee_helper.domain import Phase
    from coffee_helper.omni_brew_workflow import PREPARATION_NODES, workflow_definitions
    assert PREPARATION_NODES['dripper'] == 'setup'
    identifiers = [item['id'] for item in workflow_definitions(3, 20)]
    assert identifiers.count(WORKFLOW_ID) == 1
    assert WORKFLOW_ID + '-setup' not in identifiers
    live, flow, sent, updates, _ = setup()

    async def run():
        await start(live, flow, sent)
        for seq, name in enumerate(('setup', 'paper', 'rinse', 'discard', 'grounds'), 1):
            await flow.observe(node(name, 'completed', seq))
        assert updates[-1]['phase'] == 'first_pour'
        assert flow.nodes
        live.omni_preparation_override = 'grounds'
        await flow.tick(greeting_done=True)
        assert sent[-1]['type'] == 'workflow.cancel'
        assert sent[-1]['run_id'] == 'native-run'
        assert flow.definition['id'] == WORKFLOW_ID + '-grounds'
        assert flow.initial_phase == 'grounds'
        assert live.omni_preparation_override is None
        assert not flow.nodes
    asyncio.run(run())

    live, flow, sent, updates, _ = setup()

    async def same_entry():
        await start(live, flow, sent)
        count = len(sent)
        live.omni_preparation_override = 'dripper'
        await flow.tick(greeting_done=True)
        assert len(sent) == count
        assert live.omni_preparation_override is None
        assert flow.definition['id'] == WORKFLOW_ID
        await flow.observe(node('setup', 'completed', 2))
        assert flow.nodes
        live.coach.phase = Phase.FIRST
        live.omni_preparation_override = 'dripper'
        await flow.tick(greeting_done=True)
        assert sent[-1]['type'] == 'workflow.cancel'
        assert flow.definition['id'] == WORKFLOW_ID
        assert flow.definition['flow']['initial_node'] == 'setup'
        assert flow.initial_phase == 'dripper'
        assert not flow.nodes
    asyncio.run(same_entry())


def test_fresh_camera_without_observations_recovers_at_same_preparation_step():
    live, flow, sent, updates, _ = setup()
    logs = []
    live.log = lambda _, entry: logs.append(entry)

    async def run():
        from coffee_helper.domain import Phase
        await start(live, flow, sent)
        live.coach.phase = Phase.GROUNDS
        await flow.tick(camera_t=43)
        await flow.observe({'type': 'workflow.observation', 'seq': 1, 'workflow_id': WORKFLOW_ID,
                            'run_id': 'native-run', 'source': {'frame_capture_us': [43000000]},
                            'facts': {'grounds_present': 'unknown'}})
        assert updates[-1]['observation']['source_t'] == 43
        await flow.tick(camera_t=43)
        assert not logs
        await flow.tick(camera_t=60)
        assert logs[-1]['phase'] == 'grounds'
        assert sent[-1]['type'] == 'workflow.cancel'
        await flow.observe(node('grounds', 'completed', 20))
        assert not flow.nodes
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'status': 'cancelled'}})
        await flow.tick(greeting_done=True, camera_t=61)
        assert sent[-1]['workflow_id'] == WORKFLOW_ID + '-grounds'
    asyncio.run(run())


def test_single_node_workflow_definitions_isolate_each_step_observations():
    from coffee_helper.omni_brew_workflow import single_node_workflow_definitions
    defs = {item['id']: item for item in single_node_workflow_definitions(rounds=2)}
    assert WORKFLOW_ID in defs
    assert WORKFLOW_ID + '-bloom' not in defs
    assert set(defs[WORKFLOW_ID]['flow']['nodes']) == {'setup'}
    assert set(defs[WORKFLOW_ID]['observations']) == {'dripper_seated'}
    assert defs[WORKFLOW_ID]['observations']['dripper_seated']['min_confidence'] == 0.72
    assert defs[WORKFLOW_ID]['confirm_ms'] == 1500
    assert 'overhead' in defs[WORKFLOW_ID]['observations']['dripper_seated']['yes']
    assert set(defs[WORKFLOW_ID + '-paper']['observations']) == {'paper_seated'}
    assert set(defs[WORKFLOW_ID + '-rinse']['observations']) == {'rinsing', 'paper_wet', 'grounds_present'}
    assert set(defs[WORKFLOW_ID + '-discard']['observations']) == {
        'rinse_discarded', 'vessel_open', 'dripper_seated', 'grounds_present',
    }
    assert defs[WORKFLOW_ID + '-rinse']['bindings']['rinse']['complete'] == {
        'any': [{'seen': 'paper_wet'}, {'not': {'seen': 'rinsing'}}, {'seen': 'grounds_present'}],
    }
    assert defs[WORKFLOW_ID + '-paper']['observations']['paper_seated']['min_confidence'] == 0.90
    assert defs[WORKFLOW_ID + '-paper']['confirm_ms'] == 2000
    assert 'bare spiral ribs' in defs[WORKFLOW_ID + '-paper']['observations']['paper_seated']['no']
    assert defs[WORKFLOW_ID + '-discard']['observations']['rinse_discarded']['min_confidence'] == 0.56
    assert 'An empty jug alone' not in defs[WORKFLOW_ID + '-discard']['observations']['rinse_discarded']['unknown']
    assert defs[WORKFLOW_ID + '-pour_1']['confirm_ms'] == 2000
    assert defs[WORKFLOW_ID + '-pour_2']['confirm_ms'] == 2000
    assert defs[WORKFLOW_ID + '-pour_1']['flow']['nodes']['pour_1']['respond_immediately'] is False
    assert defs[WORKFLOW_ID + '-pour_2']['flow']['nodes']['pour_2']['respond_immediately'] is False
    assert defs[WORKFLOW_ID + '-start_pour_1']['flow']['nodes']['start_pour_1']['respond_immediately'] is True
    assert defs[WORKFLOW_ID + '-start_pour_2']['flow']['nodes']['start_pour_2']['respond_immediately'] is True
    defs3 = {item['id']: item for item in single_node_workflow_definitions(rounds=3)}
    assert defs3[WORKFLOW_ID + '-pour_3']['flow']['nodes']['pour_3']['respond_immediately'] is False
    assert defs3[WORKFLOW_ID + '-start_pour_3']['flow']['nodes']['start_pour_3']['respond_immediately'] is True
    assert defs[WORKFLOW_ID + '-finish']['confirm_ms'] == 2000
    assert defs[WORKFLOW_ID + '-finish']['observations']['vessel_open']['min_confidence'] == 0.58
    assert defs[WORKFLOW_ID + '-finish']['bindings']['finish']['complete'] == {
        'seen': 'vessel_open',
    }
    assert set(defs[WORKFLOW_ID + '-grounds']['observations']) == {'grounds_present'}
    assert set(defs[WORKFLOW_ID + '-start_pour_1']['observations']) == {'pouring'}
    assert set(defs[WORKFLOW_ID + '-finish']['observations']) == {'vessel_open'}
    for item in defs.values():
        sole = item['flow']['initial_node']
        assert set(item['bindings']) == {sole}
        assert set(item['flow']['nodes']) == {sole}
        assert 'functions' not in item['flow']['nodes'][sole]
        assert item['finish_when'] == {'done': sole}


def test_single_node_visual_completion_and_voice_override_switch_without_reconnect():
    live, _, sent, updates, now = setup()

    async def send(message):
        sent.append(message)

    flow = BrewWorkflow(live, send, clock=lambda: now[0], strict_registry=True, single_node=True)

    async def run():
        await flow.observe({'type': 'session.ready'})
        live.choosing_bean = False
        live.selected_bean = {'id': 'ethiopia_bensa_washed_74158'}
        await flow.tick(greeting_done=True)
        assert sent[-1]['type'] == 'workflow.start'
        assert sent[-1]['workflow_id'] == WORKFLOW_ID
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'workflow_id': WORKFLOW_ID, 'run_id': 'run-setup'}})
        # Visual completion of setup auto-switches to paper single-node workflow without reconnect
        await flow.observe({'type': 'workflow.node', 'seq': 1, 'workflow_id': WORKFLOW_ID,
                            'run_id': 'run-setup', 'node': 'setup', 'status': 'completed', 'time_ms': 2000})
        assert updates[-1]['phase'] == 'paper'
        assert sent[-1]['type'] == 'workflow.start'
        assert sent[-1]['workflow_id'] == WORKFLOW_ID + '-paper'
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'workflow_id': WORKFLOW_ID + '-paper', 'run_id': 'run-paper'}})
        # Spoken confirmation jumps straight to grounds without raising WorkflowRegistryRefresh
        live.omni_preparation_override = 'grounds'
        await flow.tick(greeting_done=True)
        assert sent[-1]['type'] == 'workflow.cancel'
        assert sent[-1]['run_id'] == 'run-paper'
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'status': 'cancelled'}})
        await flow.tick(greeting_done=True)
        assert sent[-1]['type'] == 'workflow.start'
        assert sent[-1]['workflow_id'] == WORKFLOW_ID + '-grounds'

    asyncio.run(run())


def test_single_node_rinse_stop_and_discard_grounds_catchup_advance_locally():
    live, _, sent, updates, now = setup()

    async def send(message):
        sent.append(message)

    flow = BrewWorkflow(live, send, clock=lambda: now[0], strict_registry=True, single_node=True)

    async def run():
        from coffee_helper.domain import Phase
        live.choosing_bean = False
        live.selected_bean = {'id': 'ethiopia_bensa_washed_74158'}
        live.coach.phase = Phase.RINSE
        flow._choose_definition('rinse')
        await flow.observe({'type': 'session.ready'})
        await flow.tick(greeting_done=True)
        assert sent[-1]['workflow_id'] == WORKFLOW_ID + '-rinse'
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'workflow_id': WORKFLOW_ID + '-rinse', 'run_id': 'run-rinse'}})
        # Seeing rinsing=yes then rinsing=no completes rinse even when paper_wet stays unknown
        await flow.observe({'type': 'workflow.observation', 'seq': 1, 'workflow_id': WORKFLOW_ID + '-rinse',
                            'run_id': 'run-rinse', 'source': {'frame_capture_us': [10_000_000]},
                            'facts': {'rinsing': 'yes', 'paper_wet': 'unknown'},
                            'confidence': {'rinsing': 0.72, 'paper_wet': 0.45}})
        assert updates[-1]['phase'] == 'rinse'
        await flow.observe({'type': 'workflow.observation', 'seq': 2, 'workflow_id': WORKFLOW_ID + '-rinse',
                            'run_id': 'run-rinse', 'source': {'frame_capture_us': [12_000_000]},
                            'facts': {'rinsing': 'no', 'paper_wet': 'unknown'},
                            'confidence': {'rinsing': 0.75, 'paper_wet': 0.46}})
        assert updates[-1]['phase'] == 'discard_rinse'
        assert sent[-1]['type'] == 'workflow.cancel'
        assert sent[-1]['run_id'] == 'run-rinse'
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'status': 'cancelled'}})
        await flow.tick(greeting_done=True)
        assert sent[-1]['type'] == 'workflow.start'
        assert sent[-1]['workflow_id'] == WORKFLOW_ID + '-discard'
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'workflow_id': WORKFLOW_ID + '-discard', 'run_id': 'run-discard'}})
        # Off-camera discard followed by visible grounds catches up straight to first_pour
        await flow.observe({'type': 'workflow.observation', 'seq': 3, 'workflow_id': WORKFLOW_ID + '-discard',
                            'run_id': 'run-discard', 'source': {'frame_capture_us': [20_000_000]},
                            'facts': {'rinse_discarded': 'unknown', 'grounds_present': 'yes'},
                            'confidence': {'rinse_discarded': 0.50, 'grounds_present': 0.91}})
        assert updates[-1]['phase'] == 'first_pour'
        assert updates[-1]['observed_steps'] == {'rinse_discarded': 'observed', 'grounds': 'observed'}
        assert sent[-1]['type'] == 'workflow.cancel'
        assert sent[-1]['run_id'] == 'run-discard'
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'status': 'cancelled'}})
        await flow.tick(greeting_done=True)
        assert sent[-1]['type'] == 'workflow.start'
        assert sent[-1]['workflow_id'] == WORKFLOW_ID + '-start_pour_1'

    asyncio.run(run())


def test_single_node_rinse_grounds_catchup_jumps_straight_to_first_pour():
    live, _, sent, updates, now = setup()

    async def send(message):
        sent.append(message)

    flow = BrewWorkflow(live, send, clock=lambda: now[0], strict_registry=True, single_node=True)

    async def run():
        from coffee_helper.domain import Phase
        live.choosing_bean = False
        live.selected_bean = {'id': 'ethiopia_bensa_washed_74158'}
        live.coach.phase = Phase.RINSE
        flow._choose_definition('rinse')
        await flow.observe({'type': 'session.ready'})
        await flow.tick(greeting_done=True)
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'workflow_id': WORKFLOW_ID + '-rinse', 'run_id': 'run-rinse'}})
        await flow.observe({'type': 'workflow.observation', 'seq': 1, 'workflow_id': WORKFLOW_ID + '-rinse',
                            'run_id': 'run-rinse', 'source': {'frame_capture_us': [30_000_000]},
                            'facts': {'rinsing': 'no', 'paper_wet': 'unknown', 'grounds_present': 'yes'},
                            'confidence': {'rinsing': 0.60, 'paper_wet': 0.45, 'grounds_present': 0.92}})
        assert updates[-1]['phase'] == 'first_pour'
        assert updates[-1]['observed_steps'] == {
            'rinse': 'observed', 'rinse_discarded': 'observed', 'grounds': 'observed',
        }
        assert sent[-1]['type'] == 'workflow.cancel'
        assert sent[-1]['run_id'] == 'run-rinse'
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'status': 'cancelled'}})
        await flow.tick(greeting_done=True)
        assert sent[-1]['type'] == 'workflow.start'
        assert sent[-1]['workflow_id'] == WORKFLOW_ID + '-start_pour_1'

    asyncio.run(run())


def test_single_node_drops_stale_observations_after_switch_and_debounces_finish():
    live, _, sent, updates, now = setup()

    async def send(message):
        sent.append(message)

    flow = BrewWorkflow(live, send, clock=lambda: now[0], strict_registry=True, single_node=True)

    async def run():
        from coffee_helper.domain import Phase
        live.choosing_bean = False
        live.selected_bean = {'id': 'ethiopia_bensa_washed_74158'}
        live.coach.phase = Phase('drawdown')
        live.coach.pour_count = live.coach.recipe.pours
        await flow.observe({'type': 'session.ready'})
        await flow.tick(greeting_done=True, camera_t=100.0)
        await flow._switch('drawdown', cancel_remote=False)
        await flow.tick(greeting_done=True, camera_t=100.0)
        assert sent[-1]['workflow_id'] == WORKFLOW_ID + '-finish'
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'workflow_id': WORKFLOW_ID + '-finish', 'run_id': 'run-finish'}})
        # Stale frame captured before switch (99.0 < 100.0) is ignored
        await flow.observe({'type': 'workflow.observation', 'seq': 1, 'workflow_id': WORKFLOW_ID + '-finish',
                            'run_id': 'run-finish', 'source': {'frame_capture_us': [99_000_000]},
                            'facts': {'vessel_open': 'yes'}, 'confidence': {'vessel_open': 0.90}})
        assert flow.proof is None
        # First fresh frame enters running, second consecutive frame completes finish -> done
        await flow.observe({'type': 'workflow.observation', 'seq': 2, 'workflow_id': WORKFLOW_ID + '-finish',
                            'run_id': 'run-finish', 'source': {'frame_capture_us': [101_000_000]},
                            'facts': {'vessel_open': 'yes'}, 'confidence': {'vessel_open': 0.64}})
        assert updates[-1]['phase'] == 'drawdown'
        await flow.observe({'type': 'workflow.observation', 'seq': 3, 'workflow_id': WORKFLOW_ID + '-finish',
                            'run_id': 'run-finish', 'source': {'frame_capture_us': [102_000_000]},
                            'facts': {'vessel_open': 'yes'}, 'confidence': {'vessel_open': 0.66}})
        assert updates[-1]['phase'] == 'done'

    asyncio.run(run())


def test_single_node_discard_completes_on_unseat_then_reseat_without_false_positive():
    live, _, sent, updates, now = setup()

    async def send(message):
        sent.append(message)

    flow = BrewWorkflow(live, send, clock=lambda: now[0], strict_registry=True, single_node=True)

    async def run():
        from coffee_helper.domain import Phase
        live.choosing_bean = False
        live.selected_bean = {'id': 'ethiopia_bensa_washed_74158'}
        live.coach.phase = Phase.DISCARD
        flow._choose_definition('discard_rinse')
        await flow.observe({'type': 'session.ready'})
        await flow.tick(greeting_done=True)
        assert sent[-1]['workflow_id'] == WORKFLOW_ID + '-discard'
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'workflow_id': WORKFLOW_ID + '-discard', 'run_id': 'run-discard'}})
        # Stationary untouched dripper + brief unknown frame must NOT falsely complete discard
        await flow.observe({'type': 'workflow.observation', 'seq': 1, 'workflow_id': WORKFLOW_ID + '-discard',
                            'run_id': 'run-discard', 'source': {'frame_capture_us': [105_000_000]},
                            'facts': {'rinse_discarded': 'unknown', 'vessel_open': 'no', 'dripper_seated': 'yes'},
                            'confidence': {'rinse_discarded': 0.50, 'vessel_open': 0.80, 'dripper_seated': 0.85}})
        await flow.observe({'type': 'workflow.observation', 'seq': 2, 'workflow_id': WORKFLOW_ID + '-discard',
                            'run_id': 'run-discard', 'source': {'frame_capture_us': [106_000_000]},
                            'facts': {'rinse_discarded': 'unknown', 'vessel_open': 'unknown', 'dripper_seated': 'unknown'},
                            'confidence': {'rinse_discarded': 0.45, 'vessel_open': 0.40, 'dripper_seated': 0.45}})
        await flow.observe({'type': 'workflow.observation', 'seq': 3, 'workflow_id': WORKFLOW_ID + '-discard',
                            'run_id': 'run-discard', 'source': {'frame_capture_us': [107_000_000]},
                            'facts': {'rinse_discarded': 'unknown', 'vessel_open': 'no', 'dripper_seated': 'yes'},
                            'confidence': {'rinse_discarded': 0.50, 'vessel_open': 0.82, 'dripper_seated': 0.86}})
        assert updates[-1]['phase'] == 'discard_rinse'
        # User lifts dripper off server (and/or removes server to dump off-camera) -> running
        await flow.observe({'type': 'workflow.observation', 'seq': 4, 'workflow_id': WORKFLOW_ID + '-discard',
                            'run_id': 'run-discard', 'source': {'frame_capture_us': [112_000_000]},
                            'facts': {'rinse_discarded': 'unknown', 'vessel_open': 'yes', 'dripper_seated': 'no'},
                            'confidence': {'rinse_discarded': 0.50, 'vessel_open': 0.78, 'dripper_seated': 0.81}})
        assert updates[-1]['phase'] == 'discard_rinse'
        assert updates[-1]['status'] == 'running'
        # User places empty server back and reseats dripper -> completes discard and starts grounds
        await flow.observe({'type': 'workflow.observation', 'seq': 5, 'workflow_id': WORKFLOW_ID + '-discard',
                            'run_id': 'run-discard', 'source': {'frame_capture_us': [117_000_000]},
                            'facts': {'rinse_discarded': 'unknown', 'vessel_open': 'no', 'dripper_seated': 'yes'},
                            'confidence': {'rinse_discarded': 0.52, 'vessel_open': 0.80, 'dripper_seated': 0.84}})
        assert updates[-1]['phase'] == 'grounds'
        assert updates[-1]['observed_steps'] == {'rinse_discarded': 'observed'}
        assert sent[-1]['type'] == 'workflow.cancel'
        assert sent[-1]['run_id'] == 'run-discard'
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'status': 'cancelled'}})
        await flow.tick(greeting_done=True)
        assert sent[-1]['type'] == 'workflow.start'
        assert sent[-1]['workflow_id'] == WORKFLOW_ID + '-grounds'

    asyncio.run(run())


def test_deferred_quiet_resume_respeaks_after_ambient_silence_fallback():
    live, _, sent, _, now = setup()
    notices = []

    async def notify(msg):
        notices.append(msg)

    live.send = notify

    async def send(message):
        sent.append(message)

    flow = BrewWorkflow(live, send, clock=lambda: now[0], strict_registry=True, single_node=True)

    async def run():
        from coffee_helper.domain import Phase
        live.choosing_bean = False
        live.selected_bean = {'id': 'ethiopia_bensa_washed_74158'}
        live.coach.phase = Phase.NEXT
        live.coach.pour_count = 1
        flow._choose_definition('next_pour')
        await flow.observe({'type': 'session.ready'})
        await flow.tick(greeting_done=True)
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'workflow_id': WORKFLOW_ID + '-start_pour_2', 'run_id': 'run-p2'}})
        await flow.observe({'type': 'workflow.guidance', 'seq': 1, 'workflow_id': WORKFLOW_ID + '-start_pour_2',
                            'run_id': 'run-p2', 'node': 'start_pour_2', 'status': 'ready'})
        await flow.observe({'type': 'workflow.updated', 'seq': 2,
                            'run': {'run_id': 'run-p2', 'workflow_id': WORKFLOW_ID + '-start_pour_2',
                                    'status': 'running', 'wait_for': 'Pending required input; review on new conversation or task evidence.',
                                    'nodes': {'start_pour_2': {'status': 'pending'}}}})
        await flow.observe({'type': 'chat.state', 'input': 'speaking'})
        await flow.observe({'type': 'response.done', 'response_id': 'workflow-s1'})
        await flow.observe({'type': 'response.done', 'response_id': 'workflow-s2'})
        assert 'start_pour_2' in flow.deferred_quiet_nodes
        assert any(m.get('type') == 'workflow_voice_fallback' for m in notices)
        count_before = len(sent)
        # While still speaking, tick does not resume yet.
        await flow.tick(greeting_done=True)
        assert len(sent) == count_before
        # Once input goes idle and >=1.3s elapses, tick sends one quiet-resume.
        await flow.observe({'type': 'chat.state', 'input': 'idle'})
        flow.last_voice_busy_at -= 2.0
        await flow.tick(greeting_done=True)
        assert len(sent) == count_before + 1
        assert sent[-1]['type'] == 'workflow.resume'
        assert 'quiet-resume-start_pour_2' in sent[-1]['request_id']
        assert 'start_pour_2' not in flow.deferred_quiet_nodes

    asyncio.run(run())


def test_single_node_finish_does_not_complete_on_coffee_visible_while_dripper_on_server():
    live, _, sent, updates, now = setup()

    async def send(message):
        sent.append(message)

    flow = BrewWorkflow(live, send, clock=lambda: now[0], strict_registry=True, single_node=True)

    async def run():
        from coffee_helper.domain import Phase
        live.choosing_bean = False
        live.selected_bean = {'id': 'ethiopia_bensa_washed_74158'}
        live.coach.phase = Phase('drawdown')
        live.coach.pour_count = live.coach.recipe.pours
        await flow.observe({'type': 'session.ready'})
        await flow._switch('drawdown', cancel_remote=False)
        await flow.tick(greeting_done=True, camera_t=200.0)
        assert sent[-1]['workflow_id'] == WORKFLOW_ID + '-finish'
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'workflow_id': WORKFLOW_ID + '-finish', 'run_id': 'run-finish'}})
        # Dripper still on server (vessel_open='no') with brewed coffee visible must NOT advance to done
        for idx, ts in enumerate((201_000_000, 202_000_000, 203_000_000), start=1):
            await flow.observe({'type': 'workflow.observation', 'seq': idx, 'workflow_id': WORKFLOW_ID + '-finish',
                                'run_id': 'run-finish', 'source': {'frame_capture_us': [ts]},
                                'facts': {'vessel_open': 'no', 'coffee_visible': 'yes'},
                                'confidence': {'vessel_open': 0.86, 'coffee_visible': 0.65}})
        assert live.coach.phase.value == 'drawdown'
        # Once dripper is actually lifted off for 2 consecutive frames, finish completes -> done
        await flow.observe({'type': 'workflow.observation', 'seq': 4, 'workflow_id': WORKFLOW_ID + '-finish',
                            'run_id': 'run-finish', 'source': {'frame_capture_us': [204_000_000]},
                            'facts': {'vessel_open': 'yes'}, 'confidence': {'vessel_open': 0.72}})
        assert live.coach.phase.value == 'drawdown'
        await flow.observe({'type': 'workflow.observation', 'seq': 5, 'workflow_id': WORKFLOW_ID + '-finish',
                            'run_id': 'run-finish', 'source': {'frame_capture_us': [205_000_000]},
                            'facts': {'vessel_open': 'yes'}, 'confidence': {'vessel_open': 0.75}})
        assert updates[-1]['phase'] == 'done'

    asyncio.run(run())


def test_single_node_rinse_local_complete_cancels_upstream_and_queues_bridge_prompt():
    from coffee_helper.domain import Phase
    from coffee_helper.omni_brew_workflow import single_node_workflow_definitions

    defs = {item['id']: item for item in single_node_workflow_definitions(rounds=3, interactive_prep=True)}
    assert defs[WORKFLOW_ID + '-paper']['flow']['nodes']['paper']['task_messages'][0]['content'].startswith('我看到你架好滤杯了，接下来')
    assert defs[WORKFLOW_ID + '-rinse']['flow']['nodes']['rinse']['task_messages'][0]['content'].startswith('我看到你放好滤纸了，接下来')
    assert defs[WORKFLOW_ID + '-discard']['flow']['nodes']['discard']['task_messages'][0]['content'].startswith('我看到你润湿滤纸了，接下来')
    assert defs[WORKFLOW_ID + '-grounds']['flow']['nodes']['grounds']['task_messages'][0]['content'].startswith('我看到你倒掉润纸水、放回滤杯了，接下来')
    assert defs[WORKFLOW_ID + '-start_pour_1']['flow']['nodes']['start_pour_1']['task_messages'][0]['content'].startswith('我看到你加好咖啡粉了，接下来')

    live, _, sent, updates, now = setup()
    live.stage_live = True

    async def send(message):
        sent.append(message)

    flow = BrewWorkflow(live, send, clock=lambda: now[0], strict_registry=True, single_node=True)

    async def run():
        live.choosing_bean = False
        live.selected_bean = {'id': 'ethiopia_bensa_washed_74158'}
        live.coach.phase = Phase.RINSE
        await flow.observe({'type': 'session.ready'})
        await flow._switch('rinse', cancel_remote=False)
        await flow.tick(greeting_done=True, camera_t=66.0)
        assert sent[-1]['type'] == 'workflow.start'
        assert sent[-1]['workflow_id'] == WORKFLOW_ID + '-rinse'
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'workflow_id': WORKFLOW_ID + '-rinse', 'run_id': 'run-rinse'}})
        # Local paper_wet='yes' observation must cancel still-running upstream rinse run instead of
        # colliding workflow.start('discard'), and queue a bridged voice reminder for discard_rinse.
        await flow.observe({'type': 'workflow.observation', 'seq': 10, 'workflow_id': WORKFLOW_ID + '-rinse',
                            'run_id': 'run-rinse', 'source': {'frame_capture_us': [76_000_000]},
                            'facts': {'rinsing': 'unknown', 'paper_wet': 'yes'},
                            'confidence': {'rinsing': 0.72, 'paper_wet': 0.60}})
        assert updates[-1]['phase'] == 'discard_rinse'
        assert sent[-1]['type'] == 'workflow.cancel'
        assert sent[-1]['run_id'] == 'run-rinse'
        reminder = getattr(live, '_omni_pending_workflow_reminder', None)
        assert reminder is not None
        assert reminder[1] == 'discard_rinse'
        assert reminder[2].startswith('我看到你润湿滤纸了，接下来')
        # Once cancel acks, next tick starts coffee-live-guide-discard cleanly.
        await flow.observe({'type': 'workflow.result', 'request_id': sent[-1]['request_id'],
                            'result': {'status': 'cancelled'}})
        await flow.tick(greeting_done=True, camera_t=77.0)
        assert sent[-1]['type'] == 'workflow.start'
        assert sent[-1]['workflow_id'] == WORKFLOW_ID + '-discard'

    asyncio.run(run())

