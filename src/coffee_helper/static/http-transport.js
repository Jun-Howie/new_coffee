// Same application messages over short HTTPS requests. There is one upload in
// flight, one latest unsent preview, and one long poll; no media backlog.
export class HttpTransport {
  constructor(csrf) {
    this.csrf=csrf;this.readyState=0;this.queue=[];this.inflight=0;this.sequence=0;this.controllers=new Set();
    queueMicrotask(()=>{this.readyState=1;this.onopen?.();});
  }
  get bufferedAmount(){return this.inflight+this.queue.reduce((sum,x)=>sum+(x.bytes||0),0);}
  async request(path,options={}) {
    const controller=new AbortController();this.controllers.add(controller);
    const timeout=setTimeout(()=>controller.abort(),15000);
    try {
      const response=await fetch(path,{credentials:'same-origin',...options,headers:{'Content-Type':'application/json','X-CSRF-Token':this.csrf,...options.headers},signal:controller.signal});
      const data=await response.json().catch(()=>({detail:'网络响应不可用'}));
      if(!response.ok){const error=Error(data.detail||'请求失败');error.status=response.status;throw error;}
      return data;
    } finally {clearTimeout(timeout);this.controllers.delete(controller);}
  }
  async recoverableRequest(path, options={}, prepareRetry=null) {
    const started=performance.now();
    while(this.readyState===1) {
      try {
        const result=await this.request(path,options);
        if(this.reconnecting) {
          this.reconnecting=false;
          this.onconnectionstate?.({state:'connected',resumed:true});
        }
        return result;
      } catch(error) {
        if(this.readyState!==1)throw error;
        if([400,401,403,404,410,422].includes(error.status)||performance.now()-started>=60000)throw error;
        if(!this.reconnecting) {
          this.reconnecting=true;
          this.queue=this.queue.filter(item=>item.kind!=='frame');
          this.onconnectionstate?.({state:'reconnecting'});
        }
        if(prepareRetry && !prepareRetry())return {dropped:true};
        await new Promise(resolve=>setTimeout(resolve,1000));
      }
    }
    throw new DOMException('Session closed','AbortError');
  }
  send(value) {
    if(this.readyState!==1)return;
    if(typeof value==='string') {
      const message=JSON.parse(value);
      if(message.type==='stop'&&message.brew_timing)this.stopTiming=message.brew_timing;
      if(message.type==='start') {void this.start(message);return;}
      const item={kind:'text',value:message};
      if(message.type==='clock') {
        const index=this.queue.findIndex(x=>x.kind==='text'&&x.value.type==='clock');
        if(index>=0)this.queue[index]=item;else this.queue.push(item);
      } else this.queue.push(item);
    } else {
      const bytes=value instanceof Uint8Array?value:new Uint8Array(value);
      const size=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(0);
      const meta=JSON.parse(new TextDecoder().decode(bytes.subarray(4,4+size)));
      if(meta.quality==='preview')this.queue=this.queue.filter(x=>!x.preview);
      if(meta.quality==='overview')this.queue=this.queue.filter(x=>!x.overview);
      let binary='';for(let at=0;at<bytes.length;at+=16384)binary+=String.fromCharCode(...bytes.subarray(at,at+16384));
      this.queue.push({kind:'frame',value:btoa(binary),bytes:bytes.length,frame_id:meta.frame_id,t:meta.t,preview:meta.quality==='preview',overview:meta.quality==='overview'});
    }
    if(this.queue.length>64){this.fail(Error('网络拥塞'));return;}
    void this.pump();
  }
  deliver(message){if(this.readyState===1)this.onmessage?.({data:JSON.stringify(message)});}
  async start(message) {
    try {
      const ready=await this.request('/api/live/start',{method:'POST',body:JSON.stringify(message)});
      this.id=ready.session;
      if(this.readyState!==1){void this.remove();return;}
      this.deliver(ready);void this.poll();void this.pump();
    } catch(error){this.fail(error);}
  }
  async pump() {
    if(this.pumping||!this.id||this.readyState!==1||!this.queue.length)return;
    this.pumping=true;
    try {
      while(this.readyState===1&&this.queue.length) {
        // Never combine a burst of high-resolution images into a large POST:
        // one image plus control messages bounds latency on slow uplinks.
        const batch=[];let images=0;
        while(this.queue.length&&batch.length<12) {
          if(this.queue[0].kind==='frame'&&images>=1)break;
          const item=this.queue.shift();batch.push(item);if(item.kind==='frame')images++;
        }
        this.inflight=batch.reduce((n,x)=>n+(x.bytes||0),0);
        const sequence=++this.sequence;
        const request={method:'POST',body:JSON.stringify({sequence,messages:batch.map(({kind,value})=>({kind,value}))})};
        await this.recoverableRequest(`/api/live/${this.id}/push`,request,()=>{
          const controls=batch.filter(item=>item.kind==='text');
          if(!controls.length)return false;
          request.body=JSON.stringify({sequence,messages:controls.map(({kind,value})=>({kind,value}))});
          return true;
        });
        this.inflight=0;
        for(const item of batch)if(item.kind==='frame')this.deliver({type:'frame.ack',session:this.id,frame_id:item.frame_id,t:item.t});
      }
    } catch(error){this.fail(error);}
    finally {this.inflight=0;this.pumping=false;}
  }
  async poll() {
    while(this.readyState===1) {
      try {
        const result=await this.recoverableRequest(`/api/live/${this.id}/poll`);
        if(result.closed){this.fail(Error('会话已结束'));return;}
        for(const message of result.messages||[])this.deliver(message);
      } catch(error) {
        if(this.readyState!==1)return;
        this.fail(error);return;
      }
    }
  }
  async remove() {
    if(this.id)await fetch(`/api/live/${this.id}`,{method:'DELETE',credentials:'same-origin',keepalive:true,headers:{'X-CSRF-Token':this.csrf,...(this.stopTiming?{'Content-Type':'application/json'}:{})},
      ...(this.stopTiming?{body:JSON.stringify({brew_timing:this.stopTiming})}:{})}).catch(()=>{});
  }
  close() {
    if(this.readyState===3)return;this.readyState=3;
    for(const controller of this.controllers)controller.abort();this.queue=[];
    void this.remove();
  }
  fail(error) {
    if(this.readyState===3)return;
    this.onerror?.(error);this.close();
    this.onclose?.({code:error.status===401?4401:1006,reason:error.message,wasClean:false});
  }
}

