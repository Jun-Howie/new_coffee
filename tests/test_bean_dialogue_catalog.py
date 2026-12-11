import pytest

from coffee_helper import bean_dialogue
from coffee_helper.beans import BEANS


@pytest.mark.parametrize(('spoken_name', 'expected_id'), [
    ('我选柑橘绿茶', 'ethiopia_bensa_washed_74158'),
    ('我想喝水洗埃塞俄比亚', 'ethiopia_bensa_washed_74158'),
    ('我想喝水洗的埃塞俄比亚', 'ethiopia_bensa_washed_74158'),
    ('我想喝水洗的埃塞', 'ethiopia_bensa_washed_74158'),
    ('我想喝埃塞俄比亚水洗', 'ethiopia_bensa_washed_74158'),
    ('来一杯邦比处理站', 'ethiopia_bensa_washed_74158'),
    ('我选杏子红茶', 'ethiopia_bensa_natural_74158'),
    ('我想喝日晒埃塞俄比亚', 'ethiopia_bensa_natural_74158'),
    ('我想喝日晒的埃塞俄比亚', 'ethiopia_bensa_natural_74158'),
    ('我想喝埃塞俄比亚日晒', 'ethiopia_bensa_natural_74158'),
    ('来一杯基拉卡处理站', 'ethiopia_bensa_natural_74158'),
    ('我选平衡坚果', 'brazil_daterra_honey_yellow_catuai'),
    ('我想喝蜜处理巴西', 'brazil_daterra_honey_yellow_catuai'),
    ('我想喝蜜处理的巴西', 'brazil_daterra_honey_yellow_catuai'),
    ('我想喝巴西蜜处理', 'brazil_daterra_honey_yellow_catuai'),
    ('来一杯达特拉庄园', 'brazil_daterra_honey_yellow_catuai'),
    ('嗯，第一款吧。', 'ethiopia_bensa_washed_74158'),
    ('啊，第二款吧。', 'ethiopia_bensa_natural_74158'),
    ('行，第三款。', 'brazil_daterra_honey_yellow_catuai'),
    ('嗯，水洗埃塞俄比亚吧。', 'ethiopia_bensa_washed_74158'),
    ('哦，蜜处理巴西吧。', 'brazil_daterra_honey_yellow_catuai'),
])
def test_canonical_aliases_select_exactly_one_bean(spoken_name, expected_id):
    assert bean_dialogue.interpret(spoken_name) == (expected_id, None, None)


@pytest.mark.parametrize('shared_name', [
    '埃塞', '埃塞俄比亚', '西达摩', '班莎', '74158',
])
def test_shared_ethiopia_terms_never_select_one_bean(shared_name):
    selected, proposed, reply = bean_dialogue.interpret('我想喝' + shared_name)
    assert selected is None
    assert proposed is None
    assert reply == '有水洗埃塞俄比亚和日晒埃塞俄比亚，请选择水洗或日晒。'


@pytest.mark.parametrize(('preference', 'expected_id'), [
    ('我喜欢柚子和绿茶的调性，推荐一支', 'ethiopia_bensa_washed_74158'),
    ('我喜欢杏桃和红茶的调性，推荐一支', 'ethiopia_bensa_natural_74158'),
    ('我想要低酸、坚果调性的咖啡', 'brazil_daterra_honey_yellow_catuai'),
])
def test_document_flavors_propose_the_matching_bean(preference, expected_id):
    selected, proposed, reply = bean_dialogue.interpret(preference)
    assert selected is None
    assert proposed == expected_id
    assert next(bean['name'] for bean in BEANS if bean['id'] == expected_id) in reply
