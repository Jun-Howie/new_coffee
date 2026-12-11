"""Local CPU YOLO11n vessel ROI detector for focusing the brewing workspace.

All boxes are normalized [left, top, width, height] in the ORIGINAL frame.
Runs on OpenCV DNN CPU (no PyTorch or GPU required).
"""
from __future__ import annotations

import math
import os
import threading
import time
from pathlib import Path

import cv2
import numpy as np

from .config import ROOT, model_path

# COCO vessel classes: bottle(39), wine glass(40), cup(41), bowl(45), vase(75).
VESSEL_CLASSES = frozenset({39, 40, 41, 45, 75})


def valid_box(box):
    if not isinstance(box, (list, tuple)) or len(box) != 4:
        return None
    try:
        x, y, w, h = map(float, box)
    except (TypeError, ValueError):
        return None
    if not all(map(math.isfinite, (x, y, w, h))):
        return None
    if not (0 <= x < 1 and 0 <= y < 1 and 0.02 <= w <= 1 and 0.02 <= h <= 1
            and x + w <= 1.001 and y + h <= 1.001):
        return None
    return [x, y, min(w, 1 - x), min(h, 1 - y)]


def overlap(a, b):
    x, y, w, h = a
    u, v, s, t = b
    intersection = max(0.0, min(x + w, u + s) - max(x, u)) * max(0.0, min(y + h, v + t) - max(y, v))
    return intersection / max(1e-8, w * h + s * t - intersection)


def _box_gap(a, b):
    dx = max(0.0, max(a[0], b[0]) - min(a[0] + a[2], b[0] + b[2]))
    dy = max(0.0, max(a[1], b[1]) - min(a[1] + a[3], b[1] + b[3]))
    return math.hypot(dx, dy)


def _is_edge_clutter(box, cls=None):
    x, y, w, h = box
    cx, cy = x + w / 2, y + h / 2
    if x <= 0.025 or x + w >= 0.975 or y <= 0.02 or y + h >= 0.975:
        return True
    if cx < 0.20 or cx > 0.78 or cy < 0.12 or cy > 0.82:
        return True
    if cls == 39 and (cx < 0.30 or cx > 0.70 or (w > 0 and h / w > 2.4)):
        return True
    return False


def expand(box):
    x, y, w, h = box
    # Preserve room above the dripper for the kettle spout and below the server
    # base for setting the removed dripper on the table or tilting vessels,
    # while capping per-side padding so unioned clusters never blow up to full frame.
    pad_x = min(0.18, 0.95 * w)
    pad_top = min(0.18, 0.65 * h)
    pad_bottom = min(0.26, 0.75 * h)
    left = max(0.0, x - pad_x)
    right = min(1.0, (x + w) + pad_x)
    top = max(0.0, y - pad_top)
    bottom = min(1.0, (y + h) + pad_bottom)
    min_w, min_h = 0.44, 0.52
    if right - left < min_w:
        mid_x = (left + right) / 2
        left = max(0.0, min(1.0 - min_w, mid_x - min_w / 2))
        right = min(1.0, left + min_w)
    if bottom - top < min_h:
        mid_y = (top + bottom) / 2
        top = max(0.0, min(1.0 - min_h, mid_y - min_h / 2))
        bottom = min(1.0, top + min_h)
    return [round(left, 4), round(top, 4), round(right - left, 4), round(bottom - top, 4)]


def select_workspace_target(candidates, previous_target=None):
    if not candidates:
        return None
    workspace_candidates = [
        item for item in candidates if not _is_edge_clutter(item['box'], item.get('class'))
    ]
    if not workspace_candidates:
        return None
    prev = valid_box(previous_target)

    def _is_small_side_cup(item):
        b = item['box']
        cx, cy = b[0] + b[2] / 2, b[1] + b[3] / 2
        area = b[2] * b[3]
        stacked = any(overlap(b, o['box']) > 0.12 for o in workspace_candidates if o is not item)
        return item.get('class') == 41 and not stacked and area < 0.028 and (cx > 0.60 or cy > 0.56)

    def rank(item):
        b, score = item['box'], item['score']
        cx, cy = b[0] + b[2] / 2, b[1] + b[3] / 2
        center_bias = max(0.0, 1.0 - math.hypot((cx - 0.50) / 0.38, (cy - 0.45) / 0.40))
        stack = sum(overlap(b, other['box']) > 0.12 for other in workspace_candidates if other is not item)
        nearby = sum(
            _box_gap(b, other['box']) <= 0.18
            for other in workspace_candidates if other is not item
        )
        class_bonus = 0.14 if item['class'] in (40, 75) else (0.05 if item['class'] == 45 else 0.0)
        area_bonus = min(0.22, (b[2] * b[3]) * 3.2)
        side_cup_penalty = -0.28 if _is_small_side_cup(item) else 0.0
        base_rank = score + class_bonus + area_bonus + side_cup_penalty + stack * 0.35 + nearby * 0.18 + center_bias * 0.55
        if prev is not None:
            base_rank += overlap(prev, b) * 0.75
        return base_rank

    selected = max(workspace_candidates, key=rank)
    if prev is not None:
        prev_cx, prev_cy = prev[0] + prev[2] / 2, prev[1] + prev[3] / 2
        if prev_cx <= 0.62 and (prev[2] * prev[3]) >= 0.035 and _is_small_side_cup(selected):
            return None
        sel_b = selected['box']
        sel_cx, sel_cy = sel_b[0] + sel_b[2] / 2, sel_b[1] + sel_b[3] / 2
        sel_stack = sum(
            overlap(sel_b, other['box']) > 0.12 for other in workspace_candidates if other is not selected
        )
        if 0.26 <= prev_cx <= 0.72 and 0.18 <= prev_cy <= 0.72 and overlap(prev, sel_b) < 0.08:
            if not ((selected['score'] >= 0.48 or sel_stack >= 1)
                    and 0.28 <= sel_cx <= 0.68 and 0.18 <= sel_cy <= 0.66):
                return None

    anchor = list(selected['box'])
    target = list(anchor)
    for item in sorted(workspace_candidates, key=lambda c: c['score'], reverse=True):
        cand = item['box']
        ccx, ccy = cand[0] + cand[2] / 2, cand[1] + cand[3] / 2
        if (item is selected or item.get('class') == 39 or item['score'] < 0.22
                or _is_small_side_cup(item)
                or _box_gap(anchor, cand) > 0.16
                or not (0.22 <= ccx <= 0.72 and 0.14 <= ccy <= 0.68)):
            continue
        ux1 = min(target[0], cand[0])
        uy1 = min(target[1], cand[1])
        ux2 = max(target[0] + target[2], cand[0] + cand[2])
        uy2 = max(target[1] + target[3], cand[1] + cand[3])
        if (ux2 - ux1) <= 0.48 and (uy2 - uy1) <= 0.48:
            target = [ux1, uy1, ux2 - ux1, uy2 - uy1]

    if prev is not None and overlap(prev, target) > 0.72:
        target = list(prev)
    elif prev is not None and overlap(prev, target) > 0.48:
        target = [0.65 * a + 0.35 * b for a, b in zip(prev, target)]
    return target


