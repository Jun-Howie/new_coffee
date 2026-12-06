"""Versioned SOP, evidence ledger and common corrective playbooks.

Durations trigger checks, never fabricate completion of a physical action.
"""
from dataclasses import dataclass, asdict

@dataclass(frozen=True)
class Step:
    expected_seconds: float
    reminder: str
    repeat_seconds: float = 25.

STEPS = {
    'acquire': Step(6, 'check_setup', 20),
    'dripper': Step(15, 'setup_wait'),
    'paper': Step(12, 'paper_wait'),
    'rinse': Step(15, 'rinse_wait'),
    'discard_rinse': Step(12, 'paper_quality_check', 25),
    'grounds': Step(20, 'grounds_wait'),
    'first_pour': Step(12, 'first_wait'),
    'pouring': Step(35, 'pour_long', 30),
    'wait': Step(30, 'bloom'),
    'intermediate_wait': Step(15, 'next_check', 20),
    'next_pour': Step(12, 'late', 25),
    'drawdown': Step(60, 'drain_long', 35),
    'confirm': Step(12, 'confirm_wait', 30),
}

PLAYBOOKS = {
    'missing_setup': {'trigger':'required apparatus not assembled', 'resolution':'assembly visibly restored'},
    'paper_not_open': {'trigger':'paper folded or collapsed', 'resolution':'paper visibly opened or user confirms'},
    'partial_wetting': {'trigger':'large visible dry area after water stops', 'resolution':'mostly wet paper evidence or user confirms'},
    'rinse_water': {'trigger':'rinse observed or preparation history unknown', 'resolution':'carafe moved away after rinsing; advisory only, at most two reminders per brew'},
    'grounds_missing': {'trigger':'pouring without confirmed grounds', 'resolution':'grounds inside filter'},
    'early_pour': {'trigger':'new pour before bloom deadline', 'resolution':'pour stops or bloom expires'},
    'extra_pour': {'trigger':'pour beyond recipe count', 'resolution':'pour stops'},
    'slow_step': {'trigger':'step time budget exceeded', 'resolution':'specific step advances'},
    'blocked_view': {'trigger':'observation unavailable', 'resolution':'fresh clear evidence'},
    'unseen_progress': {'trigger':'critical boundary during observation gap', 'resolution':'explicit stage confirmation'},
}

class EvidenceLedger:
    def __init__(self): self.facts = {}
    def observe(self, name, value, t, source='vision'):
        previous = self.facts.get(name, {})
        self.facts[name] = {'value':value, 't':t, 'source':source,
                            'last_known':value if value!='unknown' else previous.get('last_known','unknown')}
    def snapshot(self): return {name:dict(row) for name,row in self.facts.items()}

@dataclass
class RinseWaterGuide:
    """An advisory, never a progression gate or an empty-vessel assertion.

    Moving the receiving vessel after rinsing satisfies the user's operational
    convention. That movement and the two-message budget are retained for
    the whole brew; later rinses or recognition jitter cannot restart nagging.
    """
    required: bool = False
    last_water_t: float | None = None
    moved_at: float | None = None
    reminders: int = 0
    last_reminded: float = -1e10
    repeat_after: float = 25.

    def wet(self, t):
        self.required=True
        self.last_water_t=t

    def moved(self, t):
        if not self.required or (self.last_water_t is not None and t<self.last_water_t):return False
        if self.moved_at is not None:return False
        self.moved_at=t
        return True

    def can_remind(self, t):
        return self.required and self.moved_at is None and self.reminders<2 and t-self.last_reminded>=self.repeat_after

    def record_reminder(self, t):
        self.reminders+=1
        self.last_reminded=t

    def snapshot(self):
        return {'status':'assumed_disposed_after_movement' if self.moved_at is not None else
                ('reminders_complete' if self.reminders>=2 else 'watching' if self.required else 'not_needed'),
                'moved_at':self.moved_at,'reminders':self.reminders,'max_reminders':2,'blocking':False}
