"""Source-time evidence and recipe state. No model is allowed to set the phase."""
from __future__ import annotations
from dataclasses import dataclass, field, asdict
from enum import Enum
import math
from . import __version__
from .beans import BREW_RECIPE
from .workflow import STEPS, PLAYBOOKS, EvidenceLedger, RinseWaterGuide

class Phase(str, Enum):
    ACQUIRE = 'acquire'
    DRIPPER = 'dripper'
    PAPER = 'paper'
    RINSE = 'rinse'
    DISCARD = 'discard_rinse'
    BETWEEN = 'intermediate_wait'
    GROUNDS = 'grounds'
    FIRST = 'first_pour'
    POURING = 'pouring'
    WAIT = 'wait'
    NEXT = 'next_pour'
    DRAIN = 'drawdown'
    DONE = 'done'
    CONFIRM = 'confirm'

LABELS = {Phase.ACQUIRE:'正在确认器具', Phase.DRIPPER:'放上滤杯', Phase.PAPER:'检查滤纸',
 Phase.DISCARD:'润纸后检查',Phase.BETWEEN:'等待水面下降',
 Phase.RINSE:'润湿滤纸',Phase.GROUNDS:'加入咖啡粉',Phase.FIRST:'准备第一次注水',
 Phase.POURING:'正在注水',Phase.WAIT:'闷蒸等待',Phase.NEXT:'准备继续注水',
 Phase.DRAIN:'等待滴滤',Phase.DONE:'冲煮完成',Phase.CONFIRM:'需要确认当前进度'}

COFFEE_DOSE_GRAMS = BREW_RECIPE['doseGrams']

SAY = {
 'start':'一起冲杯好咖啡吧！我陪着你。',
 'setup':'分享壶放稳，滤杯架好，滤纸放在手边。',
 'check_setup':'滤杯里面还看不太清，调整一下角度，让我看看吧。',
 'dripper':'请先把滤杯稳稳放在分享壶上。',
 'paper':'滤纸放入滤杯并撑开，接着润湿四周。',
 'paper_check':'看到滤杯啦，先确认滤纸已经放进杯里。',
 'paper_open':'撑开滤纸贴住杯壁，接着润湿一圈。',
 'rinse':'润湿滤纸贴住杯壁，停水后倒掉壶里的润纸水。',
 'grounds':f'倒入称好的{COFFEE_DOSE_GRAMS}克咖啡粉，轻晃滤杯整理平整。',
 'first':'咖啡粉已就位，可以开始第一次注水。',
 'joined':'看到滤杯里有咖啡粉，可以开始第一次注水啦。',
 'bloom':'先放下水壶，可以看看粉床上有没有小气泡，到点我提醒你继续。',
 'ready':'闷蒸时间到，可以继续注水啦。',
 'next':'这一轮注水结束，先等水面降下来，我会提醒你继续。',
 'drain':'这轮注水结束了，接下来等待咖啡滴滤。',
 'done':'冲煮完成，可以享用啦。喝之前留意温度，也可以按口味加冰或加奶。',
 'done_timer':'辛苦啦，等它滴滤完，这杯咖啡就做好了！',
 'occluded':'我暂时看不清滤杯，请让滤杯回到镜头里。',
 'missing_paper':'滤杯里似乎没有滤纸，请先停一下，确认滤纸已经放好。',
 'missing_grounds':'还没有确认咖啡粉已加入，请先检查滤杯。',
 'early':'闷蒸还没结束，建议先暂停注水，等计时结束。',
 'extra':'预设的注水轮次已经完成了，建议停止加水，等待滴滤。',
 'late':'已经可以继续注水了，准备好后再进行下一步。',
 'idle':'我还在观察，准备好后可以继续当前步骤。',
 'uncertain':'咖啡粉已经在杯里，但之前的注水我没看到。请在屏幕上确认当前进度。',
 'drain_long':'还在等待滴滤。若已经滴完，可以点击完成确认。',
 'disconnected':'画面连接中断，请检查摄像头。',
 'overflow':'水位已经很高了，请先停止注水，等它降下来。',
 'tipped':'器具似乎歪倒了，请先停止操作，把器具放稳。',
 'setup_ready':'分享壶和滤杯已摆好，接下来检查滤纸是否放好。',
 'setup_wait':'先把滤杯稳稳架在分享壶上，准备好后我再带你继续。',
 'paper_wait':'接下来把滤纸放进滤杯，轻轻撑开。',
 'rinse_wait':'可以开始润纸了，用细水流将纸面均匀润湿。',
 'paper_partial':'滤纸上还有明显干的地方，沿着干的那一圈再淋一些水。',
 'paper_fit':'滤纸有明显内折或没有贴好，先整理纸面，再继续润湿。',
 'paper_quality_check':'先别加粉，请检查滤纸是否均匀润湿并贴好；看清后也可以点击确认。',
 'discard_rinse':'润纸后，记得倒掉分享壶里的润纸水。',
 'discard_check':'再提醒一下，加粉冲煮前，记得倒掉润纸水。',
 'grounds_wait':f'接下来把{COFFEE_DOSE_GRAMS}克咖啡粉加入滤纸里，轻轻整理平整。',
 'first_wait':'咖啡粉已准备好，可以开始第一轮注水了。',
 'pour_long':'这一轮已经注水一会儿了，留意配方水量，适时停水。',
 'ready_preparation_check':'闷蒸时间到了。继续注水前，请先完成屏幕上的准备确认。',
 'next_preparation_check':'水面已经下降了。继续下一轮前，请先完成屏幕上的准备确认。',
 'prepared_check':'咖啡粉已加入，开始注水前，请先完成屏幕上的准备确认。',
 'next_ready':'等水面降下来后，就可以继续下一轮注水。',
 'next_check':'这一轮已经等了一会儿，请看看水面是否接近粉床；看清后再确认下一步。',
 'confirm_wait':'当前进度还需要确认，请在屏幕上选择已经完成的步骤。',

}

@dataclass
class Recipe:
    pours: int = BREW_RECIPE['pourCount']
    dose_grams: float = BREW_RECIPE['doseGrams']
    water_temperature_c: float = BREW_RECIPE['waterTemperatureC']
    total_water_grams: float = BREW_RECIPE['totalWaterGrams']
    pour_water_grams: tuple[float, ...] | None = None
    bloom_seconds: float = BREW_RECIPE['bloomSeconds']
    total_duration_seconds: float = BREW_RECIPE['maxBrewSeconds']
    grind: str = BREW_RECIPE['grind']
    water_flow: str = BREW_RECIPE['waterFlow']
    dripper: str = BREW_RECIPE['dripper']
    filter_paper: str = BREW_RECIPE['filterPaper']
    method: str = BREW_RECIPE['method']
    # Old non-stage clients can explicitly retain the former water-level gate.
    # The authoritative three-pour stage recipe proceeds directly from pour 2
    # to pour 3.
    wait_between_pours: bool = BREW_RECIPE['waitBetweenPours']
    join_gap: float = 2.
    drawdown_seconds: float = 30.
    idle_seconds: float = 45.
    observation_gap: float = 8.

    def __post_init__(self):
        if type(self.pours) is not int or not 2 <= self.pours <= 5: raise ValueError('pours must be 2..5')
        source=tuple(step['waterGrams'] for step in BREW_RECIPE['pourSchedule'])
        if self.pour_water_grams is None:
            if self.pours==len(source):
                self.pour_water_grams=source
            elif self.pours<len(source):
                # Compatibility recipes keep the early segments and merge the
                # remaining authoritative water into the last requested pour.
                self.pour_water_grams=source[:self.pours-1]+(sum(source[self.pours-1:]),)
            else:
                # Preserve the first authoritative segments and split the last
                # one when an old 4/5-pour client explicitly asks for it.
                extra=self.pours-len(source)+1
                portion=source[-1]/extra
                tail=(portion,)*(extra-1)+(source[-1]-portion*(extra-1),)
                self.pour_water_grams=source[:-1]+tail
        else:
            self.pour_water_grams=tuple(self.pour_water_grams)
        if len(self.pour_water_grams)!=self.pours:
            raise ValueError('pour_water_grams must match pours')
        if any(type(value) not in (int,float) or not math.isfinite(value) or value<=0
               for value in self.pour_water_grams):
            raise ValueError('pour_water_grams must contain positive finite numbers')
        numeric=(self.dose_grams,self.water_temperature_c,self.total_water_grams,
                 self.total_duration_seconds)
        if any(type(value) not in (int,float) or not math.isfinite(value) or value<=0 for value in numeric):
            raise ValueError('recipe measurements must be positive finite numbers')
        if self.water_temperature_c>100: raise ValueError('water_temperature_c must be at most 100')
        if not math.isclose(sum(self.pour_water_grams),self.total_water_grams,rel_tol=0,abs_tol=1e-6):
            raise ValueError('pour_water_grams must sum to total_water_grams')
        if not 0 <= self.bloom_seconds <= 120: raise ValueError('bloom_seconds must be 0..120')
        if self.total_duration_seconds<self.bloom_seconds:
            raise ValueError('total_duration_seconds must include bloom_seconds')
        if not 1 <= self.drawdown_seconds <= 120: raise ValueError('drawdown_seconds must be 1..120')
        for name in ('grind','water_flow','dripper','filter_paper','method'):
            if not isinstance(getattr(self,name),str) or not getattr(self,name).strip():
                raise ValueError(name+' must be non-empty')

    def dict(self):
        result=asdict(self)
        result['pour_water_grams']=list(self.pour_water_grams)
        result['pour_targets_grams']=[sum(self.pour_water_grams[:index+1]) for index in range(self.pours)]
        return result

