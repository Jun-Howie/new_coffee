"""Run the web service in the foreground; Ctrl+C shuts it down."""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from coffee_helper.config import ROOT
import uvicorn

if __name__ == '__main__':
    if not os.getenv('COFFEE_RTC_ENDPOINT', '').strip():
        os.environ.setdefault('COFFEE_LIVE_GUIDE', '1')
    ROOT.mkdir(parents=True, exist_ok=True)
    uvicorn.run('coffee_helper.server:app', host=os.getenv('COFFEE_HOST', '127.0.0.1'),
                port=int(os.getenv('COFFEE_PORT', '8766')), proxy_headers=True,
                forwarded_allow_ips='127.0.0.1', ws='websockets', ws_max_size=2101248)
