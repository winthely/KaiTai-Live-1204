#!/usr/bin/env python3
"""Isolated integration stack; run only on loopback with disposable room data."""
import importlib.util
import json
import os
import secrets
import subprocess
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('watch_service', ROOT / 'deploy/watch_service.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
key, secret = os.environ['POC_LIVEKIT_KEY'], os.environ['POC_LIVEKIT_SECRET']
service = mod.WatchService(os.environ['SHARE_A1_DB'], key, secret, 'ws://127.0.0.1:17880')
api = mod.serve(service, port=17883, allowed_origins=('http://127.0.0.1:39108',))
secondary = subprocess.Popen(['python3', str(ROOT / 'tools/smoke/share_a1_secondary.py')], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


class Web(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path.split('?', 1)[0] != '/watch-config.js':
            return super().do_GET()
        data = b"window.KAITAI_WATCH_SERVICE={enabled:true,api:'http://127.0.0.1:17883',inviteBase:'http://127.0.0.1:39108/'};"
        self.send_response(200)
        self.send_header('Content-Type', 'application/javascript')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class TestHTTPServer(ThreadingHTTPServer):
    request_queue_size = 64


web = TestHTTPServer(('127.0.0.1', 39108), partial(Web, directory=str(ROOT / 'web')))
binary = os.environ.get('LIVEKIT_TEST_BIN', str(ROOT / '.runtime/livekit/1.13.11/bin/livekit-server'))
env = dict(os.environ, LIVEKIT_KEYS=key + ': ' + secret)
config = json.dumps({'port': 17880, 'rtc': {'tcp_port': 0, 'interfaces': {'includes': ['lo0']}, 'enable_loopback_candidate': True}})
logpath = Path(os.environ.get('WATCH_TEST_LOG', str(ROOT / '.runtime/diagnostics/livekit-test.log')))
logpath.parent.mkdir(parents=True, exist_ok=True)
log = logpath.open('a', encoding='utf-8')
process = subprocess.Popen([binary, '--dev', '--bind', '127.0.0.1', '--node-ip', '127.0.0.1',
                            '--udp-port', '17900', '--config-body', config], env=env, stdout=log, stderr=log)
threading.Thread(target=api.serve_forever, daemon=True).start()
print('隔离测试网页：http://127.0.0.1:39108/', flush=True)
try:
    web.timeout = 1
    while process.poll() is None:
        web.handle_request()
    raise RuntimeError('LiveKit 测试服务意外退出')
except KeyboardInterrupt:
    pass
finally:
    api.shutdown()
    api.server_close()
    service.db.close()
    if secondary.poll() is None:
        secondary.terminate()
        secondary.wait(timeout=5)
    web.server_close()
    if process.poll() is None:
        process.kill()
        process.wait(timeout=5)
    log.close()
