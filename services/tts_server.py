"""Loopback OpenAI-compatible endpoint for the official IndexTTS 2.5 runtime."""
from __future__ import annotations
import argparse
from pathlib import Path
import tempfile
import threading

from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

MODEL = 'IndexTTS-2.5'


class SpeechRequest(BaseModel):
    model: str = MODEL
    input: str = Field(min_length=1, max_length=2048)
    voice: str = 'default'
    response_format: str = 'wav'
    stream: bool = False


def create_app(engine, reference: Path, voice='default'):
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    lock = threading.Lock()

    @app.get('/v1/models')
    def models():
        return {'object': 'list', 'data': [{'id': MODEL, 'object': 'model'}]}

    @app.post('/v1/audio/speech')
    def speech(request: SpeechRequest):
        if request.model != MODEL or request.voice != voice:
            raise HTTPException(400, 'Unknown model or voice')
        if request.response_format != 'wav' or request.stream:
            raise HTTPException(400, 'Only non-streaming WAV is supported')
        with lock, tempfile.TemporaryDirectory(prefix='coffee-tts-') as directory:
            output = Path(directory) / 'speech.wav'
            engine.infer(spk_audio_prompt=str(reference), text=request.input,
                         lang='ZH', output_path=str(output))
            if not output.is_file():
                raise HTTPException(502, 'TTS produced no audio')
            return Response(output.read_bytes(), media_type='audio/wav')

    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--model-dir', type=Path, required=True)
    parser.add_argument('--reference-audio', type=Path, required=True)
    parser.add_argument('--voice', default='default')
    parser.add_argument('--port', type=int, default=50407)
    args = parser.parse_args()
    model_dir, reference = args.model_dir.resolve(), args.reference_audio.resolve()
    if not (model_dir / 'config.yaml').is_file() or not reference.is_file():
        parser.error('Model config or reference audio is missing')
    from indextts.infer_v2_5 import IndexTTS2
    import uvicorn
    engine = IndexTTS2(cfg_path=str(model_dir / 'config.yaml'), model_dir=str(model_dir),
                       use_bf16=True, use_qwen_emo=False, use_cuda_kernel=False)
    uvicorn.run(create_app(engine, reference, args.voice), host='127.0.0.1', port=args.port)


if __name__ == '__main__':
    main()
