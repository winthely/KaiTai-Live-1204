// 按钮可点性冒烟：顶栏穿透回归（DragStripView 曾吃掉整条顶栏点击，2026-12-02）。
// 用法: node tools/smoke/buttons.js [baseURL]
// 断言: bookBtn 点击 → bookScrim 打开（JS 层）。原生 hitTest 穿透仍需 App 内人工点一下确认。
const { chromium } = require('./pw-launch.js');
const BASE = process.argv[2] || 'http://127.0.0.1:39107';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, args: ['--no-first-run'],
  });
  const page = await (await browser.newContext()).newPage();
  await page.addInitScript(() => localStorage.setItem('kaitai-auth-ok', 'ok'));
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await sleep(2000);

  await page.evaluate(() => document.getElementById('bookBtn').click());
  await sleep(400);
  const bookOk = await page.evaluate(() => document.getElementById('bookScrim').hidden === false
    && getComputedStyle(document.getElementById('bookScrim')).display !== 'none');
  console.log(`${bookOk ? 'OK  ' : 'FAIL'} bookBtn → bookScrim 打开`);
  await page.evaluate(() => { document.getElementById('bookScrim').hidden = true; });

  // watchBtn 打开抽屉（浏览器端 watchBtn 可见，JS 绑定无条件注册）
  await page.evaluate(() => document.getElementById('watchBtn').click());
  await sleep(300);
  const watchOk = await page.evaluate(() => document.getElementById('watchScrim').hidden === false);
  console.log(`${watchOk ? 'OK  ' : 'FAIL'} watchBtn → watchScrim 打开`);

  await page.evaluate(() => {
    document.getElementById('watchClose').click();
    document.getElementById('watchStart').click();
  });
  const startOk = await page.evaluate(() => !document.getElementById('watchStart').hidden
    && !document.getElementById('watchScrim').hidden);
  console.log(`${startOk ? 'OK  ' : 'FAIL'} watchStart → watchScrim 打开`);

  await browser.close();
  if (bookOk && watchOk && startOk) console.log('SMOKE OK');
  else { console.log('SMOKE FAIL'); process.exit(1); }
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
