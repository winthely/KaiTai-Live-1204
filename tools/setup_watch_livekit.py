#!/usr/bin/env python3
"""Install the pinned Homebrew LiveKit bottle locally on macOS arm64."""
import hashlib
import io
import json
import os
import platform
import tarfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEST = ROOT / '.runtime/livekit/1.13.11/bin/livekit-server'
DIGEST = 'daf3423e06b1ce7881dd4a9d476d4bfea72855bd235e2c8f8acb3160d10a4478'
MEMBER = 'livekit/1.13.11/bin/livekit-server'


def main():
    if platform.system() != 'Darwin' or platform.machine() != 'arm64':
        raise SystemExit('此安装脚本仅支持 macOS arm64；其他平台请设置 LIVEKIT_TEST_BIN。')
    if DEST.exists():
        print('本地 LiveKit 已存在，未覆盖：' + str(DEST))
        return
    with urllib.request.urlopen('https://ghcr.io/token?scope=repository:homebrew/core/livekit:pull', timeout=30) as response:
        token = json.load(response)['token']
    request = urllib.request.Request('https://ghcr.io/v2/homebrew/core/livekit/blobs/sha256:' + DIGEST,
                                     headers={'Authorization': 'Bearer ' + token})
    with urllib.request.urlopen(request, timeout=120) as response:
        archive = response.read()
    if hashlib.sha256(archive).hexdigest() != DIGEST:
        raise SystemExit('LiveKit 下载文件校验失败，未安装。')
    with tarfile.open(fileobj=io.BytesIO(archive), mode='r:gz') as bundle:
        entry = bundle.getmember(MEMBER)
        if not entry.isfile() or entry.size > 100 * 1024 * 1024:
            raise SystemExit('LiveKit 压缩包内容异常，未安装。')
        binary = bundle.extractfile(entry).read()
    DEST.parent.mkdir(parents=True, exist_ok=True)
    descriptor = os.open(str(DEST), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o755)
    with os.fdopen(descriptor, 'wb') as output:
        output.write(binary)
    print('已安装本地 LiveKit：' + str(DEST))


if __name__ == '__main__':
    main()