// Reconnect the same authenticated session. Never silently create a new brew.
export class SmartTransport {
  constructor(csrf) {
    this.csrf=csrf;this.readyState=0;this.connected=false;this.fallingBack=false;
    this.retryCount=0;this.recoveryStarted=0;this.startMessage=null;this.session=null;
    this.connect();
  }
  connect() {
    if(this.readyState===3)return;
    const socket=new WebSocket(`${location.protocol==='https:'?'wss':'ws'}://${location.host}/ws`);
    this.inner=socket;this.lastReceived=performance.now();
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>{if(this.inner!==socket)return;if(this.connected)socket.close();else this.fallback();},8000);
    socket.onopen=()=>{
      if(this.inner!==socket)return;
      if(this.connected)socket.send(JSON.stringify({...this.startMessage,resume_session:this.session}));
      else{this.readyState=1;this.onopen?.();}
    };
    socket.onmessage=event=>{
      if(this.inner!==socket)return;
      this.lastReceived=performance.now();const message=JSON.parse(event.data);
      if(message.type==='ready') {
        this.connected=true;this.readyState=1;this.session=message.session;
        this.retryCount=0;this.recoveryStarted=0;clearTimeout(this.timer);message.transport='websocket';
        clearInterval(this.watchdog);
        this.watchdog=setInterval(()=>{if(this.inner===socket&&performance.now()-this.lastReceived>6500)socket.close();},1000);
        this.onconnectionstate?.({state:'connected',resumed:!!message.resumed});
      }
      if(message.code==='resume_unavailable'){this.fail({code:4409,reason:message.text});return;}
      this.onmessage?.({data:JSON.stringify(message)});
    };
    socket.onerror=error=>{if(this.inner!==socket)return;if(!this.connected)this.fallback();};
    socket.onclose=event=>{
      if(this.inner!==socket||this.readyState===3)return;
      clearInterval(this.watchdog);clearTimeout(this.timer);
      if(!this.connected){this.fallback();return;}
      if([1008,4401,4409].includes(event.code)){this.fail(event);return;}
      this.readyState=0;this.recoveryStarted ||= performance.now();
      this.onconnectionstate?.({state:'reconnecting'});
      if(performance.now()-this.recoveryStarted>45000){this.fail({code:1006,reason:'重连超时，进度未重置，请重新核对后开始。'});return;}
      this.retryTimer=setTimeout(()=>this.connect(),Math.min(4000,500*2**this.retryCount++));
    };
  }
  get bufferedAmount(){return this.inner?.bufferedAmount||0;}
  send(value){
    if(typeof value==='string'){
      const message=JSON.parse(value);if(message.type==='start')this.startMessage=message;
    }
    if(this.readyState===1)this.inner.send(value);
  }
  fallback(){
    if(this.fallingBack||this.readyState===3||this.connected)return;
    this.fallingBack=true;clearTimeout(this.timer);clearInterval(this.watchdog);
    const old=this.inner;this.inner=null;old?.close();
    const http=new HttpTransport(this.csrf);this.inner=http;this.readyState=0;
    http.onopen=()=>{this.readyState=1;this.onopen?.();};
    http.onmessage=event=>{const m=JSON.parse(event.data);if(m.type==='ready')this.connected=true;this.onmessage?.(event);};
    http.onerror=error=>this.onerror?.(error);
    http.onclose=event=>{this.readyState=3;this.onclose?.(event);};
  }
  fail(event){this.close();this.onclose?.(event);}
  close(){clearTimeout(this.timer);clearTimeout(this.retryTimer);clearInterval(this.watchdog);this.readyState=3;this.inner?.close();}
}
