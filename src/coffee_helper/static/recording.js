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

function roundRectPath(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, radius);
    return;
  }
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function sourceDimensions(el) {
  if (!el) return [0, 0];
  const w = Number(el.videoWidth || el.naturalWidth || el.width || 0);
  const h = Number(el.videoHeight || el.naturalHeight || el.height || 0);
  return [w, h];
}

function drawCover(ctx, el, dx, dy, dw, dh) {
  const [sw, sh] = sourceDimensions(el);
  if (!(sw > 0 && sh > 0)) return false;
  const scale = Math.max(dw / sw, dh / sh);
  const cw = dw / scale;
  const ch = dh / scale;
  const sx = Math.max(0, (sw - cw) / 2);
  const sy = Math.max(0, (sh - ch) / 2);
  try {
    ctx.drawImage(el, sx, sy, cw, ch, dx, dy, dw, dh);
    return true;
  } catch (_) {
    return false;
  }
}

function drawContain(ctx, el, dx, dy, dw, dh) {
  const [sw, sh] = sourceDimensions(el);
  if (!(sw > 0 && sh > 0)) return false;
  const scale = Math.min(dw / sw, dh / sh);
  const rw = sw * scale;
  const rh = sh * scale;
  const rx = dx + (dw - rw) / 2;
  const ry = dy + (dh - rh) / 2;
  try {
    ctx.drawImage(el, 0, 0, sw, sh, rx, ry, rw, rh);
    return true;
  } catch (_) {
    return false;
  }
}

function wrapLines(ctx, text, maxWidth, maxLines = 3) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const lines = [];
  let line = '';
  for (const ch of clean) {
    const candidate = line + ch;
    const width = typeof ctx.measureText === 'function' ? ctx.measureText(candidate).width : candidate.length * 14;
    if (width > maxWidth && line) {
      lines.push(line);
      if (lines.length >= maxLines) {
        lines[maxLines - 1] = lines[maxLines - 1].slice(0, Math.max(1, lines[maxLines - 1].length - 1)) + '…';
        return lines;
      }
      line = ch;
    } else {
      line = candidate;
    }
  }
  if (line && lines.length < maxLines) lines.push(line);
  return lines;
}

