"""Read-only interpretation of the tasting menu before a brew is selected."""
import re
import secrets

from .beans import BEANS

OPENING = '今天想喝什么咖啡啊？'
CATALOG = '今天有三支：' + '、'.join(bean['name'] for bean in BEANS) + '。'
ALIASES = tuple(tuple(dict.fromkeys((
    bean['name'], bean['productName'], bean.get('productNameEn', ''), *(bean.get('aliases') or ()),
    *(('柑橘绿茶',) if bean['id'] == 'ethiopia_bensa_washed_74158'
      else ('杏子红茶',) if bean['id'] == 'ethiopia_bensa_natural_74158'
      else ('平衡坚果',) if bean['id'] == 'brazil_daterra_honey_yellow_catuai' else ())
))) for bean in BEANS)
PREFERENCES = (
    (0, ('柑橘', '柚子', '绿茶', '明亮', '清爽', '水洗')),
    (1, ('杏子', '杏桃', '甜橙', '红茶', '甜感', '日晒')),
    (2, ('果脯', '坚果', '红糖', '低酸', '平衡', '蜜处理')),
)
ETHIOPIA_CLARIFICATION = (
    '有水洗埃塞俄比亚和日晒埃塞俄比亚，请选择水洗或日晒。'
)


def interpret(text, proposed=None):
    """Return an explicit choice, optional recommendation, and a spoken response."""
    if not isinstance(text, str) or not text.strip():
        return None, None, OPENING
    text = text.strip()
    if re.search(r'[“”"「」《》]|他说|她说|你说|如果|假如|以后|等会|明天|先别|不要|不想|不喝|不选|不需要|没选|还没', text):
        return None, None, fallback(text)
    text = (text.replace('埃塞阿比亚', '埃塞俄比亚').replace('爱塞俄比亚', '埃塞俄比亚').replace('艾塞俄比亚', '埃塞俄比亚')
            .replace('水洗爱塞', '水洗埃塞').replace('水洗艾塞', '水洗埃塞').replace('水喜埃塞', '水洗埃塞')
            .replace('日晒爱塞', '日晒埃塞').replace('日晒艾塞', '日晒埃塞').replace('日哂埃塞', '日晒埃塞')
            .replace('密处理', '蜜处理').replace('秘处理', '蜜处理').replace('米处理', '蜜处理').replace('秘鲁里', '蜜处理')
            .replace('第一碗', '第一款').replace('第一罐', '第一款')
            .replace('第二碗', '第二款').replace('第二罐', '第二款')
            .replace('第三碗', '第三款').replace('第三罐', '第三款'))
    text = re.sub(
        r'(?<![和跟与或])(?<!还是)(?<!或者)水洗(?:处理)?(?:的|那[支只款个]|这[支只款个])?埃塞(?:俄比亚)?',
        '水洗埃塞俄比亚', text)
    text = re.sub(r'埃塞(?:俄比亚)?(?:的)?水洗(?:处理)?', '水洗埃塞俄比亚', text)
    text = re.sub(
        r'(?<![和跟与或])(?<!还是)(?<!或者)日晒(?:处理)?(?:的|那[支只款个]|这[支只款个])?埃塞(?:俄比亚)?',
        '日晒埃塞俄比亚', text)
    text = re.sub(r'埃塞(?:俄比亚)?(?:的)?日晒(?:处理)?', '日晒埃塞俄比亚', text)
    text = re.sub(
        r'(?<![和跟与或])(?<!还是)(?<!或者)蜜处理(?:的|那[支只款个]|这[支只款个])?巴西',
        '蜜处理巴西', text)
    text = re.sub(r'巴西(?:的)?蜜处理', '蜜处理巴西', text)
    folded = text.casefold()
    ids = [index for index, names in enumerate(ALIASES)
           if any(name and name.casefold() in folded for name in names)]
    if (not ids and re.search(r'埃塞(?:俄比亚)?|西达摩|班莎|74158|七四一五八', text)
            and not re.search(r'水洗|日晒|柑橘绿茶|杏子红茶|邦比|基拉卡|washed|natural|第一|第二|一号|二号',
                              text, re.IGNORECASE)):
        return None, None, ETHIOPIA_CLARIFICATION
    question = bool(re.search(r'[?？]|怎么样|什么|哪|区别|介绍|推荐|好喝|适合|有没有|能不能', text))
    if len(ids) == 1 and not question:
        index = ids[0]
        aliases = '|'.join(re.escape(name) for name in sorted(ALIASES[index], key=len, reverse=True))
        direct = (r'(?:(?:嗯|啊|哦|噢|诶|欸|呃|哈|好(?:的|呀|啊|嘞)?|对(?:的)?|是(?:的)?|行(?:的)?|可以|那么|那)[，,、\s]*)*'
                  r'(?:我们|咱们|我)?(?:今天|这次|这回|现在)?(?:就)?'
                  r'(?:想喝|想选|想要|想试试|想尝尝|想试一下|想尝一下|选择|选用|要|选|来|喝|冲|试试|试一下|尝尝|尝一下)?'
                  r'(?:这个|这支|这款|一杯|一支|一款|一包)?'
                  r'(?:' + aliases + r')(?:(?:吧|啊|呀)?[，,、的\s]*(?:' + aliases + r'))?'
                  r'(?:这支|这款|这个)?(?:的)?(?:咖啡豆|豆子|咖啡|这支|这款)?(?:吧|啊|呀|啦|嘞|就好|好了|了)?[。！!]*')
        if re.fullmatch(direct, text, re.IGNORECASE):
            return BEANS[index]['id'], None, None
    if proposed and re.fullmatch(r'(?:好[的啊]?[,，]?)?(?:就)?(?:这支|这款|这个|它)(?:吧|了|可以)?[。！!]*|(?:好|好的|可以|就这样)[。！!]*', text):
        return proposed, None, None
    if len(ids) > 1:
        return None, None, '这几支都可以，你想选哪一支？直接告诉我豆名就好。'
    if len(ids) == 1:
        bean = BEANS[ids[0]]
        return None, bean['id'], bean['name']+'有'+ '、'.join(bean['tastingNotes'])+'风味。想试这支吗？'
    matches = [index for index, names in PREFERENCES if any(name in text for name in names)]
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
    return bool(proposal and re.search(
                r'咖啡|豆|推荐|风味|柑橘|柚子|绿茶|杏子|杏桃|甜橙|红茶|果脯|坚果|红糖|低酸|平衡', text)
                and not re.search(r'不(?:想|要)?喝|不选|先别|不需要|累|疲惫|难过|被哄|休息|歇|香草丝绒', text))


PLAYFUL_REFUSAL = '你他妈故意来找茬是不是？信不信我找一车牛来弄你丫的！'


BREW_OPENING = '放好分享壶，然后架上滤杯，我们马上开始冲煮。'
SETUP_OPENING = '放好分享壶，然后架上滤杯，我们马上开始冲煮。'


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
