// 冒烟：共享模式「托管 → 回接」全状态机（用假原生桥模拟 mac App 环境）
// 主页面选共享卡片建房 → 应触发 watchDelegateToMeeting（断开本机连接、delegated=true）
// 会议窗口用心跳接管 → 主程序保持 delegated；窗口关闭 → 心跳归零 →
// 主程序 /api/resume 自动回接（joined=true, isHost=true, delegated=false）
// 用法: node tools/smoke/watch-delegate.js http://127.0.0.1:39108
const { chromium } = require('./pw-launch');
const BASE = process.argv[2] || 'http://127.0.0.1:39108';

(async () => {
  const out = {};
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const ctx = await browser.newContext({ permissions: ['microphone', 'camera'] });
    // 假原生桥：watch-win open 记录调用并返回成功（不真弹窗，由本脚本手动开 meeting 页模拟）
    await ctx.addInitScript(() => {
      window.__winOpened = [];
      window.webkit = { messageHandlers: { iptv: {
        postMessage: (b) => {
          if (b && b.action === 'watch-win') window.__winOpened.push(b);
          return Promise.resolve({ ok: true });
        },
      } } };
    });
    const main = await ctx.newPage();
    const errs = [];
    main.on('pageerror', e => errs.push(String(e)));
    await main.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await main.waitForFunction(() => typeof WATCH !== 'undefined' && typeof setupWatch === 'function', null, {timeout: 15000});

    // 选「共享我的屏幕」卡片 → 创建房间
    await main.evaluate(() => {
      document.getElementById('watchModeShare').click();
      document.getElementById('watchNick').value = '房主甲';
      document.getElementById('watchCreate').click();
    });
    await main.waitForTimeout(3000);
    const d1 = await main.evaluate(() => ({
      winOpened: window.__winOpened.map(({action, op}) => ({action, op})),
      delegated: WATCH.delegated, joined: WATCH.joined,
      code: WATCH.code, mode: WATCH.mode, hasToken: !!WATCH._token,
      barShareText: document.getElementById('watchBarShare').textContent,
      barShareDisabled: document.getElementById('watchBarShare').disabled,
      sub: document.getElementById('watchModeSub').textContent,
    }));
    out['1_创建共享房触发托管'] = {
      详情: d1,
      成功: d1.winOpened.length === 1 && d1.winOpened[0].op === 'open'
        && d1.delegated === true && d1.joined === false
        && d1.mode === 'share' && /共享/.test(d1.sub) && d1.barShareDisabled === true,
    };

    // 模拟原生窗口加载 meeting.html（用主页面保存的 token）
    const meet = await ctx.newPage();
    const murl = await main.evaluate(() =>
      document.getElementById('watchBarMembers').textContent && (WATCH._ws, null),
    ).catch(() => null);
    const q = await main.evaluate(() => ({
      code: WATCH.code, token: WATCH._token, ws: WATCH._ws,
      nick: '房主甲', key: WATCH._key, hostKey: WATCH._hostKey, hostIdentity: WATCH.hostIdentity,
    }));
    await meet.goto(`${BASE}/meeting.html?code=${q.code}&token=${encodeURIComponent(q.token)}`
      + `&ws=${encodeURIComponent(q.ws)}&nick=${encodeURIComponent(q.nick)}&host=1&key=${encodeURIComponent(q.key)}`
      + `&hostKey=${encodeURIComponent(q.hostKey)}&hostIdentity=${encodeURIComponent(q.hostIdentity)}`,
      { waitUntil: 'domcontentloaded' });
    await meet.waitForTimeout(4000);
    await main.waitForTimeout(3000);   // 主程序轮询应看到心跳存活
    const d2 = await main.evaluate(() => ({
      delegated: WATCH.delegated, joined: WATCH.joined,
      barText: document.getElementById('watchBarMembers').textContent,
    }));
    const m2 = await meet.evaluate(() => document.getElementById('mCount').textContent);
    out['2_会议窗口接管期间主程序保持让位'] = {
      main: d2, meetingCount: m2,
      成功: d2.delegated === true && d2.joined === false && /（1 人）/.test(m2),
    };

    // 模拟首次回接连接失败：后续轮询必须重试，而不是提前退出托管状态。
    await main.evaluate(() => {
      const original = watchConnect;
      let failOnce = true;
      watchConnect = function (...args) {
        if (failOnce) { failOnce = false; window.__resumeFailureInjected = true; return Promise.reject(new Error('模拟回接失败')); }
        return original.apply(this, args);
      };
    });
    // 关会议窗口 → 主程序重试并自动回接
    await meet.close();
    let d3 = null;
    for (let i = 0; i < 12; i++) {
      await main.waitForTimeout(1000);
      d3 = await main.evaluate(() => ({
        delegated: WATCH.delegated, joined: WATCH.joined,
        isHost: WATCH.isHost, identity: WATCH.identity,
        barShareDisabled: document.getElementById('watchBarShare').disabled,
        barShareText: document.getElementById('watchBarShare').textContent,
        failureInjected: !!window.__resumeFailureInjected,
      }));
      if (d3.joined && !d3.delegated) break;
    }
    out['3_关窗后主程序自动回接'] = {
      详情: d3,
      成功: d3.failureInjected && d3.joined === true && d3.delegated === false && d3.isHost === true
        && /房主/.test(d3.identity) && d3.barShareDisabled === false,
    };

    // 成员视角：跟随文案 + 房主重新进房可见
    const guest = await ctx.newPage();
    await guest.goto(`${BASE}/?watch=${q.code}&key=${encodeURIComponent(q.key)}`, { waitUntil: 'domcontentloaded' });
    await guest.waitForTimeout(3500);
    const g = await guest.evaluate(() => ({
      joined: WATCH.joined, mode: WATCH.mode,
      sub: document.getElementById('watchModeSub').textContent,
    }));
    await main.waitForTimeout(1500);
    const m4 = await main.evaluate(() => document.getElementById('watchBarMembers').textContent);
    const remoteCount = await main.evaluate(() => WATCH.room ? WATCH.room.remoteParticipants.size : 0);
    out['4_回接后成员可链接进房'] = {
      guest: g, hostBar: m4,
      成功: g.joined && g.mode === 'share' && /共享/.test(g.sub) && remoteCount >= 1,
    };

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
