"""Independent visual facts; fast classification first, bounded ambiguous review."""
from __future__ import annotations
import asyncio,base64,io,json,os,time
from dataclasses import dataclass
from PIL import Image,ImageDraw
import numpy as np
import httpx
from .domain import Observation
from .roi import valid_box

@dataclass
class Frame:
    t: float
    jpeg: bytes
    quality: str = 'preview'
    frame_id: str = ''
    roi: list | None = None
    objects_jpeg: bytes | None = None
    overview_jpeg: bytes | None = None
    overview_t: float | None = None
    overview_id: str = ''
    def url(self):return 'data:image/jpeg;base64,'+base64.b64encode(self.jpeg).decode()
    def objects_url(self):return 'data:image/jpeg;base64,'+base64.b64encode(self.objects_jpeg or self.jpeg).decode()

def prepare(image: Image.Image, max_side=480, mask=None, roi=None):
    image=image.convert('RGB').copy()
    for x,y,w,h in mask or []:
        ImageDraw.Draw(image).rectangle((int(x*image.width),int(y*image.height),int((x+w)*image.width),int((y+h)*image.height)),fill=(22,22,22))
    box=valid_box(roi)
    if box:
        x,y,w,h=box;image=image.crop((round(x*image.width),round(y*image.height),round((x+w)*image.width),round((y+h)*image.height)))
    image.thumbnail((max_side,max_side))
    out=io.BytesIO();image.save(out,'JPEG',quality=82 if max_side>640 else 78)
    return out.getvalue()

def validate_jpeg(data: bytes):
    if not 100<len(data)<=2*1024*1024:raise ValueError('invalid frame size')
    with Image.open(io.BytesIO(data)) as image:
        if image.format!='JPEG' or image.width*image.height>4096*2160:raise ValueError('invalid image')
        image.verify()

def question(instructions,**criteria):return {'type':'choice','instructions':instructions,'criteria':criteria}

def model_object(payload):
    """Accept a JSON object, optionally fenced, with bounded failure semantics."""
    try:text=payload['choices'][0]['message']['content']
    except (KeyError,IndexError,TypeError) as exc:raise ValueError('missing model content') from exc
    if not isinstance(text,str):raise ValueError('model content must be text')
    result=json.loads(text[text.find('{'):text.rfind('}')+1])
    if not isinstance(result,dict):raise ValueError('model content must be a JSON object')
    return result

def fuse_flow(action_flow, probabilities, *, threshold=.8):
    """Strong independent contradiction is uncertainty, not a new pour/end.

    A missing/busy fact backend is not negative evidence. Moderate classifier
    uncertainty still permits the dedicated temporal action observer to work.
    """
    if action_flow not in ('yes','no'):return 'unknown'
    opposite='no' if action_flow=='yes' else 'yes'
    score=probabilities.get(opposite,0)
    if isinstance(score,(float,int)) and np.isfinite(score) and score>=threshold:return 'unknown'
    return action_flow

QUESTIONS={
 'visible':question('只判断是否有外部遮挡。滤纸本身挡住杯底不算外部遮挡，不要把旁边的人或远处物体当成遮挡。各物体是否存在另行判断。',
    clear='滤杯或滤纸主体可见，没有手、身体或其他物体盖住器具',occluded='手、身体、其他容器盖住滤杯关键区域',absent='整个分享壶和滤杯都不在画面中',unknown='无法判断'),
 'carafe':question('画面中是否有接住滤杯流下液体的分享壶？注水用的细嘴水壶不是分享壶。',
    present='可以看到下方接液体的分享壶或承接杯',absent='可看清操作区域，确实没有承接容器',unknown='未拍到或不能确认'),
 'dripper':question('最后一帧，分享壶或承接杯上方是否架着锥形/漏斗形滤杯？',
    present='承接容器上架有滤杯',absent='承接容器上没有滤杯',unknown='看不清是否有滤杯'),
 'paper':question('只看滤杯内部的杯壁材质。不要把玻璃滤杯说成滤纸，也不要把手中或旁边的纸算作已放好。',
    present='滤杯内衬着已撑开的不透明纸质锥形滤纸，可见纸面折痕或纸边',folded='纸质滤纸尚未撑开，像扇形纸片搭在滤杯口上',absent='滤杯内只有透明深色玻璃的条纹/竖向筋，没有独立纸质内衬',unknown='内壁被挡或细节不足，无法确定是否有纸'),
 'grounds':question('只看滤杯内部，不看其他杯或旁边容器。黑色圆形漏水孔/壶口/反光不等于咖啡粉；必须有颗粒粉床证据。',
    present='滤杯底部被实际棕色咖啡颗粒粉床或咖啡泡沫覆盖',absent='可见空的滤纸底，或空玻璃杯底的圆孔、圆环、透明竖纹，没有颗粒粉床',unknown='内容被挡住或像素不足，看不清'),
 'paper_wet':question('只判断已放在滤杯内的纸质滤纸是否被水润湿。没有滤纸或看不清请选unknown。',
    yes='滤纸有深色透湿痕迹、液体反光或贴湿在滤杯上',no='滤纸颜色均匀浅淡，干燥挺立，没有湿润痕迹',unknown='没有滤纸或无法确认干湿'),
 'bed':question('只观察最后一帧滤杯内的咖啡粉状态。玻璃筋、底孔、纸张和阴影都不是咖啡粉。',
    dry='确实可见干咖啡颗粒，粉床尚未湿润',wet='确实可见湿咖啡粉，有少量泡沫',pooled='咖啡粉上有明显积水或泡沫液面',drained='湿粉床露出，水面已经下降',empty='没有咖啡粉，只有空滤杯或空滤纸',unknown='看不清粉床'),
 'flow':question('比较两帧，是否正在向滤杯倒水？倾斜壶嘴正对杯中且出现冲击、泡沫/液面变化也算。静止直立水壶不是注水。',
    yes='有水流正进入滤杯或倾斜壶嘴下持续出现液面冲击变化',no='没有向滤杯倒水',unknown='无法判断'),
}
FINISH=question('整个滤杯是否被提离下面装有咖啡的分享壶？手触碰滤杯不算移走。',
    on='滤杯仍在分享壶上',lifted='整个滤杯被移走，下方分享壶中已有咖啡',served='正在从分享壶倒出咖啡',unknown='无法确认')
