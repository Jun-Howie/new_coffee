"""Actual first-pour evidence anchors preparation timing."""
import ast
import math
import time
from pathlib import Path
from types import SimpleNamespace

import pytest


def methods():
    tree=ast.parse((Path(__file__).parents[1]/'src/coffee_helper/server.py').read_text())
    live=next(n for n in tree.body if isinstance(n,ast.ClassDef) and n.name=='Live')
    names=('capture_first_pour','record_brew_timing')
    nodes=[n for n in live.body if isinstance(n,ast.FunctionDef) and n.name in names]
    scope={'math':math,'time':time}
    exec(compile(ast.Module(body=nodes,type_ignores=[]),'timing','exec'),scope)
    return scope


def live():
    records=[]
    obj=SimpleNamespace(first_pour_source_t=None,brew_timing_recorded=False,
        coach=SimpleNamespace(clock=40,phase=SimpleNamespace(value='done')),
        selected_bean={'id':'ethiopia_bensa_washed_74158'},
        log=lambda filename,row: records.append(row))
    return obj,records


def event(evidence,number=1,kind='pour',key='started'):
    return SimpleNamespace(evidence_t=evidence,payload={'number':number},kind=kind,key=key)


def test_first_pour_uses_source_evidence_once_despite_delayed_delivery():
    fn=methods()['capture_first_pour']
    obj,_=live()
    fn(obj,[event(None),event(float('nan')),event(45),event(8,number=2),event(10,kind='user_report'),event(12)])
    assert obj.first_pour_source_t==12
    obj.coach.clock=65
    fn(obj,[event(56)])
    assert obj.first_pour_source_t==12


@pytest.mark.parametrize('source,preparation,first,split',[
    ('camera',32,12,True),
    ('camera',32,None,False),
    ('replay',32,12,False),
    ('camera',10,12,False),
    ('camera',301,12,False),
    ('camera',float('nan'),12,False),
    ('camera',True,12,False),
])
def test_only_supported_split_is_recorded_and_total_always_survives(source,preparation,first,split):
    fn=methods()['record_brew_timing']
    obj,records=live()
    obj.first_pour_source_t=first
    value={'bean_id':'ethiopia_bensa_washed_74158','seconds':250,'source':source,'preparation_seconds':preparation}
    fn(obj,value)
    fn(obj,value)
    assert len(records)==1
    assert records[0]['seconds']==250
    assert ('preparation_seconds' in records[0])==split
    if split:
        assert records[0]['brewing_seconds']==218
        assert records[0]['first_pour_source_t']==12
