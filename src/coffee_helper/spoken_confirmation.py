"""Interpret explicit, complete user reports in the current RTC speech turn."""
import hashlib
import math
import re

_ENVELOPE = re.compile(
    r'(?:<current_time>[^<>]{1,160}</current_time>\s*)?'
    r'(?:<platform_message>[^<>]{1,12000}</platform_message>\s*)*'
    r'(?:<user_emotion>[^<>]{1,100}</user_emotion>\s*)?'
    r'<user_speech(?: speaker_id="[^"<>]{1,120}")?>\s*([^<>]{1,300})\s*</user_speech>',
    re.S,
)


def speech(messages):
    if not isinstance(messages, list) or not messages:
        return None
    last = messages[-1]
    if not isinstance(last, dict) or last.get('role') != 'user' or not isinstance(last.get('content'), str):
        return None
    match = _ENVELOPE.fullmatch(last['content'].strip())
    return match.group(1).strip() if match else None


def turn_id(messages, epoch):
    value = str(epoch) + '\n' + messages[-1]['content']
    return hashlib.sha256(value.encode()).hexdigest()


_WHOLE_REJECT = re.compile(r'如果|假如|说过|你说|他说|她说|你刚|[“”"「」]')
_CLAUSE_REJECT = re.compile(r'[?？]|吗|么|没|未|不|准备|打算|等会|待会|要不要|是不是|有没有')
_DISCARD_RETURN = re.compile(
    r'(?:(?:好的|好|嗯|对|是的|行|我|现在|都已经|已经|都|也)[，,、\s]*)*'
    r'(?:(?:分享壶|滤杯)(?:架回|放回|嫁回)(?:来|去)?了|放回(?:来|去)了)'
    r'(?:呀|啊)?[。！!]*')


def discard_dripper_returned(text):
    """Return after rinse discard: elliptical “放回来了”, or the dripper/carafe named as back."""
    return isinstance(text, str) and _DISCARD_RETURN.fullmatch(text.strip()) is not None


# Longer name first so 咖啡大师小熊 is not trimmed down to 小熊.
_VOCATIVE = r'咖啡大师小熊|麦麦|买买|妹妹|小熊|咖啡师'
_FOLLOWUP_TAIL = re.compile(
    r'[，,、。！!\s]*'
    r'(?:'
    r'(?:然后|现在|下一步|接下来)呢'
    r'|(?:下一步|接下来)(?:是什么)?'
    r'|(?:你)?教我下一步(?:该)?怎么做'
    r'|(?:下一步|接下来)(?:该)?怎么(?:做|弄|操作)'
    r'|(?:直接)?(?:告诉我|说说|讲讲)?(?:现在|下一步|接下来)(?:该|要)?(?:干什么|做什么|干啥|做啥)'
    r'|(?:你)?(?:要|需要|帮我)?(?:确认一下|看一下|看看)(?:吗|好吗|对吗|可以吗|行吗)'
    r'|(?:小熊)?[，,、\s]*继续往下'
    r')'
    r'(?:吧|呀|呢|啊)?'
    r'[？?。！!]*$'
)
_INVERTED_TAIL = re.compile(r'[，,、\s]+(?:已经|现在)[。！!]*$')
_COFFEE_WORDS = re.compile(r'滤纸|滤杯|分享壶|壶|水|咖啡|粉|豆|滴|闷蒸|注水|润湿|冲湿|倒|放|加|架|冲|润|注|好|完')


def _strip_address(text):
    """Drop a leading or trailing assistant vocative without touching the report itself."""
    text = text.strip()
    for _ in range(4):
        updated = re.sub(
            r'^(?:(?:OK|ok|Ok|好的|好了|好|啊|嗯|喂|哎|你好|您好|嗨|哈喽)[，,、:!！\s]*)*(?:' + _VOCATIVE + r')[，,、:\s]*',
            '', text, count=1).strip()
        updated = re.sub(
            r'[，,、\s]*(?:' + _VOCATIVE + r')[。！!]*$',
            '', updated, count=1).strip()
        if updated == text:
            break
        text = updated
    return text


