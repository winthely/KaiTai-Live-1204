#!/usr/bin/env python3
"""Run an isolated, loopback-only test instance of the watch-together stack."""
import functools
import os
import secrets
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB_PORT, API_PORT, LIVEKIT_PORT = 39107, 17882, 7880
LIVEKIT = ROOT / '.runtime/livekit/1.13.11/bin/livekit-server'


class LocalPage(SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.split('?', 1)[0] == '/watch-config.js':
            data = ("localStorage.setItem('kaitai-auth-ok','ok');"
                    "window.KAITAI_WATCH_SERVICE={enabled:true,"
                    "api:'http://127.0.0.1:17882',inviteBase:'http://127.0.0.1:39107/'};").encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/javascript; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        else:
            super().do_GET()

    def log_message(self, fmt, *args):
        pass  # Invitation URLs may contain credentials.


def main():
    if not LIVEKIT.is_file():
        sys.exit('缺少本地 LiveKit 程序，请参考 deploy/README-watch-service.md。')
    handler = functools.partial(LocalPage, directory=str(ROOT / 'web'))
    server = ThreadingHTTPServer(('127.0.0.1', WEB_PORT), handler)
    key, secret = 'local-' + secrets.token_hex(8), secrets.token_urlsafe(32)
    lk_env = dict(os.environ, LIVEKIT_KEYS=key + ': ' + secret)
    svc_env = dict(os.environ, WATCH_HOST='127.0.0.1', WATCH_PORT=str(API_PORT),
                   WATCH_DB=':memory:', WATCH_ALLOWED_ORIGINS='http://127.0.0.1:' + str(WEB_PORT),
                   LIVEKIT_API_KEY=key, LIVEKIT_API_SECRET=secret,
                   LIVEKIT_URL='ws://127.0.0.1:' + str(LIVEKIT_PORT))
    children = []
    try:
        children.append(subprocess.Popen([str(LIVEKIT), '--dev', '--bind', '127.0.0.1',
                                          '--node-ip', '127.0.0.1'], env=lk_env,
                                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        children.append(subprocess.Popen([sys.executable, str(ROOT / 'deploy/watch_service.py')],
                                         env=svc_env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        deadline = time.monotonic() + 12
        while True:
            if any(p.poll() is not None for p in children):
                raise RuntimeError('本地服务启动失败，请检查 7880、17882 端口是否被占用。')
            try:
                for url in ('http://127.0.0.1:7880/', 'http://127.0.0.1:17882/healthz'):
                    with urllib.request.urlopen(url, timeout=1) as response:
                        if response.status != 200:
                            raise RuntimeError('本地服务健康检查失败。')
                break
            except (OSError, urllib.error.URLError):
                if time.monotonic() >= deadline:
                    raise RuntimeError('本地服务启动超时，请检查 7880、17882 端口。')
                time.sleep(.2)
        print('本机测试地址：http://127.0.0.1:39107/（退出：Ctrl+C）', flush=True)

        def stop_on_signal(signum, frame):
            raise KeyboardInterrupt

        signal.signal(signal.SIGTERM, stop_on_signal)
        server.timeout = 1
        while True:
            server.handle_request()
            if any(p.poll() is not None for p in children):
                raise RuntimeError('本地服务启动失败或已退出，请检查 7880、17882 端口是否被占用。')
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        for process in children:
            process.terminate()
        for process in children:
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


if __name__ == '__main__':
    main()