QWEN_PROMPT='''逐项检查最后一帧，前一帧只用来比较动作。禁止读字幕、根据流程猜测或把看不见当没有。
深色透明玻璃的竖纹、黑色圆形漏水孔、壶口阴影都不是咖啡粉，也不是滤纸。纸质滤纸要看到不透明纸面/折边；咖啡粉要看到颗粒粉床。只算滤杯内的粉，旁边或手中不算。
flow=yes仅指水正进入滤杯；结合倾斜壶嘴、细水流、液面冲击变化判断，壶嘴停在旁边不能算。
只输出紧凑JSON（不要解释、缩进或Markdown），各字段独立：
{"carafe":"present/absent/unknown","dripper":"present/absent/unknown","paper":"present/absent/unknown","grounds":"present/absent/unknown","bed":"dry/wet/pooled/drained/empty/unknown","flow":"yes/no/unknown","visible":"clear/occluded/absent/unknown","finish":"on/lifted/served/unknown"}'''

PAPER_QUALITY_PROMPT='''你是手冲滤纸质量观察器，只报告最后一帧可见事实，不决定流程。
先辨认是否真的有不透明纸质内衬。透明玻璃筋纹、木托、底孔和阴影不是滤纸。
wetness=dry：主要纸面干燥且挺；partial：有明显湿区，但主要纸面仍有大片浅色干区；mostly_wet：可见主要纸面普遍透湿，未见大片干区；unknown：无纸、被挡或细节不足。
出现湿斑、底部有水或曾经注水不等于充分润湿。露出杯缘的一小条浅色纸边不能单独判partial。玻璃筋纹和阴影不能单独判湿痕。不得声称背面也完全湿透。
fit=conforming：可见主要纸壁顺着滤杯；obvious_gap：大片纸壁离开杯壁；collapsed：纸片向内塌折或未撑开，遮挡正常锥形内部；unknown：看不清。普通接缝和沟槽不是缺陷。
contents=empty_paper：杯底能看到连续纸面、纸折痕或清水，确实没有颗粒粉床；grounds：有实际颗粒粉床；unknown：不能分辨。湿纸的深色斑块、清水反光、清水气泡不是咖啡粉。
只输出紧凑JSON，不解释：{"paper":"present/absent/unknown","wetness":"dry/partial/mostly_wet/unknown","fit":"conforming/obvious_gap/collapsed/unknown","dry_region":"upper/left/right/front/back/multiple/none/unknown","contents":"empty_paper/grounds/unknown"}'''

