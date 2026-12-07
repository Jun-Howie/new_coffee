"""Read-only interpretation of the tasting menu before a brew is selected."""
import re
import secrets

from .beans import BEANS

OPENING = '今天想喝什么咖啡啊？'
CATALOG = '今天有三支：埃塞俄比亚耶加雪啡、云南孟连卡蒂姆、哥伦比亚圣洁庄园卡杜拉。'
ALIASES = (
    ('埃塞俄比亚', '埃塞', '耶加雪啡', '耶加', '74110', '七四一一零', '第一支', '第一款', '第一种', '第1支', '第1款', '第1种', '一号', '1号'),
    ('云南', '云南孟连', '孟连', '卡蒂姆', '第二支', '第二款', '第二种', '第2支', '第2款', '第2种', '二号', '2号'),
    ('哥伦比亚', '哥伦比亚圣洁庄园', '哥伦', '圣洁庄园', '卡杜拉', '第三支', '第三款', '第三种', '第3支', '第3款', '第3种', '三号', '3号'),
)
ALIASES = tuple((bean['name'], *names) for bean, names in zip(BEANS, ALIASES))


def interpret(text, proposed=None):
    """Return an explicit choice, optional recommendation, and a spoken response."""
    if not isinstance(text, str) or not text.strip():
        return None, None, OPENING
    text = text.strip()
    if re.search(r'[“”"「」《》]|他说|她说|你说|如果|假如|以后|等会|明天|先别|不要|不想|不喝|不选|不需要|没选|还没', text):
        return None, None, fallback(text)
    ids = [index for index, names in enumerate(ALIASES) if any(name in text for name in names)]
    question = bool(re.search(r'[?？]|怎么样|什么|哪|区别|介绍|推荐|好喝|适合|有没有|能不能', text))
    if len(ids) == 1 and not question:
        index = ids[0]
        aliases = '|'.join(re.escape(name) for name in sorted(ALIASES[index], key=len, reverse=True))
        direct = (r'(?:那|好[的啊]?[,，]?)?(?:我)?(?:就)?'
                  r'(?:想喝|想选|想要|要|选|来|喝|试试|尝尝)?(?:一杯|一支|一款)?'
                  r'(?:' + aliases + r')(?:咖啡豆|咖啡|这支|这款)?(?:吧|啊|呀|就好|好了|了)?[。！!]*')
        if re.fullmatch(direct, text):
            return BEANS[index]['id'], None, None
    if proposed and re.fullmatch(r'(?:好[的啊]?[,，]?)?(?:就)?(?:这支|这款|这个|它)(?:吧|了|可以)?[。！!]*|(?:好|好的|可以|就这样)[。！!]*', text):
        return proposed, None, None
    if len(ids) > 1:
        return None, None, '这几支都可以，你想选哪一支？直接告诉我豆名就好。'
    if len(ids) == 1:
        bean = BEANS[ids[0]]
        return None, bean['id'], bean['name']+'有'+ '、'.join(bean['tastingNotes'])+'风味。想试这支吗？'
    preferences = [(0, ('莓果', '果香', '樱桃', '蔓越莓')), (1, ('花香', '茶香', '绿茶', '白兰花')), (2, ('可可', '巧克力', '红糖', '黄桃'))]
    matches = [index for index, names in preferences if any(name in text for name in names)]
    if len(matches) == 1:
        bean = BEANS[matches[0]]
        return None, bean['id'], '可以试试'+bean['name']+'，它有'+ '、'.join(bean['tastingNotes'])+'风味。今天选这支吗？'
    return None, None, fallback(text)


