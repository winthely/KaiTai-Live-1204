// 可视化 E2E：独立会议窗口 meeting.html 的视频渲染路径
// 假摄像头（--use-fake-device-for-media-stream）+ 假 getDisplayMedia（canvas 流，彩色变化帧）
// 逐步断言并截图到 shots/meet/：
//   A 只开摄像头 → 主槽播放摄像头
//   B 开共享 → 共享信息条出现，主槽=共享，本地摄像头=右上角预览小窗（屏幕10）
//   C 布局菜单切全宫格 → 摄像头+共享两格都在播放（防黑屏回归）
//   D 退宫格 + 停共享 → 主槽回到摄像头
//   E 访客（假摄像头）进房 → 房主主槽=远端摄像头，本地=预览小窗
//   F 访客（会议窗）发起共享 → 房主主槽=远端共享，停止后恢复
//   G 胶片条布局：共享主区 + 底部胶片条几何正确
// 用法: node tools/smoke/watch-meeting-visual.js http://127.0.0.1:39108
const { Reporter, ProtocolError } = require('../test-harness/result');
const manifest = require('../test-harness/manifest.json');
const USE_WEBKIT = process.env.BROWSER === 'webkit';
// WebKit 不支持 fake-device 参数：摄像头用 canvas 假流注入
const FAKE_CAM = () => {
  const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (c) => {
    if (c && c.video) {
      const cv = document.createElement('canvas'); cv.width = 640; cv.height = 360;
      const x = cv.getContext('2d'); let h = 30;
      const dr = () => { h = (h + 11) % 360; x.fillStyle = 'hsl(' + h + ',75%,50%)'; x.fillRect(0, 0, 640, 360);
        x.fillStyle = '#fff'; x.font = 'bold 32px sans-serif'; x.fillText('FAKE CAM', 220, 190); };
      dr(); setInterval(dr, 140);
      const tracks = [cv.captureStream(8).getVideoTracks()[0]];
      if (c.audio) { const s = await orig(c); tracks.push(...s.getAudioTracks()); }
      return new MediaStream(tracks);
    }
    return orig(c);
  };
};
const BASE = process.argv[2] || 'http://127.0.0.1:39108';
const SVC = process.env.WATCH_TEST_API || 'http://127.0.0.1:17883';
const fs = require('fs');
const path = require('path');
const SHOTS_ROOT = process.env.WATCH_SHOTS_DIR || require('os').tmpdir();
let SHOTS;

// 页面内假 getDisplayMedia：彩色变化 canvas，断言依据 videoWidth + 帧非黑
const FAKE_DISPLAY = () => {
  navigator.mediaDevices.getDisplayMedia = async () => {
    const c = document.createElement('canvas'); c.width = 640; c.height = 360;
    const x = c.getContext('2d');
    let hue = 0;
    const draw = () => {
      hue = (hue + 17) % 360;
      x.fillStyle = 'hsl(' + hue + ',80%,55%)'; x.fillRect(0, 0, 640, 360);
      x.fillStyle = '#fff'; x.font = 'bold 40px sans-serif'; x.fillText('FAKE SHARE', 180, 190);
    };
    draw();
    const timer = setInterval(draw, 120);
    const stream = c.captureStream(8);
    stream.getVideoTracks()[0].addEventListener('ended', () => clearInterval(timer));
    return stream;
  };
};

