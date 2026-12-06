'use strict';
// Real captured frames only. Encoded HD data stays on the client, bounded by
// both source time and bytes. The server can request a small causal sample.
let encoder, config, segments=[], bytes=0, lastKey=-1e10, lastFrame=-1e10, lastPreview=-1e10;
let roi=null,latestSource=null,latestSourceT=0;
let mode='webcodecs', current, options, busyFetch=false, closed=false, raw=[];
let canvas=new OffscreenCanvas(1,1), ctx=canvas.getContext('2d',{alpha:false});
const MAX_BYTES=192*1024*1024, KEEP=600;
function prune(now) {
  while(segments.length>1 && (now-segments[0].end>KEEP || bytes>MAX_BYTES)) bytes-=segments.shift().bytes;
  while(raw.length && (now-raw[0].t>30 || bytes>64*1024*1024)) bytes-=raw.shift().data.byteLength;
}
function currentRoi(t) {return roi?.box && (roi.manual || t<=roi.valid_until) ? roi.box : null;}
async function jpeg(frame,side,quality=.8,box=null) {
  const [x,y,w,h]=box||[0,0,1,1], sw=frame.displayWidth*w,sh=frame.displayHeight*h;
  const ratio=Math.min(1,side/Math.max(sw,sh));
  canvas.width=Math.max(2,Math.round(sw*ratio));canvas.height=Math.max(2,Math.round(sh*ratio));
  ctx.drawImage(frame,x*frame.displayWidth,y*frame.displayHeight,sw,sh,0,0,canvas.width,canvas.height);
  for(const [mx,my,mw,mh] of options?.masks||[]) {ctx.fillStyle='#161616';ctx.fillRect((mx-x)/w*canvas.width,(my-y)/h*canvas.height,mw/w*canvas.width,mh/h*canvas.height);}
  return (await canvas.convertToBlob({type:'image/jpeg',quality})).arrayBuffer();
}
async function initEncoder(frame) {
  if(!self.VideoEncoder || !self.VideoDecoder) {mode='jpeg';return;}
  const candidate={codec:'avc1.42002a',width:frame.displayWidth,height:frame.displayHeight,
    bitrate:3000000,framerate:15,latencyMode:'realtime',avc:{format:'annexb'}};
  try {
    if(!(await VideoEncoder.isConfigSupported(candidate)).supported) {mode='jpeg';return;}
    encoder=new VideoEncoder({output(chunk,meta) {
      if(closed)return;
      if(meta.decoderConfig) config=meta.decoderConfig;
      if(chunk.type==='key') {current={start:chunk.timestamp/1e6,end:chunk.timestamp/1e6,bytes:0,chunks:[],config};segments.push(current);}
      if(!current)return;
      const data=new Uint8Array(chunk.byteLength);chunk.copyTo(data);
      current.chunks.push({type:chunk.type,timestamp:chunk.timestamp,duration:chunk.duration,data});
      current.bytes+=data.byteLength;current.end=chunk.timestamp/1e6;bytes+=data.byteLength;prune(current.end);
    },error(error){postMessage({type:'error',message:'高清视频缓存故障：'+error.message});}});
    encoder.configure(candidate);
  } catch(_) {mode='jpeg';encoder=null;}
}
async function capture(frame,t) {
  try {
    if(closed || t-lastFrame<1/(mode==='jpeg'?10:15)-.002)return;
    if(!encoder && !raw.length && lastFrame<0)await initEncoder(frame);
    lastFrame=t;latestSource?.close();latestSource=frame.clone();latestSourceT=t;
    if(mode==='webcodecs' && encoder) {
      if(encoder.encodeQueueSize<3) {const key=t-lastKey>=2;encoder.encode(frame,{keyFrame:key});if(key)lastKey=t;}
    } else {
      const data=await jpeg(frame,1920,.78);raw.push({t,data});bytes+=data.byteLength;prune(t);
    }
    const slow=options?.lean===true;
    if(t-lastPreview>=.5-.005) {
      lastPreview=t;
      const box=currentRoi(t),data=await jpeg(frame,slow?288:(box?480:640),slow ? .5 : .78,box);
      const objectBox=box?roi?.object_box:null,objects=objectBox?await jpeg(frame,slow?320:400,slow ? .68 : .82,objectBox):null;
      postMessage({type:'preview',t,data,objects,roi:box},objects?[data,objects]:[data]);
      postMessage({type:'stats',mode,bytes,frames:mode==='jpeg'?raw.length:segments.reduce((a,s)=>a+s.chunks.length,0),
        effective_fps:(mode==='jpeg'?raw.length:segments.reduce((a,s)=>a+s.chunks.length,0))/Math.max(1,t-(mode==='jpeg'?raw[0]?.t:segments[0]?.start)||0),
        seconds:Math.max(0,t-(mode==='jpeg'?raw[0]?.t:segments[0]?.start)||0),width:frame.displayWidth,height:frame.displayHeight});
    }
  } finally {frame.close();postMessage({type:'ack'});}
}
async function fetchFrames(request) {
  if(busyFetch || closed) {postMessage({type:'detail.done',request_id:request.request_id});return;}
  busyFetch=true;const saved=[];
  try {
    const end=Math.min(request.end,lastFrame), start=Math.max(request.start,end-4), count=Math.min(request.max_frames||6,6);
    const times=Array.from({length:count},(_,i)=>start+(end-start)*i/Math.max(1,count-1));
    if(mode==='jpeg') {
      const seen=new Set();
      for(const t of times) {
        const eligible=raw.filter(r=>r.t<=end+.001);if(!eligible.length)continue;
        const row=eligible.reduce((a,b)=>Math.abs(a.t-t)<Math.abs(b.t-t)?a:b);
        if(seen.has(row.t))continue;seen.add(row.t);
        const bitmap=await createImageBitmap(new Blob([row.data],{type:'image/jpeg'}));
        const frame=new VideoFrame(bitmap,{timestamp:Math.round(row.t*1e6)});bitmap.close();
        const data=await jpeg(frame,request.max_side||960);frame.close();
        postMessage({type:'detail',request_id:request.request_id,t:row.t,data},[data]);
      }
    } else {
      await encoder.flush();
      const group=segments.filter(s=>s.end>=start && s.start<=end);
      if(!group.length)return;
      const decoder=new VideoDecoder({output(frame) {
        const t=frame.timestamp/1e6;
        if(t>=start-.1 && t<=end+.001) {
          const ix=times.reduce((best,v,i)=>Math.abs(v-t)<Math.abs(times[best]-t)?i:best,0);
          if(!saved[ix] || Math.abs(saved[ix].timestamp/1e6-times[ix])>Math.abs(t-times[ix])) {saved[ix]?.close();saved[ix]=frame;return;}
        }
        frame.close();
      },error(error){postMessage({type:'error',message:'高清补取失败：'+error.message});}});
      decoder.configure(group[0].config||config);
      try {
        for(const segment of group)for(const chunk of segment.chunks)if(chunk.timestamp/1e6<=end+.001)decoder.decode(new EncodedVideoChunk(chunk));
        await decoder.flush();
        for(const frame of saved.filter(Boolean)) {
          const data=await jpeg(frame,request.max_side||960);
          postMessage({type:'detail',request_id:request.request_id,t:frame.timestamp/1e6,data},[data]);
        }
      } finally {decoder.close();}
    }
  } catch(error) {postMessage({type:'error',message:'高清补取不可用：'+error.message});}
  finally {for(const frame of saved.filter(Boolean))frame.close();busyFetch=false;postMessage({type:'detail.done',request_id:request.request_id});}
}
let captureChain=Promise.resolve();
self.onmessage=async ({data:m})=>{
  if(m.type==='overview.now'){
    captureChain=captureChain.then(async()=>{if(!latestSource||closed)return;const frame=latestSource.clone(),t=latestSourceT;try{const slow=options?.lean===true,data=await jpeg(frame,slow?320:640,slow ? .55 : .76);postMessage({type:'overview',t,data},[data]);}finally{frame.close();}});return;
  }
  if(m.type==='roi'){roi=m;return;}
  if(m.type==='init') {options=m;return;}
  if(m.type==='frame')captureChain=captureChain.then(()=>capture(m.frame,m.t)).catch(error=>postMessage({type:'error',message:error.message}));
  if(m.type==='fetch'){await captureChain;await fetchFrames(m.request);}
  if(m.type==='close') {closed=true;latestSource?.close();latestSource=null;encoder?.close();segments=[];raw=[];bytes=0;}
};