SCENE_PROMPT='''观察按时间排序的操作区域全景，之前帧用于比较动作，不根据冲煮步骤猜测。
carafe是接滤杯流下液体的玻璃分享壶/接液杯，不是细嘴注水壶、接粉杯或旁边饮水杯。
分别判断carafe当前是否可见、滤杯是否架在分享壶上（assembly=on/off/unknown）。滤杯放在桌上不是on。
disposal=moved_away：看见用户把分享壶提起或从原冲煮位置移走，包括连着滤杯一起端走。比较前后画面，移走后壶可以在画外；不要求看到水流出，也不要求看清壶内是否倒空。
只移动上方滤杯而下面分享壶没动、不慎碰了一下、单纯遮挡、镜头改变或模糊丢失目标，都不算moved_away。
disposal=resting：分享壶已放稳，当前没有移走动作；none=无上述动作；unknown=不能判断。不因当前缺少壶就凭空推断移走动作。
liquid仅记录可见的液面present、清楚空壶empty或unknown；不让看不清水影响移走动作判断。
issue=tipped仅器具已明显倾倒；overflow仅液体明确溢出；none无上述异常；unknown无法判断。
只输出紧凑JSON：{"carafe":"present/absent/unknown","assembly":"on/off/unknown","liquid":"empty/present/unknown","disposal":"moved_away/resting/none/unknown","issue":"tipped/overflow/none/unknown"}'''

CARAFE_MOTION_PROMPT='''比较按时间排序的两张画面，只盯住滤杯正下方承接咖啡的玻璃分享壶。忽略旁边的细嘴水壶、手中的磨豆接粉杯、咖啡豆瓶。
先找到前帧滤杯下方的接液分享壶，再看后帧中同一个分享壶是否被手提起或搬离原位。
如果接液壶仍在原位，哪怕手里的其他容器移动了也必须回答no；只提起上方滤杯、下方壶未动也回答no。
不要求看到水，也不判断倒空。当前壶已经出画，只要前后图像中可见移走同一接液壶的动作即可yes；单纯遮挡、模糊或镜头移动应为unknown。
只输出JSON：{"receiving_carafe_moved":"yes/no/unknown","reason":"简短可见依据"}。'''

