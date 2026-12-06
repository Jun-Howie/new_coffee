"""Real provider smoke from .225 with synthetic audio and the application short-ticket API."""
import asyncio
import json
import ipaddress
from collections import Counter
import sys
import time
import wave
from fractions import Fraction

import av
import httpx
import msgpack
from aiortc import MediaStreamTrack, RTCConfiguration, RTCPeerConnection, RTCSessionDescription

class SyntheticAudio(MediaStreamTrack):
    kind = 'audio'

    def __init__(self,pcm,first_chunk):
        super().__init__()
        self.pcm = pcm
        self.first_chunk = first_chunk
        self.position = 0
        self.pts = 0
        self.start = None
        self.play = False

    async def recv(self):
        now = asyncio.get_running_loop().time
        if self.start is None:self.start = now()
        await asyncio.sleep(max(0.,self.start+self.pts/16000-now()))
        raw = b'\0'*640
        if self.play and self.position<len(self.pcm):
            if self.position==0:self.first_chunk.append(time.perf_counter())
            raw = self.pcm[self.position:self.position+640].ljust(640,b'\0')
            self.position += 640
        frame = av.AudioFrame(format='s16',layout='mono',samples=320)
        frame.planes[0].update(raw)
        frame.pts,self.pts = self.pts,self.pts+320
        frame.sample_rate=16000
        frame.time_base=Fraction(1,16000)
        return frame

