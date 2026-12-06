"""Download the pinned ModelScope YOLO11n and export a CPU ONNX runtime.

Run in a separate build venv with ultralytics==8.3.230 and onnx==1.19.1.
Production inference uses OpenCV, not PyTorch or a CUDA GPU.
"""
from pathlib import Path
import hashlib,json,os,urllib.request
os.environ['CUDA_VISIBLE_DEVICES']=''
ROOT=Path(__file__).resolve().parents[1]
DEST=ROOT/'models/roi'
REPO='Ultralytics/YOLO11'
REVISION='bf49c0066dbcbb8aa233d993aa8c44b5862f635c'
SHA256='0ebbc80d4a7680d14987a577cd21342b65ecfd94632bd9a8da63ae6417644ee1'

def main():
    DEST.mkdir(parents=True,exist_ok=True);path=DEST/'yolo11n.pt'
    url=f'https://modelscope.cn/api/v1/models/{REPO}/repo?Revision={REVISION}&FilePath=yolo11n.pt'
    if not path.exists():
        temporary=path.with_suffix('.part')
        with urllib.request.urlopen(url,timeout=120) as source,temporary.open('wb') as target:
            while data:=source.read(1024*1024):target.write(data)
        if hashlib.sha256(temporary.read_bytes()).hexdigest()!=SHA256:raise RuntimeError('ModelScope checksum mismatch')
        temporary.replace(path)
    if hashlib.sha256(path.read_bytes()).hexdigest()!=SHA256:raise RuntimeError('Existing weight checksum mismatch')
    config=ROOT/'var/yolo-export-settings';config.mkdir(parents=True,exist_ok=True)
    os.environ['YOLO_CONFIG_DIR']=str(config)
    from ultralytics import YOLO
    YOLO(str(path)).export(format='onnx',imgsz=640,opset=17,simplify=False,device='cpu')
    onnx=path.with_suffix('.onnx')
    (DEST/'source.json').write_text(json.dumps({'source':'ModelScope','repository':REPO,'revision':REVISION,
        'url':'https://modelscope.cn/models/'+REPO,'file':path.name,'sha256':SHA256,
        'onnx_sha256':hashlib.sha256(onnx.read_bytes()).hexdigest(),'export':{'ultralytics':'8.3.230','opset':17,'imgsz':640},
        'runtime':'OpenCV DNN CPU'},indent=2))
    print(str(onnx))

if __name__=='__main__':main()
