'use strict';
import {VERSION} from './version.js';
const ROOT='coffee-helper-recordings-v1';
function stamp(date) {
  const parts=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(date);
  const p=Object.fromEntries(parts.map(v=>[v.type,v.value]));
  return `${p.year}${p.month}${p.day}_${p.hour}${p.minute}${p.second}_${String(date.getMilliseconds()).padStart(3,'0')}`;
}
async function writeJSON(directory,name,value) {
  const file=await directory.getFileHandle(name,{create:true}),writer=await file.createWritable();
  try {await writer.write(JSON.stringify(value,null,2));await writer.close();}
  catch(error){await writer.abort().catch(()=>{});throw error;}
}
async function sha256(data) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',data))].map(x=>x.toString(16).padStart(2,'0')).join('');
}

export class RecordingLibrary {
  static async open(username) {
    if(!navigator.storage?.getDirectory)throw Error('当前浏览器不支持本地保存，请使用新版 Chrome 和 HTTPS 地址。');
    const root=await (await navigator.storage.getDirectory()).getDirectoryHandle(ROOT,{create:true});
    return new RecordingLibrary(await root.getDirectoryHandle(username,{create:true}),username);
  }
  constructor(directory,username){this.directory=directory;this.username=username;this.activeId=null;}
  lockName(id){return `${ROOT}:${this.username}:${id}`;}
  async withRecordLock(id,mode,action) {
    if(!navigator.locks?.request)return action();
    return navigator.locks.request(this.lockName(id),{mode,ifAvailable:true},lock=>{
      if(!lock)throw Error('这条记录正在录制、上传或读取中，请稍后再试。');
      return action();
    });
  }
  async holdRecordingLock(id) {
    if(!navigator.locks?.request)return async()=>{};
    let release,ready,failed;
    const held=new Promise(resolve=>{release=resolve;});
    const acquired=new Promise((resolve,reject)=>{ready=resolve;failed=reject;});
    const request=navigator.locks.request(this.lockName(id),{mode:'exclusive',ifAvailable:true},async lock=>{
      if(!lock)throw Error('这条记录正在使用中。');
      ready();await held;
    }).catch(failed);
    await acquired;
    return async()=>{release();await request;};
  }
  async list() {
    const result=[];
    for await(const [name,entry] of this.directory.entries()) {
      if(entry.kind!=='directory')continue;
      try {
        const file=await entry.getFileHandle('manifest.json'),meta=JSON.parse(await (await file.getFile()).text());
        result.push({...meta,directory:name,interrupted:meta.status==='recording' && meta.record_id!==this.activeId});
      } catch(_) { /* Incomplete directory creation contains no completed recording. */ }
    }
    return result.sort((a,b)=>b.started_at.localeCompare(a.started_at));
  }
  async load(id) {return this.withRecordLock(id,'shared',()=>this.loadRecord(id));}
  async loadRecord(id) {
    const meta=(await this.list()).find(x=>x.record_id===id);
    if(!meta)throw Error('本机没有找到这条记录。');
    const directory=await this.directory.getDirectoryHandle(meta.directory),pieces=[];
    for await(const [name,entry] of directory.entries()) {
      if(entry.kind==='file' && /^part-\d{6}\.webm$/.test(name))pieces.push({name,file:await entry.getFile()});
    }
    pieces.sort((a,b)=>a.name.localeCompare(b.name));
    if(!pieces.length)throw Error('这条记录没有可恢复的音视频片段。');
    const blob=new Blob(pieces.map(p=>p.file),{type:meta.mime_type});
    return {meta,directory,blob};
  }
  async download(id) {
    const {meta,directory,blob}=await this.load(id),url=URL.createObjectURL(blob);
    const a=document.createElement('a');a.href=url;a.download=meta.name+'.webm';a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);
  }
  async remove(id) {
    if(typeof id!=='string'||!id)throw Error('记录标识无效。');
    if(id===this.activeId)throw Error('请先停止录制，再删除这条记录。');
    return this.withRecordLock(id,'exclusive',async()=>{
      if(id===this.activeId)throw Error('请先停止录制，再删除这条记录。');
      const matches=(await this.list()).filter(row=>row.record_id===id);
      if(!matches.length)throw Error('本机没有找到这条记录。');
      if(matches.length!==1)throw Error('记录标识重复，暂不能安全删除。');
      const meta=matches[0],name=meta.directory;
      if(!name||name==='.'||name==='..'||/[\\/]/.test(name))throw Error('记录目录无效。');
      // Resolve only an actual child of this account's OPFS directory; never
      // accept a path from the caller or remove server/downloaded copies.
      const directory=await this.directory.getDirectoryHandle(name);
      const file=await directory.getFileHandle('manifest.json');
      if(JSON.parse(await (await file.getFile()).text()).record_id!==id)throw Error('记录已变化，请刷新后重试。');
      await this.directory.removeEntry(name,{recursive:true});
      return {record_id:id,name:meta.name};
    });
  }
  async upload(id,api,onProgress) {
    if(id===this.activeId)throw Error('请先停止本次助手，再上传这条录制。');
    return this.withRecordLock(id,'exclusive',()=>this.uploadRecord(id,api,onProgress));
  }
  async uploadRecord(id,api,onProgress) {
    const {meta,directory,blob}=await this.loadRecord(id);
    const {parts,...manifest}=meta;
    manifest.part_count=parts?.length||0;manifest.status=meta.interrupted?'interrupted':meta.status;
    let result=await api('/api/recordings',{method:'POST',json:{record_id:id,total_bytes:blob.size,started_at:meta.started_at,mime_type:meta.mime_type,server_session:meta.server_session,manifest}});
    let offset=result.offset,retries=0;
    if(offset>blob.size)throw Error('服务器上的记录大小与本机不一致。');
    while(offset<blob.size) {
      const part=blob.slice(offset,offset+result.chunk_bytes),data=await part.arrayBuffer();
      try {
        result=await api(`/api/recordings/${id}/chunks`,{method:'PUT',body:data,headers:{'Content-Type':'application/octet-stream','X-Upload-Offset':String(offset),'X-Chunk-SHA256':await sha256(data)}});
        if(result.offset<=offset)throw Error('上传没有推进，请重试。');
        offset=result.offset;retries=0;onProgress(offset,blob.size);
      } catch(error) {
        if(error.status===401 || error.status===403 || ++retries>3)throw error;
        await new Promise(resolve=>setTimeout(resolve,1000*retries));
        result=await api(`/api/recordings/${id}`);offset=result.offset;
      }
    }
    result=await api(`/api/recordings/${id}/complete`,{method:'POST',json:{}});
    if(result.status!=='complete' || result.offset!==blob.size || !result.sha256)throw Error('服务器尚未确认保存完整。');
    meta.uploaded={origin:location.origin,at:new Date().toISOString(),sha256:result.sha256,location:result.saved_location};
    await writeJSON(directory,'manifest.json',meta);return result;
  }
  async begin({video,sourceKind,serverSession,audioStream,includeMicrophone=false,onError,onStatus}) {
    if(this.activeId)throw Error('请先停止当前录制。');
    if(!window.MediaRecorder)throw Error('当前浏览器不支持录制。');
    const estimate=await navigator.storage.estimate();
    if(estimate.quota && estimate.quota-(estimate.usage||0)<32*1024*1024)throw Error('本机存储空间不足，请先备份记录，或关闭保存后再开始。');
    const persisted=await navigator.storage.persist().catch(()=>false);
    const id=crypto.randomUUID(),started=new Date(),name=stamp(started)+'_'+id.slice(0,8);
    const directory=await this.directory.getDirectoryHandle(name,{create:true});
    const candidates=['video/webm;codecs=vp8,opus','video/webm;codecs=vp9,opus','video/webm'];
    const mime=candidates.find(x=>MediaRecorder.isTypeSupported(x));
    if(!mime)throw Error('此浏览器没有可用的 WebM 音视频编码器。');
    let source=video.srcObject||video.captureStream?.();
    if(!source?.getVideoTracks().length)throw Error('无法录制当前视频源，请重新开始或选择摄像头。');
    const input=new MediaStream([...source.getVideoTracks().map(t=>t.clone()),...audioStream.getAudioTracks().map(t=>t.clone())]);
    const settings=source.getVideoTracks()[0].getSettings();
    const meta={record_id:id,name,started_at:started.toISOString(),timezone:'Asia/Shanghai',server_session:serverSession,username:this.username,
      source:sourceKind,width:video.videoWidth,height:video.videoHeight,source_fps:settings.frameRate||null,mime_type:mime,
      status:'recording',persistent_storage:persisted,total_bytes:0,duration_seconds:0,parts:[],events:[],version:VERSION,format_version:1,
      microphone_opt_in:includeMicrophone===true,
      audio_source:includeMicrophone===true?'AI playback and microphone while voice capture is available; source-video audio excluded':'AI playback WebAudio bus only; microphone and source-video audio excluded',video_source:'original client video track, no UI overlays or subtitle masking'};
    let release=async()=>{};
    try {
      release=await this.holdRecordingLock(id);
      await writeJSON(directory,'manifest.json',meta);
      const recording=new SessionRecording({directory,meta,input,onError,onStatus,
        onStopped:async()=>{if(this.activeId===id)this.activeId=null;await release();}});
      this.activeId=id;await recording.start();return recording;
    } catch(error) {
      if(this.activeId===id)this.activeId=null;
      input.getTracks().forEach(track=>track.stop());await release();throw error;
    }
  }
}

