// Three-party test for server-issued host identity. Requires isolated local v2 service.
const { chromium } = require('./pw-launch');
const assert = require('assert');
const BASE = process.argv[2] || process.env.WATCH_TEST_BASE || 'http://127.0.0.1:39108';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  try {
    const pages = [];
    for (let i = 0; i < 3; i++) {
      const page = await (await browser.newContext()).newPage();
      await page.goto(BASE, {waitUntil:'domcontentloaded'});
      await page.evaluate(() => localStorage.setItem('kaitai-auth-ok', 'ok'));
      await page.reload({waitUntil:'domcontentloaded'});
      await page.waitForFunction(() => typeof WATCH !== 'undefined' && window.KAITAI_WATCH_SERVICE?.enabled);
      pages.push(page);
    }
    const [host, attacker, victim] = pages;
    const errors = [];
    victim.on('pageerror', e => errors.push(e.message));
    await host.evaluate(() => {
      document.getElementById('watchNick').value = 'host';
      document.getElementById('watchCreatePassword').value = 'test-password';
      document.getElementById('watchCreate').click();
    });
    await host.waitForFunction(() => WATCH.joined, null, {timeout:15000});
    const code = await host.evaluate(() => WATCH.code);
    for (const page of [attacker, victim]) {
      await page.evaluate(code => {
        document.getElementById('watchCode').value = code;
        document.getElementById('watchPassword').value = 'test-password';
        document.getElementById('watchJoin').click();
      }, code);
      await page.waitForFunction(() => WATCH.joined, null, {timeout:15000});
    }
    await victim.waitForFunction(() => WATCH.room.remoteParticipants.size === 2, null, {timeout:15000});
    await victim.waitForFunction(() => state.aggregated.length > 0, null, {timeout:15000});
    const channel = await victim.evaluate(() => state.aggregated[0].name);
    const before = await victim.evaluate(() => WATCH.followName);
    await attacker.evaluate(async channel => {
      const send = m => WATCH.room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(m)), {reliable:true});
      await send(null);
      await send({t:'chat', text:{bad:true}});
      await send({t:'now', channel});
      await send({t:'bye'});
    }, channel);
    await sleep(700);
    const state = await victim.evaluate(() => ({joined:WATCH.joined, followName:WATCH.followName}));
    assert(state.joined, '访客伪造离房消息使其他成员退出');
    assert.strictEqual(state.followName, before, '访客伪造频道消息改变了成员跟随状态');
    assert.deepStrictEqual(errors, [], '非法消息触发页面异常');
    // A guest cannot forge a VOD position update; a real host update must work.
    await victim.evaluate(() => {
      state.current = {name:'authority-fixture',url:'http://127.0.0.1/authority.mp4'};
      WATCH.autoFollow = true;
      const video = document.getElementById('video');
      for (const [name, value] of Object.entries({paused:false,readyState:4,duration:100,
        seekable:{length:1,start:()=>0,end:()=>100}})) Object.defineProperty(video, name, {configurable:true,value});
      let position = 20;
      Object.defineProperty(video, 'currentTime', {configurable:true,get:()=>position,set:value=>{position=value}});
    });
    const sendPosition = page => page.evaluate(async () => WATCH.room.localParticipant.publishData(
      new TextEncoder().encode(JSON.stringify({t:'position',channel:'authority-fixture',url:'http://127.0.0.1/authority.mp4',seconds:5,sequence:1})), {reliable:true}));
    await sendPosition(attacker);
    await sleep(700);
    assert.strictEqual(await victim.evaluate(() => document.getElementById('video').currentTime), 20, '访客伪造进度消息改变了成员播放位置');
    await sendPosition(host);
    await victim.waitForFunction(() => document.getElementById('video').currentTime === 5, null, {timeout:5000});
    await victim.evaluate(() => {
      document.getElementById('video').currentTime = 20;
      state.hls = {currentLevel:0,levels:[{details:{live:true,hasProgramDateTime:true,fragments:[{start:0,duration:100,programDateTime:1700000000000}]}}]};
    });
    const sendLive = page => page.evaluate(async () => WATCH.room.localParticipant.publishData(
      new TextEncoder().encode(JSON.stringify({t:'live-position',channel:'authority-fixture',url:'http://127.0.0.1/authority.mp4',available:true,programTime:1700000005000,sequence:2})), {reliable:true}));
    await sendLive(attacker);
    await sleep(700);
    assert.strictEqual(await victim.evaluate(() => document.getElementById('video').currentTime), 20, '访客伪造直播时间消息改变了成员播放位置');
    await sendLive(host);
    await victim.waitForFunction(() => document.getElementById('video').currentTime === 5, null, {timeout:5000});
    await victim.evaluate(() => { state.hls = null; });
    await host.evaluate(() => document.getElementById('watchLeave').click());
    await victim.waitForFunction(() => !WATCH.joined, null, {timeout:10000});
    console.log('OK: 访客控制消息被拒绝，房主离房消息生效');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
