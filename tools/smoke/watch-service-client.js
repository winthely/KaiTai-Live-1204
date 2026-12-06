// Test the browser-to-room-service protocol without a real LiveKit server.
// Start the room service on 17882 and the web server on 39107 first; see README-watch-service.md.
const { chromium } = require('./pw-launch');
const assert = require('assert');

(async () => {
  const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  const context = await browser.newContext();
  await context.route('**/watch-config.js', route => route.fulfill({ contentType: 'application/javascript', body:
    "window.KAITAI_WATCH_SERVICE={enabled:true,api:'http://127.0.0.1:17882',inviteBase:'http://127.0.0.1:39107/'};" }));
  await context.route('**/vendor/livekit-client.umd.js', route => route.fulfill({ contentType: 'application/javascript', body: `
    window.LivekitClient={Room:class {
      constructor(){this.remoteParticipants=new Map();this.localParticipant={identity:'test',publishData:()=>Promise.resolve()};}
      on(){return this} async connect(){} disconnect(){}
    }};` }));
  const page = await context.newPage();
  try {
    await page.goto('http://127.0.0.1:39107');
    await page.evaluate(() => localStorage.setItem('kaitai-auth-ok', 'ok'));
    await page.reload();
    await page.click('#watchStart');
    await page.fill('#watchNick', '房主');
    await page.fill('#watchCreatePassword', 'test-password');
    await page.click('#watchCreate');
    await page.waitForFunction(() => WATCH.joined && WATCH._hostKey);
    const initial = await page.evaluate(() => ({code: WATCH.code, key: WATCH._key, host: WATCH._hostKey}));
    assert(initial.key && initial.host && initial.key !== initial.host);
    await page.click('#watchBarPanel');
    await page.click('#watchRotate');
    await page.waitForFunction(old => WATCH._key && WATCH._key !== old, initial.key);
    const current = await page.evaluate(() => ({key: WATCH._key, host: WATCH._hostKey}));
    assert.strictEqual(current.host, initial.host);
    const status = await page.evaluate(async ({code, key}) => {
      const r = await fetch(WATCH.api + '/api/join', {method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({code, key, name:'访客'})});
      return r.status;
    }, {code: initial.code, key: initial.key});
    assert.strictEqual(status, 403);
    const guest = await context.newPage();
    await guest.goto('http://127.0.0.1:39107');
    await guest.click('#watchStart');
    await guest.fill('#watchNick', '访客');
    await guest.fill('#watchCode', initial.code);
    await guest.click('#watchJoin');
    assert((await guest.locator('#watchHint').innerText()).includes('需要房间密码'));
    await guest.fill('#watchPassword', 'test-password');
    await guest.click('#watchJoin');
    await guest.waitForFunction(() => WATCH.joined && !WATCH.isHost);
    assert.strictEqual(await guest.evaluate(() => WATCH._hostKey), '');
    console.log('OK 房主凭证、撤销邀请、密码加入（LiveKit 使用模拟连接）');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
