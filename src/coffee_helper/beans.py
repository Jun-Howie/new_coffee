"""Canonical tasting menu shared by the page and server session validation."""
import json
from pathlib import Path

BEANS = json.loads((Path(__file__).parent / 'static/beans.json').read_text())
BY_ID = {bean['id']: bean for bean in BEANS}


def selected_bean(identifier):
    if not isinstance(identifier, str) or identifier not in BY_ID:
        raise ValueError('请先选择本次冲煮的咖啡豆')
    return dict(BY_ID[identifier])