@dataclass
class Observation:
    t: float
    visible: str = 'unknown'  # clear / occluded / absent / unknown
    apparatus: str = 'unknown' # carafe / bare_dripper / paper / grounds / unfiltered
    bed: str = 'unknown' # dry / wet / pooled / drained / empty / unknown
    flow: str = 'unknown' # yes / no / unknown
    finish: str = 'unknown' # on / lifted / served / unknown
    confidence: dict = field(default_factory=dict)
    bbox: list | None = None
    evidence: str = ''
    model: str = ''
    latency: float = 0.
    discontinuity: bool = False
    # Independent facts. 'unknown' means not visible, never 'absent'.
    objects: dict = field(default_factory=dict)
    timings: dict = field(default_factory=dict)
    paper_shape: str = 'unknown'
    paper_wet: str = 'unknown'
    spout: str = 'unknown'
    adding_powder: str = 'unknown'
    paper_wetness: str = 'unknown'
    paper_fit: str = 'unknown'
    rinse_disposal: str = 'unknown'
    carafe_liquid: str = 'unknown'
    carafe_visible: str = 'unknown'
    assembly: str = 'unknown'
    surface: str = 'unknown'
    scene_issue: str = 'unknown'
    paper_dry_region: str = 'unknown'
    roi: list | None = None

@dataclass
class Event:
    t: float
    kind: str
    key: str
    phase: str
    text: str = ''
    priority: int = 1
    evidence_t: float | None = None
    payload: dict = field(default_factory=dict)
    def dict(self): return asdict(self)

