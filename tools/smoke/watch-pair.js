// 双端并发对接测试：A=房主(页面1) B=成员(页面2)，全链路验证
// 用法: node tools/smoke/watch-pair.js [baseURL]   （默认 http://127.0.0.1:39107）
// 场景一（断言 1-6）：建房/加入/双向聊天/切台跟随/房主离开自动退出
// 场景二（断言 7-10）：进房自动开播 / 手动选线不被房主广播打回 / 关自动跟随不打扰 / 手动跟上
const { chromium } = require('./pw-launch.js');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BASE = process.argv[2] || 'http://127.0.0.1:39107';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const ctxA = await browser.newContext(); const ctxB = await browser.newContext();
  const A = await ctxA.newPage(); const B = await ctxB.newPage();
  const dump = (p) => p.evaluate(() => {
    const $ = (id) => document.getElementById(id);
    const txt = (id) => { const e = $(id); return e ? e.textContent.trim().slice(0, 120) : null; };
    return {
      roomUI: !($('watchRoom')||{}).hidden,
      code: txt('watchCodeBig'), members: Array.from(document.querySelectorAll('.watch-member')).map(e=>e.textContent.trim()),
      chat: Array.from(document.querySelectorAll('.watch-chat-line')).map(e=>e.textContent.trim()).slice(-4),
      mic: txt('watchMic'), now: txt('now'), hint: txt('watchHint'),
      lobbyBack: ($('watchLobby')||{}).hidden === false,
      followUI: !($('watchFollow')||{}).hidden, followName: txt('watchFollowName'),
      routes: Array.from(document.querySelectorAll('.watch-route')).map(e=>e.textContent.trim()),
      // state 是顶层 const（global lexical scope），evaluate 里可直接引用，但不在 window 上
      curName: (typeof state !== 'undefined' && state.current) ? state.current.name : '',
      curUrl: (typeof state !== 'undefined' && state.current) ? state.current.url : '',
    };
  });
  const R = {};
  for (const p of [A, B]) {
    await p.goto(BASE, { waitUntil: 'domcontentloaded' });
    await p.evaluate(() => localStorage.setItem('kaitai-auth-ok', 'ok'));
    await p.reload({ waitUntil: 'domcontentloaded' });
    await p.waitForFunction(() => document.querySelectorAll('.chan').length >= 3, null, { timeout: 15000 });
    await p.evaluate(() => {
      if (window.KAITAI_WATCH_SERVICE && window.KAITAI_WATCH_SERVICE.enabled) {
        document.getElementById('watchPassword').value = 'test-room-password';
        document.getElementById('watchCreatePassword').value = 'test-room-password';
      }
    });
  }

  // 1) A 建房
  await A.evaluate(() => { document.getElementById('watchBtn').click(); document.getElementById('watchNick').value='房主A'; document.getElementById('watchCreate').click(); });
  await A.waitForFunction(() => document.getElementById('watchRoom') && !document.getElementById('watchRoom').hidden, null, { timeout: 10000 }).catch(()=>{});
  const code = await A.evaluate(() => document.getElementById('watchCodeBig').textContent.trim());
  R['1_建房'] = { code, A_members: (await dump(A)).members, hint: (await dump(A)).hint };
  if (!/^[A-Z0-9]{6}$/.test(code)) { console.log(JSON.stringify(R)); throw new Error('建房失败'); }

  // 2) B 加入
  await B.evaluate((c) => { document.getElementById('watchBtn').click(); document.getElementById('watchNick').value='成员B'; document.getElementById('watchCode').value=c; document.getElementById('watchJoin').click(); }, code);
  await B.waitForFunction(() => document.getElementById('watchRoom') && !document.getElementById('watchRoom').hidden, null, { timeout: 10000 }).catch(()=>{});
  await Promise.all([A, B].map(p => p.waitForFunction(() => WATCH.room && WATCH.room.remoteParticipants.size > 0, null, {timeout: 10000})));
  const a2 = (await dump(A)).members, b2 = (await dump(B)).members;
  R['2_加入'] = { B_members: b2, A_members_after_B: a2, 成功: a2.length === 2 && b2.length === 2 };

  // 3) B 发聊天 → A 应收到
  await B.evaluate(() => { document.getElementById('watchMsg').value='你好房主，我是B'; document.getElementById('watchSend').click(); });
  await sleep(700);
  const a3 = (await dump(A)).chat, b3 = (await dump(B)).chat;
  R['3_B聊天'] = { A_chat: a3, B_chat: b3, 成功: a3.some(s => s.includes('你好房主，我是B')) };

  // 4) A 发聊天 → B 应收到
  await A.evaluate(() => { document.getElementById('watchMsg').value='收到B！'; document.getElementById('watchSend').click(); });
  await sleep(700);
  const b4 = (await dump(B)).chat;
  R['4_A聊天'] = { B_chat: b4, 成功: b4.some(s => s.includes('收到B！')) };

  // 5) A 切台（点频道列表第一个频道）→ B 应跟随
  await A.evaluate(() => { const c = document.querySelector('.chan'); if (c) c.click(); });
  await sleep(2000);
  const dA = await dump(A), dB = await dump(B);
  R['5_切台跟随'] = { A_now: dA.now, B_now: dB.now, B_hint: dB.hint, 成功: dA.now === dB.now && dB.now !== '未播放' };

  // 6) A 离开 → B 应回 lobby（断连重置）
  await A.evaluate(() => document.getElementById('watchLeave').click());
  await sleep(1000);
  const a6 = await dump(A), b6 = await dump(B);
  R['6_A离开'] = { A_lobbyBack: a6.lobbyBack, B_lobbyBack: b6.lobbyBack, B_code: b6.code,
    成功: a6.lobbyBack && b6.lobbyBack };

  /* ===== 场景二：跟随可用性（进房自动开播 / 线路自选 / 自动跟随开关） ===== */

  // 7) A 重新建房并先开播频道②（B 此时还在看频道①，避开陈旧状态误判）→ B 加入应自动跟上开播
  await A.evaluate(() => { document.getElementById('watchBtn').click(); document.getElementById('watchCreate').click(); });
  await A.waitForFunction(() => !document.getElementById('watchRoom').hidden, null, { timeout: 10000 }).catch(()=>{});
  const code2 = await A.evaluate(() => document.getElementById('watchCodeBig').textContent.trim());
  await A.evaluate(() => { const cs = document.querySelectorAll('.chan'); if (cs[1]) cs[1].click(); });
  await sleep(1500);
  const host1 = await dump(A);
  await B.evaluate((c) => { document.getElementById('watchBtn').click(); document.getElementById('watchCode').value=c; document.getElementById('watchJoin').click(); }, code2);
  await sleep(2500);
  const b7 = await dump(B);
  R['7_进房自动开播'] = { 房主在看: host1.curName, B自动播: b7.curName, 跟随区显示: b7.followUI, 跟随名: b7.followName, 成功: b7.curName === host1.curName && b7.curName !== '' && b7.followUI };

  // 8) B 手动换线（同频道有多条线路时）→ A 重播同一频道 → B 的线路不被打回
  let b8 = await dump(B);
  const routes8 = b8.routes;
  if (routes8.length >= 2) {
    const urlBefore = b8.curUrl;
    await B.evaluate(() => { const r = document.querySelectorAll('.watch-route'); if (r[1]) r[1].click(); });
    await sleep(1500);
    const bSwitched = await dump(B);
    await A.evaluate(() => { const cs = document.querySelectorAll('.chan'); if (cs[1]) cs[1].click(); });
    await sleep(1500);
    const bAfter = await dump(B);
    R['8_手动选线不被打回'] = { 可选线路: routes8, 换线前url不同: bSwitched.curUrl !== urlBefore, 房主重播后url保持: bAfter.curUrl === bSwitched.curUrl, 频道不变: bAfter.curName === bSwitched.curName,
      成功: bSwitched.curUrl !== urlBefore && bAfter.curUrl === bSwitched.curUrl && bAfter.curName === host1.curName };
  } else {
    R['8_手动选线不被打回'] = { 可选线路: routes8, 跳过: '当前频道只有单线路，换线断言不适用' };
  }

  // 9) B 关自动跟随 → A 切到频道③ → B 不被打扰（不跟随）；B 点「跟上」→ 跟上
  await B.evaluate(() => document.getElementById('watchFollowAuto').click());
  await sleep(300);
  await A.evaluate(() => { const cs = document.querySelectorAll('.chan'); if (cs[2]) cs[2].click(); });
  await sleep(1800);
  const host2 = await dump(A);
  const b9a = await dump(B);
  await B.evaluate(() => document.getElementById('watchFollowGo').click());
  await sleep(1500);
  const b9b = await dump(B);
  R['9_关自动跟随+手动跟上'] = { 房主切到: host2.curName, 关开关后B保持: b9a.curName, 点跟上后B: b9b.curName,
    成功: b9a.curName !== host2.curName && b9b.curName === host2.curName };

  // 收尾：A 离开，房间释放
  await A.evaluate(() => document.getElementById('watchLeave').click());
  await sleep(600);

  // 汇总：失败断言置退出码
  const fails = Object.entries(R).filter(([k, v]) => v && v['成功'] === false);
  console.log(JSON.stringify(R, null, 2));
  if (fails.length) { console.error('FAIL assertions: ' + fails.map(f => f[0]).join(', ')); process.exit(1); }
  await browser.close();
})().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
