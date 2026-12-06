"""Read-only next actions for the RTC coffee teacher."""
from functools import lru_cache
import json
import math
import secrets
from pathlib import Path

PRESET_PATH = Path(__file__).parent / 'static' / 'brew-guide.json'


@lru_cache(maxsize=1)
def preset_grounds_grams():
    try:
        grams = json.loads(PRESET_PATH.read_text())['recipe']['grams']
    except (OSError, ValueError, KeyError, TypeError):
        return None
    return grams if type(grams) in (int, float) and math.isfinite(grams) and grams > 0 else None


OPENING = '别管桌上其他家伙事儿，先把玻璃分享壶放稳，再把白色滤杯稳稳架在壶口，咱们马上开冲！'
SETUP_OPENING = '先把玻璃分享壶放稳，再把白色滤杯稳稳架在壶口，咱们马上开冲！'


def bean_opening(bean):
    notes = bean.get('tastingNotes') or []
    flavor = notes[0] if notes else '自己的风味'
    if secrets.randbelow(8) == 0:
        greeting = secrets.choice((
            '今天给自己留点喝咖啡的时间，咱们慢慢来。',
            '这杯你来动手，我来陪聊，冲完一起看看成果。',
            '咖啡豆已经选好了，今天的小小期待就从这一杯开始。',
        ))
        taste = f'这支豆有{flavor}的风味线索，等会儿一起尝尝。' if notes else '等会儿一起尝尝这支豆的滋味。'
        invitation = secrets.choice((
            '拿不准就直接问我。',
            '想插句话随时开口，我听着呢。',
            '每一步我陪着你，咱们轻松开冲。',
        ))
        return '好，今天选' + bean['name'] + '。' + greeting + taste + invitation + SETUP_OPENING
    openings = (
        OPENING,
        f'别看说明书啦，咱先打个赌，一滴糖不加，一起试着把这支豆子的{flavor}和甜感冲出来。'
        '你平时喝咖啡是怕酸还是怕苦？' + SETUP_OPENING,
        '上场前先验验货，我说话时你随时可以插嘴，咖啡问题尽管问，咱们边聊边冲。'
        + SETUP_OPENING,
        '新手有个容易踩的坑：润完滤纸忘了倒掉壶里的水。今天我陪你盯着步骤，'
        '该停水就提醒你，有问题随时张嘴问。' + SETUP_OPENING,
    )
    return '好，今天选' + bean['name'] + '。' + secrets.choice(openings)