def fallback(text, context=()):
    """Keep a failed interpretation in the user's conversation, without a choice."""
    if re.search(r'不(?:想|要)?喝|先不(?:选|喝)|不想(?:选|要)|先别|不需要|今天不喝|不喝了', text):
        return '当然可以呀，不想喝就不喝。咱们坐会儿也行。'
    feelings=re.sub(r'(?:不|没(?:有)?)(?:太|很|觉得)?(?:累|疲惫)', '', text)
    if re.search(r'累|疲惫|难过|不开心|被哄|歇|休息|缓缓', feelings):
        return '听起来今天挺累的。先歇会儿，咱不急。'
    if '香草丝绒' in text:
        return '香草丝绒，听起来是想来点甜甜的安慰呀。这次体验里做不了这杯，咱可以先聊会儿。'
    if re.search(r'聊|陪|为什么|兄弟|^(?:好|好的|嗯|行|可以)[。！!]*$', text) and context:
        return '我在呢，咱们慢慢聊。'
    if re.search(r'有哪些|有什么|豆单|菜单|介绍.*豆|推荐.*豆', text):
        return CATALOG+'可以慢慢挑。'
    return '刚才那句我没太听明白，能再说一遍吗？'


def conversation_reply(candidate, text, context=()):
    """Keep short model replies within the capabilities of this experience."""
    if (not isinstance(candidate, str) or not candidate.strip() or len(candidate) > 180
            or re.search(r'[<>]|今天有三支|(?:想喝|想选|选哪|喝哪).*(?:果香|花香|哪支|哪款)', candidate)
            or re.search(r'(?:已经|马上|这就|我来|我给你|给你)(?:为你|给你|帮你)?(?:下单|点好|安排|冲好|做好|准备好|做一杯|泡一杯|来一杯)|(?:我来|我|给你)(?:给你|为你|帮你)?点一杯|已(?:为你|帮你)?(?:点|下单|选好)|香草丝绒(?:当然)?(?:有售|有卖|有|现货)|(?:我|帮你|给你|为你)(?:帮你|给你|为你)?端过来|(?:我给你|帮你|为你)(?:调|点|做|泡)一杯|看(?:你|起来你).*(?:累|疲)', candidate)):
        return fallback(text, context)
    return candidate.strip()


def safe_fallback_proposal(text, proposal):
    """A known coffee preference can survive a model outage; a refusal cannot."""
    return bool(proposal and re.search(r'咖啡|豆|推荐|风味|果香|花香|茶香|可可|巧克力', text)
                and not re.search(r'不(?:想|要)?喝|不选|先别|不需要|累|疲惫|难过|被哄|休息|歇|香草丝绒', text))


PLAYFUL_REFUSAL = '你他妈故意来找茬是不是？信不信我找一车牛来弄你丫的！'


BREW_OPENING = '别管桌上其他家伙事儿，先把玻璃分享壶放稳，再把白色滤杯稳稳架在壶口，咱们马上开冲！'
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
        BREW_OPENING,
        f'别看说明书啦，咱先打个赌，一滴糖不加，一起试着把这支豆子的{flavor}和甜感冲出来。'
        '你平时喝咖啡是怕酸还是怕苦？' + SETUP_OPENING,
        '上场前先验验货，我说话时你随时可以插嘴，咖啡问题尽管问，咱们边聊边冲。'
        + SETUP_OPENING,
        '新手有个容易踩的坑：润完滤纸忘了倒掉壶里的水。今天我陪你盯着步骤，'
        '该停水就提醒你，有问题随时张嘴问。' + SETUP_OPENING,
    )
    return '好，今天选' + bean['name'] + '。' + secrets.choice(openings)


def playful_refusal(text, context, used=False):
    """Allow one light joke after consecutive, explicitly playful refusals."""
    if used or not context or context[-1].get('intent') != 'decline':
        return False
    previous = context[-1].get('user', '')
    refusal = r'(?:不(?:想|要)?喝|不喝了)(?:点|一杯)?咖啡|咖啡(?:我)?(?:不喝|不要喝|不想喝)'
    serious = r'真的|说真的|胃疼|胃痛|生病|认真|别(?:劝|开玩笑|闹)|不要(?:劝|开玩笑)|不舒服|身体|心悸|过敏|睡不着|失眠|怀孕|医[生嘱]|累|疲惫|难过|伤心|休息'
    return bool(re.search(refusal, previous) and re.search(refusal, text)
                and re.search(r'兄弟|哥们|哈哈|嘿嘿|逗你|开玩笑', text)
                and not re.search(serious, previous + text))
