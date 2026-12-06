"""YOLO proposes vessels; a temporal region carries the whole brewing workspace.

All boxes are normalized [left, top, width, height] in the ORIGINAL frame.
The COCO detector never decides whether paper/coffee or a completed step exists.
Inference defaults to OpenCV ONNX on CPU; CUDA requires an explicit backend.
"""
from __future__ import annotations
import math, os, threading, time
from pathlib import Path
import cv2
import numpy as np
from .config import ROOT, model_path

def valid_box(box):
    if not isinstance(box,(list,tuple)) or len(box)!=4:return None
    try:x,y,w,h=map(float,box)
    except (TypeError,ValueError):return None
    if not all(map(math.isfinite,(x,y,w,h))):return None
    if not (0<=x<1 and 0<=y<1 and .02<=w<=1 and .02<=h<=1 and x+w<=1.001 and y+h<=1.001):return None
    return [x,y,min(w,1-x),min(h,1-y)]

def overlap(a,b):
    x,y,w,h=a;u,v,s,t=b
    intersection=max(0,min(x+w,u+s)-max(x,u))*max(0,min(y+h,v+t)-max(y,v))
    return intersection/max(1e-8,w*h+s*t-intersection)

def expand(box):
    x,y,w,h=box
    # Space above the dripper and on BOTH sides for hands, spout and water stream.
    left=max(0,x-1.5*w);right=min(1,x+2.0*w)
    top=max(0,y-.95*h);bottom=min(1,y+1.15*h)
    return [left,top,right-left,bottom-top]

def object_region(box):
    if not box:return None
    x,y,w,h=box
    left=max(0,x-.2*w);right=min(1,x+1.2*w)
    top=max(0,y-.35*h);bottom=min(1,y+1.1*h)
    return [left,top,right-left,bottom-top]

class Detector:
    _nets={};_lock=threading.Lock()
    def __init__(self,path=None):
        self.path=Path(path) if path else model_path('COFFEE_ROI_MODEL',ROOT/'models/roi/yolo11n.onnx')
        self.available=self.path.is_file()
        self.backend=os.getenv('COFFEE_ROI_BACKEND','opencv-cpu')
        if self.backend not in ('opencv-cpu','onnxruntime-cuda'):
            raise ValueError('Unsupported COFFEE_ROI_BACKEND')
    def detect(self,jpeg):
        if not self.available:return []
        image=cv2.imdecode(np.frombuffer(jpeg,np.uint8),cv2.IMREAD_COLOR)
        if image is None:return []
        height,width=image.shape[:2];scale=640/max(width,height)
        w,h=round(width*scale),round(height*scale);dx,dy=(640-w)//2,(640-h)//2
        canvas=np.full((640,640,3),114,np.uint8)
        canvas[dy:dy+h,dx:dx+w]=cv2.resize(image,(w,h))
        with self._lock:
            key=(self.backend,str(self.path.resolve()))
            if key not in self._nets:
                if self.backend=='onnxruntime-cuda':
                    import onnxruntime as ort
                    if 'CUDAExecutionProvider' not in ort.get_available_providers():
                        raise RuntimeError('ROI CUDA execution provider is unavailable')
                    options=ort.SessionOptions()
                    options.intra_op_num_threads=2
                    options.inter_op_num_threads=1
                    net=ort.InferenceSession(key[1],sess_options=options,providers=[
                        ('CUDAExecutionProvider',{'device_id':0,'cudnn_conv_algo_search':'HEURISTIC'}),
                    ])
                    if net.get_providers()[0]!='CUDAExecutionProvider':
                        raise RuntimeError('ROI CUDA session initialization failed')
                    net.disable_fallback()
                else:
                    net=cv2.dnn.readNetFromONNX(key[1])
                    net.setPreferableBackend(cv2.dnn.DNN_BACKEND_OPENCV)
                    net.setPreferableTarget(cv2.dnn.DNN_TARGET_CPU)
                self._nets[key]=net
            net=self._nets[key]
            blob=cv2.dnn.blobFromImage(canvas,1/255.,(640,640),swapRB=True)
            if self.backend=='onnxruntime-cuda':
                output=net.run(None,{net.get_inputs()[0].name:blob})[0][0].T
            else:
                net.setInput(blob)
                output=net.forward()[0].T
        boxes=[];scores=[];classes=[]
        # COCO bottle, wine glass, cup, bowl, vase: proposals, not coffee labels.
        allowed={39,40,41,45,75}
        for row in output:
            cls=int(np.argmax(row[4:]));score=float(row[cls+4])
            if cls not in allowed or score<.18:continue
            cx,cy,bw,bh=map(float,row[:4])
            x=max(0,(cx-bw/2-dx)/scale/width);y=max(0,(cy-bh/2-dy)/scale/height)
            right=min(1,(cx+bw/2-dx)/scale/width);bottom=min(1,(cy+bh/2-dy)/scale/height)
            box=valid_box([x,y,right-x,bottom-y])
            if box:boxes.append(box);scores.append(score);classes.append(cls)
        kept=cv2.dnn.NMSBoxes(boxes,scores,.18,.45)
        return [{'box':boxes[int(i)],'score':scores[int(i)],'class':classes[int(i)]} for i in np.asarray(kept).reshape(-1)]

class Region:
    def __init__(self,detector=None):
        self.detector=detector or Detector();self.target=None;self.box=None
        self.updated=-1.;self.last_attempt=-100.;self.frame_id='';self.audit={}
        self.grounded=False;self.last_ground=-100.
    def ground(self,box,t,frame_id=''):
        self.last_ground=t
        box=valid_box(box)
        if box:
            if self.target is not None and overlap(self.target,box)>.7:box=self.target
            self.target=box;self.box=expand(box);self.updated=t;self.frame_id=frame_id;self.grounded=True
        return self.message(t)
    def update(self,jpeg,t,frame_id=''):
        began=time.monotonic();candidates=self.detector.detect(jpeg)
        self.last_attempt=t
        if candidates and self.grounded:
            def rank(item):
                b=item['box'];score=item['score']
                if self.target is not None:return overlap(self.target,b)*3+score*.15
                # Prefer a vertical vessel with overlapping cup/bowl proposals.
                stack=sum(overlap(b,c['box'])>.12 for c in candidates if c is not item)
                return score+stack*.35+(.12 if item['class'] in (40,45,75) else 0)
            selected=max(candidates,key=rank);target=selected['box']
            if self.target is None or overlap(self.target,target)>.08:
                if self.target is not None and overlap(self.target,target)>.5:
                    # Keep a fixed view for temporal action comparison. Tiny
                    # detector jitter must not turn every pair into one frame.
                    if overlap(self.target,target)>.7:target=self.target
                    else:target=[.65*a+.35*b for a,b in zip(self.target,target)]
                self.target=target;self.box=expand(target);self.updated=t;self.frame_id=frame_id
        if t-self.updated>8:self.box=None;self.target=None;self.grounded=False
        self.audit={'t':t,'frame_id':frame_id,'box':self.box,'target':self.target,
                    'candidates':candidates,'seconds':time.monotonic()-began,'detector_available':self.detector.available}
        return self.message(t)
    def message(self,t):
        return {'type':'roi','box':self.box if t-self.updated<=8 else None,'format':'xywh_normalized',
                'object_box':object_region(self.target) if t-self.updated<=8 else None,
                'frame_id':self.frame_id,'t':self.updated,'valid_until':self.updated+8}

def crop(image,box):
    box=valid_box(box)
    if box is None:return image
    x,y,w,h=box
    return image.crop((round(x*image.width),round(y*image.height),round((x+w)*image.width),round((y+h)*image.height)))
