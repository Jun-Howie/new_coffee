"""Check runtime dependencies, model endpoints and optional real inference."""
import argparse
import base64
import io
import os
from pathlib import Path
import shutil
import sys
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from coffee_helper.config import ROOT, model_path
import httpx
from PIL import Image


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--probe', action='store_true', help='Send one real request to each model service')
    args = parser.parse_args(); failures = []
    for binary in ['ffmpeg', 'ffprobe']:
        if not shutil.which(binary): failures.append(binary + ' is missing from PATH')
    if not model_path('COFFEE_ROI_MODEL', ROOT/'models/roi/yolo11n.onnx').is_file():
        failures.append('ROI model missing; run scripts/install_roi.py in its build environment')
    knowline = os.getenv('COFFEE_KNOWLINE_URL', 'http://127.0.0.1:18131/v1/systemone')
    qwen = os.getenv('COFFEE_QWEN_URL', 'http://127.0.0.1:23040/v1/chat/completions')
    tts = os.getenv('COFFEE_TTS_URL', 'http://127.0.0.1:50407/v1/audio/speech')
    qwen_model = os.getenv('COFFEE_QWEN_MODEL', 'Qwen3.8-Flash-Next-NVFP4')
    tts_model = os.getenv('COFFEE_TTS_MODEL', 'IndexTTS-2.5')
    with httpx.Client(trust_env=False, timeout=30) as client:
        checks = [('KnowLine', knowline.rsplit('/v1/systemone',1)[0]+'/health', None),
                  ('Qwen', qwen.rsplit('/chat/completions',1)[0]+'/models', qwen_model),
                  ('IndexTTS', tts.rsplit('/audio/speech',1)[0]+'/models', tts_model)]
        for name, url, model in checks:
            try:
                response=client.get(url); response.raise_for_status(); value=response.json()
                if model and model not in [x['id'] for x in value['data']]: raise ValueError('configured model ID not served')
                if not model and value.get('ready') is not True: raise ValueError('gateway is not ready')
                print(name, 'ready')
            except (httpx.HTTPError,ValueError,KeyError,TypeError) as exc:
                failures.append(name+': '+type(exc).__name__+' — check its startup terminal')
        if args.probe and not failures:
            image=io.BytesIO(); Image.new('RGB',(320,320),'white').save(image,'JPEG')
            uri='data:image/jpeg;base64,'+base64.b64encode(image.getvalue()).decode()
            probes=[('KnowLine',knowline,{'model':'KnowLine-35B-A3B-Gen1','state':'只检查图像。','images':[uri],
                     'questions':{'visible':{'type':'choice','instructions':'画面中是否有滤杯？','criteria':{'yes':'有','no':'没有'}}}}),
                    ('Qwen',qwen,{'model':qwen_model,'messages':[{'role':'user','content':[{'type':'text','text':'仅回复 JSON：{"ok":true}'},{'type':'image_url','image_url':{'url':uri}}]}],
                                  'max_tokens':24,'chat_template_kwargs':{'enable_thinking':False}}),
                    ('IndexTTS',tts,{'model':tts_model,'voice':os.getenv('COFFEE_VOICE','default'),'input':'一起冲杯好咖啡吧。','response_format':'wav','stream':False})]
            for name,url,payload in probes:
                try:
                    response=client.post(url,json=payload,timeout=120); response.raise_for_status()
                    if name=='KnowLine':
                        probabilities=response.json()['answers']['visible']['probabilities']
                        if not probabilities or any(not isinstance(v,(float,int)) for v in probabilities.values()): raise ValueError('invalid probabilities')
                    elif name=='Qwen':
                        if not response.json()['choices'][0]['message']['content']: raise ValueError('empty reply')
                    else:
                        with wave.open(io.BytesIO(response.content)) as audio:
                            if audio.getnchannels()!=1 or audio.getsampwidth()!=2 or audio.getnframes()<100: raise ValueError('expected mono PCM16 WAV')
                    print(name,'inference probe passed')
                except Exception as exc:
                    failures.append(name+' probe failed: '+type(exc).__name__)
    for failure in failures: print('ERROR:',failure,file=sys.stderr)
    return int(bool(failures))


if __name__=='__main__':
    raise SystemExit(main())
