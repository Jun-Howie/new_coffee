"""Completion timing is client-reported evidence and cannot advance a brew."""
import ast
import math
import time
from pathlib import Path
from types import SimpleNamespace


def recorder():
    tree=ast.parse((Path(__file__).parents[1]/'src/coffee_helper/server.py').read_text())
    live=next(node for node in tree.body if isinstance(node,ast.ClassDef) and node.name=='Live')
    method=next(node for node in live.body if isinstance(node,ast.FunctionDef) and node.name=='record_brew_timing')
    namespace={'math':math,'time':time}
    exec(compile(ast.Module(body=[method],type_ignores=[]),'record_brew_timing','exec'),namespace)
    return namespace['record_brew_timing']


def test_timing_requires_completed_selected_brew_and_records_once():
    records=[]
    live=SimpleNamespace(brew_timing_recorded=False,coach=SimpleNamespace(phase=SimpleNamespace(value='wait')),
                         selected_bean={'id':'ethiopia_bensa_washed_74158'},log=lambda file,value:records.append((file,value)))
    record=recorder()
    valid={'bean_id':'ethiopia_bensa_washed_74158','seconds':245.8,'source':'camera'}
    record(live,valid)
    assert not records
    live.coach.phase.value='done'
    for changed in ({'seconds':float('nan')},{'seconds':True},{'seconds':-1},{'seconds':86401},
                    {'source':'unknown'},{'bean_id':'other'}):
        record(live,{**valid,**changed})
    assert not records
    record(live,valid)
    record(live,valid)
    assert len(records)==1
    assert records[0][1]['seconds']==245.8
    assert records[0][1]['reported_by']=='client'
    assert live.coach.phase.value=='done'
