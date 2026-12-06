"""Approved, read-only teaching content shared with the browser guide."""
from functools import lru_cache
import json
from pathlib import Path
import re


@lru_cache(maxsize=1)
def teaching_steps():
    source = Path(__file__).parent / 'static' / 'brew-guide.json'
    return tuple(json.loads(source.read_text(encoding='utf-8'))['steps'])


def teaching_context(coach, *, uncertain=False):
    phase = 'confirm' if uncertain or coach.resume_pending or coach.transport_stale else coach.phase.value
    if phase == 'pouring':
        phase = 'first_pour' if coach.pour_count <= 1 else 'next_pour'
    step = next((entry for entry in teaching_steps() if phase in entry['phases']), None)
    return {
        'step': ({key: step[key] for key in ('id', 'title', 'instruction', 'reason', 'check', 'fallback')}
                 if step is not None else None),
        'recipe': {'target_pours': coach.recipe.pours, 'bloom_seconds': coach.recipe.bloom_seconds},
        'pending_actions': sorted(coach.pending_actions),
    }


NAMED_LESSONS = {
    'dripper': (r'摆好器具|放稳分享壶|摆放滤杯|放置滤杯|放滤杯|把滤杯放在分享壶上', r'(?:器具|滤杯|分享壶)(?:怎么|如何)(?:摆放|放稳|放)'),
    'paper': (r'放滤纸|放入滤纸|撑开滤纸|把滤纸放好', r'滤纸(?:怎么|如何)(?:放|放好|放进去|撑开)'),
    'rinse': (r'润纸|润湿滤纸|打湿滤纸|用热水润湿滤纸', r'滤纸(?:怎么|如何)(?:润湿|打湿)'),
    'discard': (r'倒掉润纸水|倒润纸水|倒掉壶里的水', r'润纸水(?:怎么|如何)倒掉'),
    'grounds': (r'加咖啡粉|加入咖啡粉|倒咖啡粉|倒入咖啡粉|加粉|整理粉面', r'咖啡粉(?:怎么|如何)(?:加|倒|放)'),
    'first_pour': (r'第一次注水|第一轮注水|开始注水', r'(?:第一次|第一轮)(?:怎么|如何)注水'),
    'bloom': (r'闷蒸|等待闷蒸|等闷蒸', r'闷蒸(?:怎么|如何)(?:做|操作)'),
    'next_pour': (r'后续注水|继续注水|下一轮注水', r'(?:下一轮|后续)(?:怎么|如何)注水'),
    'drawdown': (r'等待滴滤|滴滤|移开滤杯', r'滴滤(?:怎么|如何)(?:做|操作)'),
}


def teaching_question(question, context=None):
    """Recognize direct requests about the current lesson, never completion claims."""
    normalized = re.sub(r'[\s，,。！？!?]', '', question)
    normalized = re.sub(r'^(?:请问|请|老师)', '', normalized)
    if re.fullmatch(r'(?:为什么|为啥)(?:这一步|这步)?(?:要)?(?:这样|这么)(?:做|操作)(?:呢|呀|啊)?', normalized):
        return 'reason'
    if re.fullmatch(r'(?:这一步|这步|当前这一步|现在这一步)(?:为什么|为啥)(?:要)?(?:这样做|这么做)?(?:呢|呀|啊)?', normalized):
        return 'reason'
    if re.fullmatch(r'(?:这一步|这步|当前这一步|现在这一步)(?:该|要|应该)?(?:怎么|如何)(?:做|操作)(?:呢|呀|啊)?', normalized):
        return 'instruction'
    step = (context or {}).get('step')
    if step and step['id'] in NAMED_LESSONS:
        action, object_question = NAMED_LESSONS[step['id']]
        if re.fullmatch(rf'(?:为什么|为啥)(?:要)?(?:{action})(?:呢|呀|啊)?', normalized):
            return 'reason'
        if re.fullmatch(rf'(?:(?:怎么|如何)(?:{action})|{object_question})(?:呢|呀|啊)?', normalized):
            return 'instruction'
    return None


def teaching_signature(coach):
    return (id(coach), coach.phase, coach.phase_since, coach.pour_count,
            coach.recipe.pours, coach.recipe.bloom_seconds, tuple(sorted(coach.pending_actions)),
            coach.resume_pending, coach.transport_stale)


def teaching_answer(context, kind):
    step = context['step']
    if step is None:
        return '当前进度需要先确认，请根据屏幕提示确认实际做到哪一步。'
    if kind == 'instruction' and 'paper_checked' in context['pending_actions']:
        return '请先检查滤纸是否已经润湿并撑开，按屏幕提示确认后再继续。'
    if kind == 'instruction' and 'next_ready' in context['pending_actions']:
        return '请先观察水面是否已经下降，按屏幕提示确认后再继续。'
    answer = step[kind]
    if step['id'] == 'bloom':
        seconds = context['recipe']['bloom_seconds']
        answer += f'本次配方的闷蒸时间是{seconds:g}秒。'
    return answer
