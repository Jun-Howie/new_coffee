"""Optional loopback, in-memory Chinese ASR using local faster-whisper weights."""
from __future__ import annotations

import argparse
from io import BytesIO
from pathlib import Path
import struct
import threading

from fastapi import FastAPI, HTTPException, Request
from python_multipart import MultipartParser
from python_multipart.exceptions import MultipartParseError
from python_multipart.multipart import parse_options_header
from starlette.concurrency import run_in_threadpool

MODEL = 'coffee-asr'
MAX_UPLOAD = 2 * 1024 * 1024
MAX_BODY = MAX_UPLOAD + 16384
MAX_SECONDS = 12
CODEC_TOLERANCE = 0.25
MAX_TEXT = 500
MAX_HOTWORDS = 200
MEDIA_TYPES = {'audio/webm', 'video/webm', 'audio/ogg', 'application/ogg',
               'audio/mp4', 'video/mp4', 'audio/wav'}


def parse_upload(content_type, body):
    kind, options = parse_options_header(content_type)
    if kind != b'multipart/form-data':
        raise HTTPException(415, 'Use multipart/form-data')
    boundary = options.get(b'boundary', b'')
    if not boundary or len(boundary) > 200:
        raise HTTPException(400, 'Invalid multipart boundary')
    fields, headers = {}, {}
    header_name, header_value, data = bytearray(), bytearray(), bytearray()
    ended = False

    def begin():
        headers.clear(); data.clear()

    def header_field(chunk, start, end):
        header_name.extend(chunk[start:end])

    def header_data(chunk, start, end):
        header_value.extend(chunk[start:end])

    def header_end():
        key = bytes(header_name).lower()
        if key in headers or len(header_name) + len(header_value) > 4096:
            raise HTTPException(400, 'Invalid multipart headers')
        headers[key] = bytes(header_value)
        header_name.clear(); header_value.clear()

    def part_data(chunk, start, end):
        data.extend(chunk[start:end])

    def part_end():
        disposition, params = parse_options_header(headers.get(b'content-disposition', b''))
        name = params.get(b'name')
        if (disposition != b'form-data' or name not in {b'file', b'model', b'language'}
                or name in fields or b'content-transfer-encoding' in headers):
            raise HTTPException(400, 'Invalid multipart fields')
        fields[name] = (bytes(data), headers.get(b'content-type', b''))

    def end():
        nonlocal ended
        ended = True

    parser = MultipartParser(boundary, {
        'on_part_begin': begin, 'on_header_field': header_field,
        'on_header_value': header_data, 'on_header_end': header_end,
        'on_part_data': part_data, 'on_part_end': part_end, 'on_end': end,
    })
    parser.write(body)
    parser.finalize()
    if not ended or set(fields) != {b'file', b'model', b'language'}:
        raise HTTPException(400, 'file, model and language are required')
    if fields[b'model'][0] != MODEL.encode() or fields[b'language'][0] != b'zh':
        raise HTTPException(400, 'Only coffee-asr and language=zh are supported')
    raw, media_type = fields[b'file']
    if not raw or len(raw) > MAX_UPLOAD:
        raise HTTPException(413, 'Audio must be nonempty and at most 2 MiB')
    media_type = parse_options_header(media_type)[0].decode('ascii')
    if media_type not in MEDIA_TYPES:
        raise HTTPException(415, 'Only WebM, Ogg, MP4 and WAV audio are supported')
    if media_type == 'audio/wav':
        size = len(raw) - 44
        if not 0 < size <= 16000 * 2 * MAX_SECONDS or size % 2:
            raise HTTPException(400, 'Invalid WAV duration or frames')
        header = struct.pack('<4sI4s4sIHHIIHH4sI', b'RIFF', len(raw) - 8, b'WAVE',
                             b'fmt ', 16, 1, 1, 16000, 32000, 2, 16, b'data', size)
        if raw[:44] != header:
            raise HTTPException(400, 'Invalid WAV header or length')
        return raw
    if not (raw.startswith((b'\x1a\x45\xdf\xa3', b'OggS')) or raw[4:8] == b'ftyp'):
        raise HTTPException(400, 'Invalid audio container')
    return raw


