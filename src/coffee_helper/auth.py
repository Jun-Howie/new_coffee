"""Password login and revocable, opaque sessions. No credentials in source code."""
from __future__ import annotations
import hashlib,hmac,json,os,re,secrets,sqlite3,threading,time
from pathlib import Path
from urllib.parse import urlsplit

COOKIE='coffee_session'
USER_RE=re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9_-]{2,39}$')

def password_hash(password,salt):
    return hashlib.scrypt(password.encode('utf-8'),salt=bytes.fromhex(salt),n=16384,r=8,p=1,dklen=32).hex()

class LoginLimited(Exception):pass

class AuthStore:
    def __init__(self,root:Path):
        self.directory=root/'private';self.directory.mkdir(parents=True,exist_ok=True,mode=0o700)
        self.directory.chmod(0o700);self.path=self.directory/'auth.sqlite3'
        self.lock=threading.Lock();self.failures={}
        with self.db() as db:
            db.executescript('''
              CREATE TABLE IF NOT EXISTS users(username TEXT PRIMARY KEY,salt TEXT NOT NULL,password_hash TEXT NOT NULL,disabled INTEGER NOT NULL DEFAULT 0);
              CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY,username TEXT NOT NULL,csrf TEXT NOT NULL,expires REAL NOT NULL);
              CREATE INDEX IF NOT EXISTS session_user ON sessions(username);
            ''')
        self.path.chmod(0o600)
    def db(self):return sqlite3.connect(self.path,timeout=5)
    def add_user(self,username,password,*,replace=False):
        if not USER_RE.fullmatch(username):raise ValueError('用户名需为3–40位英文字母、数字、下划线或短横线')
        if not 12<=len(password)<=256:raise ValueError('密码长度需为12–256位')
        salt=secrets.token_hex(16);digest=password_hash(password,salt)
        with self.db() as db:
            if replace:
                db.execute('INSERT INTO users VALUES(?,?,?,0) ON CONFLICT(username) DO UPDATE SET salt=excluded.salt,password_hash=excluded.password_hash,disabled=0',(username,salt,digest))
                db.execute('DELETE FROM sessions WHERE username=?',(username,))
            else:db.execute('INSERT INTO users VALUES(?,?,?,0)',(username,salt,digest))
    def login(self,username,password,address):
        now=time.monotonic();keys=[('ip',address),('user',username.lower())]
        with self.lock:
            self.failures={k:[t for t in v if now-t<300] for k,v in self.failures.items() if v and now-v[-1]<300}
            if any(len(self.failures.get(k,[]))>=(20 if k[0]=='ip' else 5) for k in keys):raise LoginLimited()
            if len(self.failures)>4096 and any(k not in self.failures for k in keys):raise LoginLimited()
            for key in keys:self.failures.setdefault(key,[]).append(now)
        with self.db() as db:row=db.execute('SELECT salt,password_hash,disabled FROM users WHERE username=?',(username,)).fetchone()
        salt=row[0] if row else '00'*16
        candidate=password_hash(password,salt)
        valid=bool(row and not row[2] and hmac.compare_digest(candidate,row[1]))
        if not valid:
            return None
        token=secrets.token_urlsafe(32);csrf=secrets.token_urlsafe(24);expires=time.time()+12*3600
        with self.db() as db:
            db.execute('DELETE FROM sessions WHERE expires<?',(time.time(),))
            db.execute('INSERT INTO sessions VALUES(?,?,?,?)',(hashlib.sha256(token.encode()).hexdigest(),username,csrf,expires))
        with self.lock:self.failures.pop(('user',username.lower()),None)
        return {'token':token,'username':username,'csrf':csrf,'expires':expires}
    def identify(self,token):
        if not token or len(token)>128:return None
        digest=hashlib.sha256(token.encode()).hexdigest()
        with self.db() as db:
            row=db.execute('SELECT s.username,s.csrf,s.expires FROM sessions s JOIN users u ON s.username=u.username WHERE s.token_hash=? AND s.expires>? AND u.disabled=0',(digest,time.time())).fetchone()
        return {'username':row[0],'csrf':row[1],'expires':row[2]} if row else None
    def logout(self,token):
        if token:
            with self.db() as db:db.execute('DELETE FROM sessions WHERE token_hash=?',(hashlib.sha256(token.encode()).hexdigest(),))

def same_origin(origin,url):
    if not origin:return False
    a,b=urlsplit(origin),urlsplit(str(url))
    return a.scheme in ('http','https') and a.netloc.lower()==b.netloc.lower()

def secure_request(request):
    return request.url.scheme=='https' or request.url.hostname in ('localhost','127.0.0.1','::1')

async def bounded_json(request,limit=262144):
    from fastapi import HTTPException
    from starlette.requests import ClientDisconnect
    body=bytearray()
    try:
        async for block in request.stream():
            body.extend(block)
            if len(body)>limit:raise HTTPException(413,'请求过大')
    except ClientDisconnect:raise HTTPException(499,'请求连接已关闭')
    try:
        value=json.loads(body)
        if not isinstance(value,dict):raise ValueError()
        return value
    except (ValueError,UnicodeError):raise HTTPException(400,'JSON 格式无效')
