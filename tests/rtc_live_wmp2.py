"""Real WMP2 probe, using synthetic speech and the isolated app's read-only tool."""
import asyncio
import json
import re
import struct
import sys
import time
import wave
from fractions import Fraction
from urllib.parse import quote

import av
import httpx
import msgpack
from websockets.asyncio.client import connect

async def test(audio_file):
    with wave.open(audio_file,'rb') as wav:
        assert wav.getsampwidth()==2 and wav.getframerate()==16000 and wav.getnchannels()==1
        pcm=wav.readframes(wav.getnframes())
    stats=dict(token_http=None,session_ready=False,clock_sync=False,tool_list=0,tool_calls=0,
               fresh_tools=0,audio_configuration=None,response_pcm_chunks=0,response_pcm_bytes=0)
    start_voice=None
    live=None
    ready=asyncio.Event()
    clock=asyncio.Event()
    done=asyncio.Event()
    offset=0
    async with httpx.AsyncClient(base_url='http://127.0.0.1:8768',trust_env=False,timeout=20) as app:
        try:
            origin={'Origin':'http://127.0.0.1:8768'}
            login=await app.post('/api/auth/login',headers=origin,json={'username':'rtc-isolated-probe','password':'synthetic-voice-test-password'})
            login.raise_for_status();headers=dict(origin,**{'X-CSRF-Token':login.json()['csrf']})
            cfg=await app.get('/api/voice/config');cfg.raise_for_status();rtc=cfg.json()['rtc']
            assert rtc['endpoint']=='https://ai-test-rtc.ringgee.com'
            session=await app.post('/api/live/start',headers=headers,json={'bean_id':'ethiopia_74110','pours':3,'voice_transport':'rtc','source':'rtc-probe'})
            session.raise_for_status();config=session.json();live='/api/live/'+config['session']
            ticket=await app.post(live+'/rtc/token',headers=headers)
            stats['token_http']=ticket.status_code;ticket.raise_for_status()
            bearer=ticket.json()['client_secret']['value']
            url='wss://ai-test-rtc.ringgee.com/ws?token='+quote(bearer,safe='')
            async with connect(url,open_timeout=12,proxy=None) as socket:
                async def send(value):await socket.send(json.dumps(value,ensure_ascii=False,separators=(',',':')))
                async def mcp(frame):
                    if frame.get('server')!='coffee_vision':return
                    request=frame.get('data') or {}
                    if 'id' not in request:return
                    method=request.get('method')
                    if method=='initialize':
                        result={'protocolVersion':request.get('params',{}).get('protocolVersion','2024-11-05'),
                                'capabilities':{'tools':{}},'serverInfo':{'name':'coffee_vision','version':'1'}}
                    elif method=='ping':result={}
                    elif method=='tools/list':
                        stats['tool_list']+=1
                        result={'tools':[{'name':'judge_brew_step','description':'Read latest visual brewing observation',
                                         'inputSchema':{'type':'object','properties':{},'additionalProperties':False}}]}
                    elif method=='tools/call' and request.get('params',{}).get('name')=='judge_brew_step':
                        stats['tool_calls']+=1
                        answer=await app.get(live+'/rtc/observation');answer.raise_for_status();observation=answer.json()
                        if observation.get('fresh') and observation.get('observation',{}).get('objects',{}).get('dripper')=='present':
                            stats['fresh_tools']+=1
                        result={'content':[{'type':'text','text':json.dumps(observation,ensure_ascii=False)}]}
                    else:
                        await send({'type':'mcp','data':{'server':'coffee_vision','data':{
                            'jsonrpc':'2.0','id':request['id'],'error':{'code':-32601,'message':'Unsupported request'}}}})
                        return
                    await send({'type':'mcp','data':{'server':'coffee_vision','data':{
                        'jsonrpc':'2.0','id':request['id'],'result':result}}})
                async def receive():
                    nonlocal offset
                    acknowledged=False
                    async for raw in socket:
                        message=json.loads(raw) if isinstance(raw,str) else msgpack.unpackb(raw,raw=False)
                        if not isinstance(message,dict):continue
                        kind=message.get('type')
                        if kind=='session.ready':
                            stats['session_ready']=message.get('media_protocol')=='wmp2' and message.get('protocol_id')==rtc['protocolId']
                            ready.set()
                        elif kind=='clock.sync.ack':
                            offset=(message['server_recv_wall_ms']+message['server_send_wall_ms']-
                                    message['client_send_wall_ms']-time.time()*1000)/2
                            stats['clock_sync']=True;clock.set()
                        elif kind=='heartbeat.ping':await send({'type':'heartbeat.pong','seq':message['seq'],'ts':message['ts']})
                        elif kind=='mcp':await mcp(message.get('data',{}))
                        elif kind=='status' and not acknowledged:
                            acknowledged=True
                            await send({'type':'init_audio_play_done'})
                        elif kind=='audio_config':
                            stats['audio_configuration']=message.get('format')
                        elif kind in ('error','server.error','session.error'):
                            code=message.get('code')
                            if isinstance(code,str) and re.fullmatch('[a-z][a-z_]{1,45}',code):stats['server_error']=code
                        audio=message if kind=='audio' else message.get('audio') if kind=='action_unit' else None
                        if isinstance(audio,dict):
                            chunk=audio.get('data')
                            if start_voice is not None and isinstance(chunk,bytes) and chunk:
                                stats['response_pcm_chunks']+=1
                                stats['response_pcm_bytes']+=len(chunk)
                                if 'first_response_ms' not in stats:
                                    stats['first_response_ms']=round((time.perf_counter()-start_voice)*1000)
                                if stats['response_pcm_chunks']>=2 and stats['fresh_tools']>0:done.set()
                            if audio.get('status')==2:await send({'type':'audio_status','status':2})
                receiver=asyncio.create_task(receive())
                try:
                    await send({'type':'session.init','media_protocol':'wmp2','protocol_id':rtc['protocolId'],
                                'session_config':config['rtc']['sessionConfig'],
                                'audio':{'codec':'opus','sample_rate':16000,'channels':1,'frame_duration_ms':20,
                                         'bitrate_bps':24000,'use_aec_ref':False,'ref_pairing':None}})
                    await asyncio.wait_for(ready.wait(),12);assert stats['session_ready']
                    await send({'type':'clock.sync','client_send_wall_ms':round(time.time()*1000)})
                    await asyncio.wait_for(clock.wait(),6)
                    await asyncio.sleep(3)
                    visual=await app.post(live+'/fixture-observation',headers=headers);visual.raise_for_status()
                    encoder=av.CodecContext.create('libopus','w')
                    encoder.sample_rate=16000;encoder.layout='mono';encoder.format='s16';encoder.bit_rate=24000
                    encoder.time_base=Fraction(1,16000)
                    encoder.options={'application':'voip','frame_duration':'20'}
                    start_voice=time.perf_counter()
                    for seq,position in enumerate(range(0,len(pcm)+32000*2,640)):
                        frame=av.AudioFrame(format='s16',layout='mono',samples=320)
                        frame.planes[0].update(pcm[position:position+640].ljust(640,b'\0'))
                        frame.sample_rate=16000;frame.pts=seq*320;frame.time_base=Fraction(1,16000)
                        for packet in encoder.encode(frame):
                            header=struct.pack('>4sBBIdIfH',b'WMP2',1,1,seq,time.time()*1000+offset,seq*20,20.,1000)
                            await socket.send(header+bytes(packet))
                        await asyncio.sleep(max(0.,start_voice+(seq+1)*.020-time.perf_counter()))
                    await asyncio.wait_for(done.wait(),18)
                finally:
                    receiver.cancel()
                    try:await receiver
                    except asyncio.CancelledError:pass
        except Exception as err:stats['error']=type(err).__name__
        finally:
            if live:
                try:await app.delete(live,headers=headers)
                except httpx.HTTPError:pass
    print(json.dumps(stats,ensure_ascii=False),flush=True)
    if 'error' in stats:raise SystemExit(1)

asyncio.run(test(sys.argv[1]))
