from __future__ import annotations
import asyncio,hashlib,io,os,subprocess,tempfile,time,wave
from pathlib import Path
import httpx
import numpy as np
from .domain import SAY

from .config import ROOT

EQUIPMENT_PHRASES = (
    '是的，画面里有分享壶和滤杯。下一步请放入滤纸。',
    '是的，画面里有分享壶和滤杯。',
    '是的，画面里有分享壶和滤杯。滤纸已经在里面了。',
    '是的，这是滤杯。下一步请放入滤纸。',
    '是的，这是滤杯。',
    '暂时无法确认画面里是否有分享壶。画面里有滤杯。',
    '画面里未见分享壶。画面里有滤杯。',
)

REPORT_PHRASES = (
    '按你的确认，已记录加粉完成。下一步准备第一次注水。',
    '按你的确认，已记录加粉完成。请先完成屏幕上的准备检查。',
    '按你的确认，已记录加粉完成。第一次注水前，请确认分享壶里的润纸水已倒掉。',
)

class Speech:
    def __init__(self):
        self.directory=ROOT/'var/audio';self.directory.mkdir(parents=True,exist_ok=True)
        self.url=os.getenv('COFFEE_TTS_URL','http://127.0.0.1:50407/v1/audio/speech')
        self.voice=os.getenv('COFFEE_VOICE','default')
        self.model=os.getenv('COFFEE_TTS_MODEL','IndexTTS-2.5')
        self.http=httpx.AsyncClient(trust_env=False,timeout=90.)
        self.lock=asyncio.Lock()

    def path(self,text):
        identity='\0'.join([self.model,self.voice,'trim-v1',text]).encode()
        return self.directory/(hashlib.sha256(identity).hexdigest()[:24]+'.wav')

    def read_equipment_wav(self,text,limit):
        if text not in EQUIPMENT_PHRASES:return None
        return self._read_wav(text,limit)

    def read_report_wav(self,text,limit):
        if text not in REPORT_PHRASES:return None
        return self._read_wav(text,limit)

    def _read_wav(self,text,limit):
        try:
            with self.path(text).open('rb') as source:return source.read(limit+1)
        except OSError:return None

    async def synthesize(self,text):
        began=time.monotonic();path=self.path(text);cached=path.exists()
        if not cached:
            async with self.lock:
                if not path.exists():
                    response=await self.http.post(self.url,json={'model':self.model,'input':text,
                        'voice':self.voice,'response_format':'wav','stream':False})
                    response.raise_for_status();data=response.content
                    with wave.open(io.BytesIO(data)) as wav:
                        if wav.getnframes()<100 or wav.getnchannels()!=1:raise ValueError('invalid TTS WAV')
                        if wav.getsampwidth()!=2:raise ValueError('expected PCM16')
                        rate=wav.getframerate();pcm=np.frombuffer(wav.readframes(wav.getnframes()),dtype='<i2')
                    active=np.flatnonzero(np.abs(pcm.astype(np.int32))>180)
                    if not len(active):raise ValueError('silent TTS')
                    pcm=pcm[max(0,int(active[0])-int(.04*rate)):min(len(pcm),int(active[-1])+int(.12*rate))]
                    buffer=io.BytesIO()
                    with wave.open(buffer,'wb') as wav:
                        wav.setnchannels(1);wav.setsampwidth(2);wav.setframerate(rate);wav.writeframes(pcm.tobytes())
                    data=buffer.getvalue()
                    temporary=path.with_suffix('.tmp');temporary.write_bytes(data);temporary.replace(path)
        with wave.open(str(path)) as wav:duration=wav.getnframes()/wav.getframerate()
        compact=path.with_suffix('.m4a')
        if not compact.exists():
            def encode():
                handle=tempfile.NamedTemporaryFile(dir=self.directory,suffix='.m4a',delete=False);temporary=Path(handle.name);handle.close()
                try:
                    subprocess.run(['ffmpeg','-v','error','-y','-i',str(path),'-c:a','aac','-b:a','64k','-movflags','+faststart',str(temporary)],check=True,timeout=20)
                    temporary.replace(compact)
                finally:
                    if temporary.exists():temporary.unlink()
            await asyncio.to_thread(encode)
        return {'text':text,'file':str(path),'url':'/audio/'+compact.name,'duration':duration,
                'latency':time.monotonic()-began,'cached':cached,'voice':self.voice,'model':self.model}

    async def warm(self):
        # Fixed reminders can be ready before the user starts the source clock.
        for text in dict.fromkeys((*SAY.values(),*EQUIPMENT_PHRASES,*REPORT_PHRASES)):await self.synthesize(text)

    def catalog(self):
        result={}
        for key,text in SAY.items():
            path=self.path(text);compact=path.with_suffix('.m4a')
            if not path.exists() or not compact.exists():continue
            with wave.open(str(path)) as wav:duration=wav.getnframes()/wav.getframerate()
            result[key]={'text':text,'file':str(path),'url':'/audio/'+compact.name,'duration':duration,
                         'latency':0.,'cached':True,'voice':self.voice,'model':self.model}
        return result

    async def close(self):await self.http.aclose()