_ASR_HOMOPHONES = (
    ('绿杯', '滤杯'), ('率杯', '滤杯'), ('铝杯', '滤杯'),
    ('绿纸水', '滤纸水'), ('滤脂水', '滤纸水'), ('润脂水', '滤纸水'),
    ('润湿水', '滤纸水'), ('冲湿水', '滤纸水'),
    ('泡好滤纸', '放好滤纸'), ('绿纸', '滤纸'),
    ('分香壶', '分享壶'), ('分享湖', '分享壶'),
)


def _normalize_asr_homophones(text):
    for wrong, right in _ASR_HOMOPHONES:
        if wrong in text:
            text = text.replace(wrong, right)
    return text


def report(text, phase=None):
    if hasattr(phase, 'value'):
        phase = phase.value
    if not text or _WHOLE_REJECT.search(text):
        return None
    text = _normalize_asr_homophones(_strip_address(text))
    if not text or _WHOLE_REJECT.search(text):
        return None
    # "我已经倒掉滤纸水了，现在呢？" and "架好滤杯了，你教我下一步怎么做吧" are
    # completed reports plus a prompt, not questions.
    for _ in range(4):
        updated = _INVERTED_TAIL.sub('', _FOLLOWUP_TAIL.sub('', text)).strip()
        if updated == text:
            break
        text = updated
    if not text:
        return None
    # A short non-brew interjection before the report ("哇，要死不活的！我已经倒完了")
    # must not poison the completed sentence that follows it.
    sentences = [part for part in re.split(r'(?<=[！!。])', text) if part.strip()]
    if len(sentences) > 1 and phase is not None:
        head, last = sentences[:-1], sentences[-1]
        if all(len(part.strip()) <= 22 and not _COFFEE_WORDS.search(part)
               and not re.search(r'[?？]', part) for part in head):
            hit = report(last, phase)
            if hit:
                return hit
    if re.search(r'[?？]', text):
        # A finished report may follow a bare visual check ("你看到没有？我已经冲湿了。").
        # An uncertain step question ("贴好了吗？") does not unlock the words after it.
        parts = re.split(r'(?<=[？?。！!；;\n])', text)
        questions = [part.strip() for part in parts if part.strip() and re.search(r'[?？]', part)]
        inspection = re.compile(
            r'^(?:(?:你|要)?(?:帮我)?(?:看到没有|看到了吗|看见了吗|看见没有|确认一下(?:吗|好吗)?|需要确认(?:一下)?吗|要确认(?:一下)?吗|看看(?:对吗|可以吗|行吗)?)'
            r'|(?:然后|现在|下一步|接下来)(?:呢|怎么做|干什么|做什么)?)[？?]+$'
        )
        if questions and all(inspection.fullmatch(part) for part in questions):
            for part in parts:
                part = part.strip()
                if not part or re.search(r'[?？]', part):
                    continue
                hit = report(part, phase)
                if hit:
                    return hit
        return None
    if _CLAUSE_REJECT.search(text):
        return None
    # "你看，我已经润湿滤纸了" is a completed report. Questions stay rejected above.
    text = re.sub(r'^(?:你看一下[，,、\s]*|你看[，,、\s]*|你看)', '', text).strip()
    if not text:
        return None
    # ASR may punctuate the two properties of the same filter separately.
    # Join only adjacent wetness/fit phrases after rejecting uncertainty above.
    text = re.sub(
        r'((?:润湿|淋湿|打湿|冲湿|充湿)(?:好|了)?)[\s，,。；;！!]+(?=(?:撑开|贴合|贴好|贴住杯壁))',
        r'\1', text)
    clauses = [part.strip() for part in re.split(r'[，,。；;！!]+|并且|然后|而且', text) if part.strip()]
    if 1 < len(clauses) <= 3:
        if len(set(clauses)) == 1:
            return report(clauses[0], phase)
        actions = [report(clause, phase) for clause in clauses]
        if all(actions):
            names = [action[0] for action in actions]
            if (len(names) == 2 and set(names) == {'paper_rinsed', 'rinse_prepared'}
                    or len(names) == 3 and set(names) == {'paper_rinsed', 'rinse_discarded', 'dripper_returned'}):
                return 'prep_ready', None
    completed = bool(re.search(r'已经|(?:了|啦|完|好)[。！!]*$', text))
    text = re.sub(r'[\s，,。！!；;]', '', text)
    text = re.sub(
        r'^(?:(?:好了|好的|好|那|嗯|喂|哎|对|是的|行|我现在|现在|我们|我|都已经|已经|都|也|OK|ok|Ok|啊|其实)+)',
        '', text)
    if re.fullmatch(r'(?:把)?(?:加入好|加好|倒入好|倒好|放入好|放好|加进好|倒进好|放进好)(?:了|啦)?咖啡粉(?:了|啦)?', text):
        return 'grounds_added', None
    if completed and re.fullmatch(r'(?:把)?(?:加入|倒入|放入)(?:了)?咖啡粉(?:了|啦)?', text):
        return 'grounds_added', None
    patterns = (
        ('rinse_prepared', r'(?:把)?(?:滤纸水|润纸水|润脂水|分享壶里的水|壶里的水|水)?(?:已经)?倒(?:掉|完|干净)(?:了|啦)?(?:并且|然后|也|又)?(?:把)?(?:分享壶|滤杯)?(?:已经)?(?:放回|架回|嫁回)(?:分享壶|壶口|来|去)?(?:了|啦)?'),
        ('dripper_returned', r'(?:把)?滤杯(?:已经)?放回(?:分享壶|壶口|来|去)?(?:了|啦)?'),
        ('dripper_returned', r'(?:把)?(?:分享壶|滤杯)(?:已经)?(?:架回|放回|嫁回)(?:来|去)?(?:了|啦)?'),
        ('dripper_placed', r'(?:把)?(?:(?:架好|架稳|加好|放好|放稳|摆好|摆稳)(?:了|啦)?(?:分享壶和)?滤杯(?:了|啦)?|(?:分享壶和)?滤杯(?:已经)?(?:(?:放好|放稳|架好|架稳|加好|摆好|摆稳)(?:了|啦)?(?:(?:在|到)(?:分享壶|壶口)上?)?|(?:架|放|摆)(?:上去|在|到)(?:分享壶|壶口)?上?)(?:了|啦)?)'),
        ('paper_placed', r'(?:把)?(?:(?:放好|放入好|放进好|放入|放进|放进去|放进来|装好|垫好|放稳)(?:了|啦)?滤纸(?:了|啦)?|滤纸(?:已经)?(?:放好|放入好|放进好|放入(?:滤杯(?:里|中)?)?|放进(?:滤杯(?:里|中)?|去|来)?|装好|垫好|放稳)(?:了|啦)?)'),
        ('paper_rinsed', r'(?:把)?滤纸(?:已经)?(?:润湿|淋湿|打湿|冲湿|充湿|浸湿|浇湿)(?:好|了)?(?:并且|并|而且|也)?(?:撑开|贴合|贴好|贴住杯壁)了?'),
        # A finished rinse need not also say the paper was pressed to the wall.
        ('paper_rinsed', r'(?:把)?(?:滤纸(?:已经)?(?:(?:冲湿|润湿|淋湿|打湿|充湿|浸湿|浇湿)(?:好了|好啦|了|啦|完了|完啦|完|好)|润(?:好了|好啦|完了|完啦|好|完))|(?:(?:冲湿|润湿|淋湿|打湿|充湿|浸湿|浇湿)(?:好|了|啦|完)?|润好(?:了|啦)?|(?:做好|完成)(?:了)?润纸)(?:滤纸)?(?:了|啦)?|(?:冲湿|润湿|淋湿|打湿|充湿|浸湿|浇湿)(?:好了|好啦|了|啦|完了|完啦|完|好))'),
        ('rinse_discarded', r'(?:(?:把)?(?:滤纸水|润纸水|润脂水|分享壶里的水|壶里的水)(?:已经)?倒(?:掉|完|干净)|(?:把)?倒(?:掉|完|干净)(?:了|啦)?(?:滤纸水|润纸水|润脂水|分享壶里的水|壶里的水))(?:了|啦)?'),
        ('grounds_added', r'(?:把)?(?:咖啡粉|粉)(?:已经)?(?:加好|加完|加入好|加入|倒好|倒完|倒入好|倒入|放好|放入好|放入|加进去|倒进去|放进去)(?:滤杯(?:里|中)?|了)?(?:了|啦)?'),
        ('surface_low', r'(?:水面|水位)(?:已经)?(?:降下来了|降下去|降下|回落|下降)(?:了)?'),
        ('brew_finished', r'(?:(?:最后一滴|咖啡|滴滤)(?:已经)?(?:滴完|滴滤完成|滴完了|完成|结束)(?:可以出杯|出杯)?|(?:已经)?(?:滴滤完成|全部滴完|全都滴完|滴完了)(?:可以出杯|出杯)?)(?:了|啦|呢)?'),
    )
    for action, pattern in patterns:
        if re.fullmatch(pattern, text):
            return action, None
    pour_start_numbered = re.fullmatch(
        r'(?:(?:已经)?开始第([一二三四五12345])(?:轮|次|段)(?:注水|做水|水)?|第([一二三四五12345])(?:轮|次|段)(?:注水|做水|水)?(?:已经)?开始)(?:了|啦)?',
        text)
    if pour_start_numbered:
        token = pour_start_numbered.group(1) or pour_start_numbered.group(2)
        return 'pour_started', int(token) if token.isdigit() else '一二三四五'.index(token) + 1
    if phase in ('first_pour', 'next_pour', 'intermediate_wait') and re.fullmatch(
            r'(?:(?:已经)?(?:开始注水|起水|注水开始)|正在注水)(?:了|啦)?', text):
        return 'pour_started', (1 if phase == 'first_pour' else None)
    verb_first = re.fullmatch(
        r'(?:完成|冲完|注好|注完|住完|倒完|做完|做做完|做好)(?:了)?第([一二三四五12345])(?:轮|次|段)(?:水|注水|做水)?(?:了|啦)?', text)
    pouring = verb_first or re.fullmatch(
        r'第([一二三四五12345])(?:轮|次|段)(?:注水|做水|水)(?:我|我们)?(?:也)?(?:已经)?(?:注完|住完|倒完|做完|做好|完成|结束|停下|停水|停了|完了|完)(?:了|啦)?',
        text)
    if pouring:
        number = pouring.group(1)
        return 'pour_ended', int(number) if number.isdigit() else '一二三四五'.index(number) + 1
    if phase in ('first_pour', 'next_pour', 'pouring', 'confirm', 'intermediate_wait') and re.fullmatch(
            r'(?:(?:这些|全部|所有|三段|三轮)(?:的)?(?:注水|做水|水)(?:已经|都|全都|全部)?'
            r'|(?:注水|做水)(?:已经)?(?:都|全都|全部))'
            r'(?:做完|注完|住完|倒完|冲完|完成|结束)(?:了|啦)?', text):
        return 'all_pours_ended', None
    # Bare "架好了/加好了/放好了" is the dripper only while that step is current.
    # The same "加好了" later must not be read as placing the dripper.
    if phase in ('acquire', 'dripper') and re.fullmatch(r'(?:架好|加好|放好|放稳)(?:了|啦)?', text):
        return 'dripper_placed', None
    # "充好/冲好" is only a rinse completion while wetting paper. Later phases
    # use the same syllables for "the brew is ready".
    if phase in ('paper', 'rinse') and re.fullmatch(r'(?:充好|冲好)(?:了|啦)?|充完(?:了|啦)?', text):
        return 'paper_rinsed', None
    if phase in ('dripper', 'paper', 'rinse', 'discard_rinse') and re.fullmatch(
            r'(?:把)?(?:滤纸)?(?:已经)?(?:润湿|淋湿|打湿|冲湿|充湿)(?:好|了)?(?:滤纸)?(?:并|并且|而且|又|也)(?:把)?'
            r'(?:(?:滤纸水|润纸水|润脂水|分享壶里的水|壶里的水|水)(?:已经)?倒(?:掉|完|干净)'
            r'|倒(?:掉|完|干净)(?:了|啦)?(?:滤纸水|润纸水|润脂水|分享壶里的水|壶里的水|水))(?:了|啦)?', text):
        return 'prep_ready', None
    if phase in ('paper', 'rinse') and re.fullmatch(
            r'(?:把)?(?:(?:放好|放入|放进)(?:了|啦)?滤纸(?:并|并且|而且|也|又)(?:已经)?(?:润湿|淋湿|打湿|冲湿|充湿)(?:好|了|啦)?'
            r'|滤纸(?:已经)?(?:放好|放入|放进)(?:了|啦)?(?:并|并且|而且|也|又)(?:已经)?(?:润湿|淋湿|打湿|冲湿|充湿)(?:好|了|啦)?)',
            text):
        return 'paper_rinsed', None
    if phase in ('paper', 'rinse') and re.fullmatch(
            r'(?:把)?(?:(?:滤纸)?(?:已经)?(?:重拾|充实|冲石)(?:好了|好啦|完了|完啦|了|啦|好|完)'
            r'|滤纸(?:已经)?认识(?:好了|好啦|完了|完啦|了|啦|好|完)?'
            r'|认识(?:了|啦)?滤纸(?:了|啦)?)',
            text):
        return 'paper_rinsed', None
    if phase == 'discard_rinse' and re.fullmatch(r'(?:把水)?(?:已经)?倒(?:掉|完|干净)(?:了|啦)?', text):
        return 'rinse_prepared', None
    if phase == 'discard_rinse' and re.fullmatch(r'(?:(?:分享壶|滤杯|壶)的水)?倒好(?:了|啦)', text):
        return 'rinse_discarded', None
    generic = {'acquire': 'dripper_placed', 'dripper': 'dripper_placed', 'paper': 'paper_placed',
               'rinse': 'paper_rinsed', 'discard_rinse': 'rinse_prepared', 'grounds': 'grounds_added'}
    if phase in generic and re.fullmatch(
            r'(?:这一步|这步|这一部分|这部分|本次的这个)?(?:已经)?(?:做完|做好|弄好|完成|好)(?:这一步|这步|这一部分|这部分)?(?:了|啦)', text):
        return generic[phase], None
    if phase in generic and re.fullmatch(
            r'(?:这一步|这步|这一部分|这部分|本次的这个)?(?:已经)?(?:做完|做好|弄好|完成)(?:这一步|这步|这一部分|这部分)?', text):
        return generic[phase], None
    return None


