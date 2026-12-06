"""Final ASR logging observes the existing wire without changing its output."""
from types import SimpleNamespace

import pytest

from coffee_helper.rtc_openplatform import Adapter, MAX_TRANSCRIPT, ProtocolError
from coffee_helper.rtc_relay import audit_bean_transcript


def test_user_fragments_are_logged_once_when_finalized():
    captured = []
    observed = Adapter('https://app.example/observation', on_transcript=captured.append)
    baseline = Adapter('https://app.example/observation')
    chunks = [{'role': 'user', 'content': '想喝'}, {'role': 'user', 'content': '云南那支。'}]
    assert observed.chat(chunks) == baseline.chat(chunks)
    assert captured == []
    assert observed.flush() == baseline.flush()
    assert captured == ['想喝云南那支。']
    assert observed.flush() == []
    assert captured == ['想喝云南那支。']


def test_speaker_change_finalizes_only_user_text():
    captured = []
    adapter = Adapter('https://app.example/observation', on_transcript=captured.append)
    adapter.chat([{'role': 'user', 'content': '第二款吧。'}])
    adapter.chat([{'role': 'assistant', 'content': '好，选第二款。'}])
    adapter.flush()
    assert captured == ['第二款吧。']


def test_observer_failure_preserves_final_wire_message():
    def broken(_):
        raise OSError('unavailable log directory')

    adapter = Adapter('https://app.example/observation', on_transcript=broken)
    baseline = Adapter('https://app.example/observation')
    for value in (adapter, baseline):
        value.chat([{'role': 'user', 'content': '我还没选好。'}])
    assert adapter.flush() == baseline.flush()


def test_oversized_transcript_is_rejected_before_logging():
    captured = []
    adapter = Adapter('https://app.example/observation', on_transcript=captured.append)
    with pytest.raises(ProtocolError):
        adapter.chat([{'role': 'user', 'content': 'x' * (MAX_TRANSCRIPT + 1)}])
    assert captured == []


@pytest.mark.parametrize('active,experience,choosing,expected', [
    (True, True, True, 1),
    (False, True, True, 0),
    (True, False, True, 0),
    (True, True, False, 0),
])
def test_relay_audit_requires_current_pending_experience(active, experience, choosing, expected):
    records = []
    live = SimpleNamespace(active=active, experience=experience, choosing_bean=choosing,
                           epoch=2, log_bean_dialogue=lambda *args, **kwargs: records.append((args, kwargs)))
    audit_bean_transcript(live, '想喝花香的。')
    assert len(records) == expected
    if records:
        assert records[0] == (('asr_transcript',), {
            'transcript': '想喝花香的。', 'source': 'rtc', 'epoch': 2,
        })


def test_relay_audit_accepts_legacy_test_objects():
    audit_bean_transcript(SimpleNamespace(), '什么豆子？')
    audit_bean_transcript(SimpleNamespace(active=True, experience=True, choosing_bean=True), '什么豆子？')
