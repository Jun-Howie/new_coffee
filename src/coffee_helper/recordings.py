"""Authenticated, resumable debug-recording uploads. Original media is retained."""
from __future__ import annotations
import asyncio,hashlib,json,os,re,shutil,subprocess,uuid
from datetime import datetime,timezone,timedelta
from pathlib import Path
from fastapi import HTTPException
from starlette.requests import ClientDisconnect

CHUNK_BYTES=512*1024
MAX_BYTES=2*1024*1024*1024
TZ=timezone(timedelta(hours=8))

def atomic_json(path,value):
    temporary=path.with_suffix('.tmp')
    with temporary.open('w') as f:
        json.dump(value,f,ensure_ascii=False,indent=2);f.flush();os.fsync(f.fileno())
    temporary.replace(path)

class RecordingStore:
    def __init__(self,root):
        self.root=Path(root);self.directory=self.root/'data/recordings';self.index=self.directory/'.index'
        self.index.mkdir(parents=True,exist_ok=True)
        self.locks={};self.finalizer=asyncio.Semaphore(1)
    def identifier(self,value):
        try:return str(uuid.UUID(str(value)))
        except (ValueError,TypeError,AttributeError):raise HTTPException(400,'记录标识无效')
    def index_path(self,user,identifier):return self.index/f'{user}_{self.identifier(identifier)}.json'
    def get(self,user,identifier):
        path=self.index_path(user,identifier)
        if not path.is_file():raise HTTPException(404,'记录不存在')
        entry=json.loads(path.read_text());directory=self.directory/entry['relative_directory']
        if not directory.resolve().is_relative_to(self.directory.resolve()):raise HTTPException(400,'保存路径无效')
        return entry,directory
    def lock(self,user,identifier):
        key=user+':'+self.identifier(identifier)
        return self.locks.setdefault(key,asyncio.Lock())
    def create(self,user,payload):
        identifier=self.identifier(payload.get('record_id'))
        try:
            size=int(payload['total_bytes']);started=datetime.fromisoformat(payload['started_at'].replace('Z','+00:00'))
            if started.tzinfo is None:raise ValueError()
            if not 2020<=started.year<=2100:raise ValueError()
        except (KeyError,ValueError,TypeError):raise HTTPException(400,'录制时间或大小无效')
        if not 0<size<=MAX_BYTES:raise HTTPException(413,'单条录制最多2 GiB')
        if payload.get('mime_type','').split(';')[0]!='video/webm':raise HTTPException(400,'仅接收本页面录制的 WebM')
        manifest=payload.get('manifest',{})
        if not isinstance(manifest,dict):raise HTTPException(400,'录制信息无效')
        session=str(payload.get('server_session',''))
        if not re.fullmatch('[a-f0-9]{32}',session):raise HTTPException(400,'会话标识无效')
        session_file=self.root/'var/sessions'/session/'session.json'
        if not session_file.exists() or json.loads(session_file.read_text()).get('username')!=user:
            raise HTTPException(403,'录制不属于当前账号的会话')
        previous=self.index_path(user,identifier)
        if previous.exists():
            entry,directory=self.get(user,identifier)
            if entry['total_bytes']!=size or entry['server_session']!=session:raise HTTPException(409,'同一记录的元数据不一致')
            return self.public(entry,directory)
        if shutil.disk_usage(self.directory).free<size+64*1024*1024:raise HTTPException(507,'服务器空间不足')
        local=started.astimezone(TZ);name=local.strftime('%Y%m%d_%H%M%S_')+f'{local.microsecond//1000:03d}_'+identifier[:8]
        relative=Path(local.strftime('%Y-%m-%d'))/user/name;directory=self.directory/relative
        directory.mkdir(parents=True,exist_ok=False)
        entry={'record_id':identifier,'username':user,'name':name,'started_at':started.isoformat(),
          'total_bytes':size,'mime_type':payload['mime_type'],'server_session':session,
          'relative_directory':str(relative),'status':'uploading','client_manifest':manifest}
        atomic_json(previous,entry);atomic_json(directory/'manifest.json',entry)
        return self.public(entry,directory)
    def public(self,entry,directory):
        path=directory/('video.webm' if (directory/'video.webm').exists() else 'upload.part')
        return {k:entry[k] for k in ['record_id','name','started_at','total_bytes','status']}|{
          'offset':path.stat().st_size if path.exists() else 0,'chunk_bytes':CHUNK_BYTES,
          'sha256':entry.get('sha256'),'download_url':f"/api/recordings/{entry['record_id']}/download" if entry['status']=='complete' else None,
          'saved_location':str(directory) if entry['status']=='complete' else None}
    async def append(self,user,identifier,request):
        async with self.lock(user,identifier):
            entry,directory=self.get(user,identifier)
            if entry['status']=='complete':return self.public(entry,directory)
            if (directory/'video.webm').exists():return self.public(entry,directory)
            try:offset=int(request.headers.get('x-upload-offset','-1'))
            except ValueError:raise HTTPException(400,'上传位置无效')
            expected=request.headers.get('x-chunk-sha256','')
            if not re.fullmatch('[a-f0-9]{64}',expected):raise HTTPException(400,'缺少分块校验')
            data=bytearray()
            try:
                async for block in request.stream():
                    data.extend(block)
                    if len(data)>CHUNK_BYTES:raise HTTPException(413,'上传分块过大')
            except ClientDisconnect:raise HTTPException(499,'连接已关闭，可从已保存位置续传')
            if not data or hashlib.sha256(data).hexdigest()!=expected:raise HTTPException(400,'分块校验失败')
            path=directory/'upload.part';present=path.stat().st_size if path.exists() else 0
            if offset!=present:
                if 0<=offset and offset+len(data)<=present:
                    with path.open('rb') as f:f.seek(offset);stored=f.read(len(data))
                    if hashlib.sha256(stored).hexdigest()==expected:return self.public(entry,directory)
                raise HTTPException(409,{'message':'上传位置已变化，请续传','offset':present})
            if present+len(data)>entry['total_bytes']:raise HTTPException(413,'超过声明的录制大小')
            with path.open('ab') as f:f.write(data);f.flush();os.fsync(f.fileno())
            return self.public(entry,directory)
    async def complete(self,user,identifier):
        async with self.lock(user,identifier):
            entry,directory=self.get(user,identifier)
            if entry['status']=='complete':return self.public(entry,directory)
            path=directory/('video.webm' if (directory/'video.webm').exists() else 'upload.part')
            if not path.exists() or path.stat().st_size!=entry['total_bytes']:raise HTTPException(409,'录制尚未上传完整')
            async with self.finalizer:
                def verify():
                    try:
                        result=subprocess.run(['ffprobe','-v','error','-show_entries','format=duration:stream=codec_type,codec_name,width,height,sample_rate','-of','json',str(path)],capture_output=True,timeout=30,check=True)
                        media=json.loads(result.stdout)
                        video=next(x for x in media['streams'] if x['codec_type']=='video')
                        assert any(x['codec_type']=='audio' for x in media['streams'])
                        assert video['width']<=4096 and video['height']<=4096
                    except (subprocess.SubprocessError,ValueError,KeyError,StopIteration,AssertionError):raise HTTPException(422,'音视频文件校验失败，已保留上传分块以便重试')
                    digest=hashlib.sha256()
                    with path.open('rb') as f:
                        while block:=f.read(1024*1024):digest.update(block)
                    return media,digest.hexdigest()
                media,digest=await asyncio.to_thread(verify)
            if path.name!='video.webm':path.replace(directory/'video.webm')
            entry.update(status='complete',sha256=digest,media=media,received_at=datetime.now(timezone.utc).isoformat())
            session_dir=self.root/'var/sessions'/entry['server_session']
            for name in ('session.json', 'events.jsonl', 'observations.jsonl', 'models.jsonl',
                         'playback.jsonl', 'errors.jsonl', 'transport.jsonl', 'omni-visual.jsonl',
                         'omni-events.jsonl', 'voice-session.jsonl', 'selection.jsonl'):
                source=session_dir/name
                if source.exists():shutil.copy2(source,directory/('server-'+name))
            atomic_json(directory/'manifest.json',entry);atomic_json(self.index_path(user,identifier),entry)
            return self.public(entry,directory)
    def list(self,user):
        result=[]
        for path in self.index.glob(user+'_*.json'):
            entry=json.loads(path.read_text());result.append(self.public(entry,self.directory/entry['relative_directory']))
        return sorted(result,key=lambda r:r['started_at'],reverse=True)[:200]
