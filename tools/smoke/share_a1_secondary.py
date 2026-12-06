#!/usr/bin/env python3
"""Second independent local service process for SQLite arbitration tests."""
import importlib.util
import os
from pathlib import Path

root = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('watch_service', root / 'deploy/watch_service.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
service = module.WatchService(os.environ['SHARE_A1_DB'], os.environ['POC_LIVEKIT_KEY'],
                              os.environ['POC_LIVEKIT_SECRET'], 'ws://127.0.0.1:17880')
server = module.serve(service, port=17884, allowed_origins=('http://127.0.0.1:39108',))
try:
    server.serve_forever()
finally:
    server.server_close()
    service.db.close()
