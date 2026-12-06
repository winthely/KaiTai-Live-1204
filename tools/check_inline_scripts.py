#!/usr/bin/env python3
"""Syntax-check inline classic scripts that node --check on files cannot see."""
from html.parser import HTMLParser
from pathlib import Path
import subprocess
import sys


class Scripts(HTMLParser):
    def __init__(self):
        super().__init__()
        self.current = None
        self.blocks = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'script' and 'src' not in attrs and attrs.get('type', '') in ('', 'text/javascript', 'application/javascript', 'module'):
            self.current = []

    def handle_data(self, data):
        if self.current is not None:
            self.current.append(data)

    def handle_endtag(self, tag):
        if tag == 'script' and self.current is not None:
            self.blocks.append(''.join(self.current))
            self.current = None


root = Path(__file__).resolve().parent.parent
for path in (root / 'web').glob('*.html'):
    parser = Scripts()
    parser.feed(path.read_text(encoding='utf-8'))
    for index, script in enumerate(parser.blocks, 1):
        result = subprocess.run(['node', '--check'], input=script, text=True, capture_output=True)
        if result.returncode:
            print(f'{path.name} 内联脚本 {index}:\n{result.stderr}', file=sys.stderr)
            sys.exit(1)
print('网页内联脚本语法检查通过')