async def main(audio_file):
    with wave.open(audio_file,'rb') as wav:
        assert wav.getsampwidth()==2 and wav.getframerate()==16000 and wav.getnchannels()==1
        pcm=wav.readframes(wav.getnframes())
    events=dict(token_http=None,offer_http=None,channel_open=False,initial_ack=False,
                tool_list=0,tool_calls=0,fresh_tools=0,audio_chunks=0,audio_bytes=0,
                codec=None,first_audio_ms=None)
    elapsed=[]
    ice_mode=sys.argv[2] if len(sys.argv)>2 else 'host'
    assert ice_mode in ('host','library-default')
    pc=RTCPeerConnection(RTCConfiguration(iceServers=[] if ice_mode=='host' else None))
    events['ice_mode']=ice_mode
    def candidate_types(sdp):
        known=Counter()
        for line in sdp.splitlines():
            if not line.startswith('a=candidate:'):continue
            fields=line.split()
            if len(fields)<8:continue
            address=fields[4]
            try:
                ip=ipaddress.ip_address(address)
                kind=('ipv4' if ip.version==4 else 'ipv6')+('/public' if ip.is_global else '/nonpublic')
            except ValueError:
                kind='hostname'
            known[fields[7]+'/'+fields[2].lower()+'/'+kind]+=1
        return dict(known)
    events['states']=[]
    @pc.on('iceconnectionstatechange')
    def ice_state():
        events['states'].append(['ice',pc.iceConnectionState])
    @pc.on('connectionstatechange')
    def connection_state():
        events['states'].append(['peer',pc.connectionState])
    dc=pc.createDataChannel('chat',ordered=True)
    mic=SyntheticAudio(pcm,elapsed)
    pc.addTrack(mic)
    open_event=asyncio.Event()
    output=asyncio.Event()
    tasks=set()
    live=None
    async with httpx.AsyncClient(base_url='http://127.0.0.1:8768',trust_env=False,timeout=20) as app, \
               httpx.AsyncClient(trust_env=False,follow_redirects=False,timeout=25) as network:
        @dc.on('open')
        def on_open():
            events['channel_open']=True
            open_event.set()
        def send(data):
            if dc.readyState=='open':dc.send(json.dumps(data,separators=(',',':')))
        async def tool(frame):
            if frame.get('server')!='coffee_vision':return
            req=frame.get('data') or {}
            if 'id' not in req:return
            method=req.get('method')
            if method=='initialize':
                result={'protocolVersion':req.get('params',{}).get('protocolVersion','2024-11-05'),
                        'capabilities':{'tools':{}},'serverInfo':{'name':'coffee_vision','version':'1'}}
            elif method=='tools/list':
                events['tool_list']+=1
                result={'tools':[{'name':'judge_brew_step','description':'Read latest visual brewing observation',
                                  'inputSchema':{'type':'object','properties':{},'additionalProperties':False}}]}
            elif method=='tools/call' and req.get('params',{}).get('name')=='judge_brew_step':
                events['tool_calls']+=1
                res=await app.get(live+'/rtc/observation');res.raise_for_status();observation=res.json()
                if observation.get('fresh'):events['fresh_tools']+=1
                result={'content':[{'type':'text','text':json.dumps(observation,ensure_ascii=False)}]}
            elif method=='ping':result={}
            else:
                send({'type':'mcp','data':{'server':'coffee_vision','data':{'jsonrpc':'2.0','id':req['id'],'error':{'code':-32601,'message':'Method not found'}}}})
                return
            send({'type':'mcp','data':{'server':'coffee_vision','data':{'jsonrpc':'2.0','id':req['id'],'result':result}}})
        def inspect(message):
            kind=message.get('type')
            if kind=='status' and not events['initial_ack']:
                events['initial_ack']=True
                send({'type':'init_audio_play_done'})
            if kind=='mcp':
                task=asyncio.create_task(tool(message.get('data') or {}))
                tasks.add(task);task.add_done_callback(tasks.discard)
            if kind=='audio_config':
                events['codec']=message.get('format')
            audio=message if kind=='audio' else message.get('audio',{}) if kind=='action_unit' else {}
            if audio and isinstance(audio,dict) and elapsed:
                raw=audio.get('data')
                if isinstance(raw,bytes) and raw:
                    events['audio_chunks']+=1;events['audio_bytes']+=len(raw)
                    if events['first_audio_ms'] is None:
                        events['first_audio_ms']=round((time.perf_counter()-elapsed[0])*1000)
                    if events['audio_chunks']>=2 and events['tool_calls']>0:output.set()
            if audio and audio.get('status')==2:send({'type':'audio_status','status':2})
        @dc.on('message')
        def on_message(raw):
            try:
                data=json.loads(raw) if isinstance(raw,str) else msgpack.unpackb(raw,raw=False)
                if isinstance(data,dict):inspect(data)
            except (ValueError,TypeError):pass
        try:
            origin={'Origin':'http://127.0.0.1:8768'}
            login=await app.post('/api/auth/login',headers=origin,json={'username':'rtc-isolated-probe','password':'synthetic-voice-test-password'})
            login.raise_for_status()
            headers=dict(origin,**{'X-CSRF-Token':login.json()['csrf']})
            configuration=await app.get('/api/voice/config');configuration.raise_for_status()
            rtc=configuration.json()['rtc'];assert rtc['enabled']
            start=await app.post('/api/live/start',json={'bean_id':'ethiopia_74110','pours':3,'source':'rtc-probe','voice_transport':'rtc'},headers=headers)
            start.raise_for_status();ready=start.json();assert ready['voice_transport']=='rtc'
            live='/api/live/'+ready['session']
            token=await app.post(live+'/rtc/token',headers=headers)
            events['token_http']=token.status_code
            token.raise_for_status()
            secret=token.json()['client_secret']['value']
            await asyncio.wait_for(pc.setLocalDescription(await pc.createOffer()),20)
            events['offer_gathered']=pc.iceGatheringState
            events['offer_candidates']=candidate_types(pc.localDescription.sdp)
            offer=await network.post(rtc['endpoint']+'/offer',
                 headers={'Authorization':'Bearer '+secret},
                 json={'sdp':pc.localDescription.sdp,'type':pc.localDescription.type,'protocol_id':rtc['protocolId'],
                       'session_config':ready['rtc']['sessionConfig'],'video_resolution':'',
                       'audio_codec':'','video_codec':'','video_frame_rate':None})
            events['offer_http']=offer.status_code
            offer.raise_for_status()
            answer=offer.json();assert answer['protocol_id']==rtc['protocolId']
            events['answer_candidates']=candidate_types(answer['sdp'])
            await pc.setRemoteDescription(RTCSessionDescription(sdp=answer['sdp'],type=answer['type']))
            events['answer_applied']=pc.signalingState=='stable'
            await asyncio.wait_for(open_event.wait(),20)
            await asyncio.sleep(3)
            visual=await app.post(live+'/fixture-observation',headers=headers);visual.raise_for_status()
            mic.play=True
            await asyncio.wait_for(output.wait(),25)
            assert events['fresh_tools']>0
        except Exception as e:
            events['error']=type(e).__name__
        finally:
            events['dtls']=pc.sctp.transport.state if pc.sctp else None
            events['sctp']=pc.sctp.state if pc.sctp else None
            events['channel_state']=dc.readyState
            print(json.dumps(events,ensure_ascii=False),flush=True)
            if live:
                try:await app.delete(live,headers=headers)
                except httpx.HTTPError:pass
            await pc.close()
            for task in tasks:task.cancel()
        if 'error' in events:sys.exit(1)

asyncio.run(main(sys.argv[1]))
