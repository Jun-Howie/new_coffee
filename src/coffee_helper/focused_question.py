"""Answer one current visual question without committing a brewing action."""
import math
import re

from . import spoken_confirmation

_PREFIX = r'(?:(?:请)?(?:你)?(?:再)?(?:帮我)?(?:看一下|看看|确认一下|看一眼)[，, ]*)?(?:我)?'
_TOPICS = (
    ('paper', r'滤纸(?:已经)?(?:湿了吗|湿了没有|有没有润湿|有没有湿|润湿了吗|润湿了没有|湿透了吗)'),
    ('paper_fit', r'滤纸(?:已经)?(?:贴好了吗|贴合了吗|有没有贴好|有没有贴合)'),
    ('grounds', r'(?:(?:咖啡粉|粉)(?:已经)?(?:加上了吗|加好了吗|加了吗|放进去了吗|倒进去了吗|有没有加|有没有放|有没有倒|放好了吗|加入了吗|倒入了吗)|(?:滤杯里)?有没有(?:放入|加入|倒入|倒进)?咖啡粉)'),
    ('assembly', r'滤杯(?:已经)?(?:放回去了吗|放回了吗|放好了吗|架好了吗|有没有放好|放稳了吗)'),
    ('surface', r'水(?:位|面)(?:已经)?(?:降下来了吗|降下来了没有|下降了吗|有没有下降|降了吗)'),
    ('finish', r'(?:咖啡|最后一滴|滴滤)?(?:已经)?(?:滴完了吗|滴完了没有|滴完没有|有没有滴完|滤完了吗)'),
)


def spoken_seconds(value):
    seconds = math.ceil(value)
    digits = '零一二三四五六七八九'
    if seconds < 10:
        return digits[seconds]
    if seconds >= 100:
        remainder = seconds - 100
        if remainder == 0:
            return '一百'
        return '一百' + ('零' if remainder < 10 else '一' if remainder < 20 else '') + spoken_seconds(remainder)
    tens, units = divmod(seconds, 10)
    return (digits[tens] if tens > 1 else '') + '十' + (digits[units] if units else '')


def topic(text):
    if not isinstance(text, str):
        return None
    # The provider sometimes transcribes 湿 as a quoted 诗. Limit this
    # homophone to the observed inspection question, never to user reports.
    if re.fullmatch(r'(?:请)?你(?:帮我)?(?:看一下|看看)[，, ]*《滤纸诗》了吗[？?。]*', text.strip()):
        return 'paper'
    if re.fullmatch(r'(?:(?:闷|焖)蒸)?(?:还要等多久|还剩多少秒|还剩几秒|还剩多久)[？?。]*', text.strip()):
        return 'remaining_time'
    if re.search(r'(?:看[到见]|看清|确认|看看).{0,18}(?:[架加放]好.{0,4}滤杯|滤杯.{0,6}[架加放](?:好|稳)).{0,5}(?:吗|没有|[?？])', text):
        return 'assembly'
    for name, pattern in _TOPICS:
        if re.fullmatch(_PREFIX + pattern + r'[？?。！!]*', text.strip()):
            return name
    return None


