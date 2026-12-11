"""Canonical tasting menu shared by the page and server session validation."""
from copy import deepcopy
import json
from pathlib import Path

BEANS = json.loads((Path(__file__).parent / 'static/beans.json').read_text(encoding='utf-8'))
BY_ID = {bean['id']: bean for bean in BEANS}
_RECIPES = [bean.get('brewRecipe') for bean in BEANS]
if len(BEANS) != 3 or len(BY_ID) != len(BEANS):
    raise ValueError('咖啡豆目录必须恰好包含三款且 id 不得重复')
if any(not isinstance(recipe, dict) for recipe in _RECIPES) or any(
        recipe != _RECIPES[0] for recipe in _RECIPES[1:]):
    raise ValueError('三款咖啡豆必须使用同一份权威冲煮配方')
BREW_RECIPE = deepcopy(_RECIPES[0])


def selected_bean(identifier):
    if not isinstance(identifier, str) or identifier not in BY_ID:
        raise ValueError('请先选择本次冲煮的咖啡豆')
    return deepcopy(BY_ID[identifier])
