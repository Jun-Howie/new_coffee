from types import SimpleNamespace

from coffee_helper.server import Live


def test_render_receipts_record_browser_and_server_separately_without_changing_the_cup():
    rows = []
    live = SimpleNamespace(active=True, selected_bean={'id': 'ethiopia_bensa_washed_74158'},
                           bean_selection_revision=1, log=lambda name, row: rows.append((name, row)))
    receipt = {'bean_id': 'ethiopia_bensa_natural_74158', 'revision': 0, 'selected_count': 1,
               'checked': True, 'visible': True, 'label': '已选 杏子红茶'}
    Live.record_bean_card(live, receipt)
    Live.record_bean_card(live, receipt)
    Live.record_bean_card(live, {**receipt, 'selected_count': '1'})
    assert len(rows) == 1
    name, record = rows[0]
    assert name == 'selection.jsonl'
    assert (record['bean_id'], record['revision']) == ('ethiopia_bensa_natural_74158', 0)
    assert (record['server_bean'], record['server_revision']) == ('ethiopia_bensa_washed_74158', 1)
    assert live.selected_bean['id'] == 'ethiopia_bensa_washed_74158'
