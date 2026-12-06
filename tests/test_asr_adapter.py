"""Focused in-process checks; no model, network, GPU or media files needed."""
import importlib.util
from pathlib import Path
import threading
from types import SimpleNamespace
from unittest.mock import Mock

from fastapi.testclient import TestClient
import pytest

from test_voice import malformed_wavs, wav_bytes

source = Path(__file__).resolve().parents[1] / 'services/asr_server.py'
spec = importlib.util.spec_from_file_location('coffee_asr', source)
asr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(asr)


class Engine:
    def __init__(self):
        self.calls = 0

    def transcribe(self, audio, **kwargs):
        self.calls += 1
        assert kwargs == {'language': 'zh', 'beam_size': 1}
        return iter([SimpleNamespace(text='你好，咖啡。' * 200)]), None


def send(client, raw=b'OggSvoice', mime='audio/ogg', **fields):
    return client.post('/v1/audio/transcriptions',
                       data={'model': asr.MODEL, 'language': 'zh'} | fields,
                       files={'file': ('blob', raw, mime)})


@pytest.mark.parametrize('hotwords,expected', [
    (None, {}),
    ('', {}),
    (' \t\n ', {}),
    ('  咖啡豆\t埃塞俄比亚\n肯尼亚 注水 闷蒸 手冲 产区  ',
     {'hotwords': '咖啡豆 埃塞俄比亚 肯尼亚 注水 闷蒸 手冲 产区'}),
    ('豆' * 200, {'hotwords': '豆' * 200}),
])
def test_hotwords_forwarded_only_when_nonempty(hotwords, expected):
    audio = [0] * 160
    engine = Mock()
    engine.transcribe.return_value = (iter([SimpleNamespace(text='咖啡豆')]), None)
    options = {} if hotwords is None else {'hotwords': hotwords}
    with TestClient(asr.create_app(engine, lambda raw: audio, **options)) as client:
        reply = send(client)
    assert reply.status_code == 200
    assert reply.json() == {'text': '咖啡豆'}
    engine.transcribe.assert_called_once_with(audio, language='zh', beam_size=1, **expected)


def test_hotwords_length_rejected_before_inference():
    engine = Mock()
    with pytest.raises(asr.argparse.ArgumentTypeError, match='200 characters'):
        asr.create_app(engine, hotwords='豆' * 201)
    engine.transcribe.assert_not_called()


@pytest.mark.parametrize('device,compute', [(None, 'int8'), ('cpu', 'int8'),
                                          ('cuda', 'int8_float16')])
def test_cli_device_selection(monkeypatch, tmp_path, device, compute):
    import sys

    for name in ('model.bin', 'config.json', 'tokenizer.json', 'preprocessor_config.json'):
        (tmp_path / name).touch()
    engine, serve = Mock(), Mock()
    monkeypatch.setitem(sys.modules, 'faster_whisper', SimpleNamespace(WhisperModel=engine))
    monkeypatch.setitem(sys.modules, 'uvicorn', SimpleNamespace(run=serve))
    argv = ['asr_server.py', '--model-dir', str(tmp_path), '--hotwords', '咖啡豆 肯尼亚']
    monkeypatch.setattr(sys, 'argv', argv + (['--device', device] if device else []))
    asr.main()
    engine.assert_called_once_with(str(tmp_path.resolve()), device=device or 'cpu',
                                   compute_type=compute, local_files_only=True)
    assert serve.call_args.kwargs == dict(host='127.0.0.1', port=50408, workers=1,
                                         access_log=False)


def test_cli_rejects_invalid_device(monkeypatch):
    import sys

    monkeypatch.setattr(sys, 'argv', ['asr_server.py', '--model-dir', '/unused',
                                     '--device', 'other'])
    with pytest.raises(SystemExit) as error:
        asr.main()
    assert error.value.code == 2


def test_cli_rejects_oversized_hotwords(monkeypatch, capsys):
    import sys

    monkeypatch.setattr(sys, 'argv', ['asr_server.py', '--model-dir', '/unused',
                                     '--hotwords', '豆' * 201])
    with pytest.raises(SystemExit) as error:
        asr.main()
    assert error.value.code == 2
    assert '200 characters' in capsys.readouterr().err


@pytest.mark.parametrize('raw,mime', [
    (b'OggSvoice', 'audio/ogg'), (b'\x1a\x45\xdf\xa3voice', 'audio/webm'),
    (b'\x00\x00\x00\x18ftypvoice', 'audio/mp4'),
])
def test_containers_and_bounded_transcript(raw, mime):
    engine = Engine()

    def decoder(blob):
        assert blob == raw and isinstance(blob, bytes)
        return [0] * 160

    with TestClient(asr.create_app(engine, decoder)) as client:
        reply = send(client, raw, mime)
        assert reply.status_code == 200
        assert reply.json() == {'text': ('你好，咖啡。' * 200)[:500]}
        assert engine.calls == 1