def answer(name, live):
    state = live.rtc_observation.read(live)
    facts = spoken_confirmation.reliable_evidence(live, state)
    if facts.get('scene_issue') in ('overflow', 'tipped'):
        return '先停水并扶稳器具，再检查滤纸和杯内情况。'
    objects = facts.get('objects', {})
    steps = live.coach.observed_steps
    preparation = (not live.coach.powder_added and live.coach.pour_count == 0
                   and live.coach.pour_started is None)
    if name in ('paper', 'paper_fit') and objects.get('paper') == 'absent':
        return '当前清楚的画面里还没有滤纸。' + ('请先放入并撑开。' if preparation else '请先确认滤纸的位置。')
    if name == 'remaining_time':
        if live.coach.phase.value == 'wait':
            deadline = live.coach.deadline
            clock = live.coach.clock
            if (type(deadline) in (int, float) and type(clock) in (int, float)
                    and math.isfinite(deadline) and math.isfinite(clock)):
                remaining = deadline - clock
                if 0 < remaining <= 120:
                    return '闷蒸还剩' + spoken_seconds(remaining) + '秒，先放下水壶。'
                if remaining <= 0:
                    return '闷蒸计时已到，请确认当前步骤后继续。'
            return '当前没有可靠的剩余秒数，请以页面倒计时为准。'
        if live.coach.phase.value == 'next_pour':
            return '闷蒸计时已经结束。等水面回落、露出湿粉床后，再开始下一轮注水。'
        if live.coach.phase.value == 'done':
            return '这杯已经完成，可以品尝了。'
        if live.coach.phase.value == 'drawdown':
            return '现在等最后几滴落完，滴滤完成后告诉我。'
        return '这个步骤没有闷蒸倒计时。'
    if name == 'paper_fit':
        fit = facts.get('paper_fit')
        if fit == 'conforming':
            return '当前画面里滤纸已经贴合杯壁。'
        if fit in ('collapsed', 'obvious_gap'):
            return '滤纸还没有贴好。' + ('请轻轻撑开，让纸壁贴住滤杯。' if preparation else '先停水，确认纸壁有没有塌折。')
        if steps.get('paper_quality') in ('user', 'user_reported', 'user_confirmed'):
            return '按你之前的确认，滤纸已经贴好了；现在纸壁还有翘起或塌折吗？'
        return '滤纸贴住杯壁了吗，还有翘起或塌折的地方吗？'
    if name == 'paper':
        wet = facts.get('paper_wetness')
        if wet == 'mostly_wet':
            return '主要纸面已经润湿。'
        if wet in ('dry', 'partial'):
            return '滤纸还有干的地方。' + ('沿干区补淋一点水。' if preparation else '当前已进入加粉或注水阶段，先确认边缘的情况。')
        if steps.get('paper_quality') in ('user', 'user_reported', 'user_confirmed'):
            return '按你刚才的确认，滤纸已经润湿并贴好了。'
        return '滤纸边缘还有干的地方吗？'
    if name == 'grounds':
        if objects.get('grounds') == 'present' or facts.get('apparatus') == 'grounds':
            return '当前画面里已经有咖啡粉了。'
        if objects.get('grounds') == 'absent' or facts.get('apparatus') in ('paper', 'bare_dripper'):
            return '当前清楚的画面里还没有咖啡粉。'
        if steps.get('grounds') in ('user', 'user_reported', 'user_confirmed'):
            return '按你刚才的确认，咖啡粉已经加好了。'
        return '你已经把咖啡粉加进滤杯了吗？'
    if name == 'assembly':
        if facts.get('assembly') == 'on':
            return '滤杯已经稳稳架在分享壶上了。'
        if facts.get('assembly') == 'off':
            if live.coach.phase.value in ('drawdown', 'done'):
                return '滤杯现在已经和分享壶分开。'
            return '滤杯现在没有架在分享壶上，请放回壶口。'
        if steps.get('assembly') in ('user', 'user_reported', 'user_confirmed'):
            return '按你刚才的确认，滤杯已经放回壶口了。'
        return '滤杯现在已经稳稳放回分享壶口了吗？'
    if name == 'surface':
        if facts.get('flow') == 'yes':
            return '现在还有水进入滤杯，请先停水，再观察水位。'
        if facts.get('surface') == 'low':
            return '水面已经降下来了，湿粉床已经露出。'
        if facts.get('surface') in ('pooled', 'receding'):
            return '粉床上方还有水，继续等水面回落。'
        confirmation = getattr(live.coach, 'voice_confirmation', None) or {}
        if (confirmation.get('action') == 'surface_low'
                and confirmation.get('phase') == live.coach.phase.value == 'next_pour'
                and confirmation.get('t', -1) >= live.coach.phase_since):
            return '按你刚才的确认，水面已经降下来了。'
        return '湿粉床已经露出来、上方没有明显积水了吗？'
    if name == 'finish':
        if facts.get('flow') == 'yes':
            return '现在还在注水，请先停水，等滴滤结束。'
        if live.coach.phase.value == 'done':
            return ('按你刚才的确认，最后一滴已经落完了。'
                    if steps.get('finish') == 'user_confirmed' else '这杯已经完成，可以出杯了。')
        return '最后一滴已经落完了吗？如果已经滴完，可以告诉我“最后一滴滴完了”。'
    raise ValueError('Unknown focused question')
