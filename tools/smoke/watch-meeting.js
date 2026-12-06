// 冒烟：独立会议窗口 meeting.html
// 房主页（meeting.html?host=1）+ 访客页（主站 ?watch= 链接进房）双端验证：
//   1. 房主会议窗进房成功、心跳写入 /api/meeting
//   2. 访客链接进房、双方看到成员
//   3. 文字聊天双向到达
//   4. 房主关窗（pagehide）→ 心跳归零 → 主程序轮询可回接（/api/room meeting=0）
// 用法: node tools/smoke/watch-meeting.js http://127.0.0.1:39108
const { chromium } = require('./pw-launch');
const BASE = process.argv[2] || 'http://127.0.0.1:39108';
const SVC = process.env.WATCH_TEST_API || 'http://101.132.78.110:7882';

async function roomState(code) {
  const r = await fetch(`${SVC}/api/room?code=${code}`);
  return r.json();
}

(async () => {
  const out = {};
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    // 1. 创建共享模式房间（服务端权威 mode=share）
    const created = await (await fetch(SVC + '/api/create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '房主', mode: 'share' }),
    })).json();
    const { code, key, token, wsUrl, hostKey, hostIdentity } = created;
    out['1_创建共享房间'] = { mode: created.mode, 成功: created.mode === 'share' && !!token };

    // 2. 房主会议窗进房 + 心跳
    const ctxH = await browser.newContext({ permissions: ['microphone', 'camera'] });
    const host = await ctxH.newPage();
    const hostErr = [];
    host.on('pageerror', e => hostErr.push(String(e)));
    const murl = `${BASE}/meeting.html?code=${code}&key=${key}&token=${encodeURIComponent(token)}`
      + `&ws=${encodeURIComponent(wsUrl)}&nick=${encodeURIComponent('房主')}&host=1`
      + `&hostKey=${encodeURIComponent(hostKey || '')}&hostIdentity=${encodeURIComponent(hostIdentity || '')}`;
    await host.goto(murl, { waitUntil: 'domcontentloaded' });
    await host.waitForTimeout(4000);
    const hostState = await host.evaluate(() => ({
      count: document.getElementById('mCount').textContent,
      chat: document.getElementById('paneC').textContent,
      code: document.getElementById('mCode').textContent,
    }));
    const st1 = await roomState(code);
    out['2_会议窗进房与心跳'] = {
      count: hostState.count, meetingTs: !!st1.meeting,
      成功: /（1 人）/.test(hostState.count) && !!st1.meeting,
    };

    // 3. 访客从主站链接进房（跟随页面逻辑，角色=观看共享）
    const ctxG = await browser.newContext();
    const guest = await ctxG.newPage();
    const gErr = [];
    guest.on('pageerror', e => gErr.push(String(e)));
    await guest.goto(`${BASE}/?watch=${code}&key=${key}`, { waitUntil: 'domcontentloaded' });
    await guest.waitForTimeout(4000);
    const guestJoined = await guest.evaluate(() => ({
      joined: typeof WATCH !== 'undefined' && WATCH.joined,
      code: typeof WATCH !== 'undefined' && WATCH.code,
      mode: typeof WATCH !== 'undefined' && WATCH.mode,
      bar: (document.getElementById('watchBar') || {}).hidden,
    }));
    await host.waitForTimeout(2000);
    const hostState2 = await host.evaluate(() => document.getElementById('mCount').textContent);
    out['3_访客链接进房'] = {
      guest: guestJoined, hostSees: hostState2,
      成功: guestJoined.joined && guestJoined.mode === 'share' && /（2 人）/.test(hostState2),
    };

    // 4. 双向聊天：房主发 → 访客收到；访客发 → 房主收到
    await host.evaluate(() => {
      document.getElementById('mChatIn').value = '房主问好';
      document.getElementById('mChatSend').click();
    });
    await guest.waitForTimeout(1500);
    const guestChat = await guest.evaluate(() => document.getElementById('watchChat').textContent);
    await guest.evaluate(() => {
      const inp = document.getElementById('watchMsg');
      inp.value = '访客回好';
      document.getElementById('watchSend').click();
    });
    await host.waitForTimeout(1500);
    const hostChat = await host.evaluate(() => document.getElementById('paneC').textContent);
    out['4_双向聊天'] = {
      guestGot: /房主问好/.test(guestChat), hostGot: /访客回好/.test(hostChat),
      成功: /房主问好/.test(guestChat) && /访客回好/.test(hostChat),
    };

    // 5. 房主关窗 → 心跳归零
    await host.close();
    await new Promise(r => setTimeout(r, 2500));
    const st2 = await roomState(code);
    out['5_关窗心跳归零'] = { meeting: st2.meeting, 成功: !st2.meeting };

    out['附_pageerror'] = { host: hostErr.slice(0, 3), guest: gErr.slice(0, 3) };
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
