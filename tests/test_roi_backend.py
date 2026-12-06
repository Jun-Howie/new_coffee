"""Backend selection preserves ROI postprocessing and prevents silent CPU fallback."""
import sys
from types import SimpleNamespace
import numpy as np
import pytest
from coffee_helper.roi import Detector


def test_cuda_backend_uses_explicit_provider_and_reuses_session(tmp_path, monkeypatch):
    model = tmp_path / 'roi.onnx'
    model.touch()
    monkeypatch.setenv('COFFEE_ROI_BACKEND', 'onnxruntime-cuda')
    monkeypatch.setattr('coffee_helper.roi.cv2.imdecode', lambda *args: np.zeros((20, 20, 3), np.uint8))
    created = []
    class Session:
        def __init__(self, path, providers, sess_options):
            created.append((path, providers))
        def get_providers(self): return ['CUDAExecutionProvider', 'CPUExecutionProvider']
        def disable_fallback(self): self.disabled = True
        def get_inputs(self): return [SimpleNamespace(name='images')]
        def run(self, outputs, feeds):
            assert self.disabled and feeds['images'].shape == (1, 3, 640, 640)
            return [np.zeros((1, 84, 1), np.float32)]
    monkeypatch.setitem(sys.modules, 'onnxruntime', SimpleNamespace(
        get_available_providers=lambda: ['CUDAExecutionProvider'], InferenceSession=Session, SessionOptions=SimpleNamespace))
    detector = Detector(model)
    assert detector.detect(b'image') == []
    assert detector.detect(b'image') == []
    assert created == [(str(model), [('CUDAExecutionProvider', {'device_id': 0, 'cudnn_conv_algo_search': 'HEURISTIC'})])]
    Detector._nets.pop(('onnxruntime-cuda', str(model)), None)


def test_cuda_backend_rejects_cpu_only_environment(tmp_path, monkeypatch):
    model = tmp_path / 'roi.onnx'
    model.touch()
    monkeypatch.setenv('COFFEE_ROI_BACKEND', 'onnxruntime-cuda')
    monkeypatch.setattr('coffee_helper.roi.cv2.imdecode', lambda *args: np.zeros((20, 20, 3), np.uint8))
    monkeypatch.setitem(sys.modules, 'onnxruntime', SimpleNamespace(get_available_providers=lambda: ['CPUExecutionProvider']))
    with pytest.raises(RuntimeError, match='CUDA execution provider'):
        Detector(model).detect(b'image')
