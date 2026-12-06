#!/usr/bin/env bash
# 冒烟全量入口（发版前必跑，见 docs/validation-map.md §2.5）
# 用法: bash tools/smoke/run-all.sh [--with-watch]
set -uo pipefail
cd "$(dirname "$0")/../.."

BASE="${WATCH_TEST_BASE:-http://127.0.0.1:39108}"
FAIL=0

echo "== smoke/health.js"
node tools/smoke/health.js "$BASE" || FAIL=1
echo "== smoke/buttons.js"
node tools/smoke/buttons.js "$BASE" || FAIL=1
echo "== smoke/perf.js"
node tools/smoke/perf.js "$BASE" || FAIL=1

if [[ "${1:-}" == "--with-watch" ]]; then
  echo "== smoke/watch-pair.js / watch-audio.js（测试地址：$BASE）"
  node tools/smoke/watch-pair.js "$BASE" || FAIL=1
  node tools/smoke/watch-audio.js "$BASE" || FAIL=1
fi

if [[ $FAIL -ne 0 ]]; then
  echo "RUN-ALL: FAIL"; exit 1
fi
echo "RUN-ALL: OK"
