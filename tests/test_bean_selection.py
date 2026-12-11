import asyncio
import secrets
from fastapi.testclient import TestClient
from coffee_helper import server
from coffee_helper.auth import AuthStore
from coffee_helper.beans import BEANS, BREW_RECIPE, selected_bean


def test_supplier_catalog_and_shared_recipe_are_canonical():
    assert [(bean['id'], bean['name'], bean['productName']) for bean in BEANS] == [
        ('ethiopia_bensa_washed_74158', '水洗埃塞俄比亚', '水洗埃塞俄比亚'),
        ('ethiopia_bensa_natural_74158', '日晒埃塞俄比亚', '日晒埃塞俄比亚'),
        ('brazil_daterra_honey_yellow_catuai', '蜜处理巴西', '蜜处理巴西'),
    ]
    assert BREW_RECIPE['doseGrams'] == 15
    assert BREW_RECIPE['waterTemperatureC'] == 90
    assert BREW_RECIPE['totalWaterGrams'] == 240
    assert BREW_RECIPE['maxBrewSeconds'] == 150
    assert BREW_RECIPE['bloomSeconds'] == 20
    assert BREW_RECIPE['waitBetweenPours'] is False
    assert BREW_RECIPE['grind'] == '细研磨'
    assert BREW_RECIPE['waterFlow'] == '大水流'
    assert BREW_RECIPE['dripper'] == 'V60陶瓷滤杯'
    assert BREW_RECIPE['filterPaper'] == 'Mola低速滤纸'
    assert [pour['waterGrams'] for pour in BREW_RECIPE['pourSchedule']] == [50, 120, 70]
    assert [pour['cumulativeWaterGrams'] for pour in BREW_RECIPE['pourSchedule']] == [50, 170, 240]
    assert all(bean['brewRecipe'] == BREW_RECIPE for bean in BEANS)

    selected = selected_bean(BEANS[0]['id'])
    selected['brewRecipe']['pourSchedule'][0]['waterGrams'] = 999
    assert BEANS[0]['brewRecipe']['pourSchedule'][0]['waterGrams'] == 50

def test_selection_required_and_all_beans_are_retained(tmp_path, monkeypatch):
    monkeypatch.setattr(server, 'ROOT', tmp_path)
    monkeypatch.setattr(server, 'auth', AuthStore(tmp_path))
    password=secrets.token_urlsafe(24)
    server.auth.add_user('bean-test',password)
    with TestClient(server.app,base_url='https://testserver',headers={'Origin':'https://testserver'}) as client:
        login=client.post('/api/auth/login',json={'username':'bean-test','password':password})
        client.headers['X-CSRF-Token']=login.json()['csrf']
        assert client.get('/api/beans').json()['beans']==BEANS
        initial=len(server.http_lives)
        for value in (None, 'missing', {}, 1):
            result=client.post('/api/live/start',json={'bean_id':value})
            assert result.status_code==400
            assert len(server.http_lives)==initial
        for bean in BEANS:
            result=client.post('/api/live/start',json={'bean_id':bean['id']})
            assert result.status_code==200
            session=result.json()['session']
            live=server.http_lives[session].live
            assert live.selected_bean==bean
            assert result.json()['bean']==bean
            assert client.delete('/api/live/'+session).status_code==200

def test_websocket_gate(tmp_path, monkeypatch):
    monkeypatch.setattr(server, 'ROOT', tmp_path)
    monkeypatch.setattr(server, 'auth', AuthStore(tmp_path))
    password=secrets.token_urlsafe(24)
    server.auth.add_user('bean-test',password)
    with TestClient(server.app,base_url='https://testserver',headers={'Origin':'https://testserver'}) as client:
        login=client.post('/api/auth/login',json={'username':'bean-test','password':password})
        headers={'Origin':'https://testserver','Cookie':'coffee_session='+client.cookies.get('coffee_session')}
        for bean_id,expected in [(None,'error'),(BEANS[0]['id'],'ready')]:
            with client.websocket_connect('wss://testserver/ws',headers=headers) as ws:
                ws.send_json({'type':'start','csrf':login.json()['csrf'],'bean_id':bean_id})
                result=ws.receive_json()
                assert result['type']==expected
                if expected=='ready':
                    assert server.socket_lives[result['session']].selected_bean['id']==bean_id
                    ws.send_json({'type':'stop'})
