import pytest

from coffee_helper import bean_dialogue
from coffee_helper.beans import BEANS, BREW_RECIPE, BY_ID, selected_bean
from coffee_helper.domain import Recipe
from coffee_helper.omni_brew_workflow import workflow_definition


WASHED = "ethiopia_bensa_washed_74158"
NATURAL = "ethiopia_bensa_natural_74158"
BRAZIL = "brazil_daterra_honey_yellow_catuai"


def test_document_catalog_is_the_only_three_bean_menu():
    assert [bean["id"] for bean in BEANS] == [WASHED, NATURAL, BRAZIL]
    assert [(bean["name"], bean["productName"]) for bean in BEANS] == [
        ("水洗埃塞俄比亚", "水洗埃塞俄比亚"),
        ("日晒埃塞俄比亚", "日晒埃塞俄比亚"),
        ("蜜处理巴西", "蜜处理巴西"),
    ]
    assert BY_ID[WASHED]["tastingNotes"] == ["柑橘", "柚子", "绿茶"]
    assert BY_ID[NATURAL]["tastingNotes"] == ["杏子", "甜橙", "红茶"]
    assert BY_ID[BRAZIL]["tastingNotes"] == ["果脯", "坚果"]
    with pytest.raises(ValueError):
        selected_bean("ethiopia_74110")


def test_shared_ethiopia_terms_never_pick_one_bean_by_accident():
    for text in ("我选埃塞俄比亚", "我想喝74158", "那就西达摩班莎"):
        chosen, _, _ = bean_dialogue.interpret(text)
        assert chosen is None


def test_document_origins_and_supplier_wording_are_preserved():
    assert (BY_ID[WASHED]["origin"], BY_ID[WASHED]["region"],
            BY_ID[WASHED]["producer"], BY_ID[WASHED]["variety"],
            BY_ID[WASHED]["altitude"]) == (
        "埃塞俄比亚", "西达摩省，班莎镇", "邦比处理站", "74158", "2000m+"
    )
    assert (BY_ID[NATURAL]["origin"], BY_ID[NATURAL]["region"],
            BY_ID[NATURAL]["producer"], BY_ID[NATURAL]["variety"],
            BY_ID[NATURAL]["altitude"]) == (
        "埃塞俄比亚", "西达摩省，班莎镇", "基拉卡处理站", "74158", "2200m+"
    )
    assert (BY_ID[BRAZIL]["origin"], BY_ID[BRAZIL]["region"],
            BY_ID[BRAZIL]["producer"], BY_ID[BRAZIL]["variety"],
            BY_ID[BRAZIL]["altitude"]) == (
        "巴西", "米纳斯吉拉斯州", "达特拉庄园", "黄卡杜艾", "1200m+"
    )
    # The source document itself contains this Chinese/English discrepancy.
    assert BY_ID[BRAZIL]["roastLevelRaw"] == "浅烘焙 Medium roasted"
    assert "发酵72h,然后" in BY_ID[WASHED]["description"]
    assert "发酵&干燥" in BY_ID[NATURAL]["description"]
    assert "果脯 ，红糖，坚果" in BY_ID[BRAZIL]["description"]


def test_document_recipe_is_shared_and_unambiguous():
    assert all(bean["brewRecipe"] == BREW_RECIPE for bean in BEANS)
    assert BREW_RECIPE["doseGrams"] == 15
    assert BREW_RECIPE["waterTemperatureC"] == 90
    assert BREW_RECIPE["totalWaterGrams"] == 240
    assert BREW_RECIPE["maxBrewSeconds"] == 150
    assert BREW_RECIPE["grind"] == "细研磨"
    assert BREW_RECIPE["waterFlow"] == "大水流"
    assert BREW_RECIPE["dripper"] == "V60陶瓷滤杯"
    assert BREW_RECIPE["filterPaper"] == "Mola低速滤纸"
    assert BREW_RECIPE["bloomSeconds"] == 20
    assert BREW_RECIPE["waitBetweenPours"] is False
    assert [step["waterGrams"] for step in BREW_RECIPE["pourSchedule"]] == [50, 120, 70]
    assert [step["cumulativeWaterGrams"] for step in BREW_RECIPE["pourSchedule"]] == [50, 170, 240]


def test_runtime_recipe_and_native_workflow_follow_the_document():
    recipe = Recipe()
    assert recipe.pours == 3
    assert recipe.dose_grams == 15
    assert recipe.water_temperature_c == 90
    assert recipe.total_water_grams == 240
    assert recipe.pour_water_grams == (50, 120, 70)
    assert recipe.bloom_seconds == 20
    assert recipe.total_duration_seconds == 150
    assert recipe.wait_between_pours is False

    graph = workflow_definition()
    nodes = graph["flow"]["nodes"]
    assert "low_3" not in nodes
    assert nodes["pour_2"]["functions"][0]["transition_to"] == "start_pour_3"
    assert nodes["pour_3"]["functions"][0]["transition_to"] == "finish"
    text = "\n".join(
        message["content"]
        for node in nodes.values()
        for message in node.get("task_messages", [])
    )
    assert nodes["setup"]["task_messages"][0]["content"] == "放好分享壶，然后架上滤杯，我们马上开始冲煮。"
    for expected in ("15克", "50克", "120克", "170克", "70克", "240克", "20秒"):
        assert expected in text