def reliable_evidence(live, state):
    facts = state.get('observation')
    if not state.get('fresh') or not isinstance(facts, dict) or facts.get('visible') != 'clear':
        return {}
    rows = live.coach.history
    if not rows:
        return {}
    current = rows[-1]
    previous = rows[-2] if len(rows) > 1 else None
    continuous = (previous is not None and previous.visible == 'clear'
                  and not previous.discontinuity and not current.discontinuity
                  and 0 < current.t - previous.t <= 5)
    result = {}
    for field in ('apparatus', 'flow', 'assembly', 'paper_wetness', 'paper_fit',
                  'surface', 'finish', 'carafe_liquid', 'rinse_disposal'):
        value = facts.get(field)
        if value is None or value == 'unknown':
            continue
        score = current.confidence.get(field)
        scored = type(score) in (int, float) and math.isfinite(score) and score >= .8
        if scored or continuous and getattr(previous, field, None) == value:
            result[field] = value
    objects = facts.get('objects', {})
    for field, value in objects.items():
        if value in ('present', 'absent') and continuous and previous.objects.get(field) == value:
            result.setdefault('objects', {})[field] = value
    # The accepted current safety event must not be erased by weaker counters.
    if facts.get('scene_issue') in ('overflow', 'tipped'):
        result['scene_issue'] = facts['scene_issue']
    if facts.get('flow') == 'yes':
        result['flow'] = 'yes'
    return result


