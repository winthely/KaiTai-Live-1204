// Member joins after host has already published video; checks subscription and visible frames.
const { chromium } = require('./pw-launch');
const BASE = process.argv[2] || 'http://127.0.0.1:39108';

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  try {
    const host = await (await browser.newContext()).newPage();
    const guest = await (await browser.newContext()).newPage();
    for (const page of [host, guest]) {
      await page.goto(BASE);
      await page.evaluate(() => localStorage.setItem('kaitai-auth-ok', 'ok'));
      await page.reload();
      await page.waitForFunction(() => typeof WATCH !== 'undefined' && window.KAITAI_WATCH_SERVICE?.enabled);
    }
    await host.evaluate(() => {
      document.getElementById('watchCreatePassword').value = 'test-password';
      document.getElementById('watchCreate').click();
    });
    await host.waitForFunction(() => WATCH.joined, null, {timeout:15000});
    await host.evaluate(() => document.getElementById('watchBarCam').click());
    await host.waitForFunction(() => WATCH.camOn && WATCH.room.localParticipant.videoTrackPublications.size > 0, null, {timeout:15000});
    const code = await host.evaluate(() => WATCH.code);
    await guest.evaluate(code => {
      document.getElementById('watchCode').value = code;
      document.getElementById('watchPassword').value = 'test-password';
      document.getElementById('watchJoin').click();
    }, code);
    await guest.waitForFunction(() => WATCH.joined, null, {timeout:15000});
    await guest.waitForFunction(() => Array.from(document.querySelectorAll('#watchFilm .watch-tile video'))
      .some(v => v.videoWidth > 0 && v.getBoundingClientRect().height >= 60), null, {timeout:15000});
    console.log('OK: 成员后加入仍能收到并显示房主已开启的摄像头');
    await host.evaluate(() => document.getElementById('watchLeave').click());
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
