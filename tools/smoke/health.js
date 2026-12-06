// 页面健康冒烟：无头 Chrome 加载 App 内嵌页，断言核心元素与无 JS 错误。
// 用法: node tools/smoke/health.js [baseURL]   （默认 http://127.0.0.1:39107）
// 通过标准: 全部断言 OK 且 pageerror 为 0 —— 见 docs/validation-map.md §2.1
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
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 200)));
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await sleep(2500);

  const checks = await page.evaluate(() => {
    const $ = (id) => document.getElementById(id);
    return {
      title: document.title.includes('开台直播'),
      hasLivekit: typeof window.LivekitClient !== 'undefined',
      railList: !!$('list'),
      groups: !!$('groups'),
      watchBtn: !!$('watchBtn'),
      bookBtn: !!$('bookBtn'),
      scrimPattern: !!$('bookScrim') && !!$('recScrim') && !!$('aiScrim') && !!$('watchScrim'),
      chanCount: document.querySelectorAll('.chan').length,
    };
  });

  const fail = [];
  for (const [k, v] of Object.entries(checks)) {
    const ok = k === 'chanCount' ? v > 0 : v === true;
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${k}: ${JSON.stringify(v)}`);
    if (!ok) fail.push(k);
  }
  console.log(`pageerror: ${errors.length}`);
  errors.slice(0, 5).forEach((e) => console.log('  ERR:', e));
  await browser.close();
  if (fail.length || errors.length) { console.log('SMOKE FAIL:', fail.join(',')); process.exit(1); }
  console.log('SMOKE OK');
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
