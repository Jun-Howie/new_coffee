"""Run the web service or request a restart of its managed local instance."""
import argparse
import os
import sys
import time
import uuid
from contextlib import suppress
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from coffee_helper.config import ROOT
import uvicorn

def read_generation(ready_file):
    try:
        value = ready_file.read_text(encoding='ascii').strip()
    except (FileNotFoundError, UnicodeError):
        return None
    return value if len(value) == 32 and all(c in '0123456789abcdef' for c in value) else None


def request_restart(ready_file, port):
    previous = read_generation(ready_file)
    if previous is None:
        raise SystemExit(f'{port} 没有支持重启命令的服务实例。')
    request = ready_file.with_name(f'restart-{previous}')
    with suppress(FileExistsError):
        with request.open('xb'):
            pass
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        current = read_generation(ready_file)
        if current and current != previous:
            print(f'{port} 服务已重新启动。')
            return
        time.sleep(0.25)
    raise SystemExit(f'{port} 的重启等待超时，未收到新实例的就绪确认。')


def serve(ready_file, host, port):
    generation = uuid.uuid4().hex
    request = ready_file.with_name(f'restart-{generation}')
    temporary = ready_file.with_name(f'ready-{generation}')
    published = False
    restart = False

    async def handle_restart():
        nonlocal published, restart
        if not published:
            # Uvicorn calls this from its main loop after binding and startup.
            ready_file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            temporary.write_text(generation, encoding='ascii')
            temporary.replace(ready_file)
            published = True
        if request.is_file():
            restart = True
            server.should_exit = True

    config = uvicorn.Config('coffee_helper.server:app', host=host, port=port,
                            proxy_headers=True, forwarded_allow_ips='127.0.0.1',
                            ws='websockets', ws_max_size=2101248,
                            callback_notify=handle_restart, timeout_notify=1)
    server = uvicorn.Server(config)
    try:
        server.run()
    finally:
        if read_generation(ready_file) == generation:
            ready_file.unlink(missing_ok=True)
        temporary.unlink(missing_ok=True)
        request.unlink(missing_ok=True)
    if restart:
        os.execv(sys.executable, [sys.executable, *sys.argv])
    if not server.started:
        raise SystemExit(3)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--restart', action='store_true')
    args = parser.parse_args()
    port = int(os.getenv('COFFEE_PORT', '18875'))
    ready_file = ROOT / 'var' / f'server-{port}' / 'ready'
    if args.restart:
        request_restart(ready_file, port)
        return
    if not os.getenv('COFFEE_RTC_ENDPOINT', '').strip():
        os.environ.setdefault('COFFEE_LIVE_GUIDE', '1')
    ROOT.mkdir(parents=True, exist_ok=True)
    serve(ready_file, os.getenv('COFFEE_HOST', '127.0.0.1'), port)


if __name__ == '__main__':
    main()