function snapInfo() {
  const probe = sel => {
    const box = document.querySelector(sel);
    if (!box) return null;
    const v = box.querySelector('video');
    return v ? { hasVideo: true, w: v.videoWidth, h: v.videoHeight, paused: v.paused } : { hasVideo: false };
  };
  const cells = sel => Array.from(document.querySelectorAll(sel)).map(c => {
    const v = c.querySelector('video');
    return v ? v.videoWidth : -1;
  });
  const rects = sel => Array.from(document.querySelectorAll(sel)).map(c => {
    const r = c.getBoundingClientRect(); return [r.x | 0, r.y | 0, r.width | 0, r.height | 0];
  });
  const mainCell = document.querySelector('#cells .cell.is-main');
  const st = window.__meet ? window.__meet.state() : {};
  return {
    main: probe('#cells .cell.is-main'),
    mainWho: mainCell ? ((mainCell.querySelector('.who') || {}).textContent || '') : '',
    thumbs: cells('#cells .cell:not(.is-main):not(.is-self)'),
    thumbRects: rects('#cells .cell:not(.is-main):not(.is-self)'),
    selfPinned: !!document.querySelector('#cells .cell.is-self:not(.is-main)'),
    grid: cells('.stage.grid #cells .cell'),
    gridOn: document.getElementById('mStage').classList.contains('grid'),
    sharebar: document.getElementById('mShareBar').classList.contains('on'),
    shareTxt: document.getElementById('mShareTxt').textContent,
    layout: st.layout,
    empty: document.getElementById('mEmpty').style.display !== 'none',
    emptyText: document.getElementById('mEmptyText').textContent,
    shareBtn: document.getElementById('bShareT').textContent,
  };
}