class Coach:
    def __init__(self, recipe: Recipe | None = None):
        self.recipe = recipe or Recipe()
        self.phase = Phase.ACQUIRE
        self.clock = 0.
        self.last_observed = -1.
        self.history: list[Observation] = []
        self.events: list[Event] = []
        self.pour_count = 0
        self.pour_started: float | None = None
        self.brew_started_at: float | None = None
        self.last_flow: float | None = None
        self.no_flow_since: float | None = None
        self.pour_end: float | None = None
        self.deadline: float | None = None
        self.drain_deadline: float | None = None
        self.started = False
        self.timed_completion = False
        self.resume_pending=False;self.resume_stop=None
        self.phase_since = 0.
        self.last_visible = 0.
        self.last_said: dict[str,float] = {}
        self.rinse_active = False
        self.rinsed = False
        self.paper_was_dry = False
        self.rinse_water_seen = False
        self.initialized = False
        self.pour_interval_unknown = False
        self.observed_steps: dict[str, str] = {}
        self.facts = EvidenceLedger()
        self.pending_actions: set[str] = set()
        self.rinse_guidance = RinseWaterGuide()
        self.rinse_stopped_at = None
        self.powder_added = False
        self.rinse_last_flow = None
        self.saved_drain_deadline = None
        self.resume_suspected_at = None
        self.last_reminder_at = -100.
        self.quality_confirmed = False
        self.disposal_confirmed = False
        self.removed_dripper_anchor = None
        self.drain_scene_on = None
        self.drain_scene_off = None
        self.drain_scene_stamp = None
        self.transport_stale = False
        self.speech_delivery = {}
        self.voice_confirmation = None
        self.spoken_turns = set()
        self.dripper_returned = False
        self.voice_preparation_pending = False

    @staticmethod
    def _amount(value):
        value=float(value)
        return str(int(value)) if value.is_integer() else ('%.2f' % value).rstrip('0').rstrip('.')

    def _pour_guidance(self, number):
        number=max(1,min(int(number),self.recipe.pours))
        amount=self.recipe.pour_water_grams[number-1]
        target=sum(self.recipe.pour_water_grams[:number])
        ordinal=('一','二','三','四','五')[number-1]
        return ordinal,self._amount(amount),self._amount(target)

    def _pour_flow(self, number):
        return ('让水流更大、更快地均匀注水' if number>=3 else
                f'用{self.recipe.water_flow}均匀注水')

    def speech_text(self, key):
        """Resolve every recipe measurement from this session's Recipe."""
        if key in ('grounds','grounds_wait'):
            verb='倒入称好的' if key=='grounds' else '接下来把'
            tail='克咖啡粉，轻晃滤杯整理平整。' if key=='grounds' else '克咖啡粉加入滤纸里，轻轻整理平整。'
            return verb+self._amount(self.recipe.dose_grams)+tail
        if key in ('first','joined','first_wait'):
            ordinal,amount,target=self._pour_guidance(1)
            return (f'咖啡粉已就位，使用{self._amount(self.recipe.water_temperature_c)}°C热水开始第{ordinal}段注水；'
                    f'{self._pour_flow(1)}，'
                    f'本段注入{amount}克水，电子秤累计到{target}克时停水。')
        if key=='bloom':
            return f'第一段停水后放下水壶，闷蒸{self._amount(self.recipe.bloom_seconds)}秒；到点我提醒你继续。'
        if key in ('ready','next_ready','late'):
            number=self.pour_count+1
            ordinal,amount,target=self._pour_guidance(number)
            return (f'开始第{ordinal}段注水；{self._pour_flow(number)}，'
                    f'本段注入{amount}克水，电子秤累计到{target}克时停水。')
        if key=='next':
            number=self.pour_count+1
            ordinal,amount,target=self._pour_guidance(number)
            return (f'这一段注水结束，先等水面下降；随后第{ordinal}段{self._pour_flow(number)}，'
                    f'本段注入{amount}克水，'
                    f'电子秤累计到{target}克时停水。')
        if key=='pour_long':
            number=self.pour_count
            ordinal,amount,target=self._pour_guidance(number)
            return (f'第{ordinal}段{self._pour_flow(number)}，本段{amount}克，'
                    f'电子秤累计到{target}克时停水。')
        if key=='drain':
            return (f'{self.recipe.pours}段共{self._amount(self.recipe.total_water_grams)}克水已完成，'
                    '接下来等待咖啡滴滤。')
        return SAY.get(key,'')

    def _event(self, kind, key, text='', priority=1, evidence_t=None, **payload):
        event=Event(round(self.clock,3),kind,key,self.phase.value,text,priority,evidence_t,payload)
        self.events.append(event)
        return event

    def say(self, key, *, cooldown=99999., priority=1, text=None, evidence_t=None, **payload):
        if self.clock-self.last_said.get(key,-1e10) < cooldown: return
        if not self.reminder_valid(Event(self.clock,'speech',key,self.phase.value)):return
        if key in ('discard_rinse','discard_check'):
            if self.rinse_active:return  # don't create new advice during rinsing
            if not self.rinse_guidance.can_remind(self.clock):return
            self.rinse_guidance.record_reminder(self.clock)
        self.last_said[key]=self.clock
        self.last_reminder_at=self.clock
        self._event('speech',key,self.speech_text(key) if text is None else text,priority,
                    self.last_observed if evidence_t is None else evidence_t,**payload)

    def start(self, t=0.):
        if not self.started:
            self.started=True;self.clock=max(self.clock,t)
            self.say('start',evidence_t=t)

    def transition(self, phase, reason):
        if phase==self.phase:return
        previous=self.phase;self.phase=phase;self.phase_since=self.clock
        self.removed_dripper_anchor = None
        self.drain_scene_on = self.drain_scene_off = self.drain_scene_stamp = None
        self._event('phase',phase.value,previous=previous.value,reason=reason)

    def stable(self, field, value, *, n=2, age=5.):
        rows=[r for r in self.history if self.last_observed-r.t<=age]
        # A temporarily busy fact backend is not contrary visual evidence. An
        # actual occlusion or an ambiguous model answer still breaks stability.
        rows=[r for r in rows if not (r.visible=='clear' and getattr(r,field)=='unknown' and r.model.startswith('unavailable'))]
        return len(rows)>=n and all(getattr(r,field)==value and (field=='visible' or r.visible=='clear') for r in rows[-n:])

    def reminder_valid(self, event):
        key=event.key if hasattr(event,'key') else event.get('key')
        if key in ('overflow','tipped'):
            return bool(self.history and self.history[-1].scene_issue==key and self.clock-self.last_visible<=5)
        if key=='missing_paper':
            return (self.phase not in (Phase.DONE,Phase.CONFIRM)
                    and self.clock-self.last_observed<=5 and self.stable('apparatus','unfiltered'))
        if key=='missing_grounds':
            return (self.phase in (Phase.FIRST,Phase.WAIT,Phase.NEXT,Phase.BETWEEN,Phase.POURING,Phase.DRAIN)
                    and not self.powder_added and self.clock-self.last_observed<=5
                    and self.stable('flow','yes')
                    and self.history[-1].apparatus not in ('grounds','unknown'))
        scopes={
            'setup':(Phase.ACQUIRE,Phase.DRIPPER), 'check_setup':(Phase.ACQUIRE,),
            'setup_wait':(Phase.DRIPPER,), 'dripper':(Phase.DRIPPER,),
            'setup_ready':(Phase.PAPER,), 'paper':(Phase.PAPER,), 'paper_wait':(Phase.PAPER,),
            'paper_check':(Phase.PAPER,), 'paper_open':(Phase.PAPER,),
            'rinse':(Phase.RINSE,), 'rinse_wait':(Phase.RINSE,),
            'grounds':(Phase.GROUNDS,), 'grounds_wait':(Phase.GROUNDS,),
            'first':(Phase.FIRST,), 'joined':(Phase.FIRST,), 'first_wait':(Phase.FIRST,),
            'bloom':(Phase.WAIT,), 'ready':(Phase.NEXT,), 'late':(Phase.NEXT,),
            'prepared_check':(Phase.FIRST,),
            'ready_preparation_check':(Phase.NEXT,), 'next_preparation_check':(Phase.NEXT,),
            'next':(Phase.BETWEEN,), 'pour_long':(Phase.POURING,),
            'drain':(Phase.DRAIN,), 'drain_long':(Phase.DRAIN,),
            'uncertain':(Phase.CONFIRM,), 'confirm_wait':(Phase.CONFIRM,),
        }
        if key in scopes and self.phase not in scopes[key]:return False
        if key in ('ready_preparation_check','next_preparation_check'):return 'paper_checked' in self.pending_actions
        if key=='prepared_check':return 'paper_checked' in self.pending_actions
        if key in ('discard_before_pour','rinse_history_check','discard_done','ready_check','next_ready_check'):return False
        if key in ('discard_rinse','discard_check'):
            return (self.rinse_guidance.required and self.rinse_guidance.moved_at is None
                    and self.pour_count==0 and self.phase!=Phase.DONE)
        if key in ('paper_partial','paper_fit','paper_quality_check'):
            return 'paper_checked' in self.pending_actions and not self.powder_added and self.phase!=Phase.DONE
        if key in ('first','joined','first_wait','grounds','grounds_wait','ready','next_ready','late'):
            if 'paper_checked' in self.pending_actions:return False
        if key=='next_ready':return self.phase==Phase.NEXT
        if key=='next_check':return self.phase==Phase.BETWEEN
        if key=='done_timer':return self.phase==Phase.DRAIN and not self.resume_pending and self.pour_started is None
        if key=='done':return self.phase==Phase.DONE
        if key=='early':return self.phase==Phase.POURING and self.deadline is not None and self.clock<self.deadline
        if key=='extra':return self.phase==Phase.POURING and self.pour_count>=self.recipe.pours
        if key=='occluded':return self.clock-self.last_visible>7 and self.phase!=Phase.DONE
        phase=getattr(event,'phase',event.get('phase') if isinstance(event,dict) else None)
        return key=='start' or phase is None or phase==self.phase.value

    def readiness_key(self,normal):
        if 'paper_checked' in self.pending_actions:
            return 'ready_preparation_check' if normal=='ready' else 'next_preparation_check'
        return normal

    def playback(self, value):
        self.delivery(value.get('speech_id',value.get('key','unknown')),value.get('state','unknown'),value.get('source_time',self.clock))

    def delivery(self, event_id, status, t):
        self.speech_delivery[str(event_id)]={'state':str(status),'t':float(t)}
        if len(self.speech_delivery)>100:self.speech_delivery.pop(next(iter(self.speech_delivery)))

    def release_bloom(self, t):
        """Move from bloom wait to the next pour once that timer has elapsed.

        This does not invent a pour, a water level, or a finish. Those stay
        spoken or visual reports.
        """
        if self.phase==Phase.WAIT and self.deadline is not None and t>=self.deadline:
            self.transition(Phase.NEXT,'bloom_timer_elapsed')
            self.say(self.readiness_key('ready'),priority=1,evidence_t=self.deadline,timer_deadline=self.deadline)

    def release_drawdown_reminder(self,t):
        if self.phase==Phase.DRAIN and self.drain_deadline is not None and t>=self.drain_deadline and not self.timed_completion and not self.resume_pending:
            self.timed_completion=True
            # This is an anticipatory message, NOT physical completion.
            self.say('done_timer',priority=2,evidence_t=self.drain_deadline,timer_deadline=self.drain_deadline)
            return True
        return False

    def tick(self,t):
        if not math.isfinite(t) or t < self.clock:return []
        start=len(self.events);self.clock=t
        # A tentative water report pauses a timer briefly. Without confirmation
        # it cannot create a new 30-second deadline.
        if self.resume_pending and self.resume_suspected_at is not None and t-self.resume_suspected_at>=4:
            self.resume_pending=False;self.drain_deadline=self.saved_drain_deadline
            self.saved_drain_deadline=None;self.resume_suspected_at=None
            self._event('timer','drawdown_suspicion_expired')
        self.release_bloom(t)
        if self.release_drawdown_reminder(t):return self.events[start:]
        if self.phase==Phase.DONE:return self.events[start:]
        if t-self.last_visible>7 and self.phase!=Phase.ACQUIRE:
            self.transport_stale=True
            self.say('occluded',cooldown=25,priority=2)
            return self.events[start:]
        self.transport_stale=False
        # Rinse-water advice has one initial message and at most one follow-up.
        # It neither blocks guidance nor resurfaces during brewing/completion.
        if self.pour_count==0 and self.rinse_stopped_at is not None and not self.rinse_active:
            if t-self.rinse_stopped_at>=8 and t-self.last_reminder_at>=12:
                before=len(self.events)
                self.say(self._rinse_message(),cooldown=0,priority=1)
                if len(self.events)>before:return self.events[start:]
        step=STEPS.get(self.phase.value)
        if step and t-self.phase_since>=step.expected_seconds and t-self.last_reminder_at>=8:
            if self.phase==Phase.RINSE and self.rinse_water_seen:
                self.say('paper_quality_check',cooldown=25,priority=2)
            elif self.phase not in (Phase.WAIT,):
                self.say(step.reminder,cooldown=step.repeat_seconds,
                         priority=1,
                         elapsed_seconds=round(t-self.phase_since,1),expected_seconds=step.expected_seconds)
        return self.events[start:]

    def stable_fact(self,field,value,*,n=2,age=8.):
        """Sparse observers require distinct evidence frames, not repeated calls.

        A not-run field is skipped; an attempted unknown breaks confirmation.
        Scene evidence is independent of close-up filter visibility.
        """
        scene=field in ('rinse_disposal','carafe_liquid','scene_issue','assembly')
        marker='scene_evidence_t' if scene else 'paper_quality_evidence_t'
        rows=[];seen=set()
        for row in self.history:
            stamp=row.timings.get(marker,row.t)
            if self.last_observed-stamp>age:continue
            current=getattr(row,field)
            if marker not in row.timings and current=='unknown':
                if not scene and row.visible!='clear':rows=[]
                continue
            if stamp in seen:continue
            seen.add(stamp)
            if (not scene and row.visible!='clear') or current=='unknown':rows=[];continue
            rows.append(current)
        return len(rows)>=n and all(x==value for x in rows[-n:])

    def _quality(self,obs):
        if self.phase==Phase.DONE:return
        for name,value in obs.objects.items():self.facts.observe(name,value,obs.t)
        for name in ('paper_wetness','paper_fit','carafe_liquid','surface','assembly'):
            self.facts.observe(name,getattr(obs,name),obs.t)
        if obs.scene_issue in ('tipped','overflow') and self.stable_fact('scene_issue',obs.scene_issue):
            self.say(obs.scene_issue,cooldown=15,priority=3)
        # An action label alone can mistake placing paper/handling a jar for
        # adding powder. Only latch history after independent in-filter facts
        # corroborate it; otherwise one false action disables all later rinsing.
        recent=[row for row in self.history if 0<=obs.t-row.t<=5]
        def contains_grounds(row):
            return (row.objects.get('grounds')=='present' if row.objects else row.apparatus=='grounds')
        if (len(recent)>=2 and any(row.adding_powder=='yes' for row in recent)
                and all(row.visible=='clear' and contains_grounds(row) for row in recent[-2:])):
            self.powder_added=True
        if self.rinse_water_seen and not self.powder_added and (self.stable_fact('paper_wetness','partial') or self.stable_fact('paper_fit','collapsed') or self.stable_fact('paper_fit','obvious_gap')):
            self.pending_actions.add('paper_checked');self.quality_confirmed=False
        if 'paper_checked' in self.pending_actions and obs.flow!='yes' and not self.powder_added and obs.visible=='clear':
            if self.stable_fact('paper_wetness','partial'):
                self.say('paper_partial',cooldown=20,priority=3)
            elif obs.paper_fit in ('obvious_gap','collapsed') and self.stable_fact('paper_fit',obs.paper_fit):
                self.say('paper_fit',cooldown=20,priority=3)
            elif self.stable_fact('paper_wetness','mostly_wet') and obs.paper_fit=='conforming':
                self.pending_actions.discard('paper_checked');self.quality_confirmed=True
                self.observed_steps['paper_quality']='visual'
        stamp=obs.timings.get('scene_evidence_t',obs.t)
        if (self.pour_count==0 and obs.rinse_disposal in ('moved_away','emptying')
                and 0<=obs.t-stamp<=4 and self.rinse_guidance.moved(stamp)):
            self._confirm_disposal('assumed_from_carafe_movement',stamp)

    def _rinse_message(self):
        return 'discard_rinse' if self.rinse_guidance.reminders==0 else 'discard_check'

    def _confirm_disposal(self,source,t):
        # Kept for old clients sending the former manual action; new UI never
        # asks for it. Visual movement uses the agreed proxy, not liquid level.
        self.disposal_confirmed=True
        self.observed_steps['rinse_discarded']=source
        self.facts.observe('rinse_discarded','assumed_disposed' if source!='user' else 'user_reported',t,source)
        self._event('resolved','rinse_discarded',evidence_t=t,source=source)
        if self.phase==Phase.DISCARD and 'paper_checked' not in self.pending_actions:
            self.transition(Phase.GROUNDS,'rinse_quality_ready');self.say('grounds')

    def _require_preparation(self):
        self.rinse_guidance.required=True
        if not self.quality_confirmed:self.pending_actions.add('paper_checked')

    def observe(self,obs: Observation, available_at: float | None = None):
        start=len(self.events)
        if obs.t<=self.last_observed or not math.isfinite(obs.t):return []
        if obs.adding_powder=='yes':obs.flow='no'
        # One clear resumed water flow is enough to pause a pending completion;
        # counting a new round still needs repeated evidence below.
        if self.phase==Phase.DRAIN and obs.visible=='clear' and obs.flow=='yes':
            if not self.resume_pending:
                self.saved_drain_deadline=self.drain_deadline;self.resume_suspected_at=obs.t
            self.resume_suspected_at=obs.t
            self.drain_deadline=None;self.resume_pending=True;self.resume_stop=None
        self.tick(max(self.clock,available_at if available_at is not None else obs.t))
        gap=obs.t-self.last_observed if self.last_observed>=0 else 0
        if 5<gap<=self.recipe.observation_gap and not obs.discontinuity:
            self._event('uncertainty','short_observation_gap',evidence_t=obs.t,seconds=round(gap,3))
        if obs.discontinuity or gap>self.recipe.observation_gap:
            self.history.clear()
            if self.pour_started is not None:self.pour_interval_unknown=True
        self.last_observed=obs.t
        self.history.append(obs);self.history=self.history[-12:]
        if obs.visible=='absent' and self.phase==Phase.ACQUIRE and self.stable('visible','absent'):
            self.transition(Phase.DRIPPER,'apparatus_not_in_view');self.say('setup')
        self._quality(obs)
        removal_confirmed = self.removed_dripper_confirmed(obs)
        scene_removal_confirmed = self.scene_removal_confirmed(obs, gap)
        if obs.visible!='clear': return self.events[start:]
        self.last_visible=self.clock
        if self.phase in (Phase.DONE,Phase.CONFIRM):return self.events[start:]

        if obs.objects:
            # A caller/model cannot override independent facts with an aggregate label.
            obj=obs.objects
            if obj.get('dripper')=='absent':
                obs.apparatus='carafe' if obj.get('carafe')=='present' else 'none'
            elif obj.get('dripper')=='present':
                paper,grounds=obj.get('paper','unknown'),obj.get('grounds','unknown')
                obs.apparatus={('present','present'):'grounds',('present','absent'):'paper',
                    ('absent','absent'):'bare_dripper',('absent','present'):'unfiltered'}.get((paper,grounds),'unknown')
                if paper=='absent' and grounds=='unknown':obs.apparatus='bare_dripper'
            else:obs.apparatus='unknown'

        # Preparation evidence can arrive before the startup state is stable.
        # Retain a genuinely observed dry-paper baseline across acquisition.
        if obs.objects.get('paper')=='present' and obs.paper_wet=='no':self.paper_was_dry=True
        paper_visible=obs.objects.get('paper')=='present' or (not obs.objects and obs.apparatus=='paper')
        if obs.flow=='yes' and paper_visible and self.phase in (Phase.ACQUIRE,Phase.PAPER,Phase.RINSE,Phase.DISCARD,Phase.GROUNDS) and not self.powder_added:
            # Movement acknowledgement and the reminder cap belong to the whole
            # brew. Additional water must not restart a resolved reminder.
            self.rinse_guidance.wet(obs.t)
            self.disposal_confirmed=self.rinse_guidance.moved_at is not None
            if not self.rinse_active:self.rinse_stopped_at=None
            self.rinse_water_seen=True;self.rinse_active=True;self.rinse_last_flow=obs.t
            self._require_preparation()
            if self.phase in (Phase.DISCARD,Phase.GROUNDS):self.transition(Phase.RINSE,'additional_paper_rinsing')

        if self.phase in (Phase.ACQUIRE,Phase.DRIPPER,Phase.PAPER) and self.stable('paper_shape','folded'):
            self.transition(Phase.PAPER,'filter_paper_still_folded');self.say('paper_open')
            return self.events[start:]

        if self.phase==Phase.ACQUIRE:
            if not self.stable('visible','clear'): return self.events[start:]
            # Present objects establish current state, never an unseen historical action.
            if obs.apparatus=='grounds' and self.stable('apparatus','grounds'):
                self._require_preparation()
                self.observed_steps.update(dripper='present_at_start',paper='present_at_start',grounds='present_at_start',rinse='unobserved')
                if obs.bed in ('wet','pooled','drained','unknown') or obs.flow=='yes':
                    self.transition(Phase.CONFIRM,'joined_after_unseen_pour');self.say('uncertain')
                    return self.events[start:]
                if any(r.adding_powder=='yes' for r in self.history[-2:]):
                    self.transition(Phase.GROUNDS,'joined_while_adding_powder')
                    return self.events[start:]
                if not self.stable('flow','no'):return self.events[start:]
                self._require_preparation();self.powder_added=True
                self.transition(Phase.FIRST,'prepared_assembly_at_start');self.say(self._rinse_message(),cooldown=0,priority=1);self.say('prepared_check' if 'paper_checked' in self.pending_actions else 'first')
            elif obs.apparatus=='paper' and self.stable('apparatus','paper'):
                self.transition(Phase.RINSE,'paper_present_at_start');self.say('rinse')
            elif obs.apparatus=='bare_dripper' and self.stable('apparatus','bare_dripper',n=3,age=self.recipe.observation_gap):
                self.transition(Phase.PAPER,'dripper_present_at_start');self.say('paper')
            elif obs.apparatus=='carafe' and self.stable('apparatus','carafe'):
                self.transition(Phase.DRIPPER,'carafe_visible');self.say('dripper')
            elif obs.apparatus=='none' and self.stable('apparatus','none'):
                self.transition(Phase.DRIPPER,'no_assembly_visible');self.say('setup')
            elif (obs.objects.get('dripper')=='present' and obs.objects.get('paper')=='unknown'
                  and obs.objects.get('grounds')!='present' and len(self.history)>=2
                  and all(r.visible=='clear' and r.objects.get('dripper')=='present' for r in self.history[-2:])):
                self.transition(Phase.PAPER,'dripper_visible_paper_unconfirmed');self.say('paper_check')
            else:return self.events[start:]
            self.initialized=True

        if self.stable('apparatus','unfiltered'):
            self.say('missing_paper',cooldown=25,priority=3)
            return self.events[start:]

        # Vessel assembly is independent of whether the paper material is clear.
        if self.phase==Phase.DRIPPER and self.stable_fact('assembly','on'):
            self.observed_steps['dripper']='observed'
            self.transition(Phase.PAPER,'assembly_confirmed_independently');self.say('setup_ready')

        if (self.phase==Phase.DRIPPER and obs.apparatus in ('bare_dripper','paper')
                and self.stable('apparatus',obs.apparatus,
                                n=3 if obs.apparatus=='bare_dripper' else 2,
                                age=self.recipe.observation_gap if obs.apparatus=='bare_dripper' else 5.)):
            self.observed_steps['dripper']='observed'
            self.transition(Phase.PAPER,'dripper_placed')
            if obs.apparatus!='paper':self.say('setup_ready')
        if self.phase==Phase.PAPER and self.stable('apparatus','paper'):
            self.observed_steps['paper']='observed';self.transition(Phase.RINSE,'paper_placed');self.say('rinse')
        if self.phase in (Phase.DRIPPER,Phase.PAPER) and self.stable('apparatus','grounds'):
            self.observed_steps.update(grounds='observed',paper='present',rinse='unconfirmed')
            if obs.bed in ('wet','pooled','drained') and obs.flow!='yes':
                self.transition(Phase.CONFIRM,'prepared_during_unseen_interval');self.say('uncertain')
            elif self.stable('flow','no') and not any(r.adding_powder=='yes' for r in self.history[-2:]):
                self._require_preparation();self.powder_added=True
                self.transition(Phase.FIRST,'prepared_assembly_visible');self.say(self._rinse_message(),cooldown=0,priority=1);self.say('prepared_check' if 'paper_checked' in self.pending_actions else 'first')
        if self.phase in (Phase.RINSE,Phase.DISCARD):
            if obs.paper_wet=='no':self.paper_was_dry=True
            actual_grounds=(self.powder_added or obs.bed=='dry') and self.stable('apparatus','grounds')
            if actual_grounds and self.stable('flow','no') and obs.adding_powder!='yes':
                self.powder_added=True;self._require_preparation()
                self.observed_steps['grounds']='observed'
                self.transition(Phase.FIRST,'grounds_added_with_preparation_pending')
                self.say('prepared_check' if 'paper_checked' in self.pending_actions else 'first',priority=1)
            elif self.rinse_water_seen and self.stable('flow','no'):
                if self.rinse_stopped_at is None or self.rinse_last_flow is not None and self.rinse_last_flow>self.rinse_stopped_at:
                    self.rinse_stopped_at=self.history[-2].t
                    self.rinsed=True;self.rinse_active=False;self.observed_steps['rinse']='observed'
                if self.phase==Phase.RINSE:
                    self.transition(Phase.DISCARD,'rinse_flow_stopped_quality_checked_separately')
                    if obs.paper_wetness=='partial':self.say('paper_partial',cooldown=20,priority=3)
                    elif obs.paper_fit in ('obvious_gap','collapsed'):self.say('paper_fit',cooldown=20,priority=3)
                    else:self.say(self._rinse_message(),cooldown=0,priority=1)
                if 'paper_checked' not in self.pending_actions:
                    self.transition(Phase.GROUNDS,'preparation_confirmed');self.say('grounds',cooldown=8)
        if self.phase==Phase.GROUNDS and self.stable('apparatus','grounds') and self.stable('flow','no') and not any(r.adding_powder=='yes' for r in self.history[-2:]):
            self.powder_added=True;self.observed_steps['grounds']='observed'
            self.transition(Phase.FIRST,'grounds_added');self.say('first')
        if self.phase==Phase.BETWEEN and self.stable('flow','no'):
            low=self.stable('surface','low') or self.stable('bed','drained')
            if low and obs.t-(self.pour_end or obs.t)>=3:
                self.pending_actions.discard('next_ready')
                self.transition(Phase.NEXT,'surface_receded');self.say(self.readiness_key('next_ready'),cooldown=5,priority=1)

        if self.phase in (Phase.FIRST,Phase.WAIT,Phase.NEXT,Phase.BETWEEN,Phase.POURING,Phase.DRAIN):
            if obs.flow=='yes':
                if self.pour_started is not None:
                    self.last_flow=obs.t;self.no_flow_since=None
                elif self.stable('flow','yes'):
                    # A negative wet-bed classification does not undo an
                    # observed addition. Reset/new sessions own that lifecycle.
                    if not self.powder_added and obs.apparatus not in ('grounds','unknown'):
                        self.say('missing_grounds',cooldown=25,priority=3)
                    else:
                        began=self.history[-2].t
                        if self.pour_count==0 and self.brew_started_at is None:
                            self.brew_started_at=began
                        self.transition(Phase.POURING,'water_entering_coffee')
                        if self.pour_count==1 and self.deadline is not None and began+1<self.deadline:
                            self.say('early',cooldown=20,priority=3)
                        if self.pour_count>=self.recipe.pours:
                            self.say('extra',cooldown=20,priority=3)
                        self.drain_deadline=None
                        self.resume_pending=False;self.resume_stop=None;self.saved_drain_deadline=None;self.resume_suspected_at=None
                        self.timed_completion=False;self.last_said.pop('done_timer',None)
                        self.pour_count+=1;self.pour_started=began;self.last_flow=obs.t
                        self.no_flow_since=None;self.pour_interval_unknown=False
                        self.transition(Phase.POURING,'water_entering_coffee')
                        self._event('pour','started',evidence_t=began,number=self.pour_count)
            elif obs.flow=='no' and self.pour_started is not None:
                if self.no_flow_since is None:self.no_flow_since=obs.t
                if obs.t-self.no_flow_since>=self.recipe.join_gap and self.stable('flow','no'):
                    self.pour_end=self.no_flow_since
                    self._event('pour','ended',evidence_t=self.pour_end,number=self.pour_count,interval_unknown=self.pour_interval_unknown)
                    self.pour_started=None;self.no_flow_since=None
                    if self.pour_count==1:
                        if self.pour_interval_unknown:
                            self.transition(Phase.CONFIRM,'pour_end_was_occluded');self.say('uncertain')
                        else:
                            self.deadline=self.pour_end+self.recipe.bloom_seconds
                            self.transition(Phase.WAIT,'first_pour_end_confirmed')
                            if self.clock >= self.deadline:
                                self.tick(self.clock)
                            else:
                                self.say('bloom',evidence_t=self.pour_end)
                    elif self.pour_count>=self.recipe.pours:
                        self.drain_deadline=self.pour_end+self.recipe.drawdown_seconds
                        self.transition(Phase.DRAIN,'recipe_pours_complete');self.say('drain',cooldown=5,evidence_t=self.pour_end)
                    elif not self.recipe.wait_between_pours:
                        self.pending_actions.discard('next_ready')
                        self.transition(Phase.NEXT,'intermediate_pour_complete_direct')
                        self.say(self.readiness_key('next_ready'),cooldown=5,evidence_t=self.pour_end)
                    else:
                        self.pending_actions.add('next_ready')
                        self.transition(Phase.BETWEEN,'intermediate_pour_complete')
                        self.say('next',cooldown=5,evidence_t=self.pour_end)
            elif obs.flow=='unknown' and self.pour_started is not None:
                self.no_flow_since=None
                if self.last_flow is not None and obs.t-self.last_flow>self.recipe.observation_gap:
                    self.pour_interval_unknown=True

        if self.phase==Phase.DRAIN and self.resume_pending and self.pour_started is None and obs.flow=='no':
            if self.stable('flow','no'):
                self.drain_deadline=self.saved_drain_deadline;self.saved_drain_deadline=None
                self.resume_pending=False;self.resume_suspected_at=None
                self._event('timer','drawdown_original_deadline_restored',evidence_t=obs.t)
                self.tick(self.clock)

        # A receding top surface alone is NOT proof that the last drops stopped.
        finish_rows = []
        if not self.resume_pending and self.pour_started is None:
            latest_t = obs.t
            for row in reversed(self.history):
                separated = (row.assembly == 'off'
                             or row.objects.get('carafe') == 'present'
                             and row.objects.get('dripper') == 'absent')
                if (row.t < self.phase_since or obs.t-row.t > 5 or latest_t-row.t > 2.5
                        or row.discontinuity or row.visible != 'clear' or row.flow != 'no'
                        or row.finish not in ('lifted', 'served') or row.assembly == 'on'
                        or row.finish == 'lifted' and not separated):
                    break
                finish_rows.append(row)
                latest_t = row.t
        completion_confirmed = len(finish_rows) >= 2 and obs.t-finish_rows[-1].t >= 1.5
        if self.phase==Phase.DRAIN and (completion_confirmed or removal_confirmed or scene_removal_confirmed):
            self.transition(Phase.DONE,'dripper_removed_or_coffee_served');self.say('done',priority=2)
        return self.events[start:]

    def scene_removal_confirmed(self, obs, gap):
        """Compare full-scene assembly checks, independently of crop finish labels."""
        if (self.phase != Phase.DRAIN or self.resume_pending or self.pour_started is not None
                or self.pour_count < self.recipe.pours or obs.discontinuity
                or gap > self.recipe.observation_gap or obs.visible != 'clear'
                or obs.flow == 'yes' or obs.scene_issue in ('overflow', 'tipped')):
            self.drain_scene_on = self.drain_scene_off = None
            return False
        stamp = obs.timings.get('scene_evidence_t')
        elapsed = obs.timings.get('qwen_scene')
        independent = (type(stamp) in (int, float) and math.isfinite(stamp)
                       and self.phase_since <= stamp <= obs.t and obs.t - stamp <= 4
                       and type(elapsed) in (int, float) and math.isfinite(elapsed) and elapsed >= 0)
        if not independent:
            return False  # A crop cannot renew or contradict full-scene evidence.
        if self.drain_scene_stamp is not None and stamp <= self.drain_scene_stamp:
            return False
        self.drain_scene_stamp = stamp
        reliable = (obs.objects.get('carafe') == 'present' and obs.flow == 'no'
                    and obs.scene_issue == 'none')
        if reliable and obs.assembly == 'on':
            self.drain_scene_on, self.drain_scene_off = stamp, None
            return False
        if (not reliable or obs.assembly != 'off' or self.drain_scene_on is None):
            self.drain_scene_on = self.drain_scene_off = None
            return False
        if self.drain_scene_off is None:
            # Establish liquid once; the later view confirms separation even
            # when reflections make the carafe's liquid level ambiguous.
            if (stamp - self.drain_scene_on > self.recipe.observation_gap
                    or obs.carafe_liquid != 'present'):
                self.drain_scene_on = None
            elif stamp >= max(self.phase_since, self.pour_end or self.phase_since) + self.recipe.drawdown_seconds:
                self.drain_scene_off = stamp
            return False
        if stamp - self.drain_scene_off > self.recipe.observation_gap:
            self.drain_scene_on = self.drain_scene_off = None
            return False
        return stamp - self.drain_scene_off >= 1.5

    def removed_dripper_confirmed(self, obs):
        """Confirm removal relative to the receiving vessel after an observed lift."""
        anchor = self.removed_dripper_anchor
        stamp = obs.timings.get('scene_evidence_t')
        independent = (type(stamp) in (int, float) and math.isfinite(stamp)
                       and 0 <= obs.t - stamp <= 4)
        separated = (obs.visible == 'clear' and obs.flow == 'no'
                     and obs.objects.get('carafe') == 'present'
                     and obs.objects.get('dripper') == 'absent')
        valid = (self.phase == Phase.DRAIN and not self.resume_pending
                 and self.pour_started is None and self.pour_count >= self.recipe.pours
                 and separated and obs.assembly != 'on' and not obs.discontinuity)
        previous_t = self.history[-2].t if len(self.history) >= 2 else obs.t
        if not valid or anchor is not None and (not 0 < obs.t-anchor <= 6 or obs.t-previous_t > 2.5):
            self.removed_dripper_anchor = None
            anchor = None
        if not valid:
            return False
        if independent and obs.finish in ('lifted', 'served') and obs.assembly == 'off':
            if anchor is None:
                self.removed_dripper_anchor = stamp
                return False
        # Per-frame finish labels may still refer to the separate filter in view.
        # Require a later independent assembly result and uninterrupted separation.
        return bool(anchor is not None and independent and obs.assembly == 'off'
                    and stamp-anchor >= 1.5 and obs.t-anchor <= 6)

    def can_report_grounds(self):
        """A progress report cannot start, reset, or interrupt water handling."""
        return (self.phase == Phase.GROUNDS and self.pour_count == 0
                and all(value is None for value in (self.pour_started, self.deadline,
                    self.drain_deadline, self.saved_drain_deadline))
                and not (self.resume_pending or self.transport_stale or self.rinse_active
                         or self.pour_interval_unknown)
                and not (self.history and (self.history[-1].flow == 'yes'
                    or self.history[-1].scene_issue in ('overflow', 'tipped'))))

    def report_grounds(self, phase_since, turn_id, *, source='voice'):
        """Atomic, speech-free user declaration; never manufactures visual evidence."""
        if self.phase_since != phase_since or not self.can_report_grounds():
            return False
        self.powder_added = True
        self.observed_steps['grounds'] = 'user_reported'
        self._event('user_report', 'grounds_added', source=source, turn_id=turn_id,
                    previous=Phase.GROUNDS.value, target=Phase.FIRST.value)
        self.transition(Phase.FIRST, 'user_reported_grounds_added')
        return True

    def spoken_visual_conflict(self, action, facts):
        """Compare only trusted current facts relevant to this reported action."""
        facts = facts if isinstance(facts, dict) else {}
        objects = facts.get('objects')
        objects = objects if isinstance(objects, dict) else {}
        grounds = objects.get('grounds', facts.get('grounds'))
        paper = objects.get('paper', facts.get('paper'))
        if facts.get('scene_issue') in ('overflow', 'tipped') or facts.get('flow') == 'yes':
            return True
        if action == 'grounds_added':
            return grounds == 'absent' or (grounds != 'present' and facts.get('apparatus') in ('paper', 'bare_dripper'))
        if action == 'prep_ready':
            return (self.spoken_visual_conflict('paper_rinsed', facts)
                    or self.spoken_visual_conflict('rinse_prepared', facts))
        if action in ('paper_placed', 'paper_rinsed') and paper == 'absent':
            return True
        if action == 'paper_rinsed':
            return (facts.get('paper_wetness') in ('dry', 'partial')
                    or facts.get('paper_fit') in ('obvious_gap', 'collapsed'))
        if action in ('dripper_placed', 'dripper_returned', 'rinse_prepared') and facts.get('assembly') == 'off':
            return True
        if action in ('rinse_discarded', 'rinse_prepared') and facts.get('carafe_liquid') == 'present':
            return True
        if action in ('surface_low', 'brew_finished') and facts.get('surface') == 'pooled':
            return True
        return False

    def rewind_preparation(self, target_phase: str) -> bool:
        """Roll the cup back to an earlier preparation step before any pour has started."""
        order = ('dripper', 'paper', 'rinse', 'discard_rinse', 'grounds')
        current = self.phase.value
        if (not isinstance(target_phase, str) or target_phase not in order
                or current not in ('paper', 'rinse', 'discard_rinse', 'grounds', 'first_pour')
                or self.pour_count != 0):
            return False
        current_index = 5 if current == 'first_pour' else order.index(current)
        target_index = order.index(target_phase)
        if target_index >= current_index:
            return False
        self.powder_added = False
        self.voice_preparation_pending = False
        self.pour_started = None
        self.deadline = None
        self.drain_deadline = None
        self.voice_confirmation = None
        if target_index <= order.index('discard_rinse'):
            self.disposal_confirmed = False
            self.dripper_returned = False
        if target_index <= order.index('rinse'):
            self.quality_confirmed = False
            self.rinsed = False
            self.rinse_water_seen = False
            self.rinse_active = False
        drop = ['grounds']
        if target_index <= order.index('discard_rinse'):
            drop.extend(('rinse_discarded', 'assembly'))
        if target_index <= order.index('rinse'):
            drop.extend(('rinse', 'paper_quality'))
        if target_index <= order.index('paper'):
            drop.append('paper')
        if target_index == 0:
            drop.append('dripper')
        for key in drop:
            self.observed_steps.pop(key, None)
        self.pending_actions.discard('next_ready')
        if target_phase == 'rinse':
            self.pending_actions.add('paper_checked')
        else:
            self.pending_actions.discard('paper_checked')
        self.transition(Phase(target_phase), 'user_rollback')
        return True

    def confirm_spoken(self, action, *, turn_id, evidence=None, round_number=None,
                       stage_workflow=False):
        """Apply a specific user report without manufacturing camera evidence."""
        allowed = {
            'dripper_placed': (Phase.ACQUIRE, Phase.DRIPPER),
            'paper_placed': (Phase.PAPER,),
            'paper_rinsed': (Phase.PAPER, Phase.RINSE, Phase.DISCARD, Phase.FIRST),
            'prep_ready': (Phase.DRIPPER, Phase.PAPER, Phase.RINSE, Phase.DISCARD, Phase.FIRST),
            'rinse_discarded': (Phase.PAPER, Phase.RINSE, Phase.DISCARD, Phase.FIRST),
            'dripper_returned': ((Phase.PAPER, Phase.RINSE, Phase.DISCARD, Phase.FIRST)
                                 if stage_workflow else (Phase.DISCARD, Phase.FIRST)),
            'rinse_prepared': ((Phase.PAPER, Phase.RINSE, Phase.DISCARD, Phase.FIRST)
                               if stage_workflow else (Phase.DISCARD, Phase.FIRST)),
            'grounds_added': ((Phase.PAPER, Phase.RINSE, Phase.DISCARD, Phase.GROUNDS)
                              if stage_workflow else (Phase.GROUNDS, Phase.RINSE, Phase.DISCARD)),
            'pour_started': (Phase.FIRST, Phase.NEXT),
            'pour_ended': (Phase.FIRST, Phase.NEXT, Phase.POURING, Phase.CONFIRM),
            'surface_low': (Phase.BETWEEN,),
            'brew_finished': (Phase.DRAIN,),
        }
        if (not isinstance(turn_id, str) or not turn_id or len(turn_id) > 256
                or turn_id in self.spoken_turns or self.phase not in allowed.get(action, ())):
            return False
        facts = evidence if isinstance(evidence, dict) else {}
        if self.spoken_visual_conflict(action, facts):
            return False
        preparation_action = action in ('paper_rinsed', 'rinse_discarded', 'dripper_returned', 'rinse_prepared', 'prep_ready')
        if preparation_action and self.phase == Phase.FIRST and not self.voice_preparation_pending:
            return False
        if action == 'prep_ready' and (self.pour_count or self.pour_started is not None or self.resume_pending):
            return False
        if action == 'grounds_added' and (self.pour_count or self.pour_started is not None
                or self.deadline is not None or self.drain_deadline is not None
                or self.resume_pending):
            return False
        if action in ('pour_started', 'pour_ended'):
            expected = self.pour_count if self.pour_started is not None else self.pour_count + 1
            if (type(round_number) is not int or round_number != expected
                    or not 1 <= round_number <= self.recipe.pours or not self.powder_added
                    or self.voice_preparation_pending
                    or 'paper_checked' in self.pending_actions
                    or self.phase == Phase.CONFIRM and self.pour_started is None
                    or self.phase == Phase.NEXT and self.deadline is not None and self.clock < self.deadline):
                return False
        if action == 'brew_finished' and (self.pour_count < self.recipe.pours
                or self.pour_started is not None or self.resume_pending):
            return False
        previous = self.phase.value
        self.spoken_turns.add(turn_id)
        if len(self.spoken_turns) > 256:
            self.spoken_turns = {turn_id}
        if action == 'dripper_placed':
            self.observed_steps['dripper'] = 'user_confirmed'
            self.transition(Phase.PAPER, 'user_confirmed_dripper')
        elif action == 'paper_placed':
            if self.observed_steps.get('paper') not in ('observed', 'visual'):
                self.observed_steps['paper'] = 'user_confirmed'
            if not stage_workflow:
                self.pending_actions.add('paper_checked')
            self.rinse_guidance.required = True
            self.transition(Phase.RINSE, 'user_confirmed_paper')
        elif action == 'prep_ready':
            self.rinsed = self.rinse_water_seen = self.quality_confirmed = True
            self.disposal_confirmed = self.dripper_returned = True
            self.rinse_active = False
            self.rinse_stopped_at = self.clock
            self.rinse_guidance.wet(self.clock)
            self.rinse_guidance.moved(self.clock)
            self.pending_actions.discard('paper_checked')
            for key in ('dripper', 'paper', 'rinse', 'paper_quality', 'rinse_discarded', 'assembly'):
                if self.observed_steps.get(key) not in ('observed', 'visual'):
                    self.observed_steps[key] = 'user_confirmed'
            if self.phase != Phase.FIRST:
                self.transition(Phase.GROUNDS, 'user_confirmed_preparation')
        elif action == 'paper_rinsed':
            if self.phase == Phase.PAPER:
                if self.observed_steps.get('paper') not in ('observed', 'visual'):
                    self.observed_steps['paper'] = 'user_confirmed'
                self.rinse_guidance.required = True
                self.transition(Phase.RINSE, 'user_confirmed_paper')
            self.rinsed = self.rinse_water_seen = self.quality_confirmed = True
            self.rinse_active = False
            self.rinse_stopped_at = self.clock
            self.rinse_guidance.wet(self.clock)
            self.pending_actions.discard('paper_checked')
            if self.observed_steps.get('rinse') not in ('observed', 'visual'):
                self.observed_steps['rinse'] = 'user_confirmed'
            if self.observed_steps.get('paper_quality') not in ('observed', 'visual'):
                self.observed_steps['paper_quality'] = 'user_confirmed'
            if self.phase != Phase.FIRST:
                self.transition(Phase.DISCARD, 'user_confirmed_rinse')
        elif action in ('rinse_discarded', 'dripper_returned', 'rinse_prepared'):
            if (action == 'rinse_discarded' or stage_workflow) and self.phase in (Phase.PAPER, Phase.RINSE):
                # Early catch-up: completing discard/return implies the earlier preparation steps.
                for key in ('paper', 'rinse', 'paper_quality', 'assembly'):
                    if self.observed_steps.get(key) not in ('observed', 'visual'):
                        self.observed_steps[key] = 'user_confirmed'
                self.rinsed = self.rinse_water_seen = self.quality_confirmed = True
                self.disposal_confirmed = True
                self.dripper_returned = True
                self.rinse_active = False
                self.rinse_stopped_at = self.clock
                self.rinse_guidance.wet(self.clock)
                self.pending_actions.discard('paper_checked')
            if action in ('rinse_discarded', 'rinse_prepared'):
                self.disposal_confirmed = True
                self.rinse_guidance.required = True
                self.rinse_guidance.moved(self.clock)
                self.observed_steps['rinse_discarded'] = 'user_confirmed'
            if action in ('dripper_returned', 'rinse_prepared'):
                self.dripper_returned = True
                if self.observed_steps.get('assembly') not in ('observed', 'visual'):
                    self.observed_steps['assembly'] = 'user_confirmed'
            # In the stage graph discard ends when the rinse water leaves the jug.
            # Replacing the dripper is guidance, not a second confirmation.
            if (self.disposal_confirmed and (self.dripper_returned or stage_workflow and self.phase == Phase.DISCARD)
                    and self.quality_confirmed and 'paper_checked' not in self.pending_actions):
                if self.phase != Phase.FIRST:
                    self.transition(Phase.GROUNDS, 'user_confirmed_rinse_preparation')
        elif action == 'grounds_added':
            if stage_workflow:
                self.voice_preparation_pending = False
                self.rinsed = self.quality_confirmed = self.disposal_confirmed = self.dripper_returned = True
                self.pending_actions.discard('paper_checked')
            else:
                self.voice_preparation_pending = (self.phase != Phase.GROUNDS or 'paper_checked' in self.pending_actions)
            self.powder_added = True
            self.rinse_active = False
            if self.observed_steps.get('grounds') not in ('observed', 'visual'):
                self.observed_steps['grounds'] = 'user_confirmed'
            self.transition(Phase.FIRST, 'user_confirmed_grounds')
        elif action == 'pour_started':
            self.pour_count = round_number
            self.pour_started = self.clock
            if round_number == 1 and self.brew_started_at is None:
                self.brew_started_at = self.clock
            self.deadline = None
            self.observed_steps[f'start_pour_{round_number}'] = 'user_confirmed'
            self.transition(Phase.POURING, 'user_confirmed_pour_start')
        elif action == 'pour_ended':
            self.pour_count = round_number
            self.pour_end = self.clock
            if round_number == 1 and self.brew_started_at is None:
                self.brew_started_at = self.clock
            self.pour_started = self.no_flow_since = None
            self.pour_interval_unknown = False
            self.resume_pending = False
            self.resume_suspected_at = self.saved_drain_deadline = self.resume_stop = None
            self.observed_steps['pour_' + str(round_number)] = 'user_confirmed'
            if round_number == 1:
                self.deadline = self.clock + self.recipe.bloom_seconds
                self.transition(Phase.WAIT, 'user_confirmed_pour_end')
            elif round_number == self.recipe.pours:
                self.drain_deadline = self.clock + self.recipe.drawdown_seconds
                self.timed_completion = False
                self.transition(Phase.DRAIN, 'user_confirmed_pour_end')
            elif not self.recipe.wait_between_pours:
                self.pending_actions.discard('next_ready')
                self.transition(Phase.NEXT, 'user_confirmed_pour_end_direct')
            else:
                self.pending_actions.add('next_ready')
                self.transition(Phase.BETWEEN, 'user_confirmed_pour_end')
        elif action == 'surface_low':
            self.pending_actions.discard('next_ready')
            self.observed_steps['surface'] = 'user_confirmed'
            self.transition(Phase.NEXT, 'user_confirmed_surface')
        elif action == 'brew_finished':
            self.observed_steps['finish'] = 'user_confirmed'
            self.transition(Phase.DONE, 'user_confirmed_finish')
        if self.voice_preparation_pending and preparation_action:
            self.voice_preparation_pending = not (self.quality_confirmed and self.disposal_confirmed
                                                   and self.dripper_returned
                                                   and 'paper_checked' not in self.pending_actions)
        self.voice_confirmation = {'action': action, 'source': 'user',
                                   'phase': self.phase.value, 't': self.clock}
        self._event('user_report', action, source='voice', turn_id=turn_id,
                    previous=previous, target=self.phase.value)
        # A zero-second recipe can complete its wait in this same transaction.
        self.tick(self.clock)
        self.voice_confirmation['phase'] = self.phase.value
        return True

    def manual(self, action, t):
        if action=='finish' and self.phase==Phase.DRAIN and (self.resume_pending or self.pour_started is not None):
            raise ValueError('cannot confirm finish during water handling')
        if action=='grounds_added' and not self.can_report_grounds():
            raise ValueError('cannot confirm grounds in current state')
        start=len(self.events);self.tick(t)
        self._event('manual',action)
        if action=='grounds_added':
            if not self.report_grounds(self.phase_since, None, source='manual'):
                raise ValueError('grounds confirmation is no longer available')
        elif action=='resume_observation':
            self.history.clear();self.pour_interval_unknown=False
            self.facts.observe('connection_gap','user_confirmed_no_action',t,'user')
        elif action=='rinse_discarded':
            self.rinse_guidance.required=True;self.rinse_guidance.moved(t)
            self._confirm_disposal('user',t)
        elif action=='paper_checked':
            if 'paper_checked' not in self.pending_actions:raise ValueError('no pending paper confirmation')
            self.pending_actions.discard('paper_checked');self.quality_confirmed=True
            self.observed_steps['paper_quality']='user';self.facts.observe('paper_quality','confirmed',t,'user')
            if self.phase==Phase.DISCARD:
                self.transition(Phase.GROUNDS,'user_confirmed_paper_quality');self.say('grounds')
            elif self.phase==Phase.FIRST:self.say('first',cooldown=8)
        elif action=='next_ready':
            if self.phase!=Phase.BETWEEN:raise ValueError('not waiting between pours')
            self.pending_actions.discard('next_ready');self.transition(Phase.NEXT,'user_confirmed_surface');self.say(self.readiness_key('next_ready'),cooldown=5,priority=3 if 'paper_checked' in self.pending_actions else 1)
        elif action=='finish':
            if self.phase not in (Phase.DRAIN,Phase.CONFIRM):raise ValueError('cannot confirm finish in this phase')
            self.transition(Phase.DONE,'user_confirmed');self.say('done',priority=2)
        elif action=='first_done':
            self.powder_added=True;self._require_preparation()
            if self.brew_started_at is None:self.brew_started_at=t
            self.pour_count=1;self.pour_started=None;self.pour_end=t;self.deadline=t+self.recipe.bloom_seconds
            self.transition(Phase.WAIT,'user_confirmed_first_end')
            if self.clock >= self.deadline:self.tick(self.clock)
            else:self.say('bloom')
        elif action=='prepared':
            self.powder_added=True;self._require_preparation()
            self.pour_count=0;self.pour_started=None;self.brew_started_at=None;self.history.clear();self.drain_deadline=None
            self.transition(Phase.FIRST,'user_confirmed_prepared');self.say(self._rinse_message(),cooldown=0,priority=1);self.say('prepared_check' if 'paper_checked' in self.pending_actions else 'first')
        elif action=='second_done':
            self.powder_added=True;self._require_preparation()
            self.pour_count=self.recipe.pours;self.pour_started=None;self.pour_end=t
            self.resume_pending=False;self.resume_stop=None
            self.drain_deadline=t+self.recipe.drawdown_seconds
            self.transition(Phase.DRAIN,'user_confirmed_pours');self.say('drain')
        else:raise ValueError('unknown manual action')
        return self.events[start:]

    def snapshot(self):
        active_pour=self.pour_count if self.pour_started is not None else None
        unfinished=active_pour is not None or (self.phase==Phase.CONFIRM and self.pour_interval_unknown)
        completed_pours=max(0,self.pour_count-int(unfinished))
        recipe=self.recipe.dict()
        brew_remaining=(None if self.brew_started_at is None else
                        max(0,round(self.brew_started_at+self.recipe.total_duration_seconds-self.clock,1)))
        timer=None
        if self.phase==Phase.WAIT and self.deadline is not None:
            key=self.readiness_key('ready')
            timer={'key':key,'deadline':self.deadline,'phase':'next_pour','text':self.speech_text(key)}
        elif self.phase==Phase.DRAIN and self.drain_deadline is not None and not self.timed_completion:
            timer={'key':'done_timer','deadline':self.drain_deadline,'phase':'drawdown','text':self.speech_text('done_timer')}
        return {'phase':self.phase.value,'label':LABELS[self.phase], 'clock':round(self.clock,2),
                'pours':self.pour_count,'target_pours':self.recipe.pours,'bloom_seconds':self.recipe.bloom_seconds,
                'dose_grams':self.recipe.dose_grams,'recipe':recipe,
                'max_brew_seconds':self.recipe.total_duration_seconds,
                'brew_started_at':self.brew_started_at,'brew_remaining_seconds':brew_remaining,
                'completed_pours':completed_pours,'active_pour':active_pour,
                'remaining':max(0,round(timer['deadline']-self.clock,1)) if timer else None,'timer':timer,
                'last_observed':self.last_observed,'observed_steps':self.observed_steps,
                'voice_confirmation':dict(self.voice_confirmation) if self.voice_confirmation else None,
                'voice_preparation_pending':self.voice_preparation_pending,
                'visibility':'clear' if self.clock-self.last_visible<=5 else 'unknown',
                'pending_actions':sorted(self.pending_actions), 'facts':self.facts.snapshot(),
                'can_confirm_grounds':self.can_report_grounds(),
                'rinse_guidance':self.rinse_guidance.snapshot(),
                'step_elapsed':round(max(0,self.clock-self.phase_since),1),
                'step_expected_seconds':STEPS[self.phase.value].expected_seconds if self.phase.value in STEPS else None,
                'valid_reminders':[key for key in SAY if self.reminder_valid(Event(self.clock,'speech',key,self.phase.value))],
                'reminder_health':{'last_generated_at':self.last_reminder_at,'delivery':dict(self.speech_delivery)},
                'timed_finish_hint':self.timed_completion and not self.resume_pending and self.pour_started is None,'sop_version':__version__,'playbooks':list(PLAYBOOKS)}
