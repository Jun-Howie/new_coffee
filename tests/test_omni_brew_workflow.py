import asyncio
from types import SimpleNamespace

import pytest

from coffee_helper.domain import Coach, Recipe
from coffee_helper.omni_brew_workflow import BrewWorkflow, WORKFLOW_ID, workflow_definition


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
    live.selected_bean = {'id': 'yunnan'}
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
    assert three['bindings']['start_pour_3']['ready'] == {'done': 'low_3'}
    assert {'seen': 'surface_low'} in three['bindings']['low_3']['complete']['all']
    assert three['provider'] == {'kind': 'resident'}
    assert three['flow']['nodes']['setup']['respond_immediately'] is False
    for name, entry in three['flow']['nodes'].items():
        for edge in entry.get('functions', []):
            assert edge['transition_to'] in three['flow']['nodes']
    for bad in (True, 0, 4, 2.0):
        with pytest.raises(ValueError):
            workflow_definition(bad, 20)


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
        live.choosing_bean, live.selected_bean = False, {'id': 'yunnan'}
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


def test_each_pour_and_low_water_are_distinct_in_projection():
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
        assert updates[-1]['phase'] == 'intermediate_wait'
        assert updates[-1]['pours'] == 2
        await emit('low_3', 'completed')
        assert updates[-1]['phase'] == 'next_pour'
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
    assert len(definitions) == 13
    for definition in definitions:
        names = set(definition['flow']['nodes'])
        initial = definition['flow']['initial_node']
        assert initial in names
        assert definition['flow']['nodes'][initial]['respond_immediately'] == (initial == 'start_pour_2')
        assert 'ready' not in definition['bindings'][initial]
        def check(expression):
            if isinstance(expression, dict):
                for key, value in expression.items():
                    if key == 'done':
                        assert value in names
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


def test_reconnect_in_preparation_selects_saved_phase_without_rewind():
    live, _, sent, updates, _ = setup()
    live.coach.phase = type(live.coach.phase).GROUNDS
    async def send(message):
        sent.append(message)
    flow = BrewWorkflow(live, send)
    async def run():
        await flow.observe({'type': 'session.ready'})
        live.choosing_bean = False
        live.selected_bean = {'id': 'yunnan'}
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
        live.selected_bean = {'id': 'yunnan'}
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
