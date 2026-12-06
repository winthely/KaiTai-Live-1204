'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const cases = [
  ['pass', 'PASS', 0], ['false', 'FAIL', 1], ['null', 'FAIL', 1], ['undefined', 'FAIL', 1],
  ['throw', 'FAIL', 1], ['reject', 'FAIL', 1], ['timeout', 'FAIL', 1],
  ['skip', 'SKIP', 0], ['required-skip', 'SKIP', 2], ['blocked', 'BLOCKED', 2], ['optional-blocked', 'BLOCKED', 0],
  ['check-null', 'FAIL', 1], ['empty', 'FAIL', 1],
  ['missing', null, 3], ['duplicate', null, 3], ['duplicate-result', null, 3], ['corrupt', null, 3], ['broken-json', null, 3], ['tampered-count', null, 3],
];
for (const [mode, status, code] of cases) {
  const child = spawnSync(process.execPath, [path.join(__dirname, 'meta-fixture.js'), mode], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, code, `${mode}: ${child.stderr || child.stdout}`);
  const report = JSON.parse(child.stdout);
  if (status) {
    assert.equal(report.results[0].status, status, mode);
    assert.equal(report.counts[status], 1, mode);
    assert.equal(report.exitCode, code, mode);
  } else assert.ok(report.protocolError, mode);
  console.log(`${mode}: ${status || 'PROTOCOL_ERROR'} exit=${code}`);
}
const priority = spawnSync(process.execPath, [path.join(__dirname, 'meta-fixture.js'), 'priority'], { encoding: 'utf8', timeout: 5000 });
assert.equal(priority.status, 1);
const summary = JSON.parse(priority.stdout);
assert.equal(summary.counts.FAIL, 1); assert.equal(summary.counts.BLOCKED, 1);
console.log('priority: FAIL + BLOCKED exit=1');
console.log(`元测试通过: ${cases.length + 1} 个独立子进程`);
