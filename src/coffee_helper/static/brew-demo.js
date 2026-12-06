// Drives the instructional timeline. The viewer renders poses and RTC mouth motion separately.
const ACTION_LENGTHS = {
  dripper: 6000, paper: 6500, rinse: 7800, discard: 7900, grounds: 6900,
  first_pour: 7800, bloom: 6500, next_pour: 8000, drawdown: 8500,
};
const moodGesture = mood => ({listening:'Listen',surprised:'Listen',happy:'Nod',laugh:'Nod',proud:'Nod',
  excited:'Wave',playful:'Wave',warm:'Idle',confident:'Idle'}[mood]);

export function createBrewDemo(host, {onBeat=()=>{},onStatus=()=>{},onMotion=()=>{},
  loadRenderer=()=>import('./bearista-pour-over-viewer.js'),
  loadStageRenderer,
  now=()=>performance.now(),requestFrame=callback=>requestAnimationFrame(callback),cancelFrame=id=>cancelAnimationFrame(id),
} = {}) {
  let viewer=null, loading=null, serial=0, frame=null, moodTimer=null, run=null;
  let step=null, speaking=0, lipsyncTrack=null, paperCue=false, mood=null, lastGesture=null;
  let stage=null, stageAdapter=null, stageLoading=null;
  let progress=0, roundOffset=0, context={}, previousBeat=-1, previousMotion='';
  function status(value, rig) {
    host.dataset.rigStatus=value;
    onStatus({status:value,text:value==='unavailable'?'3D unavailable':value,...(rig?{rig}:{})});
  }
  function applyFace() {
    if(!viewer)return;
    viewer.setLipsyncTrack(lipsyncTrack);
    viewer.setSpeaking(speaking>0);
    const gesture=run||speaking>0?'Idle':moodGesture(mood)||'Listen';
    if(gesture!==lastGesture){viewer.gesture(gesture);lastGesture=gesture;}
  }
  function paint() {
    if(!viewer||!step)return;
    const active=context.preview&&step==='bloom'
      ? {...context,remaining:Math.max(0,Math.ceil(context.bloomSeconds*(1-progress)))}
      : {...context};
    if(step==='next_pour'&&context.preview)active.round=2+roundOffset;
    const pose=viewer.setBrewFrame(step,progress,active);
    const label=pose?.label||'', camera=pose?.camera||'';
    const stamp=[step,active.grams,active.remaining,active.round,active.rounds,active.waiting,label,camera].join('|');
    if(stamp!==previousMotion){previousMotion=stamp;onMotion({step,context:active,label,camera});}
  }
  async function ensure() {
    if(viewer)return viewer;
    if(loading)return loading;
    const own=serial;status('loading');
    loading=(async()=>{
      let next;
      try {
        const module=await loadRenderer();
        if(own!==serial)return null;
        next=await module.createRiggedBearista(host);
        if(own!==serial){next.dispose();return null;}
        viewer=next;lastGesture=null;status('ready',next.rig);applyFace();paint();return next;
      } catch (_) {
        next?.dispose?.();
        if(own===serial){viewer=null;status('unavailable');}
        return null;
      } finally {if(own===serial)loading=null;}
    })();
    return loading;
  }
  function finish(reason) {
    const previous=run;
    if(!previous)return;
    run=null;
    if(frame!==null)cancelFrame(frame);
    frame=null;onBeat(Math.max(0,previousBeat),false);
    previous.resolve({reason});applyFace();
  }
  function stop() {
    if(!run)return;
    // Reset an interrupted stroke to the step's stationary starting pose.
    progress=0;roundOffset=0;
    finish('interrupted');paint();
  }
  function select(next, nextContext) {
    step=next;context={...nextContext};progress=0;roundOffset=0;previousMotion='';
    previousBeat=0;onBeat(0,false);
  }
  function show(next, nextContext={}) {
    stop();select(next,nextContext);
    void ensure().then(paint);
  }
  function play(next=step, {context:nextContext=context}={}) {
    stop();
    if(!next)return Promise.resolve({reason:'unavailable'});
    select(next,nextContext);
    let resolve;const done=new Promise(callback=>{resolve=callback;});
    const owner={resolve};run=owner;previousBeat=-1;
    void ensure().then(model=>{
      if(run!==owner)return;
      if(!model){finish('unavailable');return;}
      applyFace();
      const count=next==='next_pour'&&context.preview?Math.max(1,(context.rounds||2)-1):1;
      const duration=next==='bloom'&&context.preview
        ?Math.max(6500,context.bloomSeconds*1000||0):ACTION_LENGTHS[next]||6500;
      const start=now();
      const tick=time=>{
        if(run!==owner)return;
        const elapsed=Math.max(0,time-start);
        roundOffset=Math.min(count-1,Math.floor(elapsed/duration));
        progress=Math.min(1,(elapsed-duration*roundOffset)/duration);
        const beat=Math.min(2,Math.floor(progress*3));
        paint();
        if(beat!==previousBeat){previousBeat=beat;onBeat(beat,elapsed<duration*count);}
        if(elapsed>=duration*count)finish('completed');
        else frame=requestFrame(tick);
      };
      tick(start);
    });
    return done;
  }
  function setContext(next={}) {
    context={...next};
    if(!run)paint();
  }
  function setSpeaking(level) {
    speaking=Math.max(0,Math.min(1,Number(level)||0));
    if(viewer)applyFace();else if(speaking>0)void ensure().then(applyFace);
  }
  function setLipsyncTrack(track) {
    lipsyncTrack=track?.readyState==='ended'?null:track;
    if(viewer)viewer.setLipsyncTrack(lipsyncTrack);
  }
  function setPaperCue(value) {paperCue=!!value;host.dataset.paperCue=String(paperCue);}
  function setMood(value,holdMs=3600) {
    mood=value||null;clearTimeout(moodTimer);moodTimer=null;applyFace();
    if(mood&&holdMs>0)moodTimer=setTimeout(()=>{mood=null;moodTimer=null;applyFace();},holdMs);
  }
  function ensureStage() {
    if (stage) return Promise.resolve(stage);
    if (typeof loadStageRenderer !== 'function') return Promise.resolve(null);
    if (!stageLoading) {
      stageLoading = Promise.resolve().then(() => loadStageRenderer()).then(async renderer => {
        const created = renderer.createBrewStage(host);
        const info = await created.ready;
        stage = created;
        stageAdapter = renderer.createServerStateAdapter?.(created) ?? null;
        host.dataset.rigRenderer = info?.renderer || 'webgpu';
        return created;
      }).finally(() => { stageLoading = null; });
    }
    return stageLoading;
  }
  function dispose() {
    finish('interrupted');clearTimeout(moodTimer);moodTimer=null;
    step=null;mood=null;speaking=0;lipsyncTrack=null;context={};
    serial++;loading=null;viewer?.dispose();viewer=null;stage?.dispose?.();stage=null;stageAdapter=null;lastGesture=null;
    host.dataset.rigSpeaking='false';status('stopped');
  }
  return {show,play,stop,dispose,setContext,setMood,setSpeaking,setLipsyncTrack,setPaperCue,
    enterStage: (id, options) => ensureStage().then(live => live?.enterStage?.(id, options)),
    applyServerState: (state, options) => stageAdapter?.applyServerState?.(state, options),
    setInset: (preset, options) => stage?.setInset?.(preset, options),
    hasBrewStage: () => Boolean(stage),
    getStage: () => stage};
}