def next_action(workflow, facts, fresh):
    phase = workflow['phase']
    pending = workflow['pending_actions']

    def action(key, instruction, reason):
        return {'key': key, 'instruction': instruction, 'reason': reason}

    if not fresh:
        return action('check_view', '请让镜头看清滤杯内部和分享壶，再确认你刚完成的操作。', '当前画面证据不足，不能确认动作已经完成。')
    if facts.get('scene_issue') in ('overflow', 'tipped'):
        return action('stop_water', '先停水并扶稳器具，确认没有溢出。', '画面出现溢水或器具倾倒风险。')
    if phase in ('acquire', 'dripper'):
        return action('place_dripper', '把分享壶放稳，再把滤杯架到壶口，让镜头看清杯内。', '先完成器具摆放。')
    if phase == 'paper':
        return action('place_paper', '放入滤纸并撑开，接着准备润湿四周。', '当前正在确认滤纸是否就位。')
    if phase in ('rinse', 'discard_rinse', 'grounds'):
        if facts.get('flow') == 'yes' and phase != 'grounds':
            return action('finish_rinse', '沿滤纸四周润湿，纸面贴合后停水，再检查有没有干区。', '正在看到润纸水流。')
        if 'paper_checked' in pending:
            return action('check_paper', '先停水，检查滤纸是否已经润湿并撑开；有干区就补淋，有折叠就轻轻整理。', '滤纸润湿和贴合仍需确认。')
        rinsed = phase in ('discard_rinse', 'grounds') or workflow['observed_steps'].get('rinse') in ('observed', 'user')
        if not rinsed:
            return action('rinse_paper', '绕滤纸润湿一圈，贴壁后停水，接着倒掉壶里的润纸水。', '滤纸已进入流程，仍缺少完成润湿的证据。')
        if facts.get('carafe_liquid') == 'present':
            return action('discard_rinse', '先倒掉分享壶里的润纸水，再把滤杯放回壶口。', '当前仍看见分享壶内有水，已有移壶记录不能替代倒水。')
        if facts.get('rinse_disposal') == 'emptying':
            return action('return_dripper', '倒完润纸水后，把分享壶放稳，再把滤杯放回壶口。', '正在看到倒水动作，尚未确认复位。')
        guide = workflow['rinse_guidance']
        disposal_recorded = guide.get('moved_at') is not None
        if not disposal_recorded and facts.get('rinse_disposal') != 'returned_empty':
            return action('discard_rinse', '先移开滤杯，倒掉分享壶里的润纸水，再把滤杯放回壶口。', '润纸后尚无倒水或移壶记录，加粉前应先处理润纸水。')
        if facts.get('assembly') == 'off':
            return action('return_dripper', '先把滤杯重新放稳在分享壶上。', '已有倒水或移壶记录，当前器具尚未复位。')
        if facts.get('assembly') != 'on':
            return action('check_assembly', '确认润纸水已经倒掉，并让镜头看到滤杯稳稳放回壶口。', '已有移壶记录，但移壶不证明壶内已空，器具复位仍不清楚。')
        grams = workflow.get('recipe', {}).get('grounds_grams')
        amount = f'{grams:g} 克' if type(grams) in (int, float) and math.isfinite(grams) and grams > 0 else '本次配方的'
        return action('add_grounds', f'确认润纸水已经倒掉后，倒入{amount}咖啡粉，再轻轻整理粉床。', '滤纸和器具已准备；移壶记录只用于引导，不代表视觉确认空壶。')
    if phase == 'first_pour':
        if 'paper_checked' in pending:
            return action('check_preparation', '先确认滤纸已经润湿、润纸水已经倒掉，再准备第一次注水。', '准备环节存在待确认事项。')
        return action('first_pour', '从粉床中心缓缓开始第一轮注水，润湿粉面后停手。', '当前流程已到第一次注水。')
    if phase == 'pouring':
        return action('control_pour', '保持细水流，观察粉面和水位，达到本轮要求后停水。', '当前正在注水，不能开始额外一轮。')
    if phase == 'wait':
        return action('bloom_wait', '放下水壶，等屏幕倒计时结束再继续。', '闷蒸计时仍由服务器维护。')
    if phase == 'intermediate_wait' or 'next_ready' in pending:
        return action('water_level_wait', '先停水，等粉床上方的水面下降，再确认可以继续。', '下一轮注水条件尚待确认。')
    if phase == 'next_pour':
        completed = workflow.get('pours')
        total = workflow.get('recipe', {}).get('pours')
        instruction = '按本次配方继续下一轮细水流注水，注意水位。'
        if type(completed) is int and type(total) is int and 1 <= completed < total <= 5:
            number = ('一', '二', '三', '四', '五')[completed]
            instruction = (f'请进行第{number}轮，也是最后一轮注水，水位高时停手，接着等滴滤。'
                           if completed + 1 == total else f'请进行第{number}轮注水，保持细水流并注意水位。')
        if facts.get('surface') == 'low':
            instruction = '水位已降下，' + instruction
        return action('next_pour', instruction, '服务器已进入可继续注水的阶段。')
    if phase == 'drawdown':
        if workflow.get('timed_finish_hint'):
            return action('check_last_drip', '最后一滴落完后，点击画面下方“最后一滴已落完，确认完成”。', '本次滴滤计时已到，请检查实际滴滤结果。')
        return action('drain_wait', '保持滤杯在壶口，等最后几滴落完，再确认是否可以移开。', '仍在滴滤阶段。')
    if phase == 'done':
        return action('serve', '可以移开滤杯，把咖啡倒入杯中品尝。', '服务器已记录本次冲煮完成。')
    return action('confirm_step', '先确认你刚完成的操作，再继续下一步。', '当前进度需确认。')
