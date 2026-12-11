"""Tests for local CPU YOLO11n ROI detector and /api/roi/detect endpoint."""
from __future__ import annotations

import cv2
import numpy as np
from fastapi.testclient import TestClient

from coffee_helper import roi, server


def test_valid_box_and_expand_bounds():
    assert roi.valid_box([0.2, 0.3, 0.2, 0.25]) == [0.2, 0.3, 0.2, 0.25]
    assert roi.valid_box([0.0, 0.0, 0.01, 0.2]) is None
    assert roi.valid_box([0.9, 0.5, 0.2, 0.2]) is None
    box = roi.expand([0.4, 0.5, 0.15, 0.2])
    assert roi.valid_box(box) is not None
    assert box[2] > 0.15 and box[3] > 0.2


def test_detector_runs_on_local_cpu_and_api_endpoint_returns_json(tmp_path, monkeypatch):
    det = roi.Detector()
    assert det.available is True
    img = np.full((360, 640, 3), 180, dtype=np.uint8)
    ok, encoded = cv2.imencode('.jpg', img)
    assert ok
    payload = encoded.tobytes()
    result = det.detect_workspace(payload)
    assert result['available'] is True
    assert isinstance(result['candidates'], list)
    assert result['ms'] >= 0

    store = server.AuthStore(tmp_path)
    store.add_user('roi_tester', 'TestPass123!', replace=True)
    monkeypatch.setattr(server, 'auth', store)
    with TestClient(server.app, base_url='https://testserver') as client:
        login = client.post(
            '/api/auth/login',
            json={'username': 'roi_tester', 'password': 'TestPass123!'},
            headers={'Origin': 'https://testserver'},
        )
        assert login.status_code == 200
        csrf = login.json()['csrf']
        resp = client.post(
            '/api/roi/detect',
            content=payload,
            headers={'Content-Type': 'image/jpeg', 'X-CSRF-Token': csrf, 'Origin': 'https://testserver'},
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body['available'] is True
        assert 'box' in body and 'ms' in body


def test_select_workspace_target_rejects_edge_clutter_and_unions_brewing_cluster():
    candidates = [
        {'box': [0.85, 0.52, 0.145, 0.28], 'score': 0.72, 'class': 41},  # right-edge mug
        {'box': [0.33, 0.15, 0.12, 0.27], 'score': 0.26, 'class': 41},   # kettle
        {'box': [0.59, 0.22, 0.14, 0.31], 'score': 0.34, 'class': 40},   # dripper + server
    ]
    target = roi.select_workspace_target(candidates)
    assert target is not None
    x, y, w, h = target
    # Unions kettle + dripper/server while excluding far-right mug (0.85..0.995)
    assert x <= 0.34 and x + w >= 0.72
    assert x + w < 0.85
    assert y <= 0.16 and y + h >= 0.52
    expanded = roi.expand(target)
    assert expanded is not None
    assert expanded[2] >= 0.42 and expanded[3] >= 0.44


def test_select_workspace_target_returns_none_when_only_edge_clutter():
    candidates = [{'box': [0.86, 0.55, 0.135, 0.28], 'score': 0.88, 'class': 41}]
    assert roi.select_workspace_target(candidates) is None


def test_select_workspace_target_dynamically_relocks_when_vessels_move():
    stale_prev = [0.15, 0.15, 0.12, 0.18]
    candidates = [
        {'box': [0.16, 0.16, 0.11, 0.16], 'score': 0.20, 'class': 41},   # weak remnant
        {'box': [0.50, 0.30, 0.14, 0.28], 'score': 0.55, 'class': 40},   # moved centered server+dripper
    ]
    target = roi.select_workspace_target(candidates, previous_target=stale_prev)
    assert target is not None
    assert target[0] >= 0.48 and target[1] >= 0.28


def test_expand_preserves_foreground_table_below_server():
    expanded = roi.expand([0.34, 0.23, 0.35, 0.34])
    assert expanded is not None
    # Bottom edge extends well past the server base (0.57) into the foreground table (>= 0.80)
    assert expanded[1] + expanded[3] >= 0.80
    # Capped per-side padding prevents unioned clusters from blowing up to full width [0, 0, 1, 1]
    assert expanded[2] <= 0.82


def test_select_workspace_target_rejects_grinder_paper_cup_and_holds_during_occlusion():
    # Peripheral distractors from real desk layout: left grinder (bottle=39),
    # upper-right brown paper cup (cx=0.80), and bottom-right ceramic bowl (cy=0.85).
    distractors_only = [
        {'box': [0.01, 0.42, 0.20, 0.56], 'score': 0.62, 'class': 39},  # left grinder
        {'box': [0.74, 0.18, 0.12, 0.24], 'score': 0.55, 'class': 41},  # upper-right paper cup
        {'box': [0.72, 0.72, 0.15, 0.26], 'score': 0.68, 'class': 45},  # bottom-right bowl
    ]
    assert roi.select_workspace_target(distractors_only) is None

    # During momentary hand occlusion over the central server+dripper, an off-center
    # brown ceramic cup must not hijack the locked central workspace target.
    locked_central = [0.45, 0.28, 0.14, 0.36]
    occluded_frame = [
        {'box': [0.65, 0.60, 0.09, 0.18], 'score': 0.41, 'class': 41},  # off-center brown cup
        {'box': [0.02, 0.44, 0.18, 0.52], 'score': 0.50, 'class': 39},  # left grinder
    ]
    assert roi.select_workspace_target(occluded_frame, previous_target=locked_central) is None

    # When server+dripper is visible alongside distractors, it locks cleanly onto server+dripper.
    normal_frame = occluded_frame + [
        {'box': [0.45, 0.28, 0.14, 0.36], 'score': 0.46, 'class': 40},  # central server+dripper
    ]
    target = roi.select_workspace_target(normal_frame, previous_target=locked_central)
    assert target is not None
    assert 0.44 <= target[0] <= 0.46 and target[0] + target[2] <= 0.62


def test_select_workspace_target_ignores_kraft_paper_cup_placed_next_to_server():
    # Real audit_1130 layout: kettle [0.24, 0.36], server+dripper [0.43, 0.42],
    # and a kraft paper cup placed at [0.65, 0.55, 0.09, 0.17] with high YOLO cup score.
    kettle = {'box': [0.24, 0.36, 0.15, 0.31], 'score': 0.31, 'class': 41}
    server_dripper = {'box': [0.43, 0.42, 0.15, 0.36], 'score': 0.36, 'class': 40}
    paper_cup = {'box': [0.65, 0.55, 0.09, 0.17], 'score': 0.72, 'class': 41}
    target = roi.select_workspace_target([kettle, server_dripper, paper_cup])
    assert target is not None
    # Locks onto kettle + server/dripper and excludes the paper cup on the right (x=0.65).
    assert target[0] <= 0.43 and target[0] + target[2] <= 0.60
    expanded = roi.expand(target)
    assert expanded is not None
    assert expanded[0] <= 0.24 and expanded[0] + expanded[2] >= 0.58

    # If the server+dripper is momentarily occluded leaving only the side paper cup,
    # hold the previous central workspace target rather than snapping right onto the cup.
    assert roi.select_workspace_target([paper_cup], previous_target=target) is None