def next_instruction(coach):
    def amount(value):
        value=float(value)
        return str(int(value)) if value.is_integer() else ('%.2f' % value).rstrip('0').rstrip('.')

    def pour(number):
        number=max(1,min(int(number),coach.recipe.pours))
        ordinal=('一','二','三','四','五')[number-1]
        grams=amount(coach.recipe.pour_water_grams[number-1])
        target=amount(sum(coach.recipe.pour_water_grams[:number]))
        return ordinal,grams,target

    def flow(number):
        return ('让水流更大、更快地均匀注水' if number>=3 else
                f'用{coach.recipe.water_flow}均匀注水')

    phase = coach.phase.value
    pending = coach.pending_actions
    if getattr(coach, 'voice_preparation_pending', False):
        if not coach.quality_confirmed:
            return '咖啡粉已按你的确认记录，请确认滤纸已润湿并贴好，再开始注水。'
        if not coach.disposal_confirmed:
            return '咖啡粉已按你的确认记录，请确认润纸水已倒掉，再开始注水。'
        return '咖啡粉已按你的确认记录，请确认滤杯已放回壶口，再开始注水。'
    if phase in ('acquire', 'dripper'):
        return '请把滤杯放稳在分享壶上，放好后告诉我“滤杯放好了”。'
    if phase == 'paper':
        return '接着放入滤纸并撑开，放好后告诉我“滤纸放好了”。'
    if phase == 'rinse' or 'paper_checked' in pending:
        return '润湿并贴好滤纸，倒掉润纸水，再放回滤杯；全部完成后告诉我“滤纸润湿贴好了，润纸水倒掉了，滤杯放回去了”。'
    if phase == 'discard_rinse':
        if getattr(coach, 'disposal_confirmed', False) and not getattr(coach, 'dripper_returned', False):
            return '润纸水已倒掉，把滤杯放回分享壶口后告诉我。'
        return '倒掉润纸水并把滤杯放回壶口，完成后告诉我。'
    if phase == 'grounds':
        return f'接着加入{amount(coach.recipe.dose_grams)}克咖啡粉，整理平整后告诉我“咖啡粉加好了”。'
    if phase == 'first_pour':
        ordinal,grams,target=pour(1)
        return (f'使用{amount(coach.recipe.water_temperature_c)}°C热水，从粉床中心开始第{ordinal}段注水，'
                f'{flow(1)}；'
                f'本段注入{grams}克水，电子秤累计到{target}克时停水，再告诉我。')
    if phase == 'wait':
        return f'放下水壶，等屏幕上的{amount(coach.recipe.bloom_seconds)}秒闷蒸倒计时结束。'
    if phase == 'intermediate_wait':
        number=coach.pour_count+1
        ordinal,grams,target=pour(number)
        return (f'兼容模式下先等水位回落；然后第{ordinal}段{flow(number)}，'
                f'本段注入{grams}克水，'
                f'电子秤累计到{target}克时停水。')
    if phase == 'next_pour':
        number=coach.pour_count+1
        ordinal,grams,target=pour(number)
        return (f'接着进行第{ordinal}段注水，{flow(number)}；'
                f'本段注入{grams}克水，电子秤累计到{target}克时停水，再告诉我。')
    if phase == 'pouring':
        number=coach.pour_count
        ordinal,grams,target=pour(number)
        return (f'第{ordinal}段{flow(number)}，本段注入{grams}克水，'
                f'电子秤累计到{target}克时停水，再告诉我。')
    if phase in ('drawdown', 'confirm'):
        return (f'本杯共注入{amount(coach.recipe.total_water_grams)}克水，'
                f'总冲煮时间以{amount(coach.recipe.total_duration_seconds)}秒为目标；'
                '等最后一滴落完，告诉我“最后一滴滴完了”。')
    if phase == 'done':
        return '可以移开滤杯，把咖啡倒入杯中品尝了。'
    return '请告诉我你刚刚完成了哪一步。'
