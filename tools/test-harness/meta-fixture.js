'use strict';
const { Reporter, runCase, summarize, parseReport } = require('./result');
const mode = process.argv[2];
const optional = mode === 'optional-blocked' || mode === 'skip';
const plan = [{ id: 'fixture.case', required: !optional }];
(async () => {
  try {
    if (mode === 'duplicate') new Reporter([...plan, ...plan]);
    const r = new Reporter(plan);
    if (mode === 'missing') { r.report(); return; }
    if (mode === 'corrupt') { summarize(plan, { schemaVersion: 1, results: [{ id: 'fixture.case', required: true, status: 'BROKEN' }] }); return; }
    if (mode === 'broken-json') { parseReport(plan, '{'); return; }
    if (mode === 'tampered-count') { r.check('fixture.case', true); const report = r.report(); report.counts.PASS = 9; parseReport(plan, JSON.stringify(report)); return; }
    if (mode === 'duplicate-result') {
      summarize([{ id: 'a', required: true }, { id: 'b', required: true }], { schemaVersion: 1, results: [
        { id: 'a', required: true, status: 'PASS' }, { id: 'a', required: true, status: 'PASS' },
      ] }); return;
    }
    if (mode === 'priority') {
      const p = [{ id: 'a', required: true }, { id: 'b', required: true }];
      const reporter = new Reporter(p);
      reporter.record('a', 'BLOCKED', '缺少环境'); reporter.check('b', false);
      const report = reporter.report(); console.log(JSON.stringify(report)); process.exitCode = report.exitCode; return;
    }
    if (mode === 'check-null') {
      r.check('fixture.case', null);
      const report = r.report(); console.log(JSON.stringify(report)); process.exitCode = report.exitCode; return;
    }
    if (mode === 'required-skip') {
      await runCase(r, 'fixture.case', async t => t.skip('必测项无法运行'));
      const report = r.report(); console.log(JSON.stringify(report)); process.exitCode = report.exitCode; return;
    }
    if (mode === 'empty') {
      await runCase(r, 'fixture.case', async () => {});
      const report = r.report(); console.log(JSON.stringify(report)); process.exitCode = report.exitCode; return;
    }
    await runCase(r, 'fixture.case', async t => {
      if (mode === 'skip') t.skip('不适用');
      if (mode === 'blocked' || mode === 'optional-blocked') t.blocked('缺少环境');
      if (mode === 'throw') throw new Error('同步异常');
      if (mode === 'reject') await Promise.reject(new Error('异步拒绝'));
      if (mode === 'timeout') await new Promise(() => {});
      if (mode === 'false') t.expectTrue(false);
      if (mode === 'null') t.expectTrue(null);
      if (mode === 'undefined') t.expectTrue(undefined);
      if (mode === 'pass') t.expectTrue(true);
    }, 30);
    const report = r.report();
    console.log(JSON.stringify(report));
    process.exitCode = report.exitCode;
  } catch (e) { console.log(JSON.stringify({ protocolError: e.message })); process.exitCode = 3; }
})();