def decode_audio(raw):
    """Stop decoding at the duration bound, before Whisper inference begins."""
    import av
    import numpy as np
    chunks, count = [], 0
    resampler = av.AudioResampler(format='fltp', layout='mono', rate=16000)
    with av.open(BytesIO(raw)) as container:
        if not container.streams.audio:
            raise ValueError('No audio stream')
        for frame in container.decode(audio=0):
            for output in resampler.resample(frame):
                count += output.samples
                if count > int((MAX_SECONDS + CODEC_TOLERANCE) * 16000):
                    raise HTTPException(400, 'Audio exceeds the 12-second capture limit')
                chunks.append(output.to_ndarray().reshape(-1))
        for output in resampler.resample(None):
            count += output.samples
            if count > int((MAX_SECONDS + CODEC_TOLERANCE) * 16000):
                raise HTTPException(400, 'Audio exceeds the 12-second capture limit')
            chunks.append(output.to_ndarray().reshape(-1))
    if not count:
        raise ValueError('Empty audio')
    return np.concatenate(chunks)


def normalize_hotwords(value):
    value = ' '.join(value.split())
    if len(value) > MAX_HOTWORDS:
        raise argparse.ArgumentTypeError(f'Hotwords must be at most {MAX_HOTWORDS} characters')
    return value


def create_app(engine, decoder=decode_audio, *, hotwords=''):
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    lock = threading.Lock()
    hotwords = normalize_hotwords(hotwords)
    options = {'language': 'zh', 'beam_size': 1}
    if hotwords:
        options['hotwords'] = hotwords

    def transcribe(raw):
        try:
            audio = decoder(raw)
            if not 0 < len(audio) <= int((MAX_SECONDS + CODEC_TOLERANCE) * 16000):
                raise HTTPException(400, 'Audio must be at most 12 seconds')
            segments, _ = engine.transcribe(audio, **options)
            text = ''
            for segment in segments:
                text = (text + segment.text)[:MAX_TEXT]
                if len(text) == MAX_TEXT:
                    break
            return {'text': text.strip()}
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(400, 'Unable to transcribe audio') from None

    @app.get('/v1/models')
    def models():
        return {'object': 'list', 'data': [{'id': MODEL, 'object': 'model'}]}

    @app.post('/v1/audio/transcriptions')
    async def transcription(request: Request):
        if not lock.acquire(blocking=False):
            raise HTTPException(429, 'ASR is busy; send one turn at a time')
        try:
            content_type = request.headers.get('content-type', '')
            if len(content_type) > 512 or '\r' in content_type or '\n' in content_type:
                raise HTTPException(400, 'Invalid content type')
            length = request.headers.get('content-length')
            if length is not None:
                if not length.isascii() or not length.isdecimal():
                    raise HTTPException(400, 'Invalid content length')
                if len(length) > 10 or int(length) > MAX_BODY:
                    raise HTTPException(413, 'Upload is too large')
            body = bytearray()
            async for chunk in request.stream():
                if len(body) + len(chunk) > MAX_BODY:
                    raise HTTPException(413, 'Upload is too large')
                body.extend(chunk)
            try:
                raw = parse_upload(content_type, bytes(body))
            except (ValueError, UnicodeError, MultipartParseError):
                raise HTTPException(400, 'Invalid multipart body') from None
            return await run_in_threadpool(transcribe, raw)
        finally:
            lock.release()

    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--model-dir', type=Path, required=True)
    parser.add_argument('--port', type=int, default=50408)
    parser.add_argument('--device', choices=('cpu', 'cuda'), default='cpu')
    parser.add_argument('--hotwords', type=normalize_hotwords, default='',
                        help='Optional ASR hotwords; whitespace normalized, at most 200 characters')
    args = parser.parse_args()
    model_dir = args.model_dir.resolve()
    if not all((model_dir / name).is_file() for name in
               ('model.bin', 'config.json', 'tokenizer.json', 'preprocessor_config.json')):
        parser.error('Provide a complete, pre-populated faster-whisper model directory')
    from faster_whisper import WhisperModel
    import uvicorn
    engine = WhisperModel(str(model_dir), device=args.device,
                          compute_type='int8_float16' if args.device == 'cuda' else 'int8',
                          local_files_only=True)
    uvicorn.run(create_app(engine, hotwords=args.hotwords), host='127.0.0.1', port=args.port, workers=1,
                access_log=False)


if __name__ == '__main__':
    main()