export function createStageCompositeCapture({
  stageRoot,
  video,
  document = globalThis.document,
  width = 1280,
  height = 720,
  fps = 30,
  setIntervalFn = globalThis.setInterval,
  clearIntervalFn = globalThis.clearInterval,
} = {}) {
  if (!stageRoot || !document?.createElement) return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext?.('2d');
  if (!ctx || typeof canvas.captureStream !== 'function') return null;

  let trackedStageCanvas = null;
  let stageMirror = null;
  let stageMirrorStream = null;

  function releaseMirror() {
    try { stageMirrorStream?.getTracks?.().forEach(t => t.stop()); } catch (_) {}
    if (stageMirror) {
      try { stageMirror.pause?.(); } catch (_) {}
      stageMirror.srcObject = null;
    }
    stageMirror = null;
    stageMirrorStream = null;
    trackedStageCanvas = null;
  }

  function syncStageMirror() {
    const nextCanvas = stageRoot.querySelector?.('#brewDemo canvas') || null;
    if (nextCanvas === trackedStageCanvas) return nextCanvas;
    releaseMirror();
    trackedStageCanvas = nextCanvas;
    if (nextCanvas && typeof nextCanvas.captureStream === 'function') {
      try {
        stageMirrorStream = nextCanvas.captureStream(fps);
        stageMirror = document.createElement('video');
        stageMirror.muted = true;
        stageMirror.playsInline = true;
        stageMirror.srcObject = stageMirrorStream;
        Promise.resolve(stageMirror.play?.()).catch(() => {});
      } catch (_) {
        releaseMirror();
        trackedStageCanvas = nextCanvas;
      }
    }
    return nextCanvas;
  }

  const byId = id => document.getElementById?.(id) || stageRoot.querySelector?.('#' + id) || null;
  const textOf = el => (typeof el?.textContent === 'string' ? el.textContent.replace(/\s+/g, ' ').trim() : '');

  function renderFrame() {
    ctx.fillStyle = '#17231c';
    ctx.fillRect(0, 0, width, height);

    const stageCanvas = syncStageMirror();
    let drewStage = false;
    if (stageMirror && (stageMirror.readyState ?? 0) >= 2) {
      drewStage = drawCover(ctx, stageMirror, 0, 0, width, height);
    }
    if (!drewStage && stageCanvas) {
      drewStage = drawCover(ctx, stageCanvas, 0, 0, width, height);
    }
    if (!drewStage) {
      const posterImg = stageRoot.querySelector?.('.stage-live-poster img');
      if (posterImg) drawCover(ctx, posterImg, 0, 0, width, height);
    }

    const rootRect = stageRoot.getBoundingClientRect?.() || {left: 0, top: 0, width, height};
    const scaleX = rootRect.width > 0 ? width / rootRect.width : 1;
    const scaleY = rootRect.height > 0 ? height / rootRect.height : 1;

    const panel = byId('stageFloatingPanel');
    const panelOpen = !panel || panel.dataset?.open !== 'false';
    const roiCanvas = byId('roiPicker');
    let panelBox = null;

    if (panelOpen) {
      const pr = panel?.getBoundingClientRect?.();
      const pw = pr?.width > 40 ? Math.min(372, Math.max(290, Math.round(pr.width * scaleX))) : 336;
      let px = pr?.width > 40 ? Math.round((pr.left - rootRect.left) * scaleX) : width - pw - 20;
      let py = pr?.height > 40 ? Math.round((pr.top - rootRect.top) * scaleY) : 52;
      px = Math.max(16, Math.min(width - pw - 16, px));
      py = Math.max(16, Math.min(height - 220, py));

      const pad = 14;
      const innerW = pw - pad * 2;
      const camH = Math.round(innerW * 9 / 16);
      const liveBadge = textOf(byId('liveBadge')) || '● 实时引导';
      const beanSel = textOf(byId('beanSelection'));
      const phaseText = textOf(byId('phase'));
      const timerEl = byId('timer');
      const timerText = timerEl && !timerEl.hidden ? textOf(timerEl) : '';

      const progressEl = byId('stageBrewProgress');
      const showProgress = Boolean(progressEl && !progressEl.hidden);
      const stepRows = [];
      let pourText = '';
      let instLines = [];
      ctx.font = '13px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      if (showProgress) {
        const items = progressEl.querySelectorAll?.('.stage-preparation-checklist li') || [];
        for (const li of items) {
          const spans = li.children || [];
          const label = textOf(spans[0]);
          const val = textOf(spans[1]);
          if (label) stepRows.push([label, val]);
        }
        pourText = textOf(progressEl.querySelector?.('.stage-pour-progress'));
        const inst = textOf(progressEl.querySelector?.('.stage-current-instruction'));
        if (inst) instLines = wrapLines(ctx, inst, innerW, 3);
      }

      let totalH = pad + 24 + 8 + camH + 10;
      if (beanSel) totalH += 20;
      if (phaseText || timerText) totalH += 20;
      if (stepRows.length) totalH += 8 + stepRows.length * 20;
      if (pourText) totalH += 24;
      if (instLines.length) totalH += 6 + instLines.length * 18;
      totalH = Math.min(height - py - 16, totalH + pad);
      panelBox = {x: px, y: py, w: pw, h: totalH};

      ctx.save();
      roundRectPath(ctx, px, py, pw, totalH, 18);
      ctx.fillStyle = 'rgba(15, 36, 24, 0.84)';
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
      ctx.stroke();
      ctx.clip();

      let cy = py + pad;
      ctx.font = '600 14px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      ctx.fillStyle = '#fffdf9';
      ctx.textBaseline = 'top';
      ctx.fillText('控制面板', px + pad, cy);
      ctx.font = '12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      ctx.fillStyle = '#8ef0b4';
      const badgeW = typeof ctx.measureText === 'function' ? ctx.measureText(liveBadge).width : liveBadge.length * 11;
      ctx.fillText(liveBadge, Math.max(px + pad + 72, px + pw - pad - badgeW), cy + 1);
      cy += 24;

      const camX = px + pad;
      const camY = cy + 4;
      ctx.save();
      roundRectPath(ctx, camX, camY, innerW, camH, 10);
      ctx.fillStyle = '#0c1611';
      ctx.fill();
      ctx.clip();
      if (video && ((video.readyState ?? 0) >= 2 || video.videoWidth > 0)) {
        drawContain(ctx, video, camX, camY, innerW, camH);
      }
      if (roiCanvas && roiCanvas.width > 0 && roiCanvas.height > 0) {
        try { ctx.drawImage(roiCanvas, camX, camY, innerW, camH); } catch (_) {}
      }
      ctx.restore();
      cy = camY + camH + 10;

      if (beanSel) {
        ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        ctx.fillStyle = '#ffd98e';
        ctx.fillText(wrapLines(ctx, beanSel, innerW, 1)[0] || beanSel, px + pad, cy);
        cy += 20;
      }
      if (phaseText || timerText) {
        ctx.font = '13px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        ctx.fillStyle = '#e7f3ec';
        const row = [phaseText, timerText].filter(Boolean).join(' · ');
        ctx.fillText(wrapLines(ctx, row, innerW, 1)[0] || row, px + pad, cy);
        cy += 20;
      }
      if (stepRows.length) {
        cy += 4;
        ctx.font = '12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        for (const [label, val] of stepRows) {
          ctx.fillStyle = val ? '#ffffff' : 'rgba(255,255,255,0.62)';
          ctx.fillText((val ? '✓ ' : '○ ') + label, px + pad, cy);
          if (val) {
            ctx.fillStyle = '#8ef0b4';
            const vw = typeof ctx.measureText === 'function' ? ctx.measureText(val).width : val.length * 12;
            ctx.fillText(val, px + pw - pad - vw, cy);
          }
          cy += 20;
        }
      }
      if (pourText) {
        cy += 2;
        ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        ctx.fillStyle = '#ffd98e';
        ctx.fillText(pourText, px + pad, cy);
        cy += 22;
      }
      if (instLines.length) {
        cy += 2;
        ctx.font = '12.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        ctx.fillStyle = 'rgba(255, 253, 249, 0.9)';
        for (const line of instLines) {
          ctx.fillText(line, px + pad, cy);
          cy += 18;
        }
      }
      ctx.restore();
    } else if (video && ((video.readyState ?? 0) >= 2 || video.videoWidth > 0)) {
      const camW = 256, camH = 144, camX = width - camW - 20, camY = 52;
      ctx.save();
      roundRectPath(ctx, camX, camY, camW, camH, 12);
      ctx.fillStyle = '#0c1611';
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
      ctx.stroke();
      ctx.clip();
      drawContain(ctx, video, camX, camY, camW, camH);
      if (roiCanvas && roiCanvas.width > 0 && roiCanvas.height > 0) {
        try { ctx.drawImage(roiCanvas, camX, camY, camW, camH); } catch (_) {}
      }
      ctx.restore();
    }

    const beanMenu = stageRoot.querySelector?.('.stage-bean-menu');
    if (beanMenu && !beanMenu.hidden) {
      const cards = [...(beanMenu.querySelectorAll?.('#beanOptions button, #beanOptions [role="radio"], #beanOptions .bean-card') || [])]
        .map(el => textOf(el))
        .filter(Boolean)
        .slice(0, 3);
      if (cards.length) {
        const menuW = Math.min(720, width - (panelBox ? panelBox.w + 64 : 64));
        const menuX = panelBox && panelBox.x > width / 2 ? Math.max(20, (panelBox.x - menuW) / 2) : Math.round((width - menuW) / 2);
        const menuH = 64;
        const menuY = height - menuH - 96;
        ctx.save();
        roundRectPath(ctx, menuX, menuY, menuW, menuH, 14);
        ctx.fillStyle = 'rgba(15, 36, 24, 0.82)';
        ctx.fill();
        ctx.strokeStyle = 'rgba(255, 217, 142, 0.35)';
        ctx.stroke();
        ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        ctx.fillStyle = '#ffd98e';
        ctx.textBaseline = 'top';
        ctx.fillText('今日豆单 · 语音或点选', menuX + 16, menuY + 11);
        ctx.font = '12.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        ctx.fillStyle = '#fffdf9';
        const summary = cards.map(c => c.slice(0, 18)).join('   |   ');
        ctx.fillText(wrapLines(ctx, summary, menuW - 32, 1)[0] || summary, menuX + 16, menuY + 34);
        ctx.restore();
      }
    }

    const qText = textOf(byId('voiceQuestion'));
    const aText = textOf(byId('voiceAnswer'));
    if (qText || aText) {
      const availLeft = panelBox && panelBox.x < width / 2 ? panelBox.x + panelBox.w + 20 : 24;
      const availRight = panelBox && panelBox.x >= width / 2 ? panelBox.x - 20 : width - 24;
      const subW = Math.max(360, Math.min(760, availRight - availLeft));
      const subX = Math.round(availLeft + Math.max(0, (availRight - availLeft - subW) / 2));
      ctx.font = '15px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      const qLines = qText ? wrapLines(ctx, '你：' + qText, subW - 32, 1) : [];
      const aLines = aText ? wrapLines(ctx, '小熊：' + aText, subW - 32, 2) : [];
      const subH = 20 + (qLines.length + aLines.length) * 22;
      const subY = height - subH - 18;

      ctx.save();
      roundRectPath(ctx, subX, subY, subW, subH, 14);
      ctx.fillStyle = 'rgba(12, 28, 20, 0.84)';
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.2)';
      ctx.stroke();
      ctx.textBaseline = 'top';
      let sy = subY + 10;
      if (qLines.length) {
        ctx.font = '13.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        ctx.fillStyle = '#a9e5c3';
        ctx.fillText(qLines[0], subX + 16, sy);
        sy += 21;
      }
      if (aLines.length) {
        ctx.font = '600 15px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        ctx.fillStyle = '#fffdf9';
        for (const line of aLines) {
          ctx.fillText(line, subX + 16, sy);
          sy += 22;
        }
      }
      ctx.restore();
    }
  }

  renderFrame();
  const intervalMs = Math.max(16, Math.round(1000 / fps));
  const timer = setIntervalFn(renderFrame, intervalMs);
  const stream = canvas.captureStream(fps);

  let stopped = false;
  return {
    canvas,
    stream,
    width,
    height,
    fps,
    videoSource: 'stage_display_composite_1280x720',
    renderFrame,
    stop() {
      if (stopped) return;
      stopped = true;
      clearIntervalFn(timer);
      releaseMirror();
      try { stream.getTracks?.().forEach(t => t.stop()); } catch (_) {}
    },
  };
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
  async begin({video,stageRoot=null,sourceKind,serverSession,audioStream,includeMicrophone=false,onError,onStatus}) {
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
    const composite=stageRoot?createStageCompositeCapture({stageRoot,video}):null;
    let source=composite?.stream||video.srcObject||video.captureStream?.();
    if(!source?.getVideoTracks().length){composite?.stop();throw Error('无法录制当前视频源，请重新开始或选择摄像头。');}
    const videoTracks=composite?source.getVideoTracks():source.getVideoTracks().map(t=>t.clone());
    const input=new MediaStream([...videoTracks,...audioStream.getAudioTracks().map(t=>t.clone())]);
    const settings=source.getVideoTracks()[0].getSettings?.()||{};
    const meta={record_id:id,name,started_at:started.toISOString(),timezone:'Asia/Shanghai',server_session:serverSession,username:this.username,
      source:sourceKind,width:composite?composite.width:video.videoWidth,height:composite?composite.height:video.videoHeight,
      source_fps:composite?composite.fps:(settings.frameRate||null),mime_type:mime,
      status:'recording',persistent_storage:persisted,total_bytes:0,duration_seconds:0,parts:[],events:[],version:VERSION,format_version:1,
      microphone_opt_in:includeMicrophone===true,
      audio_source:includeMicrophone===true?'AI playback and microphone while voice capture is available; source-video audio excluded':'AI playback WebAudio bus only; microphone and source-video audio excluded',
      video_source:composite?composite.videoSource:'original client video track, no UI overlays or subtitle masking'};
    let release=async()=>{};
    try {
      release=await this.holdRecordingLock(id);
      await writeJSON(directory,'manifest.json',meta);
      const recording=new SessionRecording({directory,meta,input,onError,onStatus,
        onCleanup:()=>composite?.stop(),
        onStopped:async()=>{if(this.activeId===id)this.activeId=null;await release();}});
      this.activeId=id;await recording.start();return recording;
    } catch(error) {
      if(this.activeId===id)this.activeId=null;
      composite?.stop();
      input.getTracks().forEach(track=>track.stop());await release();throw error;
    }
  }
}

class SessionRecording {
  constructor({directory,meta,input,onError,onStatus,onCleanup,onStopped}) {
    Object.assign(this,{directory,meta,input,onError,onStatus,onCleanup,onStopped});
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
      try {this.onCleanup?.();} catch(_) {}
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
