"""Debounced, read-only confidence in the current camera view."""
from __future__ import annotations

import math

import cv2
import numpy as np


class SceneHealth:
    """Combine frame stability with semantic evidence without changing brew state."""

    def __init__(self):
        self.status = 'checking'
        self.reason = None
        self.revision = 0
        self._last_frame_t = -math.inf
        self._last_observation_t = -math.inf
        self._last_apparatus_t = -math.inf
        self._frame = None
        self._assembled = False
        self._missing_objects = ()
        self._sharpness = None
        self._frame_issue = None
        self._observation_issue = None
        self._issue_since = None
        self._issue_key = None
        self._issue_count = 0
        self._last_bad_t = -math.inf
        self._last_clock_t = -math.inf
        self._camera_missing_at = None
        self._clear_since = None
        self._clear_count = 0
        self._last_clear_t = -math.inf

    def snapshot(self):
        return {'status': self.status, 'reason': self.reason, 'revision': self.revision}

    def _set(self, status, reason):
        if (status, reason) != (self.status, self.reason):
            self.status, self.reason = status, reason
            self.revision += 1

    def _bad(self, reason, t, key=None):
        self._clear_since = None
        self._clear_count = 0
        key = reason if key is None else key
        if self._issue_key != key or t - self._last_bad_t > 8.0:
            self._issue_since = t
            self._issue_count = 0
            self._issue_key = key
        if t > self._last_bad_t:
            self._issue_count += 1
            self._last_bad_t = t
        persistent = self._issue_count >= 2 and t - self._issue_since >= 1.0
        if persistent:
            self._set('lost', reason)
            if reason == 'apparatus_missing':
                self._missing_objects = key[1]
        elif self.status != 'lost':
            self._set('checking', reason)

    def _clear(self, t):
        if t <= self._last_clear_t:
            return
        self._last_clear_t = t
        self._issue_since = None
        self._issue_key = None
        self._issue_count = 0
        self._last_bad_t = -math.inf
        if self._clear_since is None or t - self._clear_since > 8.0:
            self._clear_since = t
            self._clear_count = 0
        self._clear_count += 1
        if self._clear_count >= 2 and t - self._clear_since >= .5:
            self._set('ok', None)
            self._missing_objects = ()

    def _uncertain(self):
        # A missing model answer provides no evidence of a physical failure.
        self._issue_since = None
        self._issue_key = None
        self._issue_count = 0
        self._last_bad_t = -math.inf
        self._clear_since = None
        self._clear_count = 0
        if self.status == 'checking' and self.reason is None:
            self._set('checking', 'judgment_unavailable')

    def feed_clock(self, t, phase):
        """A stopped camera is detected by elapsed time, never by tick count."""
        if not math.isfinite(t) or t <= self._last_clock_t or phase == 'done':
            return
        self._last_clock_t = t
        latest = max(self._last_frame_t, self._last_observation_t)
        if not math.isfinite(latest):
            return
        if t - latest > 8.0:
            self._frame_issue = 'camera_unavailable'
            if self._camera_missing_at is None:
                self._camera_missing_at = t
            self._clear_since = None
            self._clear_count = 0
            self._set('lost', self._frame_issue)

    def feed_overview(self, jpeg, t, phase):
        if not math.isfinite(t) or t <= self._last_frame_t:
            return
        if self._camera_missing_at is not None and t < self._camera_missing_at:
            return
        self._last_frame_t = t
        self._camera_missing_at = None
        try:
            image = cv2.imdecode(np.frombuffer(jpeg, dtype=np.uint8), cv2.IMREAD_GRAYSCALE)
        except cv2.error:
            image = None
        if image is None:
            self._frame_issue = 'camera_unavailable'
            self._bad(self._frame_issue, t)
            return
        frame = cv2.resize(image, (96, 72), interpolation=cv2.INTER_AREA).astype(np.float32)
        sharpness = float(cv2.Laplacian(frame, cv2.CV_32F).var())
        issue = None
        if self._frame is not None:
            delta = np.abs(frame - self._frame)
            changed = float(np.mean(delta > 35))
            shift, response = cv2.phaseCorrelate(self._frame, frame)
            translation = math.hypot(*shift)
            if self._sharpness and self._sharpness > 35 and sharpness < self._sharpness * .12:
                issue = 'view_blurred'
            elif changed > .65 or response > .4 and translation > 10 and changed > .03:
                issue = 'camera_moved'
        self._frame = frame
        # Retain a sharp reference so repeated blurred frames remain detectable.
        self._sharpness = max(sharpness, (self._sharpness or 0) * .98)
        self._frame_issue = issue
        if issue:
            self._bad(issue, t)
        # Stable frames alone cannot establish that required objects are present.

    def feed_observation(self, obs, phase, *, apparatus_overview=None):
        t = obs.t
        if not math.isfinite(t) or t <= self._last_observation_t:
            return
        self._last_observation_t = t
        if self._camera_missing_at is not None and t < self._camera_missing_at:
            return
        if self._frame_issue == 'camera_unavailable' and self._last_clock_t - t <= 8.0:
            self._frame_issue = None
            self._camera_missing_at = None
        allowed_removal = phase in ('discard_rinse', 'drawdown', 'done')
        objects = obs.objects or {}
        setup = phase in ('acquire', 'dripper') and not self._assembled
        required_present = all(objects.get(key) == 'present' for key in ('carafe', 'dripper'))
        if obs.visible == 'clear' and required_present:
            self._assembled = True
        issue = None
        missing_objects = ()
        apparatus = obs if obs.roi is None else None
        if apparatus_overview is not None:
            overview_t = apparatus_overview.t
            if (apparatus_overview.roi is None and math.isfinite(overview_t)
                    and self._last_apparatus_t < overview_t <= t
                    and t - overview_t <= 8.0):
                apparatus = apparatus_overview
                self._last_apparatus_t = overview_t
        if obs.visible == 'occluded':
            issue = 'view_occluded'
        elif apparatus is not None and not (allowed_removal or setup):
            apparatus_objects = apparatus.objects or {}
            if apparatus.visible == 'absent':
                missing_objects = ('carafe', 'dripper')
            elif apparatus.visible == 'clear':
                missing_objects = tuple(key for key in ('carafe', 'dripper')
                                        if apparatus_objects.get(key) == 'absent')
            if missing_objects:
                issue = 'apparatus_missing'
        known_setup = any(objects.get(key) in ('present', 'absent') for key in ('carafe', 'dripper'))
        any_present = any(objects.get(key) == 'present' for key in ('carafe', 'dripper'))
        reliable = allowed_removal or (known_setup or obs.visible == 'absent' if setup else any_present)
        recovery_observation = obs
        if self.reason == 'apparatus_missing':
            # Seeing the remaining vessel cannot establish recovery of the missing one.
            missing = self._missing_objects or ('carafe', 'dripper')
            reliable = allowed_removal or all(objects.get(key) == 'present' for key in missing)
            if (apparatus is not None and apparatus.visible == 'clear'
                    and all((apparatus.objects or {}).get(key) == 'present' for key in missing)):
                reliable = True
                recovery_observation = apparatus
        self._observation_issue = issue
        if self._frame_issue:
            self._bad(self._frame_issue, t)
        elif issue == 'apparatus_missing':
            self._bad(issue, apparatus.t, (issue, missing_objects))
        elif issue:
            self._bad(issue, t)
        elif reliable and (recovery_observation.visible == 'clear'
                           or (allowed_removal or setup) and recovery_observation.visible == 'absent'):
            self._clear(recovery_observation.t)
        else:
            self._uncertain()
