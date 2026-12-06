// 性能基线：启动→频道列表首渲染耗时（毫秒）。当前只记录，暂不做棘轮卡点。
// 用法: node tools/smoke/perf.js [baseURL]
// 基线记录（2026-12-02，本机 M3 MBA，本地源加载）: 见输出 baselines
const { chromium } = require('./pw-launch.js');
const BASE = process.argv[2] || 'http://127.0.0.1:39107';

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, args: ['--no-first-run'],
  });
  const page = await (await browser.newContext()).newPage();
  await page.addInitScript(() => localStorage.setItem('kaitai-auth-ok', 'ok'));
  const t0 = Date.now();
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  // 首渲染 = 频道列表出现第一个 .chan 条目（源加载+解析+渲染完成）
  await page.waitForSelector('.chan', { timeout: 30000 });
  const firstChan = Date.now() - t0;
  const stats = await page.evaluate(() => ({
    chanCount: document.querySelectorAll('.chan').length,
    groupCount: document.querySelectorAll('.groups > *').length,
  }));
  console.log(JSON.stringify({
    metric: 'firstChanRenderMs',
    value: firstChan,
    chanCount: stats.chanCount,
    note: stats.chanCount === 0 ? '源未加载，本次数据无效' : '有效',
  }, null, 2));
  await browser.close();
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