@pytest.mark.parametrize('raw,mime,fields,status', [
    (b'', 'audio/ogg', {}, 413),
    (b'OggS' + b'x' * asr.MAX_UPLOAD, 'audio/ogg', {}, 413),
    (b'OggSvoice', 'audio/wav', {}, 400),
    (b'OggSvoice', 'audio/x-wav', {}, 415),
    (b'invalid', 'audio/ogg', {}, 400),
    (b'OggSvoice', 'audio/ogg', {'model': 'other'}, 400),
    (b'OggSvoice', 'audio/ogg', {'language': 'en'}, 400),
])
def test_invalid_uploads_never_decode(raw, mime, fields, status):
    def decoder(blob):
        pytest.fail('Invalid upload reached decoder')

    with TestClient(asr.create_app(Engine(), decoder)) as client:
        assert send(client, raw, mime, **fields).status_code == status


@pytest.mark.parametrize('frames', [1, 3200, 192000])
def test_wav_upload_and_unchanged_inference_options(frames):
    raw = wav_bytes(frames=frames)
    engine = Engine()

    def decoder(blob):
        assert blob == raw
        return [0] * frames

    with TestClient(asr.create_app(engine, decoder)) as client:
        assert send(client, raw, 'audio/wav').status_code == 200
    assert engine.calls == 1


@pytest.mark.parametrize('raw', malformed_wavs())
def test_malformed_wav_rejected_before_decode_and_inference(raw):
    decoder = Mock(side_effect=AssertionError('Invalid WAV reached decoder'))
    engine = Engine()
    with TestClient(asr.create_app(engine, decoder)) as client:
        assert send(client, raw, 'audio/wav').status_code == 400
    decoder.assert_not_called()
    assert engine.calls == 0


@pytest.mark.parametrize('mime', ['audio/webm', 'audio/ogg', 'audio/mp4'])
@pytest.mark.parametrize('raw', [wav_bytes(), wav_bytes()[:-2]])
def test_disguised_wav_rejected_before_decode(mime, raw):
    decoder = Mock(side_effect=AssertionError('Invalid WAV reached decoder'))
    with TestClient(asr.create_app(Engine(), decoder)) as client:
        assert send(client, raw, mime).status_code == 400
    decoder.assert_not_called()


@pytest.mark.parametrize('samples,status', [(0, 400), (192000, 200),
                                         (195200, 200), (196001, 400)])
def test_duration_before_inference(samples, status):
    engine = Engine()
    with TestClient(asr.create_app(engine, lambda raw: [0] * samples)) as client:
        assert send(client).status_code == status
    assert engine.calls == (1 if status == 200 else 0)


def test_malformed_and_total_body_limit():
    with TestClient(asr.create_app(Engine(), lambda raw: [0])) as client:
        assert client.post('/v1/audio/transcriptions', content=b'bad',
                           headers={'Content-Type': 'multipart/form-data; boundary=x'}).status_code == 400
        assert client.post('/v1/audio/transcriptions', content=b'x' * (asr.MAX_BODY + 1),
                           headers={'Content-Type': 'multipart/form-data; boundary=x'}).status_code == 413
        assert client.post('/v1/audio/transcriptions', json={}).status_code == 415


def test_busy_rejected_and_failure_releases_lock():
    started, release = threading.Event(), threading.Event()
    results = []

    def decoder(raw):
        started.set()
        assert release.wait(5)
        raise ValueError('Private decoder detail')

    with TestClient(asr.create_app(Engine(), decoder)) as client:
        thread = threading.Thread(target=lambda: results.append(send(client)))
        thread.start()
        try:
            assert started.wait(5)
            assert send(client).status_code == 429
        finally:
            release.set()
            thread.join(5)
        assert not thread.is_alive()
        assert results[0].status_code == 400
        assert 'Private' not in results[0].text
        assert send(client).status_code == 400


def test_decoder_stops_before_long_media_is_fully_read(monkeypatch):
    import sys

    class Output:
        samples = 16000

        def to_ndarray(self):
            return SimpleNamespace(reshape=lambda size: [])

    class Container:
        streams = SimpleNamespace(audio=[object()])

        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def decode(self, **kwargs):
            for _ in range(13):
                yield object()
            pytest.fail('Decoded past duration bound')

    monkeypatch.setitem(sys.modules, 'av', SimpleNamespace(
        open=lambda source: Container(),
        AudioResampler=lambda **kwargs: SimpleNamespace(resample=lambda frame: [Output()])))
    monkeypatch.setitem(sys.modules, 'numpy', SimpleNamespace(
        concatenate=lambda chunks: pytest.fail('Long audio reached concatenation')))
    with pytest.raises(asr.HTTPException, match='12-second'):
        asr.decode_audio(b'OggSvoice')