class Detector:
    _nets: dict[tuple[str, str], object] = {}
    _lock = threading.Lock()

    def __init__(self, path=None):
        if path:
            self.path = Path(path)
        else:
            configured = model_path('COFFEE_ROI_MODEL', ROOT / 'models/roi/yolo11n.onnx')
            project_default = Path(__file__).resolve().parents[2] / 'models/roi/yolo11n.onnx'
            self.path = configured if configured.is_file() else project_default
        self.available = self.path.is_file()
        self.backend = os.getenv('COFFEE_ROI_BACKEND', 'opencv-cpu')
        if self.backend not in ('opencv-cpu', 'onnxruntime-cuda'):
            raise ValueError('Unsupported COFFEE_ROI_BACKEND')

    def detect(self, jpeg: bytes) -> list[dict]:
        if not self.available or not jpeg:
            return []
        image = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            return []
        height, width = image.shape[:2]
        scale = 640 / max(width, height)
        w, h = round(width * scale), round(height * scale)
        dx, dy = (640 - w) // 2, (640 - h) // 2
        canvas = np.full((640, 640, 3), 114, np.uint8)
        canvas[dy:dy + h, dx:dx + w] = cv2.resize(image, (w, h))
        with self._lock:
            key = (self.backend, str(self.path.resolve()))
            if key not in self._nets:
                if self.backend == 'onnxruntime-cuda':
                    import onnxruntime as ort
                    options = ort.SessionOptions()
                    options.intra_op_num_threads = 2
                    options.inter_op_num_threads = 1
                    net = ort.InferenceSession(key[1], sess_options=options, providers=['CUDAExecutionProvider'])
                else:
                    net = cv2.dnn.readNetFromONNX(key[1])
                    net.setPreferableBackend(cv2.dnn.DNN_BACKEND_OPENCV)
                    net.setPreferableTarget(cv2.dnn.DNN_TARGET_CPU)
                self._nets[key] = net
            net = self._nets[key]
            blob = cv2.dnn.blobFromImage(canvas, 1 / 255.0, (640, 640), swapRB=True)
            if self.backend == 'onnxruntime-cuda':
                output = net.run(None, {net.get_inputs()[0].name: blob})[0][0].T
            else:
                net.setInput(blob)
                output = net.forward()[0].T
        boxes, scores, classes = [], [], []
        for row in output:
            cls = int(np.argmax(row[4:]))
            score = float(row[cls + 4])
            if cls not in VESSEL_CLASSES or score < 0.15:
                continue
            cx, cy, bw, bh = map(float, row[:4])
            x = max(0.0, (cx - bw / 2 - dx) / scale / width)
            y = max(0.0, (cy - bh / 2 - dy) / scale / height)
            right = min(1.0, (cx + bw / 2 - dx) / scale / width)
            bottom = min(1.0, (cy + bh / 2 - dy) / scale / height)
            box = valid_box([x, y, right - x, bottom - y])
            if box and box[2] * box[3] >= 0.004 and box[2] <= 0.70 and box[3] <= 0.70:
                boxes.append(box)
                scores.append(score)
                classes.append(cls)
        if not boxes:
            return []
        kept = cv2.dnn.NMSBoxes(boxes, scores, 0.15, 0.45)
        return [
            {'box': boxes[int(i)], 'score': round(scores[int(i)], 4), 'class': classes[int(i)]}
            for i in np.asarray(kept).reshape(-1)
        ]

    def detect_workspace(self, jpeg: bytes, previous_target=None) -> dict:
        started = time.monotonic()
        candidates = self.detect(jpeg)
        target = select_workspace_target(candidates, previous_target=previous_target)
        box = expand(target) if target else None
        return {
            'available': self.available,
            'box': box,
            'target': [round(v, 4) for v in target] if target else None,
            'candidates': candidates,
            'ms': round((time.monotonic() - started) * 1000, 1),
        }
