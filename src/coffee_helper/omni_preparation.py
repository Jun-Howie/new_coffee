"""Bind elliptical preparation reports to instructions actually heard this cup."""
import re
import time

from . import spoken_confirmation


def scope(live, connection):
    return (connection, live.epoch, live.coach.phase.value, live.coach.phase_since,
            getattr(live, 'bean_selection_revision', 0))



def same_scope(left, right):
    return left[0] is right[0] and left[1:] == right[1:]


def instruction_action(text, phase):
    if not isinstance(text, str) or re.search(
            r'不要|先别|还没|尚未|不能|别放|如果|假如|[？?]', text):
        return None
    if phase == 'rinse' and re.search(r'(?:请|你|把|继续|沿|慢慢|用热水|绕圈)', text) and re.search(
            r'润湿|冲湿|打湿|润透|绕圈冲', text) and not re.search(r'倒掉|加粉|咖啡粉', text):
        return 'paper_rinsed'
    if re.search(r'咖啡粉|润湿|打湿|润透|注水|倒掉', text):
        return None
    dripper = bool(re.search(
        r'(?:把|请).{0,12}滤杯.{0,12}(?:放稳|放好|架|放到).{0,8}(?:分享壶|壶口)|'
        r'(?:放好|放稳|摆好).{0,6}分享壶.{0,10}(?:架上|架好|放上|放好).{0,6}滤杯', text))
    paper = bool(re.search(r'(?:放入|放进|撑开).{0,8}滤纸|滤纸.{0,8}(?:放进|撑开)', text)
                 or re.search(r'(?:你把|请把|让|按一按).{0,20}滤纸.{0,10}(?:贴合|贴紧|贴住)', text))
    # A quoted completion prompt may repeat its one object. Distinct requested
    # actions cannot establish a unique referent for an elliptical reply.
    if dripper and paper:
        return None
    if phase in ('acquire', 'dripper') and dripper:
        return 'dripper_placed'
    if phase == 'paper' and paper and not re.search(
            r'(?:再|然后|并且|还要).{0,8}(?:放|架|摆|加|倒)|(?:把|将)滤杯', text):
        return 'paper_placed'
    return None


def observe(live, event, connection):
    kind = event.get('type')
    unit = event.get('utterance_id')
    pending = getattr(live, '_omni_prep_units', {})
    if kind == 'response.utterance':
        text = event.get('text', '')
        offered = getattr(live, '_omni_prep_offer', None)
        if (isinstance(offered, dict) and offered.get('clarification')
                and event.get('response_id') and offered.get('response') == event.get('response_id')):
            return
        action = instruction_action(text, live.coach.phase.value)
        if action is None:
            if isinstance(text, str) and re.search(r'滤纸|滤杯|分享壶', text):
                live._omni_prep_offer = None
                live._omni_prep_units = {}
            return
        if isinstance(unit, str):
            pending[unit] = {'scope': scope(live, connection), 'action': action,
                'response': event.get('response_id'),
                'sequence': getattr(live, '_omni_user_sequence', 0)}
            while len(pending) > 32:
                pending.pop(next(iter(pending)))
            live._omni_prep_units = pending
    elif kind == 'playback.completed':
        row = pending.pop(unit, None)
        if (row and same_scope(row['scope'], scope(live, connection))
                and event.get('response_id', row['response']) == row['response']):
            live._omni_prep_offer = dict(row, heard_at=time.monotonic())
    elif kind == 'playback.clear':
        ids = event.get('response_ids')
        if not isinstance(ids, list):
            ids = [event['response_id']] if event.get('response_id') else None
        live._omni_prep_units = {k: r for k, r in pending.items()
                                if ids is not None and r['response'] not in ids}
        offered = getattr(live, '_omni_prep_offer', None)
        if offered and (ids is None or offered['response'] in ids):
            live._omni_prep_offer = None



def preserve_after_change(live, connection, previous_revision, accepted):
    """A bean-only correction keeps an already heard same-phase action referent."""
    offered = getattr(live, '_omni_prep_offer', None)
    live._omni_prep_offer = None
    live._omni_prep_units = {}
    current = scope(live, connection)
    if (accepted and offered and same_scope(offered['scope'], (*current[:4], previous_revision))
            and offered['sequence'] == getattr(live, '_omni_user_sequence', 0) - 1
            and 0 <= time.monotonic() - offered['heard_at'] <= 90):
        live._omni_prep_offer = dict(offered, scope=current,
                                   sequence=getattr(live, '_omni_user_sequence', 0))


def report(live, text, connection):
    """Consume the offer for every new input, including questions and negatives."""
    offered = getattr(live, '_omni_prep_offer', None)
    live._omni_prep_offer = None
    text = re.sub(r'[，,、\s]+(?:你)?(?:帮我)?(?:看一下|看看|确认一下)(?:呢|吧)?[。！!]*$', '', text)
    text = re.sub(r'[，,、\s]+(?:已经|现在)[。！!]*$', '', text)
    text = re.sub(r'[，,]\s*(?:接下来呢|下一步呢)[？?。]*$', '', text)
    text = re.sub(r'^(滤纸|滤杯)也', r'\1', text)
    phase = getattr(getattr(getattr(live, 'coach', None), 'phase', None), 'value', None)
    heard = (offered and same_scope(offered['scope'], scope(live, connection))
             and offered['sequence'] == getattr(live, '_omni_user_sequence', 0) - 1
             and 0 <= time.monotonic() - offered['heard_at'] <= 90)
    current = getattr(live, '_omni_latest_input', None)
    if heard and current is not None:
        current['heard_instruction'] = offered
    # Bare "放好了/摆好了/架好了" during setup is only the action just heard.
    # spoken_confirmation still accepts those phrases when the caller passes the phase.
    elliptical = re.fullmatch(r'(?:我)?(?:已经)?(?:放好了|摆好了|架好了)[。！!]*', text)
    explicit = None if elliptical and phase in ('acquire', 'dripper') else spoken_confirmation.report(text, phase)
    if explicit:
        return explicit
    if phase == 'discard_rinse' and spoken_confirmation.discard_dripper_returned(text):
        return 'dripper_returned', None
    if heard:
        if offered.get('clarification') and re.fullmatch(
                r'(?:(?:嗯|对|是的|好|好的|我|已经|都)[，,、\s]*)*'
                r'(?:是的|对的|是|对|嗯|'
                r'(?:放好|放入好|放进好|放进去|放进滤杯(?:里|中)?|放上去|架好|架稳|摆好|放稳|'
                r'好|润湿好|润湿完|润好|润完|冲湿好|冲湿|冲完|'
                r'倒掉|倒好|倒干净|放回去|放回来|加好|加进去|倒进去|完成|搞定|做好|弄好)(?:了|啦)?)[。！!]*',
                text):
            return offered['action'], None
        if (offered['action'] == 'paper_placed'
                and re.fullmatch(r'绿植(?:也)?放好了[。！!]*', text)):
            log = getattr(live, 'log_voice_session', None)
            if callable(log):
                log('omni_contextual_report', transcript=text,
                    interpreted_action='paper_placed', reason='heard_paper_request_homophone')
            return 'paper_placed', None
        if re.fullmatch(r'(?:我)?(?:已经)?(?:放好了|摆好了|架好了|好了|好啦)[。！!]*', text):
            return offered['action'], None
    return None
