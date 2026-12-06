"""Test-only WMP2 relay for the isolated browser; only the fixed RTC origin is reachable."""
import asyncio
import base64
import json
import sys
from urllib.parse import quote
from websockets.asyncio.client import connect

async def relay():
    token=json.loads(sys.stdin.readline())['ticket']
    if not isinstance(token,str) or not token or len(token)>4096 or token.lower().startswith(('sk_','sk-')):
        raise ValueError('Short ticket required')
    url='wss://ai-test-rtc.ringgee.com/ws?token='+quote(token,safe='')
    async with connect(url,open_timeout=10,proxy=None,max_size=4*1024**2) as ws:
        async def upload():
            while line:=await asyncio.to_thread(sys.stdin.readline):
                p=json.loads(line)
                await ws.send(base64.b64decode(p['binary'],validate=True) if 'binary' in p else p['text'])
        async def download():
            async for data in ws:
                wire={'text':data} if isinstance(data,str) else {'binary':base64.b64encode(data).decode()}
                print(json.dumps(wire,separators=(',',':')),flush=True)
        task=asyncio.create_task(upload())
        try:await download()
        finally:task.cancel()

try:asyncio.run(relay())
except Exception as exc:print(json.dumps({'error':type(exc).__name__}),flush=True)