(async () => {
  const reporter = new Reporter(manifest.plans['watch-meeting-visual']);
  const ids = {
    'A_摄像头进主槽': 'visual.camera', 'B_共享进主槽摄像头进预览小窗': 'visual.share',
    'C_宫格两格都在播': 'visual.grid', 'D_停共享后摄像头回主槽': 'visual.stop_share',
    'E_远端摄像头进主槽_本地进预览': 'visual.remote_camera', 'E2_胶片条几何': 'visual.filmstrip',
    'F_远端共享优先与恢复': 'visual.remote_share',
  };
  const out = new Proxy({}, { set(target, key, value) {
    if (!ids[key]) throw new Error('未知视觉测试结果: ' + String(key));
    reporter.check(ids[key], value['成功'], value);
    target[key] = value;
    return true;
  } });
  let browser;
  const errs = [];
  try {
    try {
      const livekitHealth = process.env.WATCH_TEST_LIVEKIT_HEALTH || 'http://127.0.0.1:17880/';
      for (const url of [BASE + '/meeting.html', SVC + '/healthz', livekitHealth]) {
        const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error('前置服务不可用: HTTP ' + response.status);
      }
      const { chromium, webkit } = require('./pw-launch');
      browser = USE_WEBKIT
        ? await webkit.launch({ headless: true })
        : await chromium.launch({
            ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }), headless: true,
            args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
                   '--autoplay-policy=no-user-gesture-required'],
          });
      SHOTS = fs.mkdtempSync(path.join(SHOTS_ROOT, 'kaitai-meeting-shots-'));
      reporter.record('visual.setup', 'PASS', '', { screenshots: SHOTS });
    } catch (e) {
      if (e instanceof ProtocolError) throw e;
      reporter.record('visual.setup', 'BLOCKED', '测试环境不可用: ' + e.message);
      reporter.remaining('测试环境未就绪', ['visual.cleanup']);
      return;
    }
    const created = await (await fetch(SVC + '/api/create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '房主V', mode: 'share' }),
    })).json();
    const { code, key, token, wsUrl, hostKey, hostIdentity } = created;
    const murl = `${BASE}/meeting.html?code=${code}&token=${encodeURIComponent(token)}`
      + `&ws=${encodeURIComponent(wsUrl)}&nick=${encodeURIComponent('房主V')}&host=1&key=${key}`
      + `&hostKey=${encodeURIComponent(hostKey || '')}&hostIdentity=${encodeURIComponent(hostIdentity || '')}`;

    const ctx = await browser.newContext({ ...(USE_WEBKIT ? { permissions: ['microphone', 'camera'] } : {}) });
    await ctx.addInitScript(FAKE_DISPLAY);
    if (USE_WEBKIT) await ctx.addInitScript(FAKE_CAM);
    const host = await ctx.newPage();
    host.on('pageerror', e => errs.push(String(e)));
    await host.goto(murl, { waitUntil: 'domcontentloaded' });
    await host.waitForTimeout(3500);

    // A. 只开摄像头
    await host.click('#bCam');
    await host.waitForTimeout(1500);
    const A = await host.evaluate(snapInfo);
    await host.screenshot({ path: SHOTS + '/A-cam-main.png' });
    out['A_摄像头进主槽'] = { 详情: A, 成功: A.main && A.main.hasVideo && A.main.w > 0 && !A.paused };

    // B. 开共享（假 getDisplayMedia）→ 共享信息条 + 主槽=共享 + 本地摄像头=右上角预览
    await host.click('#bShare');
    await host.waitForTimeout(300);
    await host.click('#sharePop [data-k="win"]');
    await host.waitForTimeout(1500);
    const B = await host.evaluate(snapInfo);
    await host.screenshot({ path: SHOTS + '/B-share-self-pip.png' });
    out['B_共享进主槽摄像头进预览小窗'] = {
      详情: B,
      成功: B.sharebar === true && B.shareBtn === '停止共享' && /应用窗口/.test(B.shareTxt)
        && B.main && B.main.hasVideo && B.main.w > 0          // 主槽=本地共享预览（腾讯会议式）
        && B.selfPinned === true                              // 本地摄像头钉在右上角（屏幕10）
        && B.thumbs.length === 0,                             // 胶片条无其他人
    };

    // G. 胶片条几何：共享主区 + 底部胶片条（远端进房后验证，见 E 后）
    // C. 布局菜单切全宫格：两格都在播（黑屏回归点）
    await host.click('#mSwap');            // 打开布局菜单
    await host.waitForTimeout(300);
    await host.click('#layPop [data-l="grid"]');
    await host.waitForTimeout(800);
    const C = await host.evaluate(snapInfo);
    await host.screenshot({ path: SHOTS + '/C-grid.png' });
    out['C_宫格两格都在播'] = {
      详情: C,
      成功: C.gridOn === true && C.layout === 'grid' && C.grid.length === 2 && C.grid.every(w => w > 0),
    };

    // D. 退宫格（菜单）+ 停共享 → 主槽回摄像头
    await host.click('#mSwap');            // grid 态点击 = 直接退回胶片条
    await host.waitForTimeout(500);
    await host.click('#bShare');           // 停止共享
    await host.waitForTimeout(1200);
    const D = await host.evaluate(snapInfo);
    await host.screenshot({ path: SHOTS + '/D-stop-share.png' });
    out['D_停共享后摄像头回主槽'] = {
      详情: D,
      成功: D.gridOn === false && D.layout === 'film' && D.sharebar === false && D.shareBtn === '共享'
        && D.main && D.main.hasVideo && D.main.w > 0,
    };

    // E. 访客进房（独立假流）→ 房主主槽=远端摄像头，本地=预览小窗
    const gctx = await browser.newContext();
    await gctx.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = async (c) => {
        const parts = [];
        if (c && c.video) {
          const cv = document.createElement('canvas'); cv.width = 640; cv.height = 360;
          const x = cv.getContext('2d'); let h = 120;
          const dr = () => { h = (h + 13) % 360; x.fillStyle = 'hsl(' + h + ',70%,45%)'; x.fillRect(0, 0, 640, 360); };
          dr(); setInterval(dr, 150);
          parts.push(cv.captureStream(8).getVideoTracks()[0]);
        }
        if (c && c.audio) {
          const ac = new (window.AudioContext || window.webkitAudioContext)();
          const dest = ac.createMediaStreamDestination();
          const osc = ac.createOscillator(); osc.frequency.value = 220;
          osc.connect(dest); osc.start();
          parts.push(dest.stream.getAudioTracks()[0]);
        }
        return new MediaStream(parts);
      };
    });
    const guest = await gctx.newPage();
    guest.on('pageerror', e => errs.push('guest:' + e));
    await guest.goto(`${BASE}/?watch=${code}&key=${key}`, { waitUntil: 'domcontentloaded' });
    await guest.waitForTimeout(4000);
    await guest.evaluate(async () => {
      const b = document.getElementById('watchBarCam');
      if (b) b.click();
    });
    await host.waitForTimeout(2500);
    const E = await host.evaluate(snapInfo);
    await host.screenshot({ path: SHOTS + '/E-remote-cam.png' });
    // E 断言：远端摄像头=主槽（优先级），本地=预览小窗，胶片条无其他人
    out['E_远端摄像头进主槽_本地进预览'] = {
      详情: E,
      成功: E.main && E.main.hasVideo && E.main.w > 0 && /访客/.test(E.mainWho)
        && E.selfPinned === true && E.thumbs.length === 0,
    };

    // E2. 房主开共享 → 主槽=共享，远端摄像头进底部胶片条（几何 160×96、贴近底部）
    await host.click('#bShare');
    await host.waitForTimeout(300);
    await host.click('#sharePop [data-k="win"]');
    await host.waitForTimeout(1800);
    const E2 = await host.evaluate(snapInfo);
    await host.screenshot({ path: SHOTS + '/E2-filmstrip.png' });
    const stripOk = E2.thumbRects.length === 1 && E2.thumbRects[0][2] === 160 && E2.thumbRects[0][3] === 96
      && E2.thumbRects[0][1] > 300;
    out['E2_胶片条几何'] = {
      详情: E2,
      成功: E2.sharebar === true && stripOk && E2.selfPinned === true
        && E2.main && E2.main.hasVideo && /我/.test(E2.mainWho),
    };
    await host.click('#bShare');   // 停共享，回 E 末尾状态
    await host.waitForTimeout(1200);

    // F. 访客（会议窗，host=0）发起共享 → 房主主槽=远端共享（共享优先），访客停止后恢复
    const gj = await (await fetch(SVC + '/api/join', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, name: '访客', key }),
    })).json();
    await gctx.addInitScript(FAKE_DISPLAY);
    const gpage = await gctx.newPage();
    gpage.on('pageerror', e => errs.push('guest2:' + e));
    await gpage.goto(`${BASE}/meeting.html?code=${code}&token=${encodeURIComponent(gj.token)}`
      + `&ws=${encodeURIComponent(gj.wsUrl)}&nick=${encodeURIComponent('访客')}&host=0&key=${key}`,
      { waitUntil: 'domcontentloaded' });
    await gpage.waitForTimeout(3500);
    await gpage.evaluate(() => window.__meet.debugShare('应用窗口'));   // 访客共享走测试钩子（UI 已隐藏）
    await host.waitForTimeout(3000);
    const F1 = await host.evaluate(snapInfo);
    await host.screenshot({ path: SHOTS + '/F-remote-share.png' });
    await gpage.evaluate(() => window.__meet.debugStop());
    await host.waitForTimeout(2500);
    const F2 = await host.evaluate(snapInfo);
    out['F_远端共享优先与恢复'] = {
      共享中: F1, 停止后: F2,
      成功: F1.sharebar === true && F1.main && F1.main.hasVideo && /访客/.test(F1.mainWho)
        && F2.sharebar === false && F2.main && F2.main.hasVideo,
    };

  } catch (e) {
    if (e instanceof ProtocolError) throw e;
    const next = reporter.plan.find(item => item.id !== 'visual.cleanup' && !reporter.results.has(item.id));
    if (next) reporter.record(next.id, 'FAIL', String(e && e.stack || e));
    else if (!reporter.results.has('visual.cleanup')) reporter.record('visual.cleanup', 'FAIL', String(e && e.stack || e));
    reporter.remaining('前置测试异常，后续场景未执行', ['visual.cleanup']);
  } finally {
    let closeError = null;
    if (browser) { try { await browser.close(); } catch (e) { closeError = e; } }
    if (!reporter.results.has('visual.cleanup')) {
      if (closeError || errs.length) reporter.record('visual.cleanup', 'FAIL', closeError ? String(closeError) : '页面异常', { pageErrors: errs.slice(0, 5) });
      else if (!browser) reporter.record('visual.cleanup', 'BLOCKED', '浏览器未启动');
      else reporter.check('visual.cleanup', true);
    }
    try {
      const report = reporter.report();
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = report.exitCode;
    } catch (e) { console.error('测试结果协议错误:', e.message); process.exitCode = 3; }
  }
})().catch(e => { console.error('测试运行器异常:', e); process.exitCode = 3; });
