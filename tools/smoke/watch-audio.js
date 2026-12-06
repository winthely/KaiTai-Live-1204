// 一起看音视频链路冒烟：A=房主 B=成员，验证连麦/视频/屏幕共享/音量回避
// 断言：1) A 开麦发布音轨 2) B 订阅到 A 音轨且挂载（attachedElements>0）
//       3) B 开麦 A 侧同理 4) 开麦采集端启用回声消除（echoCancellation=true）
//       5) A 开摄像头 → B 订阅视频轨且小窗渲染；B 开摄像头 A 侧同理
//       6) 屏幕共享：环境支持时 A 共享 → B 收到 screen_share 画面（不支持则跳过不判负）
// 用法: node tools/smoke/watch-audio.js [baseURL]
const { chromium } = require('./pw-launch.js');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BASE = process.argv[2] || 'http://127.0.0.1:39107';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  const browser = await chromium.launch({
    executablePath: CHROME, headless: true,
    args: ['--no-first-run', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required', '--auto-select-desktop-capture-source=Entire screen'],
  });
  const ctxA = await browser.newContext(); const ctxB = await browser.newContext();
  const A = await ctxA.newPage(); const B = await ctxB.newPage();
  const avState = (p) => p.evaluate(() => {
    const room = (typeof WATCH !== 'undefined') && WATCH.room;
    if (!room) return { joined: false };
    const pubsOf = (map) => Array.from(map.values()).map(pub => ({
      source: pub.source, subscribed: !!pub.isSubscribed, muted: pub.isMuted,
      hasTrack: !!pub.track, attached: pub.track ? pub.track.attachedElements.length : 0,
    }));
    const remotes = Array.from(room.remoteParticipants.values()).map(rp => ({
      audio: pubsOf(rp.audioTrackPublications), video: pubsOf(rp.videoTrackPublications),
    }));
    return {
      joined: WATCH.joined, micOn: WATCH.micOn, camOn: WATCH.camOn, screenOn: WATCH.screenOn,
      vol: document.getElementById('vol').value,
      tiles: document.querySelectorAll('.watch-tile').length,
      floatTiles: document.querySelectorAll('#watchFloat .watch-tile, #watchFilm .watch-tile').length,
      videoTiles: Array.from(document.querySelectorAll('#watchFloat .watch-tile video, #watchFilm .watch-tile video')).map(v => ({width: v.getBoundingClientRect().width, height: v.getBoundingClientRect().height, frames: v.videoWidth})),
      barHidden: document.getElementById('watchBar').hidden,
      startHidden: document.getElementById('watchStart').hidden,
      focusBox: !!document.querySelector('.watch-focus'),
      undoBox: !!document.querySelector('.watch-undo'),
      shareBtnHidden: document.getElementById('watchBarShare').hidden,
      shareRoomConnected: WATCH.shareControl?.room?.state === 'connected',
      shareVisible: !!document.querySelector('#watchSharedDisplay video') && !document.getElementById('watchSharedDisplay').hidden,
      shareVideoWidth: document.querySelector('#watchSharedDisplay video')?.videoWidth || 0,
      shareGeneration: document.querySelector('#watchSharedDisplay video')?.dataset.shareGeneration || '',
      shareRemote: WATCH.shareControl?.room ? Array.from(WATCH.shareControl.room.remoteParticipants.values()).flatMap(p => pubsOf(p.videoTrackPublications)) : [],
      mainScreen: pubsOf(room.localParticipant.videoTrackPublications).filter(p => p.source === 'screen_share'),
      localAudio: pubsOf(room.localParticipant.audioTrackPublications),
      remotes,
      canPlayback: room.canPlaybackAudio,
    };
  });
  const R = {};

  for (const p of [A, B]) {
    await p.goto(BASE, { waitUntil: 'domcontentloaded' });
    await p.evaluate(() => localStorage.setItem('kaitai-auth-ok', 'ok'));
    await p.reload({ waitUntil: 'domcontentloaded' });
    await p.evaluate(() => {
      if (window.KAITAI_WATCH_SERVICE && window.KAITAI_WATCH_SERVICE.enabled) {
        document.getElementById('watchPassword').value = 'test-room-password';
        document.getElementById('watchCreatePassword').value = 'test-room-password';
      }
    });
  }
  await sleep(2500);

  // 0) 发起弹层（原型第 2 屏）：模式卡片存在且可切换
  const b0 = await B.evaluate(() => {
    const f = document.getElementById('watchModeFollow');
    const s = document.getElementById('watchModeShare');
    if (!f || !s) return { ok: false, reason: 'mode cards missing' };
    s.click();
    const modeAfterShare = WATCH.mode;
    f.click();
    return { ok: modeAfterShare === 'share' && WATCH.mode === 'follow', modeAfterShare };
  });
  R['0_发起弹层_模式卡片'] = { 详情: b0, 成功: b0.ok === true };

  // 0% 表示关闭避让；非零值表示说话时保留的节目音量比例。
  const duck = await B.evaluate(() => {
    const video = document.getElementById('video');
    const vol = document.getElementById('vol');
    const oldVol = vol.value;
    const oldPct = duckPct;
    vol.value = '80';
    watchDuckSetPct(0);
    watchDuck(true);
    const off = video.volume;
    watchDuckSetPct(30);
    const reduced = video.volume;
    watchDuck(false);
    const restored = video.volume;
    vol.value = oldVol;
    watchDuckSetPct(oldPct);
    return { off, reduced, restored };
  });
  R['0_背景音关闭避让'] = { 详情: duck, 成功: Math.abs(duck.off - 0.8) < 0.001
    && Math.abs(duck.reduced - 0.24) < 0.001 && Math.abs(duck.restored - 0.8) < 0.001 };

  // A 建房，B 加入
  await A.evaluate(() => { document.getElementById('watchBtn').click(); document.getElementById('watchNick').value = 'A'; document.getElementById('watchCreate').click(); });
  await A.waitForFunction(() => !document.getElementById('watchRoom').hidden, { timeout: 10000 });
  const code = await A.evaluate(() => document.getElementById('watchCodeBig').textContent.trim());
  await B.evaluate((c) => { document.getElementById('watchBtn').click(); document.getElementById('watchNick').value = 'B'; document.getElementById('watchCode').value = c; document.getElementById('watchJoin').click(); }, code);
  await sleep(2000);

  // 1) A 开麦 → A 本地发布音轨（控制已收敛到通话条）
  await A.evaluate(() => document.getElementById('watchBarMic').click());
  await sleep(2500);
  const a1 = await avState(A);
  R['1_A开麦发布'] = { micOn: a1.micOn, localAudio: a1.localAudio, 成功: a1.micOn && a1.localAudio.length > 0 && a1.localAudio.every(p => p.hasTrack && !p.muted) };

  // 2) B 侧应订阅到 A 的音轨（有挂载的 audio 元素且未静音播放）
  await sleep(1500);
  const b2 = await avState(B);
  const bRemoteA = b2.remotes[0] && b2.remotes[0].audio[0];
  R['2_B订阅A音轨'] = { remote: bRemoteA, canPlayback: b2.canPlayback,
    成功: !!bRemoteA && bRemoteA.subscribed && bRemoteA.hasTrack && bRemoteA.attached > 0 };

  // 3) B 开麦 → A 侧订阅到 B 的音轨
  await B.evaluate(() => document.getElementById('watchBarMic').click());
  await sleep(2500);
  const a3 = await avState(A);
  const aRemoteB = a3.remotes[0] && a3.remotes[0].audio[0];
  R['3_B开麦_A订阅'] = { A_remote: aRemoteB, canPlayback: a3.canPlayback,
    成功: !!aRemoteB && aRemoteB.subscribed && aRemoteB.hasTrack };

  // 4) 回声消除：开麦采集端必须带 echoCancellation（跟随模式下两边节目进度有偏差，
  //    没开 AEC 时对方电视里放的节目声会从他的麦克风漏过来，听起来两套声音）
  const a4 = await A.evaluate(() => {
    const room = WATCH.room;
    const pub = Array.from(room.localParticipant.audioTrackPublications.values())[0];
    const s = pub && pub.track && pub.track.mediaStreamTrack
      ? pub.track.mediaStreamTrack.getSettings() : {};
    return { echoCancellation: s.echoCancellation, noiseSuppression: s.noiseSuppression, autoGainControl: s.autoGainControl };
  });
  R['4_回声消除已启用'] = { 采集约束: a4, 成功: a4.echoCancellation === true };

  // 5) A 开摄像头 → B 订阅视频轨且渲染 PiP 小窗（#watchFloat）；B 开摄像头 → A 侧同理
  await A.evaluate(() => document.getElementById('watchBarCam').click());
  await sleep(2500);
  const b5 = await avState(B);
  const bVidA = b5.remotes[0] && b5.remotes[0].video.find(p => p.source === 'camera');
  await B.evaluate(() => document.getElementById('watchBarCam').click());
  await sleep(2500);
  const a5 = await avState(A);
  const aVidB = a5.remotes[0] && a5.remotes[0].video.find(p => p.source === 'camera');
  R['5_摄像头双向_PiP'] = {
    B看A: { pub: bVidA, tiles: b5.tiles, floatTiles: b5.floatTiles },
    A看B: { pub: aVidB, tiles: a5.tiles, floatTiles: a5.floatTiles },
    成功: !!bVidA && bVidA.subscribed && bVidA.hasTrack && bVidA.attached > 0 && b5.floatTiles >= 1
        && !!aVidB && aVidB.subscribed && aVidB.hasTrack && aVidB.attached > 0 && a5.floatTiles >= 2,
  };

  // 6) 双 Room 共享：B 订阅当前代次并在播放区看到画面，允许返回跟随再恢复观看。
  await A.evaluate(() => document.getElementById('watchBarShare').click());
  await sleep(3000);
  const a6 = await avState(A);
  if (a6.screenOn) {
    await B.waitForFunction(() => {
      const video = document.querySelector('#watchSharedDisplay video');
      return video && video.videoWidth > 0 && !document.getElementById('watchSharedDisplay').hidden;
    }, null, {timeout: 15000}).catch(() => {});
    const b6 = await avState(B);
    const bScrA = b6.shareRemote.find(p => p.source === 'screen_share');
    const b6b = await B.evaluate(() => {
      const undo = document.querySelector('.watch-undo button');
      if (!undo) return {ok: false, reason: 'no undo action'};
      window.smokePreviousShareRoom = WATCH.shareControl.room;
      undo.click();
      const afterUndo = document.getElementById('watchSharedDisplay').hidden && !document.getElementById('watchBarShowShare').hidden;
      return {ok: false, afterUndo, generation: WATCH.shareControl.authority?.generation};
    });
    if (b6b.afterUndo) {
      await B.waitForFunction(() => WATCH.shareControl.room === null && !document.getElementById('watchBarShowShare').disabled, null, {timeout: 15000});
      await B.click('#watchBarShowShare');
      await B.waitForFunction(generation => {
        const video = document.querySelector('#watchSharedDisplay video');
        return !document.getElementById('watchSharedDisplay').hidden && video && video.videoWidth > 0 && video.dataset.shareGeneration === String(generation) && WATCH.shareControl.room !== window.smokePreviousShareRoom && WATCH.shareControl.room?.state === 'connected';
      }, b6b.generation, {timeout: 15000});
      b6b.reopened = true;
      b6b.ok = true;
    }
    await A.evaluate(() => document.getElementById('watchBarShare').click());
    await B.waitForFunction(() => !document.querySelector('#watchSharedDisplay video'), null, {timeout: 15000}).catch(() => {});
    const a6stop = await avState(A);
    const b6stop = await avState(B);
    const bScrAfter = b6stop.shareRemote.find(p => p.source === 'screen_share');
    R['6_屏幕共享_共享优先'] = { A_screenOn: true, B侧订阅: bScrA, 自动显示: b6.shareVisible,
      画面宽度: b6.shareVideoWidth, 可撤回toast: b6.undoBox, 主会议共享轨: a6.mainScreen.length,
      停止后_A_tiles: a6stop.tiles, 停止前_A_tiles: a6.tiles, 停止后_B还订阅: !!bScrAfter,
      成功: !!bScrA && bScrA.subscribed && bScrA.hasTrack && b6.shareRoomConnected && b6.shareVisible &&
        b6.shareVideoWidth > 0 && b6.undoBox && a6.mainScreen.length === 0 && !bScrAfter &&
        !b6stop.shareVisible && a6stop.tiles === a6.tiles };
    R['7_共享画面返回与恢复'] = { 详情: b6b, 成功: b6b.ok === true };
  } else {
    R['6_屏幕共享_共享优先'] = { 跳过: '当前环境未成功开启屏幕共享', 成功: process.env.WATCH_REQUIRE_SHARE === '1' ? false : null };
    R['7_共享画面返回与恢复'] = { 跳过: '无共享可验', 成功: process.env.WATCH_REQUIRE_SHARE === '1' ? false : null };
  }

  // 8) 通话条 + PiP 布局（原型第 3 屏）：条常驻、摄像头 tile 浮在 #watchFloat、
  //    房主与普通成员均可使用共享入口。
  const b8 = await avState(B);
  const a8 = await avState(A);
  R['8_通话条与PiP布局'] = {
    B: { barHidden: b8.barHidden, floatTiles: b8.floatTiles, shareBtnHidden: b8.shareBtnHidden },
    A: { barHidden: a8.barHidden, floatTiles: a8.floatTiles, shareBtnHidden: a8.shareBtnHidden },
    成功: !b8.barHidden && b8.startHidden && b8.floatTiles >= 1 && b8.shareBtnHidden === false
        && !a8.barHidden && a8.startHidden && a8.floatTiles >= 1 && a8.shareBtnHidden === false
        && [a8, b8].every(s => s.videoTiles.length >= 2 && s.videoTiles.every(v => v.width >= 100 && v.height >= 60 && v.frames > 0)),
  };

  // 收尾
  await A.evaluate(() => document.getElementById('watchLeave').click());
  await sleep(500);

  const fails = Object.entries(R).filter(([k, v]) => v && v['成功'] === false);
  console.log(JSON.stringify(R, null, 2));
  if (fails.length) { console.error('FAIL assertions: ' + fails.map(f => f[0]).join(', ')); process.exit(1); }
  await browser.close();
})().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