class Vision:
    def __init__(self):
        self.http=httpx.AsyncClient(trust_env=False,timeout=6.)
        self.knowline=os.getenv('COFFEE_KNOWLINE_URL','http://127.0.0.1:18131/v1/systemone')
        self.qwen=os.getenv('COFFEE_QWEN_URL','http://127.0.0.1:23040/v1/chat/completions')
        self.model=os.getenv('COFFEE_QWEN_MODEL','Qwen3.8-Flash-Next-NVFP4')
        self.last_review=-100.;self.audit=[];self.last_detail=-100.
        self.fact_anchor=None
        self.last_paper_confirmed=-100.;self.last_grounds_confirmed=-100.
        self.last_quality=-100.;self.last_scene=-100.
        self.carafe_anchor=None
        self.overviews=[];self.last_overview_t=-100.
        self.pending=set()
        self._apparatus_overview_cache=None
    def spawn(self,coro):
        task=asyncio.create_task(coro);self.pending.add(task)
        def finished(value):
            self.pending.discard(value)
            if not value.cancelled():value.exception()
        task.add_done_callback(finished)
        return task
    async def close(self):
        pending=list(self.pending)
        for task in pending:task.cancel()
        if pending:await asyncio.gather(*pending,return_exceptions=True)
        await self.http.aclose()

    async def ready(self):
        response=await self.http.get(self.qwen.rsplit('/chat/completions',1)[0]+'/models',timeout=3.)
        response.raise_for_status()
        if self.model not in [row['id'] for row in response.json()['data']]:raise RuntimeError('Configured Qwen model is not loaded')

    async def materials(self,frame):
        began=time.monotonic()
        prompt=('只看上方锥形滤杯的内部实物，忽略下面接液壶和旁边杯子，不猜制作流程。'
            '滤杯外侧棕色圆环、木托或防烫圈不是滤纸；能看见透明玻璃竖纹和底孔时不要把外圈的投影当纸。'
            'lining：paper=有独立不透明纸质内衬及纸边；glass=只有透明玻璃筋纹，没有纸质内衬；unknown=看不清。'
            '湿滤纸的深色湿痕、清水反光和清水气泡都不是咖啡粉。'
            'contents：granules=有实际颗粒状棕色粉床；foam=确实可辨咖啡颗粒粉床上有咖啡泡沫/液体；'
            'hole=空玻璃底部可见圆形孔洞或深色圆环，不能当咖啡粉；empty=空的纸面或空杯；unknown=内容被挡或不清楚。'
            '只输出紧凑JSON：{"lining":"paper/glass/unknown","contents":"granules/foam/hole/empty/unknown"}。')
        response=await self.http.post(self.qwen,json={'model':self.model,'messages':[{'role':'user','content':[
            {'type':'text','text':prompt},{'type':'image_url','image_url':{'url':frame.objects_url()}}]}],
            'temperature':0,'max_tokens':50,'chat_template_kwargs':{'enable_thinking':False}},timeout=2.)
        response.raise_for_status();result=model_object(response.json())
        return result,time.monotonic()-began

    async def inspect_json(self,prompt,images,max_tokens=150):
        """One bounded, independently audited visual question; never a phase setter."""
        began=time.monotonic()
        response=await self.http.post(self.qwen,json={'model':self.model,'messages':[{'role':'user','content':[
            {'type':'text','text':prompt}]+[{'type':'image_url','image_url':{'url':url}} for url in images]}],
            'temperature':0,'max_tokens':max_tokens,'chat_template_kwargs':{'enable_thinking':False}},timeout=2.8)
        response.raise_for_status();result=model_object(response.json())
        if not isinstance(result,dict):raise ValueError('visual JSON must be an object')
        return result,time.monotonic()-began

    async def paper_quality(self,frame):
        return await self.inspect_json(PAPER_QUALITY_PROMPT,[frame.objects_url()])

    async def scene(self,frames):
        return await self.inspect_json(SCENE_PROMPT,[frame.url() for frame in frames])

    async def verify_carafe_movement(self,frames):
        if len(frames)<2:return {'receiving_carafe_moved':'unknown'},0.
        return await self.inspect_json(CARAFE_MOTION_PROMPT,[frame.url() for frame in frames],max_tokens=100)

    def overview_sample(self,frame):
        """Do not turn one old overview into several independent confirmations."""
        if frame.overview_jpeg is not None and frame.overview_t is not None:
            t=frame.overview_t
            if not np.isfinite(t) or not 0<=frame.t-t<=4:return None
            sample=Frame(t,frame.overview_jpeg,'overview',frame.overview_id or f'overview:{t}')
        elif frame.roi is None:
            sample=Frame(frame.t,frame.jpeg,'overview',frame.frame_id)
        else:return None
        if sample.t<=self.last_overview_t:return None
        if sample.t-self.last_overview_t>8:self.carafe_anchor=None
        self.last_overview_t=sample.t
        self.overviews=[f for f in self.overviews if 0<sample.t-f.t<=5][-1:]+[sample]
        return sample

    async def action(self,frames):
        began=time.monotonic()
        prompt=('看按时间排序的连续画面，只判断最后时刻正在向中央滤杯加入什么。'
                'activity=water：液体正流入，包括润湿空滤纸；可见水流或细长弯曲水壶嘴下有液面冲击/湿润扩大。'
                'activity=powder：从磨豆机接粉杯、方形储粉盒、宽口杯等倒入咖啡颗粒，这是加粉，绝对不是注水。'
                'activity=none：没有向滤杯添加东西；activity=unknown：看不清。不要仅凭容器倾斜、粉增多或手移动就判断为water。'
                '泡沫自然消退、滤液下落、静止粉床反光都不是注水，画面没有注水壶或水流时不要猜water。'
                'spout仅指注水壶的细长壶嘴是否在杯内上方：over/away/unknown。手持杯沿不算遮挡，盖住关键动作才blocked。'
                'surface只描述杯内水面：pooled=明显高于粉床的积水；receding=比较两帧可见水面下降；low=湿颗粒粉床已露出且没有明显积水；unknown=没有粉或看不清。low不表示最后一滴已滴完。'
                '只输出紧凑JSON：{"activity":"water/powder/none/unknown","spout":"over/away/unknown","blocked":false,"surface":"pooled/receding/low/unknown"}。')
        response=await self.http.post(self.qwen,json={'model':self.model,'messages':[{'role':'user','content':[
            {'type':'text','text':prompt}]+[{'type':'image_url','image_url':{'url':f.url()}} for f in frames]}],
            'temperature':0,'max_tokens':110,'chat_template_kwargs':{'enable_thinking':False}},timeout=2.)
        response.raise_for_status();result=model_object(response.json())
        return result,time.monotonic()-began

    async def locate(self,frame):
        began=time.monotonic()
        prompt=('找出本画面进行手冲操作的分享壶和其上方滤杯整体，不要选旁边的独立饮水杯、注水壶、装粉的杯子或人。'
                '若只有分享壶也定位它。只输出紧凑JSON {"box":[左,上,右,下]}，坐标为原图宽高归一化到0到1000的整数XYXY。'
                '框紧贴整个分享壶及滤杯，不要把空白和人包含进去；找不到目标输出 {"box":null}。')
        response=await self.http.post(self.qwen,json={'model':self.model,'messages':[{'role':'user','content':[
            {'type':'text','text':prompt},{'type':'image_url','image_url':{'url':frame.url()}}]}],
            'temperature':0,'max_tokens':60,'chat_template_kwargs':{'enable_thinking':False}},timeout=3.)
        response.raise_for_status();result=model_object(response.json());box=result.get('box')
        normalized=None
        if isinstance(box,list) and len(box)==4:
            x1,y1,x2,y2=[float(x)/1000 for x in box]
            normalized=valid_box([x1,y1,x2-x1,y2-y1])
        self.audit.append({'t':frame.t,'kind':'roi_localization','latency':time.monotonic()-began,
            'inputs':[{'t':frame.t,'frame_id':frame.frame_id,'quality':'overview','bytes':len(frame.jpeg),'roi':None}],
            'raw':result,'box':normalized,'errors':[]})
        return normalized

    async def confirm_apparatus_overview(self, frame):
        """Check a full frame independently of a narrow operation crop."""
        key=(frame.t,frame.frame_id,frame.jpeg)
        cached=self._apparatus_overview_cache
        if cached and cached[0]==key:
            return cached[1]
        questions={
            'visible':question('检查整个操作台是否被手、身体或物品遮住，能够看清空台面也算clear。',
                               clear='能看清操作区域',occluded='操作区域被外物遮挡',unknown='无法判断'),
            'carafe':QUESTIONS['carafe'],
            'dripper':QUESTIONS['dripper'],
        }
        observation=Observation(frame.t,roi=None,model='KnowLine-overview')
        try:
            response=await self.http.post(self.knowline,json={
                'state':'独立检查未裁剪的完整画面。只看图像判断器具是否仍在操作台。',
                'images':[frame.url()],'questions':questions,'model':'KnowLine-35B-A3B-Gen1',
            },headers={'X-Decision-Timeout-Ms':'1200'},timeout=1.5)
            response.raise_for_status()
            answers=response.json()['answers']
            values={}
            for name in questions:
                probabilities=answers[name]['probabilities']
                choice=max(probabilities,key=probabilities.get)
                confidence=float(probabilities[choice])
                values[name]=choice if choice in questions[name]['criteria'] and confidence>=.75 else 'unknown'
                observation.confidence[name]=confidence
            observation.visible=values['visible']
            observation.objects={name:values[name] for name in ('carafe','dripper')}
        except (httpx.HTTPError,ValueError,KeyError,TypeError):
            pass
        self._apparatus_overview_cache=(key,observation)
        self.audit.append({'t':frame.t,'kind':'apparatus_overview',
                           'frame_id':frame.frame_id,'objects':dict(observation.objects),
                           'visible':observation.visible})
        return observation

    async def decide(self,frames:list[Frame], *, detailed=False, force_review=False, phase=None):
        if not frames:raise ValueError('empty frames')
        frames=sorted(frames,key=lambda f:f.t)[-4:];latest=frames[-1]
        overview=self.overview_sample(latest)
        # A crop change is not object motion. Only compare frames in the same view.
        frames=[f for f in frames if f.roi==latest.roi and latest.t-f.t<=3][-2:]
        began=time.monotonic();errors=[];raw={};timings={};values={};confidence={};motion_frames=[]
        queries=dict(QUESTIONS)
        if phase in ('drawdown','done'):queries['finish']=FINISH
        action_task=self.spawn(self.action(frames)) if phase in ('rinse','discard_rinse','grounds','first_pour','pouring','wait','intermediate_wait','next_pour','drawdown','done') or (latest.roi is not None and phase in (None,'acquire','dripper','paper')) else None
        materials_task=self.spawn(self.materials(latest)) if latest.objects_jpeg and phase in (None,'acquire','dripper','paper','rinse','discard_rinse','grounds') else None
        quality_task=None
        if phase in ('paper','rinse','discard_rinse','grounds') and latest.t-self.last_quality>=2:
            self.last_quality=latest.t;quality_task=self.spawn(self.paper_quality(latest))
        scene_task=None
        if overview and phase in ('acquire','dripper','paper','rinse','discard_rinse','grounds','first_pour','pouring','wait','intermediate_wait','next_pour','drawdown') and latest.t-self.last_scene>=1:
            self.last_scene=latest.t;scene_task=self.spawn(self.scene(self.overviews))
        try:
            started=time.monotonic()
            for attempt in range(2):
                response=await self.http.post(self.knowline,json={'state':'真实摄像头画面。只根据图像逐项回答最后一帧；不要根据手冲流程推测。时间：'+','.join(f'{f.t:.2f}' for f in frames),
                    'images':[f.objects_url() for f in frames],'questions':queries,'model':'KnowLine-35B-A3B-Gen1'},
                    headers={'X-Decision-Timeout-Ms':'1200'},timeout=1.7)
                if response.status_code in (429,503) and attempt==0:
                    await asyncio.sleep(.12);continue
                response.raise_for_status();break
            raw=response.json();timings['knowline']=time.monotonic()-started
            for name in queries:
                probabilities=raw['answers'][name]['probabilities']
                choice=max(probabilities,key=probabilities.get);p=float(probabilities[choice])
                threshold=(.82 if choice=='present' else .60) if name=='grounds' else (.72 if name=='paper' else .65)
                values[name]=choice if choice in queries[name]['criteria'] and p>=threshold else 'unknown'
                confidence[name]=p
        except (httpx.HTTPError,KeyError,ValueError,TypeError) as exc:
            errors.append('knowline:'+type(exc).__name__);timings['knowline']=time.monotonic()-began
        obs=Observation(latest.t,model='KnowLine' if values else 'unavailable',confidence=confidence,
            objects={k:values.get(k,'unknown') for k in ('carafe','dripper','paper','grounds')},
            roi=valid_box(latest.roi))
        if values.get('paper')=='folded':
            obs.objects['paper']='present';obs.paper_shape='folded'
        elif values.get('paper')=='present':obs.paper_shape='open'
        for k in ('visible','bed','flow','finish'):setattr(obs,k,values.get(k,'unknown'))
        obs.paper_wet=values.get('paper_wet','unknown')
        paper_validated=False
        if materials_task:
            try:
                material,elapsed=await materials_task;raw['materials']=material;timings['qwen_materials']=elapsed
                lining,contents=material.get('lining'),material.get('contents')
                paper_prob=raw.get('answers',{}).get('paper',{}).get('probabilities',{})
                paper_supported=((paper_prob.get('present',0)+paper_prob.get('folded',0)>=.7 or latest.t-self.last_paper_confirmed<=15)
                                 and paper_prob.get('absent',0)<.65)
                grounds_prob=raw.get('answers',{}).get('grounds',{}).get('probabilities',{})
                if contents in ('hole','empty'):
                    obs.objects['grounds']='absent'
                    self.last_grounds_confirmed=-100.
                    if contents=='empty' and lining=='paper':
                        obs.objects['paper']='present' if paper_supported else 'unknown'
                        if paper_supported:obs.paper_shape='open';paper_validated=True
                    elif lining=='glass':
                        obs.objects['paper']='absent';paper_validated=values.get('paper')=='absent'
                    elif contents=='hole' and obs.objects['paper']!='absent':obs.objects['paper']='unknown'
                    if obs.objects['dripper']=='present' or latest.roi is not None:obs.visible='clear'
                elif lining=='paper' and contents in ('granules','foam'):
                    obs.objects['paper']='present' if paper_supported else 'unknown'
                    paper_validated=paper_supported
                    # Positive powder still needs independent confirmation; a
                    # guessed dark patch cannot promote the whole assembly.
                    # Two independent current views may corroborate a moderate
                    # probability. Keep a high single-model threshold otherwise.
                    if grounds_prob.get('present',0)>=.5:
                        obs.objects['grounds']='present';self.last_grounds_confirmed=latest.t
                    elif not values and latest.t-self.last_grounds_confirmed<=3:
                        # The current material model STILL sees a powder bed;
                        # this is not a cached claim about an unseen addition.
                        obs.objects['grounds']='present'
                    if contents=='foam' and obs.objects['grounds']=='present':obs.bed='pooled'
                elif lining=='glass':
                    obs.objects['paper']='absent'
                    if values.get('grounds')!='present':obs.objects['grounds']='unknown'
                obs.model+=' + Qwen-materials'
                if paper_validated and obs.objects['paper']=='present':self.last_paper_confirmed=latest.t
            except (httpx.HTTPError,KeyError,ValueError,TypeError) as exc:errors.append('materials:'+type(exc).__name__)
        if latest.objects_jpeg and materials_task:
            # A short visual hold prevents probability jitter from erasing a
            # jointly verified paper/dripper while the actual close-up is
            # unchanged. Moving/covering/replacing objects invalidates it; no
            # powder or action is ever inferred from this cache.
            thumb=np.asarray(Image.open(io.BytesIO(latest.objects_jpeg)).convert('L').resize((48,48)),dtype=np.float32)
            anchor=self.fact_anchor
            if anchor and latest.t-anchor['t']<=3 and float(np.mean(np.abs(thumb-anchor['image'])))<8:
                if obs.visible!='occluded':
                    for name in ('paper','dripper'):
                        if obs.objects[name]=='unknown':obs.objects[name]=anchor['facts'][name]
                    obs.evidence=f'unchanged_closeup:{anchor["t"]:.3f}'
            if paper_validated and obs.objects['dripper']=='present' and obs.visible=='clear':
                self.fact_anchor={'t':latest.t,'image':thumb,'facts':dict(obs.objects)}
        if action_task:
            try:
                action,elapsed=await action_task;raw['action']=action;timings['qwen_action']=elapsed
                activity=action.get('activity')
                if activity in ('water','powder','none','unknown'):
                    obs.flow={'water':'yes','powder':'no','none':'no','unknown':'unknown'}[activity]
                    obs.adding_powder='yes' if activity=='powder' else ('unknown' if activity=='unknown' else 'no')
                elif action.get('flow') in ('yes','no','unknown'):obs.flow=action['flow']
                if activity!='powder':
                    before=obs.flow
                    probabilities=raw.get('answers',{}).get('flow',{}).get('probabilities',{})
                    obs.flow=fuse_flow(before,probabilities)
                    if obs.flow!=before:
                        raw['flow_fusion']={'action_flow':before,'result':'unknown',
                            'reason':'strong_independent_contradiction','probabilities':probabilities}
                if action.get('spout') in ('over','away','unknown'):obs.spout=action['spout']
                if action.get('surface') in ('pooled','receding','low','unknown'):obs.surface=action['surface']
                if action.get('blocked') is True:obs.visible='occluded'
                elif action.get('blocked') is False and (obs.objects['dripper']=='present' or latest.roi is not None):obs.visible='clear'
                obs.model+=' + Qwen-action'
            except (httpx.HTTPError,KeyError,ValueError,TypeError) as exc:
                errors.append('action:'+type(exc).__name__);obs.flow='unknown'
        if quality_task:
            timings['paper_quality_evidence_t']=latest.t
            try:
                quality,elapsed=await quality_task;raw['paper_quality']=quality;timings['qwen_paper_quality']=elapsed
                # Quality-specific prompts hallucinated paper on bare glass in
                # the 2026-11-16 probe. They cannot establish paper existence.
                if obs.objects['paper']=='present' and quality.get('paper')=='present':
                    if quality.get('wetness') in ('dry','partial','mostly_wet','unknown'):
                        obs.paper_wetness=quality['wetness']
                    if quality.get('fit') in ('conforming','obvious_gap','collapsed','unknown'):
                        obs.paper_fit=quality['fit']
                    if quality.get('dry_region') in ('upper','left','right','front','back','multiple','none','unknown'):
                        obs.paper_dry_region=quality['dry_region']
                    if quality.get('contents')=='empty_paper' and raw.get('materials',{}).get('lining')=='paper':
                        obs.objects['grounds']='absent';obs.bed='empty';self.last_grounds_confirmed=-100.
                    if obs.paper_wetness in ('partial','mostly_wet'):obs.paper_wet='yes'
                    elif obs.paper_wetness=='dry':obs.paper_wet='no'
                obs.model+=' + Qwen-paper-quality'
            except (httpx.HTTPError,KeyError,ValueError,TypeError) as exc:errors.append('paper_quality:'+type(exc).__name__)
        if scene_task:
            timings['scene_evidence_t']=overview.t
            try:
                scene,elapsed=await scene_task;raw['scene']=scene;timings['qwen_scene']=elapsed
                timings['scene_evidence_t']=overview.t
                if scene.get('carafe') in ('present','absent','unknown'):
                    obs.carafe_visible={'present':'yes','absent':'no','unknown':'unknown'}[scene['carafe']]
                    # The full view, not a dripper-only crop, owns carafe facts.
                    obs.objects['carafe']=scene['carafe']
                # A departure is an action across views; the vessel may already
                # be outside the latest frame. Water visibility is irrelevant.
                if scene.get('carafe')=='present':
                    if scene.get('assembly') in ('on','off','unknown'):obs.assembly=scene['assembly']
                    if scene.get('liquid') in ('empty','present','unknown'):obs.carafe_liquid=scene['liquid']
                    if scene.get('disposal')=='resting' and obs.carafe_liquid=='empty':obs.rinse_disposal='returned_empty'
                    if scene.get('assembly')=='on':
                        obs.objects['dripper']='present'
                        if obs.visible in ('absent','unknown'):obs.visible='clear'
                    elif scene.get('assembly')=='off':obs.objects['dripper']='absent'
                if scene.get('issue') in ('tipped','overflow','none','unknown'):obs.scene_issue=scene['issue']
                # Short departures can fall between overview samples. Keep a
                # recent full view of the assembled receiving vessel, so two
                # already-empty views cannot erase the observed transition.
                anchor=self.carafe_anchor
                if anchor is not None and not 0<overview.t-anchor.t<=30:anchor=None
                changed=anchor is not None and (scene.get('carafe')=='absent' or scene.get('assembly')=='off')
                candidate=scene.get('disposal') in ('moved_away','emptying')
                verified=False
                if (candidate or changed) and phase in ('acquire','dripper','paper','rinse','discard_rinse','grounds','first_pour'):
                    motion_frames=[anchor,overview] if anchor is not None else list(self.overviews)
                    raw['carafe_movement_trigger']='explicit_action' if candidate else 'receiving_vessel_position_changed'
                    try:
                        motion,elapsed=await self.verify_carafe_movement(motion_frames)
                        raw['carafe_movement_check']=motion;timings['qwen_carafe_movement']=elapsed
                        if motion.get('receiving_carafe_moved')=='yes':
                            obs.rinse_disposal='moved_away';verified=True
                    except (httpx.HTTPError,KeyError,ValueError,TypeError) as exc:
                        errors.append('carafe_movement:'+type(exc).__name__)
                if verified:self.carafe_anchor=None
                elif scene.get('carafe')=='present' and scene.get('assembly')=='on':self.carafe_anchor=overview
                obs.model+=' + Qwen-scene'
            except (httpx.HTTPError,KeyError,ValueError,TypeError) as exc:errors.append('scene:'+type(exc).__name__)
        # Unknown paper/grounds causes a fresh close-up, not repeated slow reviews.
        # Qwen may review action ambiguity, but cannot invent preparation facts when
        # the fast, independent object check is unavailable or contradicts it.
        review=force_review and latest.t-self.last_review>=4
        if review:
            self.last_review=latest.t;started=time.monotonic()
            try:
                content=[{'type':'text','text':QWEN_PROMPT}]
                for f in frames:content.append({'type':'image_url','image_url':{'url':f.url()}})
                response=await self.http.post(self.qwen,json={'model':self.model,'messages':[{'role':'user','content':content}],
                    'temperature':0,'max_tokens':150,'chat_template_kwargs':{'enable_thinking':False}},timeout=3.)
                response.raise_for_status();result=model_object(response.json());raw['qwen']=result
                for k in ('flow','bed','visible','finish'):
                    if getattr(obs,k)=='unknown' and result.get(k) in (FINISH if k=='finish' else QUESTIONS[k])['criteria']:
                        setattr(obs,k,result[k])
                # Contradictory paper/powder evidence is uncertainty, never a vote
                # that overwrites a clear negative with a confident hallucination.
                for k in ('paper','grounds'):
                    if result.get(k) in ('present','absent') and obs.objects[k] in ('present','absent') and result[k]!=obs.objects[k]:
                        obs.objects[k]='unknown'
                obs.model='KnowLine+Qwen' if values else 'Qwen-actions-only'
            except (httpx.HTTPError,KeyError,ValueError,TypeError) as exc:errors.append('qwen:'+type(exc).__name__)
            timings['qwen']=time.monotonic()-started
        if obs.objects['grounds']=='absent':obs.bed='empty'
        if obs.objects['grounds']=='present' and obs.bed=='empty':
            obs.objects['grounds']='unknown';obs.bed='unknown'
        if obs.visible in ('occluded','absent'):
            obs.objects['paper']='unknown';obs.objects['grounds']='unknown';obs.flow='unknown'
            obs.paper_wetness='unknown';obs.paper_fit='unknown';obs.surface='unknown'
        obj=obs.objects
        if obj['dripper']=='absent':obs.apparatus='carafe' if obj['carafe']=='present' else 'none'
        elif obj['dripper']=='present':
            obs.apparatus={('present','present'):'grounds',('present','absent'):'paper',('absent','absent'):'bare_dripper',
                           ('absent','present'):'unfiltered'}.get((obj['paper'],obj['grounds']),'unknown')
            if obj['paper']=='absent' and obj['grounds']=='unknown':obs.apparatus='bare_dripper'
        obs.latency=time.monotonic()-began;obs.timings=timings
        need_detail=not detailed and latest.roi is None and obs.apparatus=='unknown' and latest.t-self.last_detail>=8
        if need_detail:self.last_detail=latest.t
        self.audit.append({'t':latest.t,'latency':obs.latency,'timings':timings,'inputs':[{'t':f.t,'frame_id':f.frame_id,'quality':f.quality,'bytes':len(f.jpeg),'objects_bytes':len(f.objects_jpeg or b''),'roi':f.roi} for f in frames],
            'scene_inputs':[{'t':f.t,'frame_id':f.frame_id,'quality':'overview','bytes':len(f.jpeg),'roi':None} for f in self.overviews] if scene_task else [],
            'motion_inputs':[{'t':f.t,'frame_id':f.frame_id,'quality':'overview','bytes':len(f.jpeg),'roi':None} for f in motion_frames],
            'errors':errors,'raw':raw,'need_detail':need_detail})
        return obs,need_detail
