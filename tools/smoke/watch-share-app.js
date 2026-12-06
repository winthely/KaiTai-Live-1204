// 冒烟：「共享开台节目画面」免系统选择器路径（captureStream 隐藏 video）
// 前置：web/__test-pattern.mp4（ffmpeg 生成的测试片）
// 断言：点 app 选项 → 走 captureStream（appCapture=true）→ 共享发布成功 → 停止后清理
const { chromium } = require('./pw-launch');
const BASE = process.argv[2] || 'http://127.0.0.1:39108';
const SVC = process.env.WATCH_TEST_API || 'http://101.132.78.110:7882';

(async () => {
  const out = {};
  const browser = await chromium.launch({
    channel: 'chrome', headless: true,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
           '--autoplay-policy=no-user-gesture-required'],
  });
  try {
    const created = await (await fetch(SVC + '/api/create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '房', mode: 'share' }),
    })).json();
    const { code, key, token, wsUrl, hostKey, hostIdentity } = created;
    const ctx = await browser.newContext();
    await ctx.addInitScript(() => {
      localStorage.setItem('__kaitai_current', JSON.stringify({ name: '测试台', url: '/__test-pattern.mp4' }));
    });
    const host = await ctx.newPage();
    const errs = [];
    host.on('pageerror', e => errs.push(String(e)));
    await host.goto(`${BASE}/meeting.html?code=${code}&token=${encodeURIComponent(token)}`
      + `&ws=${encodeURIComponent(wsUrl)}&nick=房&host=1&key=${key}`
      + `&hostKey=${encodeURIComponent(hostKey || '')}&hostIdentity=${encodeURIComponent(hostIdentity || '')}`, { waitUntil: 'domcontentloaded' });
    await host.waitForTimeout(3500);

    await host.click('#bShare');
    await host.waitForTimeout(300);
    await host.click('#sharePop [data-k="app"]');
    await host.waitForTimeout(2500);
    const s1 = await host.evaluate(() => ({ st: window.__meet.state(), btn: document.getElementById('bShareT').textContent }));
    out['1_app选项走captureStream'] = {
      详情: s1,
      成功: s1.st.appCapture === true && s1.st.screenOn === true && s1.btn === '停止共享',
    };
    const pub = await host.evaluate(async () => {
      // 从房间对象确认发布源（通过 __meet 拿不到 room，看 tile 数与 badge）
      return {
        main: !!document.querySelector('#cells .cell.is-main video'),
        badge: document.getElementById('mShareBar').classList.contains('on'),
      };
    });
    out['2_共享画面进主槽'] = { 详情: pub, 成功: pub.main && pub.badge };

    await host.click('#bShare');   // 停止共享
    await host.waitForTimeout(1200);
    const s2 = await host.evaluate(() => ({ st: window.__meet.state(), btn: document.getElementById('bShareT').textContent }));
    out['3_停止后清理'] = { 详情: s2, 成功: s2.st.screenOn === false && s2.st.appCapture === false && s2.btn === '共享' };

    out['附_pageerror'] = errs.slice(0, 5);
  } catch (e) {
    out['异常'] = String(e && e.stack || e);
  } finally {
    await browser.close().catch(() => {});
  }
  console.log(JSON.stringify(out, null, 2));
  const pageErrors = out['附_pageerror'];
  const hasPageErrors = Array.isArray(pageErrors) ? pageErrors.length > 0
    : !!pageErrors && Object.values(pageErrors).some(v => Array.isArray(v) && v.length > 0);
  if (out['异常'] || hasPageErrors || Object.values(out).some(v => v && v['成功'] === false)) {
    process.exitCode = 1;
  }
})();
