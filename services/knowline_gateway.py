"""Bounded loopback KnowLine gateway using the release's native label readout."""
from __future__ import annotations
import argparse,copy,hashlib,importlib.util,json,threading,time
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer

MODEL_ID='KnowLine-35B-A3B-Gen1'

def normalize(payload):
    questions=payload.get('questions')
    if not isinstance(questions,dict) or not 0<len(questions)<=32:
        raise ValueError('Expected 1..32 typed questions')
    if any(not isinstance(q,dict) or q.get('type') not in ('choice','noul') for q in questions.values()):
        raise ValueError('Only choice/noul questions supported')
    images=payload.get('images',[])
    if not isinstance(images,list) or len(images)>4:
        raise ValueError('Expected at most four images')
    if any(not isinstance(x,str) or not x.startswith(('data:image/jpeg;base64,','data:image/png;base64,')) for x in images):
        raise ValueError('Embedded images only')
    return payload.get('state',''),copy.deepcopy(questions),images


class DecisionExpired(TimeoutError):
    pass


class PhysicalGuard:
    """Keep one physical batch owned until all native HTTP work has ended."""
    def __init__(self):
        self.slot=threading.Lock()
        self.condition=threading.Condition()
        self.active=0
        self.deadline=0.
        self.poisoned=False

    def enter(self,seconds):
        if self.poisoned or not self.slot.acquire(blocking=False):return False
        self.deadline=time.monotonic()+seconds
        return True

    def check(self):
        if time.monotonic()>=self.deadline:raise DecisionExpired('decision_deadline')

    def before_rpc(self):
        with self.condition:
            self.check();self.active+=1

    def after_rpc(self,unknown=False):
        with self.condition:
            self.active-=1;self.poisoned|=unknown;self.condition.notify_all()

    def leave(self,pool=None):
        # Fence queued executor jobs before releasing the ownership token.
        if pool is not None:
            for future in [pool.submit(lambda:None) for _ in range(16)]:future.result()
        with self.condition:
            while self.active:self.condition.wait(.1)
        if not self.poisoned:self.slot.release()


def serve(args):
    import requests
    from transformers import AutoTokenizer
    source=Path(args.model)/'knowline_server.py'
    if hashlib.sha256(source.read_bytes()).hexdigest()!='223fed0b4266255c61a5565ab409c51f94b1b1faa0f43d4f0456103aca5ae0b7':
        raise RuntimeError('Download the pinned KnowLine revision from model-sources.json first')
    spec=importlib.util.spec_from_file_location('coffee_official_knowline',source)
    native=importlib.util.module_from_spec(spec);spec.loader.exec_module(native)
    guard=PhysicalGuard()
    class Backend(native.SGLang):
        def _post(self,text,media,ids):
            guard.before_rpc();unknown=False
            try:
                result=super()._post(text,media,ids)
            except (requests.Timeout,requests.ConnectionError):
                unknown=True;raise
            finally:guard.after_rpc(unknown)
            guard.check()
            return result
    backend=Backend(args.backend_url,timeout=120)
    tokenizer=AutoTokenizer.from_pretrained(args.model,local_files_only=True)
    engine=native.KnowLine(tokenizer,backend,temperature=1.,workers=16,temperatures={})
    metadata={'model':MODEL_ID,'backend':'official-SGLang-FP8','max_questions':32,
              'queue':'single physical batch; busy requests rejected',
              'result_cache':False,'prefix_cache':'native content-keyed reuse; never flushed on live requests'}
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*args):pass
        def send(self,code,value):
            body=json.dumps(value,ensure_ascii=False).encode()
            try:
                self.send_response(code);self.send_header('Content-Type','application/json')
                self.send_header('Content-Length',str(len(body)))
                if code==429:self.send_header('Retry-After','1')
                self.end_headers();self.wfile.write(body)
            except (BrokenPipeError,ConnectionResetError):pass
        def do_GET(self):
            if self.path=='/health':return self.send(200,{'ready':not guard.poisoned,'busy':guard.slot.locked(),**metadata})
            return self.send(404,{'error':'not_found'})
        def do_POST(self):
            if self.path!='/v1/systemone':return self.send(404,{'error':'not_found'})
            began=time.monotonic()
            try:
                size=int(self.headers.get('Content-Length','0'))
                if not 0<size<=16*1024*1024:raise ValueError('request_size')
                payload=json.loads(self.rfile.read(size));state,questions,images=normalize(payload)
                budget=max(.1,min(2.,float(self.headers.get('X-Decision-Timeout-Ms','1200'))/1000))
            except (ValueError,TypeError,KeyError) as exc:
                return self.send(400,{'error':type(exc).__name__})
            if not guard.enter(budget):return self.send(429,{'error':'physical_batch_busy','model':MODEL_ID})
            try:
                content=[{'type':'text','text':native.render_value(state)}]
                for i,image in enumerate(images):
                    content.extend([{'type':'text','text':f'\n[image {i+1}]\n'},{'type':'image','image':image}])
                answers,usage=engine.run([{'role':'user','content':content}],questions)
                guard.check()
                self.send(200,{'model':MODEL_ID,'answers':answers,'usage':usage,
                    'latency_ms':round((time.monotonic()-began)*1000,2),'question_count':len(questions)})
            except DecisionExpired:
                self.send(408,{'error':'decision_expired','model':MODEL_ID})
            except Exception as exc:
                self.send(503,{'error':type(exc).__name__,'model':MODEL_ID})
            finally:
                guard.leave(engine.pool)
    print(json.dumps(metadata),flush=True)
    ThreadingHTTPServer(('127.0.0.1',args.port),Handler).serve_forever()


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--model',required=True)
    parser.add_argument('--backend-url',default='http://127.0.0.1:18128')
    parser.add_argument('--port',type=int,default=18131)
    serve(parser.parse_args())