class SessionRecording {
  constructor({directory,meta,input,onError,onStatus,onStopped}) {
    Object.assign(this,{directory,meta,input,onError,onStatus,onStopped});
    this.writes=Promise.resolve();this.pendingBytes=0;this.failure=null;this.index=0;this.stopPromise=null;
  }
  async start() {
    this.started=performance.now();
    this.recorder=new MediaRecorder(this.input,{mimeType:this.meta.mime_type,videoBitsPerSecond:6000000,audioBitsPerSecond:128000});
    this.recorder.ondataavailable=({data})=>{
      if(!data.size)return;
      const index=this.index++;this.pendingBytes+=data.size;
      if(this.pendingBytes>64*1024*1024)this.fail(Error('本机写入速度跟不上录制，请停止后重试。'));
      this.writes=this.writes.then(async()=>{
        if(this.failure)return;
        const name=`part-${String(index).padStart(6,'0')}.webm`,file=await this.directory.getFileHandle(name,{create:true});
        const writer=await file.createWritable();
        try {await writer.write(data);await writer.close();}catch(error){await writer.abort().catch(()=>{});throw error;}
        const hash=await sha256(await data.arrayBuffer());
        this.meta.parts.push({name,bytes:data.size,sha256:hash});this.meta.total_bytes+=data.size;
        this.meta.duration_seconds=this.elapsed();
        await writeJSON(this.directory,'manifest.json',this.meta);
        this.onStatus?.(this.meta);
      }).catch(error=>this.fail(error)).finally(()=>{this.pendingBytes-=data.size;});
    };
    this.recorder.onerror=event=>this.fail(event.error||Error('录制失败'));
    // Do not wait for the first encoded video frame while a file source is
    // paused: the caller resumes the source immediately after start returns.
    this.recorder.start(1000);
    this.log('recording.started',{});
  }
  elapsed(){return (performance.now()-this.started)/1000;}
  log(type,data) {
    this.meta.events.push({type,t:Math.round(this.elapsed()*1000)/1000,...data});
  }
  fail(error) {
    if(this.failure)return;
    this.failure=String(error.message||error);this.onError?.(Error('本地录制保存失败，已保存片段仍会保留：'+this.failure));
  }
  flush(){if(this.recorder.state==='recording')this.recorder.requestData();}
  async stop(reason='user_stop') {
    if(this.stopPromise)return this.stopPromise;
    this.stopPromise=(async()=>{
      const stoppedElapsed=this.elapsed(),stoppedAt=new Date().toISOString();
      this.log('recording.stopped',{reason});
      if(this.recorder.state!=='inactive')await new Promise(resolve=>{this.recorder.addEventListener('stop',resolve,{once:true});this.recorder.stop();});
      await this.writes;
      this.input.getTracks().forEach(t=>t.stop());
      this.meta.duration_seconds=stoppedElapsed;this.meta.stopped_at=stoppedAt;
      this.meta.status=this.failure?'interrupted':'complete';this.meta.stop_reason=reason;
      if(this.failure)this.meta.error=this.failure;
      try {await writeJSON(this.directory,'manifest.json',this.meta);return this.meta;}
      finally {await this.onStopped?.();}
    })();
    return this.stopPromise;
  }
}
