'use strict';

const STATES = new Set(['PASS', 'FAIL', 'SKIP', 'BLOCKED']);
class ProtocolError extends Error {}
class AssertionFailure extends Error {}
class Outcome extends Error {
  constructor(status, reason) { super(reason); this.status = status; }
}

function expectTrue(value, message = '断言条件必须严格为 true') {
  if (value !== true) throw new AssertionFailure(`${message} (实际: ${String(value)})`);
}
function skip(reason) { if (!reason || typeof reason !== 'string') throw new ProtocolError('SKIP 需要原因'); throw new Outcome('SKIP', reason); }
function blocked(reason) { if (!reason || typeof reason !== 'string') throw new ProtocolError('BLOCKED 需要原因'); throw new Outcome('BLOCKED', reason); }

function validatePlan(plan) {
  if (!Array.isArray(plan) || !plan.length) throw new ProtocolError('测试清单不能为空');
  const ids = new Set();
  for (const item of plan) {
    if (!item || typeof item.id !== 'string' || !item.id || typeof item.required !== 'boolean' || ids.has(item.id)) throw new ProtocolError('测试清单无效或 ID 重复');
    ids.add(item.id);
  }
}
function validateReport(plan, report) {
  validatePlan(plan);
  if (!report || report.schemaVersion !== 1 || !Array.isArray(report.results) || report.results.length !== plan.length) throw new ProtocolError('结果报告损坏或记录缺失');
  const known = new Map(plan.map(x => [x.id, x]));
  const seen = new Set();
  for (const result of report.results) {
    if (!result || !known.has(result.id) || seen.has(result.id) || !STATES.has(result.status) || result.required !== known.get(result.id).required) throw new ProtocolError('结果无效、ID 重复或必测属性不匹配');
    if ((result.status === 'SKIP' || result.status === 'BLOCKED') && (typeof result.reason !== 'string' || !result.reason.trim())) throw new ProtocolError('跳过或阻断缺少原因');
    seen.add(result.id);
  }
  return report;
}
function summarize(plan, report) {
  validateReport(plan, report);
  const counts = { PASS: 0, FAIL: 0, SKIP: 0, BLOCKED: 0 };
  for (const r of report.results) counts[r.status]++;
  const exitCode = counts.FAIL ? 1 : report.results.some(r => r.required && (r.status === 'SKIP' || r.status === 'BLOCKED')) ? 2 : 0;
  return { counts, exitCode };
}
function parseReport(plan, json) {
  let report;
  try { report = JSON.parse(json); } catch (_) { throw new ProtocolError('结果报告不是有效 JSON'); }
  const expected = summarize(plan, report);
  if (!report.counts || report.exitCode !== expected.exitCode || Object.keys(expected.counts).some(k => report.counts[k] !== expected.counts[k])) throw new ProtocolError('结果报告统计或退出码不一致');
  return report;
}
class Reporter {
  constructor(plan) { validatePlan(plan); this.plan = Object.freeze(plan.map(x => Object.freeze({ id: x.id, required: x.required }))); this.results = new Map(); }
  record(id, status, reason = '', details = null) {
    const entry = this.plan.find(x => x.id === id);
    if (!entry || this.results.has(id) || !STATES.has(status)) throw new ProtocolError(`结果 ID 或状态无效: ${id}`);
    if ((status === 'SKIP' || status === 'BLOCKED') && (typeof reason !== 'string' || !reason.trim())) throw new ProtocolError('跳过或阻断缺少原因');
    this.results.set(id, { id, required: entry.required, status, reason, details });
  }
  check(id, value, details = null) {
    try { expectTrue(value); this.record(id, 'PASS', '', details); }
    catch (e) { if (!(e instanceof AssertionFailure)) throw e; this.record(id, 'FAIL', e.message, details); }
  }
  remaining(reason, except = []) {
    for (const item of this.plan) if (!this.results.has(item.id) && !except.includes(item.id)) this.record(item.id, 'BLOCKED', reason);
  }
  report() { const report = { schemaVersion: 1, results: this.plan.filter(x => this.results.has(x.id)).map(x => this.results.get(x.id)) }; return { ...report, ...summarize(this.plan, report) }; }
}
async function runCase(reporter, id, fn, timeoutMs = 1000) {
  let assertions = 0;
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(() => fn({ expectTrue: (value, msg) => { assertions++; expectTrue(value, msg); }, skip, blocked })),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new AssertionFailure('测试行为超时')), timeoutMs); }),
    ]);
    if (!assertions) throw new AssertionFailure('测试没有执行断言');
    reporter.record(id, 'PASS');
  } catch (e) {
    if (e instanceof ProtocolError) throw e;
    reporter.record(id, e instanceof Outcome ? e.status : 'FAIL', String(e && e.message || e));
  } finally { clearTimeout(timer); }
}
module.exports = { ProtocolError, AssertionFailure, expectTrue, skip, blocked, validatePlan, validateReport, summarize, parseReport, Reporter, runCase };
