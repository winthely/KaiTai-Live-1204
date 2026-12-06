'use strict';
/* ===== 顶栏控件矩形上报（仅 App 内）=====
   原生拖动条钉在顶栏整条（x≥80、高 52px），不知道网页哪里有按钮——
   不上报的话顶栏按钮（预约/录制/设置/一起看等）的点击全被拖动条吃掉。
   这里把 header 内可交互元素的矩形推给原生，DragStripView.hitTest 命中即穿透，
   空白处才拖窗口。坐标系：AppKit 左下原点，y = innerHeight - cssY - cssH */
function sendHeaderControls() {
  if (!nativeBridge || !nativeBridge.postMessage) return;
  const H = window.innerHeight;
  const rects = [];
  document.querySelectorAll('header button, header input, header select, header [role="button"], header .volwrap')
    .forEach((el) => {
      if (el.hidden || el.offsetParent === null) return;   // 隐藏态（如全屏 UI 隐藏）不上报
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      rects.push({ x: r.x, y: H - r.y - r.height, w: r.width, h: r.height });
    });
  nativeBridge.postMessage({ action: 'headerrects', rects }).catch(() => {});
}
let headerSendTimer = null;
const sendHeaderControlsSoon = () => {
  clearTimeout(headerSendTimer);
  headerSendTimer = setTimeout(sendHeaderControls, 120);
};
function setupHeaderHitTest() {
  try {
    if (!nativeBridge) return;
    window.addEventListener('resize', sendHeaderControlsSoon);
    window.addEventListener('load', () => sendHeaderControlsSoon());
    // 全屏模式 body class 切换（fs-mode/fs-idle）会显隐顶栏 UI —— class 一变就重发
    new MutationObserver(sendHeaderControlsSoon).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    setTimeout(sendHeaderControls, 800);    // 首屏布局稳定后
    setTimeout(sendHeaderControls, 2500);   // 字体/晚到元素兜底
  } catch (e) {
    nativeBridge && nativeBridge.postMessage({ action: 'jslog', msg: 'setupHeaderHitTest: ' + e.message });
  }
}
setupHeaderHitTest();

/* ===== 一起看（LiveKit 房间：房主切台全员跟随 + 文字聊天 + 语音连麦） =====
   服务端只签 token（watch-svc @101.132.78.110:7882），聊天/切台同步全走
   LiveKit DataChannel（零自建 WS），语音走 getUserMedia（App 内 127.0.0.1
   是 secure context，直接可用）。SDK 已本地化 web/vendor/livekit-client.umd.js */
const WATCH = {
  // 公网托管版（https://watch.wusi321.top）走同源 nginx 反代 /api → watch-svc，
  // 避开 https 页面调 http 接口的 mixed content；App/本地环境仍直连 ECS http 接口
  api: window.KAITAI_WATCH_SERVICE && window.KAITAI_WATCH_SERVICE.enabled
    ? window.KAITAI_WATCH_SERVICE.api : (location.protocol === 'https:' ? '' : 'http://101.132.78.110:7882'),
  joined: false, connecting: false, isHost: false, room: null,
  code: '', identity: '', hostIdentity: '', micOn: false,
  camOn: false, screenOn: false,
  tiles: {},           // trackSid → 视频小窗元素（本端+远端统一管）
  screenTrack: null,   // 当前共享的本地视频轨（停止时用）
  shareEl: null,       // 「本应用」共享时的隐藏播放元素
  shareKind: '',       // app | win | desk
  followName: '', followUrl: '', autoFollow: true,   // 成员侧：房主在看什么 + 是否自动跟上
  mode: 'follow',        // 房间模式：follow=跟随切台 / share=屏幕共享（服务端权威）
  delegated: false,      // 共享模式：房间连接已交给独立会议窗口，本机只保留回接信息
  _token: '', _ws: '', _hostKey: '',   // 房主凭证仅用于新服务，不放进邀请链接
  _session: null,
  shareControl: null, shareMemberId: '', sharePending: false, shareViewPending: null,
};
let watchMeetingTimer = 0;   // 会议窗口存活的轮询定时器
let watchMeetingStartedAt = 0, watchMeetingHeartbeatSeen = false;
let watchDelegating = false;

/* 房间模式文案：跟随=房主切台全员跟随；共享=房主推画面全员观看（原型屏3/4） */
function watchUpdateModeSub() {
  const el = $('watchModeSub');
  if (el) el.textContent = WATCH.mode === 'share'
    ? '成员（房主共享画面，全员观看）'
    : '成员（房主切台，全员跟随）';
}

async function watchApi(path, body) {
  const r = await fetch(WATCH.api + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const error = new Error(j.error || ('HTTP ' + r.status));
    error.status = r.status;
    throw error;
  }
  return j;
}

function watchChatLine(from, text, mine) {
  const box = $('watchChat');
  const d = document.createElement('div');
  d.className = 'watch-chat-line' + (mine ? ' mine' : '');
  d.innerHTML = '<b></b><span></span>';
  d.querySelector('b').textContent = from;
  d.querySelector('span').textContent = text;
  box.appendChild(d);
  box.scrollTop = box.scrollHeight;
}

function watchSendRaw(obj) {
  const room = WATCH.room;
  if (!room && WATCH.delegated && nativeBridge && WATCH.isHost &&
      ['switch', 'now', 'position', 'live-position'].includes(obj.t)) {
    return nativeBridge.postMessage({action:'watch-win', op:'relay', message:obj}).then(result => {
      if (!result || !result.ok) throw new Error('会议窗口未接收播放控制');
    });
  }
  if (!room) return Promise.reject(new Error('房间未连接'));
  try {
    return room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(obj)), { reliable: true });
  } catch (e) { return Promise.reject(e); }
}

// Progress correction requires a comparable source and explicit timing data;
// never infer a live programme time from duration or channel name alone.
let watchPositionTimer = null, watchPositionSequence = 0, watchLastPositionSequence = -1, watchPositionSending = false, watchLiveNoticeKey = '';
function watchKnownFileVod(url) {
  return /\.(?:mp4|m4v|webm|mov)(?:[?#]|$)/i.test(url || '');
}
function watchHlsDetails() {
  const hls = state.hls;
  return hls && hls.levels && hls.levels[hls.currentLevel] && hls.levels[hls.currentLevel].details;
}
function watchLiveProgramTime(details, position) {
  if (!details || details.live !== true || !details.hasProgramDateTime || !Array.isArray(details.fragments)) return null;
  for (const frag of details.fragments) {
    if (!frag || !Number.isFinite(frag.start) || !Number.isFinite(frag.duration) || frag.duration <= 0 ||
        !Number.isFinite(frag.programDateTime)) continue;
    if (position >= frag.start && position < frag.start + frag.duration)
      return frag.programDateTime + (position - frag.start) * 1000;
  }
  return null;
}
function watchLivePositionForTime(details, programTime) {
  if (!details || details.live !== true || !details.hasProgramDateTime || !Array.isArray(details.fragments)) return null;
  for (const frag of details.fragments) {
    if (!frag || !Number.isFinite(frag.start) || !Number.isFinite(frag.duration) || frag.duration <= 0 ||
        !Number.isFinite(frag.programDateTime)) continue;
    const offset = (programTime - frag.programDateTime) / 1000;
    if (offset >= 0 && offset < frag.duration) return frag.start + offset;
  }
  return null;
}
function watchLiveNotice(key) {
  if (watchLiveNoticeKey === key) return;
  watchLiveNoticeKey = key;
  toast('当前线路暂无法确认相同节目时间，播放进度可能不同步');
}
function watchBrowserVodPosition(allowEnded = false) {
  const video = $('video');
  if (mpvOn || !state.current || !video || (video.paused && !(allowEnded && video.ended)) || video.readyState < 1 ||
      !Number.isFinite(video.duration) || video.duration <= 0 || !video.seekable.length) return null;
  const url = state.current.url || '';
  if (/\.m3u8(?:[?#]|$)/i.test(url)) {
    const details = watchHlsDetails();
    if (!details || details.live !== false) return null;
  } else if (!watchKnownFileVod(url)) return null;
  return video;
}
async function watchBroadcastPosition() {
  if (watchPositionSending || !(WATCH.joined || WATCH.delegated) || !WATCH.isHost || !state.current ||
      !(window.KAITAI_WATCH_SERVICE && window.KAITAI_WATCH_SERVICE.enabled)) return;
  const source = state.current, room = WATCH.room;
  watchPositionSending = true;
  try {
    const isHls = /\.m3u8(?:[?#]|$)/i.test(source.url || '');
    if (isHls) {
      const video = $('video'), details = mpvOn ? null : watchHlsDetails();
      if (mpvOn || (video && !video.paused && video.readyState >= 2 && (!details || details.live === true))) {
        const programTime = !mpvOn && details ? watchLiveProgramTime(details, video.currentTime) : null;
        if ((WATCH.joined || WATCH.delegated) && WATCH.isHost && WATCH.room === room && state.current === source)
          await watchSendRaw({t:'live-position',channel:source.name,url:source.url,
            available:programTime !== null,programTime,sequence:++watchPositionSequence});
        return;
      }
    }
    if (!isHls && !watchKnownFileVod(source.url)) {
      await watchSendRaw({t:'live-position',channel:source.name,url:source.url,
        available:false,programTime:null,sequence:++watchPositionSequence});
      return;
    }
    let seconds;
    if (mpvOn) {
      if (!watchKnownFileVod(source.url)) return;
      const result = await mpvCall('watch-position', {url:resolvePlayUrl(source.url)});
      if (!result || !result.ok || result.paused) return;
      seconds = result.seconds;
    } else {
      const video = watchBrowserVodPosition();
      if (!video) return;
      seconds = video.currentTime;
    }
    if (!(WATCH.joined || WATCH.delegated) || !WATCH.isHost || WATCH.room !== room || state.current !== source || !Number.isFinite(seconds)) return;
    await watchSendRaw({t:'position', channel:source.name, url:source.url,
      seconds, sequence:++watchPositionSequence});
  } catch (_) { /* the next periodic update retries */ }
  finally { watchPositionSending = false; }
}
function watchApplyLivePosition(m) {
  if (!(WATCH.joined || WATCH.delegated) || WATCH.isHost || !WATCH.autoFollow || !$('watchSharedDisplay').hidden || !state.current ||
      typeof m.channel !== 'string' || !m.channel || normName(m.channel) !== normName(state.current.name) ||
      typeof m.url !== 'string' || typeof m.available !== 'boolean' ||
      !Number.isSafeInteger(m.sequence) || m.sequence <= watchLastPositionSequence) return;
  if (m.available && !Number.isFinite(m.programTime)) return;
  watchLastPositionSequence = m.sequence;
  if (m.url !== state.current.url || !m.available || mpvOn) { watchLiveNotice(state.current.url); return; }
  const video = $('video'), details = watchHlsDetails();
  if (!video || video.paused || video.readyState < 2 || !video.seekable.length) return;
  const target = watchLivePositionForTime(details, m.programTime);
  if (target === null || target < video.seekable.start(0) || target > video.seekable.end(video.seekable.length - 1)) {
    watchLiveNotice(state.current.url); return;
  }
  watchLiveNoticeKey = '';
  if (Math.abs(video.currentTime - target) < 2) return;
  try { video.currentTime = target; } catch (_) { watchLiveNotice(state.current.url); }
}
async function watchApplyPosition(m) {
  if (!(WATCH.joined || WATCH.delegated) || WATCH.isHost || !WATCH.autoFollow ||
      !$('watchSharedDisplay').hidden || !state.current ||
      m.channel !== state.current.name || m.url !== state.current.url ||
      !Number.isSafeInteger(m.sequence) || m.sequence <= watchLastPositionSequence ||
      !Number.isFinite(m.seconds) || m.seconds < 0) return;
  watchLastPositionSequence = m.sequence;
  const source = state.current, room = WATCH.room;
  if (mpvOn) {
    if (!watchKnownFileVod(source.url)) return;
    const url = resolvePlayUrl(source.url);
    const result = await mpvCall('watch-position', {url});
    if (!result || !result.ok || result.paused || !Number.isFinite(result.seconds) ||
        !Number.isFinite(result.duration) || m.seconds > result.duration ||
        Math.abs(result.seconds - m.seconds) < 2 || WATCH.room !== room || state.current !== source ||
        !(WATCH.joined || WATCH.delegated) || !WATCH.autoFollow || !$('watchSharedDisplay').hidden ||
        m.sequence !== watchLastPositionSequence) return;
    await mpvCall('watch-seek', {url, seconds:m.seconds});
    return;
  }
  const video = watchBrowserVodPosition(true);
  if (!video) return;
  const end = video.seekable.end(video.seekable.length - 1);
  const start = video.seekable.start(0);
  if (m.seconds < start || m.seconds > end) return;
  const wasEnded = video.ended;
  if (!wasEnded && Math.abs(video.currentTime - m.seconds) < 2) return;
  try {
    video.currentTime = m.seconds;
    if (wasEnded) video.play().catch(() => toast('点一下播放以继续跟随房主'));
  } catch (_) { /* the source may cease to be seekable */ }
}

/* 房主切台广播：playChannel 挂钩（跟随者收到后按名字找到频道播放）。
   带 url 是为了让成员优先用「房主同款线路」——同名频道聚合了多条线路，
   成员本地第一条线路可能已失效（地域/运营商差异），对齐房主线可播率最高 */
function watchBroadcastSwitch(name) {
  if ((WATCH.joined || WATCH.delegated) && WATCH.isHost) {
    watchSendRaw({ t: 'switch', channel: name, url: state.current ? state.current.url : '' })
      .catch(e => toast('切台同步失败：' + e.message));
  }
}
window.__watchMeetingControl = function (message) {
  if (!WATCH.delegated || WATCH.isHost || !message || typeof message !== 'object') return false;
  if (message.t === 'switch' || message.t === 'now') {
    if (typeof message.channel !== 'string' || message.channel.length > 256 ||
        (message.url != null && (typeof message.url !== 'string' || message.url.length > 4096))) return false;
    watchFollowSwitch(message.channel, message.url || '');
  } else if (message.t === 'position') watchApplyPosition(message).catch(() => {});
  else if (message.t === 'live-position') watchApplyLivePosition(message);
  else return false;
  return true;
};
/* 同名频道候选线路：跨聚合 entry 按 normName 收集（与 renderSrcSwitch 同配方） */
function watchCandidates(name) {
  return state.aggregated
    .filter((a) => normName(a.name) === normName(name))
    .flatMap((a) => a.items);
}
/* 挑线路：优先房主同款 url，其次跳过已失败的线路，实在没有就硬上第一条 */
function watchPickRoute(cands, hostUrl) {
  if (hostUrl) {
    const same = cands.find((it) => it.ch.url === hostUrl);
    if (same) return same;
  }
  const failed = state.failedUrls || new Set();
  return cands.find((it) => !failed.has(it.ch.url)) || cands[0];
}
/* 记住房主在看什么（进房/切台都更新），面板「跟随」区据此渲染 */
function watchSetFollow(name, url) {
  WATCH.followName = name || '';
  WATCH.followUrl = url || '';
  watchRenderFollow();
}
/* App 本机中继线路（央视频 /ysp/<台>.m3u8，相对或 127.0.0.1 写法）。
   网页端不跳过——resolvePlayUrl 会把它映射到远程 akira 中继照常播放，
   这里只负责在网页端跟随时说明一句去向。 */
function watchIsRelayLine(url) {
  const path = String(url || '').split('?')[0];
  return /^\/ysp\/[a-z0-9]+\.m3u8$/.test(path)
    || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/ysp\/[a-z0-9]+\.m3u8$/.test(path);
}

function watchFollowSwitch(name, url) {
  const cands = watchCandidates(name);
  if (!cands.length) { toast('没有找到房主在看的频道：' + name); return; }
  const sameAsBefore = WATCH.followName && normName(WATCH.followName) === normName(name);
  const already = state.current && normName(state.current.name) === normName(name);
  watchSetFollow(name, url);
  if (!WATCH.autoFollow) {
    if (!already) toast('房主切台：' + name + '（自动跟随已关，面板里可手动跟上）');
    return;
  }
  // 已经在看这个台：保留自己选的线路不换——同台不同线画面内容一致，
  // 成员手动选好的线路不该被房主的广播打回（路线 2/3 可用性的关键）。
  // 重复收到的 now（握手+盲推双通道）走静默分支，不重复弹提示
  if (already) {
    if (!sameAsBefore) toast('房主也切到 ' + name + '，与你正在看的一致');
    return;
  }
  const it = watchPickRoute(cands, url);
  if (!mpvOn && watchIsRelayLine(it.ch.url)) {
    // 网页端经远程 akira 中继播放（resolvePlayUrl 负责映射），提示去向
    toast('「' + name + '」是 App 线路，网页端经远程中继播放（画质以 App 内最佳）');
  }
  playChannel(it.ch, it.src);
  watchRenderFollow();   // 起播后刷新线路高亮（渲染发生在 playChannel 之前，选中态会落空）
  toast('跟随房主切台：' + name);
}

function watchRenderMembers() {
  const room = WATCH.room;
  if (!room) return;
  const box = $('watchMembers');
  box.innerHTML = '';
  const add = (name, host) => {
    const d = document.createElement('div');
    d.className = 'watch-member' + (host ? ' is-host' : '');
    d.textContent = name + (host ? '（房主）' : '');
    box.appendChild(d);
  };
  add(WATCH.identity, WATCH.isHost);
  for (const p of room.remoteParticipants.values()) add(p.identity, p.identity.endsWith('·房主'));
  watchSyncBar();   // 通话条成员数同步
}

/* 跟随区渲染：房主在看什么 + 同台可选线路（成员手动换线不打断跟随关系）。
   线路按钮配方与播放器信息条 renderSrcSwitch 一致：源名 + 画质标签，重名编号 */
function watchRenderFollow() {
  const sec = $('watchFollowSec');
  const box = $('watchFollow');
  const routesBox = $('watchRoutes');
  if (!sec || !box || !routesBox) return;
  const show = WATCH.joined && !WATCH.isHost && !!WATCH.followName;
  sec.hidden = !show;
  box.hidden = !show;
  routesBox.hidden = !show;
  $('watchFollowAuto').textContent = WATCH.autoFollow ? '自动跟随：开' : '自动跟随：关';
  $('watchFollowAuto').classList.toggle('on', WATCH.autoFollow);
  if (!show) return;
  $('watchFollowName').textContent = WATCH.followName;
  const cands = watchCandidates(WATCH.followName);
  routesBox.innerHTML = '';
  const labelCount = {};
  cands.forEach((it) => {
    let label = it.src.name;
    const q = qualTag(it.ch.name);
    if (q) label += ' · ' + q;
    if (labelCount[label]) { labelCount[label] += 1; label += ' ' + labelCount[label]; }
    else labelCount[label] = 1;
    const b = document.createElement('button');
    b.className = 'watch-route' + (state.current && state.current.url === it.ch.url ? ' on' : '');
    b.textContent = label;
    b.title = '切换到「' + it.src.name + '」的线路：' + it.ch.url;
    b.addEventListener('click', () => {
      playChannel(it.ch, it.src);   // 手动选线：重置失败记录（auto=false），跟随关系保留
      watchRenderFollow();
      toast('已切换线路：' + label);
    });
    routesBox.appendChild(b);
  });
  routesBox.hidden = cands.length < 2;   // 只有一条线路时不显示换线区
}

/* 手动「跟上」：自动跟随关了也能点一下同步到房主当前频道 */
function watchGoFollow() {
  if (!WATCH.followName) { toast('房主还没开播'); return; }
  const cands = watchCandidates(WATCH.followName);
  if (!cands.length) { toast('没有找到房主在看的频道：' + WATCH.followName); return; }
  const it = watchPickRoute(cands, WATCH.followUrl);
  const relayNote = !mpvOn && watchIsRelayLine(it.ch.url)
    ? '（App 线路，网页端经远程中继播放）' : '';
  playChannel(it.ch, it.src);
  watchRenderFollow();
  toast('已跟上房主：' + WATCH.followName + relayNote);
}

function watchToggleAutoFollow() {
  WATCH.autoFollow = !WATCH.autoFollow;
  watchRenderFollow();
  toast(WATCH.autoFollow ? '自动跟随已开（房主切台你会跟着切）' : '自动跟随已关（切台只提示，不打扰你选台）');
}

function watchSetRoomUI(on, resetMedia = true) {
  $('watchLobby').hidden = on;
  $('watchRoom').hidden = !on;
  if (resetMedia) {
    const dm = $('watchMic');
    if (dm) { dm.textContent = '开麦克风'; dm.classList.toggle('on', false); }
    WATCH.micOn = false;
    const camBtn = $('watchCam');
    if (camBtn) { camBtn.textContent = '开摄像头'; camBtn.classList.toggle('on', false); }
    WATCH.camOn = false; WATCH.screenOn = false;
    WATCH.screenTrack = null; WATCH.shareEl = null; WATCH.shareKind = '';
    watchUpdateShareButtons();
    watchClearTiles();
  }
  watchSyncBar();
  // 通话条 / PiP 浮层随房间状态显隐（原型第 3 屏：通话是伴随态，不占页面）
  const bar = $('watchBar');
  if (bar) bar.hidden = !on;
  const start = $('watchStart');
  if (start) start.hidden = on;
  if (!on) {
    const fl = $('watchFloat');
    if (fl) { fl.innerHTML = ''; fl.hidden = true; }
    watchRenderFollow();   // 回大厅态：跟随区收起
  }
}

/* 通话条状态同步：抽屉按钮与条上按钮双向一致 */
function watchSyncBar() {
  const bar = $('watchBar');
  const mic = $('watchBarMic');
  const cam = $('watchBarCam');
  const share = $('watchBarShare');
  if (WATCH.delegated) {
    // 会议窗口接管中：主程序只留提示 + 离开，麦克风/摄像头/共享全在窗口里操作
    if (bar) bar.hidden = false;
    if (mic) mic.hidden = true;
    if (cam) cam.hidden = true;
    if (share) {
      share.hidden = false;
      share.disabled = true;
      share.textContent = '🖥 会议窗口接管中';
      share.classList.add('on');
    }
    const mem = $('watchBarMembers');
    if (mem) mem.textContent = '👥 房间 ' + WATCH.code + ' · 节目照常播放';
    return;
  }
  if (share) share.disabled = false;
  if (share) {
    const active = WATCH.screenOn;
    share.textContent = active ? '■ 停止共享' : '🖥 共享';
    share.classList.toggle('on', active);
    share.hidden = false;
    share.disabled = !WATCH.shareControl || WATCH.sharePending;
  }
  if (mic) { mic.hidden = false; mic.textContent = WATCH.micOn ? '🎙 关麦' : '🎙 开麦'; mic.classList.toggle('on', WATCH.micOn); }
  if (cam) { cam.hidden = false; cam.textContent = WATCH.camOn ? '📷 关' : '📷'; cam.classList.toggle('on', WATCH.camOn); }
  const mem = $('watchBarMembers');
  if (mem && WATCH.room) {
    const names = [WATCH.identity + (WATCH.isHost && !WATCH.identity.endsWith('·房主') ? '（房主）' : '')]
      .concat(Array.from(WATCH.room.remoteParticipants.keys()));
    mem.textContent = '👥 ' + names.length + ' · ' + names.join('、');
  }
}

/* 视频小窗分三类（原型第 3/6/11 屏）：
   - App 内摄像头（本端+远端）→ #watchFloat：浮在节目画面右上角，可拖拽（跟随模式 PiP，屏3）
   - 网页端摄像头 → #watchFilm 底部胶片条（屏11 FocusLayout：点小放大，共享自动占主位）
   - 屏幕共享 → 抽屉 watchStage：整宽；点它放大到主屏（watchToggleFocus）
   屏幕共享用 contain 保证完整画面 */
let watchFilmEl = null;
function watchFilm() {
  if (watchFilmEl) return watchFilmEl;
  const sc = $('screen');
  if (!sc) return null;
  watchFilmEl = document.createElement('div');
  watchFilmEl.id = 'watchFilm';
  // 全屏按钮（屏11规则5）：网页端全屏 #screen，胶片条作为 overlay 仍在
  const fs = document.createElement('button');
  fs.className = 'watch-film-fs';
  fs.textContent = '⛶';
  fs.title = '全屏';
  fs.addEventListener('click', (e) => {
    e.stopPropagation();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else sc.requestFullscreen && sc.requestFullscreen().catch(() => {});
  });
  watchFilmEl.appendChild(fs);
  // 收起按钮（屏12）：共享全屏时胶片条收成只露名字的细条
  const cl = document.createElement('button');
  cl.className = 'watch-film-fs';
  cl.textContent = '⇤';
  cl.title = '收起大窗 / 展开';
  cl.addEventListener('click', (e) => {
    e.stopPropagation();
    watchFilmEl.classList.toggle('collapsed');
    cl.textContent = watchFilmEl.classList.contains('collapsed') ? '⇥' : '⇤';
  });
  watchFilmEl.appendChild(cl);
  sc.appendChild(watchFilmEl);
  return watchFilmEl;
}
function watchFilmSync() {
  if (!watchFilmEl) return;
  const has = watchFilmEl.querySelectorAll('.watch-tile').length > 0;
  watchFilmEl.hidden = !has;   // 屏11规则3：没有视频时胶片条整排隐藏
}
function watchAddTile(track, participant, isLocal) {
  if (WATCH.tiles[track.sid]) return;
  const isScreen = track.source === 'screen_share';
  const webCam = !isScreen && !nativeBridge;   // 网页端摄像头 → 胶片条
  const stage = $(isScreen ? 'watchStage' : (webCam ? null : 'watchFloat')) || (webCam ? watchFilm() : null);
  if (!stage) return;
  const tile = document.createElement('div');
  tile.className = 'watch-tile' + (isScreen ? ' screen' : '');
  const v = document.createElement('video');
  v.autoplay = true; v.playsInline = true;
  if (isLocal) v.muted = true;
  track.attach(v);
  const label = document.createElement('div');
  label.className = 'watch-tile-label';
  label.textContent = (isLocal ? '我' : (participant && participant.identity) || '成员')
    + (isScreen ? ' · 屏幕' : ' · 摄像头');
  tile.appendChild(v);
  tile.appendChild(label);
  stage.appendChild(tile);   // 本端后发布，自然排在胶片条最后（屏11规则4：我=最后一个 tile）
  stage.hidden = false;
  tile._home = stage;
  WATCH.tiles[track.sid] = tile;
  watchFilmSync();
  // 屏幕共享可点击放大（原型第 6 屏：共享=主屏）；网页端摄像头点小放大（屏11 FocusLayout）
  if (isScreen && !isLocal) {
    tile.title = '点击放大到主屏';
    tile.addEventListener('click', () => watchToggleFocus(track.sid));
  } else if (webCam) {
    tile.title = '点击放大';
    tile.addEventListener('click', () => watchToggleFocus(track.sid));
  } else {
    watchMakeDraggable(tile);   // App 内摄像头小窗可拖到画面任意位置（屏3）
  }
}

/* PiP 拖拽：pointer 事件拖动 tile（容器 #watchFloat 在 #screen 内绝对定位） */
function watchMakeDraggable(tile) {
  const box = $('watchFloat');
  if (!box) return;
  tile.addEventListener('pointerdown', (e) => {
    if (e.target.tagName === 'VIDEO') { /* 画面上按住也允许拖 */ }
    const screen = $('screen');
    const sr = screen.getBoundingClientRect();
    const tr = tile.getBoundingClientRect();
    const offX = e.clientX - tr.left, offY = e.clientY - tr.top;
    tile.classList.add('dragging');
    tile.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const x = Math.min(Math.max(ev.clientX - sr.left - offX, 0), sr.width - tr.width);
      const y = Math.min(Math.max(ev.clientY - sr.top - offY, 0), sr.height - tr.height);
      tile.style.left = x + 'px';
      tile.style.top = y + 'px';
    };
    const up = () => {
      tile.removeEventListener('pointermove', move);
      tile.removeEventListener('pointerup', up);
      tile.removeEventListener('pointercancel', up);
    };
    tile.addEventListener('pointermove', move);
    tile.addEventListener('pointerup', up);
    tile.addEventListener('pointercancel', up);
  });
}

/* ===== 说话降背景音 =====
   ducked=true → 节目音量降到用户设定比例（背景音滑杆，默认 30%，0%=关闭避让）；
   内嵌 mpv 与网页 <video> 都走 #vol 滑杆的当前值做基准。 */
let watchDucked = false;
/* 避让深度（百分比），用户可调，持久化 */
let duckPct = parseInt(localStorage.getItem('watch_duck_pct') || '30', 10);
if (isNaN(duckPct) || duckPct < 0 || duckPct > 100) duckPct = 30;
function watchDuckSetPct(p) {
  duckPct = Math.max(0, Math.min(100, p | 0));
  try { localStorage.setItem('watch_duck_pct', String(duckPct)); } catch (e) {}
  applyWatchDuck();
}
function watchDuck(on) {
  if (on === watchDucked) return;
  // 正在全屏看共享（对方声音就是主角）时不避让
  if (on && watchFocusSid) return;
  watchDucked = on;
  applyWatchDuck();
}
/* 用户拖音量滑杆时也保持避让比例（override：改完滑杆立即按新基准重算） */
function applyWatchDuck() {
  const base = parseInt(($('vol') && $('vol').value) || '100', 10);
  const v = watchDucked && duckPct > 0 ? Math.round(base * duckPct / 100) : base;
  if (mpvOn) mpvCall('volume', { value: v });
  const video = $('video');
  if (video) video.volume = v / 100;
}

/* 共享放大层：把屏幕共享 tile 提升为覆盖主播放区的大窗。
   抽屉收起大窗不影响——大窗 fixed 定位，收起抽屉后依然可见（原型「主屏唯一」规则）。
   auto 路径（房主开共享自动切）会暂停本机节目、给可撤回 toast；
   手动点 tile 放大不暂停节目。 */
let watchFocusBox = null, watchFocusSid = '';
let watchFocusAutoSid = '';      // 自动放大中的共享（用于撤销/恢复语义）
let watchProgramAutoPaused = false;  // 我们是否替用户暂停过节目（只恢复自己暂停的）

/* 暂停/恢复本机节目：内嵌 mpv 与网页 <video> 走同一个暂停按钮（50-bindings） */
function watchProgramSetPaused(wantPaused) {
  const btn = $('pause');
  if (!btn || btn.disabled) return false;
  const video = $('video');
  const cur = mpvOn ? mpvPaused : (video ? video.paused : true);
  if (cur === wantPaused) return false;
  btn.click();
  return true;
}

/* 可撤回 toast：共享自动切换时给 6 秒反悔窗口 */
let watchUndoBox = null, watchUndoTimer = 0;
function watchUndoToast(text, onUndo) {
  if (watchUndoBox) { watchUndoBox.remove(); watchUndoBox = null; }
  clearTimeout(watchUndoTimer);
  const d = document.createElement('div');
  d.className = 'watch-undo';
  const span = document.createElement('span');
  span.textContent = text;
  const b = document.createElement('button');
  b.textContent = '返回跟随';
  b.addEventListener('click', () => { clearTimeout(watchUndoTimer); d.remove(); watchUndoBox = null; onUndo(); });
  d.appendChild(span); d.appendChild(b);
  document.body.appendChild(d);
  watchUndoBox = d;
  watchUndoTimer = setTimeout(() => { d.remove(); watchUndoBox = null; }, 6000);
}

/* 撤销自动切换：收起共享、恢复节目（若是我们暂停的）、不再对这个共享自动切换 */
function watchUndoAutoFocus() {
  const sid = watchFocusAutoSid;
  watchFocusAutoSid = '';
  if (watchFocusSid === sid) watchUnfocus();
  if (watchProgramAutoPaused) {
    watchProgramAutoPaused = !watchProgramSetPaused(false);
  }
}

function watchToggleFocus(sid) {
  if (watchFocusSid === sid) { watchUnfocus(); return; }
  watchUnfocus();
  const tile = WATCH.tiles[sid];
  if (!tile) return;
  const box = document.createElement('div');
  box.className = 'watch-focus';
  const bar = document.createElement('div');
  bar.className = 'watch-focus-bar';
  const name = tile.querySelector('.watch-tile-label');
  bar.textContent = (name ? name.textContent : '屏幕共享') + ' · 点击画面或 ✕ 收起';
  const x = document.createElement('button');
  x.className = 'watch-focus-x'; x.textContent = '✕'; x.title = '收起';
  x.addEventListener('click', (e) => { e.stopPropagation(); watchUnfocus(); });
  bar.appendChild(x);
  box.appendChild(bar);
  box.appendChild(tile);            // 整个 tile（含 <video>）搬进来，播放不中断
  box.addEventListener('click', watchUnfocus);
  document.body.appendChild(box);
  watchFocusBox = box; watchFocusSid = sid;
  tile.classList.add('focused');
}
function watchUnfocus() {
  if (!watchFocusBox) return;
  const tile = watchFocusBox.querySelector('.watch-tile');
  const home = (tile && tile._home) || $('watchStage');
  if (tile && home) { home.appendChild(tile); home.hidden = false; tile.classList.remove('focused'); }
  watchFocusBox.remove();
  watchFocusBox = null; watchFocusSid = '';
  watchFilmSync();
  // 用户手动收起"自动切换"的共享 → 等同撤销：恢复节目，且本共享不再自动切换
  if (watchFocusAutoSid && watchProgramAutoPaused) {
    watchProgramAutoPaused = !watchProgramSetPaused(false);
  }
  watchFocusAutoSid = '';
}
function watchRemoveTile(trackSid) {
  if (watchFocusSid === trackSid) watchUnfocus();   // 放大态下轨道没了：先收回再删
  const tile = WATCH.tiles[trackSid];
  if (tile) { tile.remove(); delete WATCH.tiles[trackSid]; }
  for (const id of ['watchStage', 'watchFloat']) {
    const stage = $(id);
    if (stage && stage.id !== 'watchFloat' && !Object.keys(WATCH.tiles).length) stage.hidden = true;
  }
  const fl = $('watchFloat');
  if (fl && !fl.querySelector('.watch-tile')) fl.hidden = true;
  watchFilmSync();
}
function watchClearTiles() {
  Object.keys(WATCH.tiles).forEach(watchRemoveTile);
}

function watchReset(msg) {
  clearInterval(watchPositionTimer); watchPositionTimer = null;
  watchPositionSequence = 0; watchLastPositionSequence = -1; watchLiveNoticeKey = '';
  const shareControl = WATCH.shareControl;
  WATCH.shareControl = null;
  WATCH.shareMemberId = '';
  WATCH.shareViewPending = null;
  watchSharedSuppressed = false;
  watchSuppressedGeneration = null;
  if (shareControl) shareControl.close().catch(e => toast('共享清理失败：' + e.message));
  try { WATCH.room && WATCH.room.disconnect(); } catch (e) {}
  watchStopMicTest(); watchStopCamTest();
  watchUnfocus();
  watchFocusAutoSid = ''; watchProgramAutoPaused = false;
  if (watchUndoBox) { watchUndoBox.remove(); watchUndoBox = null; }
  clearTimeout(watchUndoTimer);
  WATCH.joined = false; WATCH.isHost = false; WATCH.room = null;
  WATCH.code = ''; WATCH.identity = ''; WATCH.hostIdentity = ''; WATCH.micOn = false;
  WATCH.followName = ''; WATCH.followUrl = '';   // 离开房间即脱离跟随
  WATCH._key = ''; WATCH._hostKey = ''; WATCH.e2eeOn = false;
  WATCH._session = null;
  watchRefreshInvite();
  WATCH.delegated = false; clearTimeout(watchMeetingTimer);
  watchDucked = false; applyWatchDuck();   // 退出房间恢复背景音
  watchSetRoomUI(false);
  if (msg) toast(msg);
}

/* ===== 共享模式 · 独立会议窗口（原型屏4，腾讯会议式）
 * 房主选「共享我的屏幕」建房（或跟随房中点通话条「共享」升级）后：
 * 原生弹独立「一起看」窗口（meeting.html，LiveKit 连接只在窗口里），
 * 主程序让位断开房间连接、继续播节目；窗口心跳 /api/meeting，
 * 主程序轮询 /api/room，窗口关了（或心跳超时 10s）自动以房主身份回接。 */
function watchHostNick() {
  return (WATCH.identity || '房主').replace(/·房主$/, '') || '房主';
}

async function watchDelegateToMeeting() {
  if (watchDelegating) return false;
  if (!nativeBridge || !WATCH.code || !WATCH._token || !WATCH._session || !WATCH.shareControl) {
    toast('当前房间缺少安全会话，无法打开会议窗口');
    return false;
  }
  if (WATCH.sharePending || WATCH.shareControl.starting || WATCH.shareControl.stopping) {
    toast('共享操作尚未完成，请稍后再打开会议窗口');
    return false;
  }
  const info = { ...WATCH._session, code: WATCH.code, token: WATCH._token, wsUrl: WATCH._ws,
    key: WATCH._key, hostKey: WATCH._hostKey, mode: WATCH.mode, isHost: WATCH.isHost,
    hostIdentity: WATCH.hostIdentity };
  const oldControl = WATCH.shareControl;
  const oldRoom = WATCH.room;
  watchDelegating = true;
  try {
    await oldControl.close();
    WATCH.shareControl = null;
    WATCH.delegated = true;
    WATCH.joined = false;
    await oldRoom.disconnect();
    WATCH.room = null;
    const result = await nativeBridge.postMessage({ action: 'watch-win', op: 'open-secure',
      url: location.origin + '/meeting.html', context: info });
    if (!result || !result.ok) throw new Error('原生窗口未接受交接');
  } catch (e) {
    if (!WATCH.joined) {
      try { await watchConnect(info); WATCH.delegated = false; }
      catch (resumeError) { watchDelegating = false; toast('会议窗口打开失败，回接房间失败：' + resumeError.message); return false; }
    } else if (WATCH.shareControl === oldControl && oldControl.closed) {
      watchSetupShareControl(info, oldRoom);
    }
    toast('会议窗口打开失败：' + e.message);
    watchDelegating = false;
    return false;
  }
  watchMeetingStartedAt = Date.now();
  watchMeetingHeartbeatSeen = false;
  WATCH.micOn = false; WATCH.camOn = false; WATCH.screenOn = false;
  watchClearTiles();
  watchUnfocus(); watchFocusAutoSid = ''; watchProgramAutoPaused = false;
  watchDucked = false; applyWatchDuck();
  closeDrawer('watchScrim');
  watchSyncBar();
  toast('已弹出「一起看」窗口，节目继续在这里播');
  watchPollMeeting();
  watchDelegating = false;
  return true;
}

/* 跟随房升级共享：改服务端模式 → 让位给会议窗口 */
async function watchUpgradeToShare() {
  if (!WATCH.isHost || !WATCH.code) return;
  try {
    await watchApi('/api/mode', { code: WATCH.code, key: WATCH._key, hostKey: WATCH._hostKey, mode: 'share' });
  } catch (e) {
    toast('切换共享模式失败：' + e.message);
    return;
  }
  WATCH.mode = 'share';
  watchUpdateModeSub();
  await watchDelegateToMeeting();
}

async function watchPollMeeting() {
  clearTimeout(watchMeetingTimer);
  watchMeetingTimer = setTimeout(async () => {
    if (!WATCH.delegated || !WATCH.code) return;
    try {
      const status = await nativeBridge.postMessage({action:'watch-win', op:'status'});
      const alive = !!(status && status.open);
      if (alive) { watchMeetingHeartbeatSeen = true; watchPollMeeting(); return; }
      // 原生窗口启动和首次心跳可能晚于第一轮轮询；先等待，再判断窗口是否关闭。
      if (!watchMeetingHeartbeatSeen && Date.now() - watchMeetingStartedAt < 12000) { watchPollMeeting(); return; }
      // 会议窗口已关：房主回接（/api/resume 校验密钥+房主昵称后发房主 token）
      const info = WATCH.isHost
        ? await watchApi('/api/resume', { code: WATCH.code, key: WATCH._key, hostKey: WATCH._hostKey, name: watchHostNick() })
        : {...WATCH._session, code: WATCH.code, token: WATCH._token, wsUrl: WATCH._ws,
           key: WATCH._key, mode: WATCH.mode, isHost: false, hostIdentity: WATCH.hostIdentity};
      if (!info.sessionCredential || !info.token) throw new Error('成员会话不可用，请重新加入房间');
      await watchConnect(info);
      WATCH.delegated = false;
      watchSyncBar();
      nativeBridge.postMessage({action:'watch-win', op:'recovery', outcome:'connected'}).catch(() => {});
      toast('已回接房间（会议窗口已关闭）');
    } catch (e) {
      if (e.status === 403 || e.status === 404) {
        // 密钥已被撤销/不匹配：放弃回接，避免无限轮询
        WATCH.delegated = false;
        watchSyncBar();
        nativeBridge.postMessage({action:'watch-win', op:'recovery', outcome:'rejoin_required'}).catch(() => {});
        toast('会议窗口已关闭，但房间或房主凭证已失效，请离开房间重新创建');
        return;
      }
      nativeBridge.postMessage({action:'watch-win', op:'recovery', outcome:'retrying'}).catch(() => {});
      watchPollMeeting();   // 网络抖动：下一轮再试
    }
  }, 2000);
}

async function watchConnect(info) {
  // 加密房间：watch-svc 随 token 下发房间密钥，LiveKit E2EE（AES-GCM）只在勾选时启用
  let roomOpts = { adaptiveStream: false, dynacast: false };
  if (info.e2ee && info.key) {
    try {
      const kp = new LivekitClient.ExternalE2EEKeyProvider();
      await kp.setKey(info.key);
      roomOpts.e2ee = { keyProvider: kp };
    } catch (e) {
      toast('端到端加密初始化失败，本次以普通模式进房：' + e.message);
    }
  }
  const room = new LivekitClient.Room(roomOpts);
  WATCH.room = room;
  WATCH.hostIdentity = info.hostIdentity || '';
  WATCH.isHost = !!info.isHost;
  WATCH.e2eeOn = !!roomOpts.e2ee;
  room.on('dataReceived', (payload, participant) => {
    let m = null;
    try { m = JSON.parse(new TextDecoder().decode(payload)); } catch (e) { return; }
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;
    if (m.t === 'chat' && (typeof m.text !== 'string' || m.text.length > 200)) return;
    if ((m.t === 'switch' || m.t === 'now') &&
        (typeof m.channel !== 'string' || m.channel.length > 256 || (m.url != null && (typeof m.url !== 'string' || m.url.length > 4096)))) return;
    const who = participant ? participant.identity : '对方';
    const isControl = m.t === 'switch' || m.t === 'now' || m.t === 'bye' || m.t === 'position' || m.t === 'live-position';
    if (isControl && window.KAITAI_WATCH_SERVICE && window.KAITAI_WATCH_SERVICE.enabled
        && (!WATCH.hostIdentity || !participant || participant.identity !== WATCH.hostIdentity)) return;
    if (m.t === 'chat') watchChatLine(who, m.text, false);
    else if ((m.t === 'switch' || m.t === 'now') && !WATCH.isHost) watchFollowSwitch(m.channel, m.url || '');
    else if (m.t === 'position' && !WATCH.isHost && window.KAITAI_WATCH_SERVICE && window.KAITAI_WATCH_SERVICE.enabled) watchApplyPosition(m).catch(() => {});
    else if (m.t === 'live-position' && !WATCH.isHost && window.KAITAI_WATCH_SERVICE && window.KAITAI_WATCH_SERVICE.enabled) watchApplyLivePosition(m);
    else if (m.t === 'hello' && WATCH.isHost && state.current) {
      // 成员进房握手：成员连上后主动打招呼，房主应答当前频道+线路。
      // 比 participantConnected 盲推可靠——发数据时双方 DataChannel 都已建好
      watchSendRaw({ t: 'now', channel: state.current.name, url: state.current.url }).catch(e => toast('同步频道失败：' + e.message));
    }
    else if (m.t === 'bye' && !WATCH.isHost) {
      // 房主离开=房间失去意义（没人切台同步了），成员自动退出。
      // LiveKit 的 disconnected 只在自己连接断时触发，远端离开不会——必须自己广播
      watchReset('房主已离开，已自动退出房间');
    }
    else if (m.t === 'share-change' && WATCH.shareControl) {
      // 数据消息不是权威状态；忽略载荷并向房间服务重新查询。
      WATCH.shareControl.notify().catch(() => {});
    }
  });
  room.on('participantConnected', () => {
    watchRenderMembers();
    // 新成员进房：房主把「在看什么 + 哪条线路」发过去，成员端按自动跟随开关决定直接播还是仅提示
    if (WATCH.isHost && state.current) {
      watchSendRaw({ t: 'now', channel: state.current.name, url: state.current.url }).catch(e => toast('同步频道失败：' + e.message));
    }
  });
  room.on('participantDisconnected', () => watchRenderMembers());
  // 说话降背景音（音频体验规则）：远端有人说话时本机节目音量降到设定比例，
  // 停说 2 秒后恢复；共享全屏时不避让（对方声音就是主角）。
  // 注意：LiveKit JS SDK 事件名是 activeSpeakersChanged（曾误写 activeSpeakers，从不触发）
  let duckTimer = 0;
  room.on('activeSpeakersChanged', (speakers) => {
    const remoteTalking = (speakers || []).some((s) => !s.isLocal);
    if (remoteTalking) {
      clearTimeout(duckTimer);
      watchDuck(true);
    } else {
      clearTimeout(duckTimer);
      duckTimer = setTimeout(() => watchDuck(false), 2000);
    }
  });
  room.on('disconnected', (reason) => {
    if (WATCH.joined && !WATCH.delegated) watchReset('已断开连接' + (reason ? '（' + reason + '）' : ''));
  });
  // 信令地址按环境分流：App/本地用服务器下发的 ws:// 直连（不绕 nginx），
  // https 网页版强制走 wss 反代（mixed content 不允许 http/ws 混合）
  let wsUrl = info.wsUrl;
  if (location.protocol === 'https:' && !(window.KAITAI_WATCH_SERVICE && window.KAITAI_WATCH_SERVICE.enabled) && wsUrl.indexOf('ws://') === 0) {
    wsUrl = wsUrl.replace(/^ws:\/\/[^/]+/, 'wss://watch.wusi321.top/lk');
  }
  // 音频播放状态监听：浏览器/WKWebView 可能拦截远端音轨的自动播放（有声 autoplay），
  // 表现为「mic 都开着但听不到对方」。被拦截时给可操作提示，点击面板任意处即恢复。
  room.on('audioPlaybackStatusChanged', () => {
    if (!room.canPlaybackAudio) {
      toast('对方的声音被浏览器拦截了，点一下本面板任意处即可恢复');
      $('watchScrim').addEventListener('click', watchResumeAudio, { once: true });
    }
  });
  // 远端音轨挂载：LiveKit SDK 订阅成功后不会自动挂 <audio> 元素，attachedElements
  // 为空意味着完全没有声音输出（这是「权限有但没声音」的根因）。必须显式 attach()；
  // attach 内部会 play()，若被 autoplay 策略拦截则触发上面的 audioPlaybackStatusChanged 兜底。
  room.on('trackSubscribed', (track, pub, participant) => {
    if (track.kind === 'audio') track.attach();
    else {
      if (WATCH.shareControl && track.source === 'screen_share') return;
      watchAddTile(track, participant, false);   // 远端摄像头/屏幕共享 → 小窗
      // 收到屏幕共享：自动切到共享画面（原型第 6 屏「共享优先」）——
      // 放大主屏 + 暂停本机节目 + 6 秒可撤回；手动收起大窗 = 撤销
      if (track.source === 'screen_share') {
        const who = (participant && participant.identity) || '对方';
        watchToggleFocus(track.sid);
        watchFocusAutoSid = track.sid;
        watchProgramAutoPaused = watchProgramSetPaused(true);
        watchUndoToast(who + ' 开始共享，已为你切换', watchUndoAutoFocus);
        if ($('watchScrim').hidden) openWatchDrawer();   // 通话条入口可见（抽屉不关大窗）
      }
    }
  });
  room.on('trackUnsubscribed', (track) => {
    if (track.kind !== 'audio') {
      // 正在自动看的共享结束了：收起大窗、恢复节目、提示回跟随
      if (watchFocusAutoSid === track.sid) {
        watchFocusAutoSid = '';
        if (watchFocusSid === track.sid) watchUnfocus();
        if (watchProgramAutoPaused) {
          watchProgramAutoPaused = !watchProgramSetPaused(false);
          toast('共享已结束，已恢复你的播放');
        } else {
          toast('共享已结束');
        }
      }
      watchRemoveTile(track.sid);
    }
  });
  // 本端摄像头/屏幕共享也进小窗（静音预览），方便确认自己画面正常
  room.on('localTrackPublished', (pub, participant) => {
    if (pub.track && pub.track.kind !== 'audio') watchAddTile(pub.track, participant, true);
  });
  room.on('localTrackUnpublished', (pub) => {
    if (pub.track && pub.track.kind !== 'audio') watchRemoveTile(pub.track.sid);
  });
  // 初始化界面和全部轨道监听后再连接，避免连接期间订阅事件丢失或小窗被清空。
  watchSetRoomUI(false);
  WATCH.connecting = true;
  try {
    await room.connect(wsUrl, info.token);
  } catch (e) {
    try { room.disconnect(); } catch (_) {}
    if (WATCH.room === room) WATCH.room = null;
    if (!WATCH.delegated) watchSetRoomUI(false);
    else watchSyncBar();
    throw e;
  } finally {
    WATCH.connecting = false;
  }
  WATCH.joined = true;
  WATCH.isHost = !!info.isHost;
  clearInterval(watchPositionTimer);
  watchPositionTimer = setInterval(watchBroadcastPosition, 2000);
  // 成员进房握手：主动 hello，房主应答 now（当前频道+线路）——解决盲推时
  // DataChannel 未建好导致进房提示/自动开播偶发丢失的问题
  if (!WATCH.isHost) watchSendRaw({ t: 'hello' }).catch(e => toast('请求房主频道失败：' + e.message));
  WATCH.code = info.code;
  WATCH.identity = room.localParticipant.identity;
  WATCH._key = info.key || '';   // 邀请链接的密钥（撤销后由房主重取）
  WATCH._hostKey = info.hostKey || '';
  watchRefreshInvite();
  WATCH._token = info.token || ''; WATCH._ws = info.wsUrl || '';   // 会议窗口接管时复用
  WATCH._session = info.sessionCredential && info.memberId ? {
    sessionCredential: info.sessionCredential, memberId: info.memberId, sessionId: info.sessionId
  } : null;
  WATCH.mode = info.mode || WATCH.mode || 'follow';               // 服务端权威模式
  watchSetupShareControl(info, room);
  watchUpdateModeSub();
  $('watchCodeBig').textContent = WATCH.code;
  const rotBtn = $('watchRotate');
  if (rotBtn) rotBtn.hidden = !WATCH.isHost;
  $('watchChat').innerHTML = '';
  watchChatLine('系统', WATCH.isHost
    ? '房间已创建，把邀请链接发给朋友即可加入'
    : '已加入房间，会跟随房主切台', false);
  if (WATCH.e2eeOn) watchChatLine('系统', '🔒 端到端加密已开启：服务器只转密文', false);
  watchRenderMembers();
  watchSetRoomUI(true, false);
  toast(WATCH.isHost ? '房间已创建：' + WATCH.code + '，点击邀请好友复制链接' : '已加入房间：' + WATCH.code);
}

function openWatchDrawer() {
  try {
    $('watchScrim').hidden = false;
    mpvCall('overlay', { hidden: true });   // 收 mpv 画面层，否则盖住抽屉（与其他抽屉同款处理）
    if (!WATCH.joined && !WATCH.connecting && !WATCH.delegated) watchSetRoomUI(false);
  } catch (e) { toast('一起看面板打开失败：' + e.message); }
}

async function watchCreateOrJoin(path) {
  const nick = ($('watchNick').value || '').trim() || '访客';
  const btn = path === '/create' ? $('watchCreate') : $('watchJoin');
  const hint = $('watchHint');
  btn.disabled = true;
  hint.textContent = '';
  try {
    const body = { name: nick };
    if (window.KAITAI_WATCH_SERVICE && window.KAITAI_WATCH_SERVICE.enabled) {
      body.password = $(path === '/create' ? 'watchCreatePassword' : 'watchPassword').value;
    }
    if (path === '/create') {
      // E2EE 暂缓上线（vendored SDK 无配套 e2ee worker，勾选已下线）；密钥仍用于链接校验/撤销
      body.e2ee = false;
      body.mode = WATCH.mode || 'follow';
    }
    if (path === '/join') {
      const code = ($('watchCode').value || '').trim().toUpperCase();
      if (!code) throw new Error('请输入房间码');
      body.code = code;
      // 邀请链接携带的密钥：校验+加密用；手输房间码没有它也能进（兼容兜底）
      const u = new URLSearchParams(location.search);
      body.key = u.get('key') || '';
      if (window.KAITAI_WATCH_SERVICE && window.KAITAI_WATCH_SERVICE.enabled && !body.key && !body.password) {
        throw new Error('手动输入房间码需要房间密码；若房主未设置密码，请使用房主的邀请链接加入');
      }
    }
    const info = await watchApi('/api' + path, body);
    info.e2ee = !!body.e2ee;
    await watchConnect(info);
    closeDrawer('watchScrim');   // 连上就收抽屉，专心看片
    if (path === '/create' && WATCH.mode === 'share') {
      // 共享模式（原型屏4）：独立会议窗口接管；无原生桥（网页版）退回应用内共享
      if (!WATCH.shareControl && nativeBridge && await watchDelegateToMeeting()) return;
      toast('房间已建好：点底部通话条的「🖥 共享」把画面推给朋友');
    }
  } catch (e) {
    hint.textContent = '失败：' + e.message;
  } finally {
    btn.disabled = false;
  }
}

/* 恢复被拦截的音频播放（用户手势上下文里调 startAudio 才能生效） */
function watchResumeAudio() {
  const room = WATCH.room;
  if (!room) return;
  room.startAudio()
    .then(() => toast('声音已恢复'))
    .catch(() => {});
}

/* 通话音质：跟随模式下两边节目进度难免有偏差，对方电视里放的节目声
   会被他的麦克风收进去漏给你——听起来就是两套不同步的声音。
   解法是采集端回声消除（AEC）：WebRTC 用本机扬声器输出做参考信号，
   把节目声从麦克风里滤掉，只传人声。降噪/自动增益一并开启。
   注意不是把本地电视静音——那样自己都听不到节目了。 */
async function watchToggleMic() {
  const room = WATCH.room;
  if (!room || !WATCH.joined) return;
  try {
    await room.localParticipant.setMicrophoneEnabled(!WATCH.micOn, {
      echoCancellation: true, noiseSuppression: true, autoGainControl: true,
    });
    watchResumeAudio();   // 开/关麦是用户手势，顺手恢复可能被拦截的远端声音
    WATCH.micOn = !WATCH.micOn;
    const b = $('watchMic');
    if (b) { b.textContent = WATCH.micOn ? '关麦克风' : '开麦克风'; b.classList.toggle('on', WATCH.micOn); }
    watchSyncBar();
    toast(WATCH.micOn ? '麦克风已开（回声消除已启用，仍建议戴耳机）' : '麦克风已关');
  } catch (e) {
    toast('麦克风开关失败：' + e.message);
  }
}

let watchCameraBusy = false;
async function watchToggleCam() {
  const room = WATCH.room;
  if (!room || !WATCH.joined || watchCameraBusy) return;
  watchCameraBusy = true;
  try {
    await room.localParticipant.setCameraEnabled(!WATCH.camOn);
    WATCH.camOn = !WATCH.camOn;
    const b = $('watchCam');
    if (b) { b.textContent = WATCH.camOn ? '关摄像头' : '开摄像头'; b.classList.toggle('on', WATCH.camOn); }
    watchSyncBar();
    toast(WATCH.camOn ? (nativeBridge ? '摄像头已开（画面在节目右上角小窗，可拖拽）' : '摄像头已开（画面在播放区底部）') : '摄像头已关');
  } catch (e) {
    toast('摄像头开关失败：' + e.message);
  } finally {
    watchCameraBusy = false;
  }
}

/* ===== 屏幕共享：三种入口
   - 本应用（app）：先尝试免选择器方案——用隐藏 <video> 播放当前频道，
     captureStream 直接抓电视画面发布（系统选择器选不了「本 App」时就靠它）；
     抓不了（编码/格式不支持）再回退到窗口选择器手动选
   - 窗口（win）/桌面（desk）：getDisplayMedia 带 displaySurface 约束，
     让系统选择器默认定位到「窗口」或「整屏」标签（WKWebView 不一定遵守约束，忽略时退化为普通选择器）
   SDK 自带的 setScreenShareEnabled 不透传 displaySurface，所以手动采集 + publishTrack。 */
const WATCH_SHARE_BTNS = [
  ['watchShareApp', 'app', '本应用'],
  ['watchShareWin', 'win', '窗口'],
  ['watchShareDesk', 'desk', '桌面'],
];
function watchUpdateShareButtons() {
  for (const [id, kind, label] of WATCH_SHARE_BTNS) {
    const b = $(id);
    if (!b) continue;   // 抽屉三键已移除（控制收敛到通话条），留空时静默
    const active = WATCH.screenOn && WATCH.shareKind === kind;
    b.textContent = active ? '停止共享' : label;
    b.classList.toggle('on', active);
    b.disabled = WATCH.screenOn && !active;
    // 最小权限（改动项 7）：共享入口仅房主可见
    b.hidden = false;
    b.disabled = b.disabled || !WATCH.shareControl || WATCH.sharePending;
  }
  watchSyncBar();
}
/* Share Room 使用服务端租约；选择器必须在点击事件中先于任何异步请求打开。 */
let watchSharedDisplayObserver = null, watchSharedProgramPaused = false, watchSharedSuppressed = false;
let watchSuppressedGeneration = null;
function watchUpdateSharedDisplay() {
  const box = $('watchSharedDisplay');
  if (!box) return;
  const hasVideo = !!box.querySelector('video');
  if (!hasVideo) {
    if (watchUndoBox) { watchUndoBox.remove(); watchUndoBox = null; clearTimeout(watchUndoTimer); }
  }
  const visible = hasVideo && !watchSharedSuppressed;
  const wasVisible = !box.hidden;
  box.hidden = !visible;
  const control = WATCH.shareControl;
  const state = control && control.authority;
  const canWatch = state && state.status === 'ACTIVE' && state.owner_member_id !== WATCH.shareMemberId;
  const back = $('watchBarReturnFollow');
  if (back) back.hidden = !visible;
  const show = $('watchBarShowShare');
  if (show) { show.hidden = !(canWatch && watchSharedSuppressed); show.disabled = !!(control && control.stopping); }
  if (visible && !wasVisible) {
    watchSharedProgramPaused = watchProgramSetPaused(true);
    mpvCall('overlay', { hidden: true });
    watchUndoToast('成员开始共享，已为你切换', watchReturnToFollow);
  }
  if (!visible && wasVisible && watchSharedProgramPaused) {
    watchSharedProgramPaused = !watchProgramSetPaused(false);
  }
  if (!visible && wasVisible) {
    const drawerOpen = Array.from(document.querySelectorAll('.settings-scrim')).some(el => !el.hidden);
    mpvCall('overlay', { hidden: drawerOpen || mpvPaused });
  }
}
async function watchReturnToFollow() {
  const control = WATCH.shareControl;
  if (!control || !control.authority || control.authority.status !== 'ACTIVE' || control.role !== 'viewer') return;
  watchSharedSuppressed = true;
  watchSuppressedGeneration = control.authority.generation;
  watchUpdateSharedDisplay();
  try { await control.stop(); }
  catch (error) { toast('退出共享画面失败：' + error.message); }
  finally {
    if (WATCH.shareControl === control) { control.startMonitoring(); watchUpdateSharedDisplay(); }
  }
}
async function watchShareFetch(url, options) {
  let response;
  for (let attempt = 0; attempt < 5; attempt++) {
    response = await fetch(url, options);
    if (!url.endsWith('/api/share/confirm') || response.status !== 409) return response;
    const body = await response.clone().json().catch(() => ({}));
    if (body.error !== '共享轨道尚未得到服务端确认') return response;
    if (attempt < 4) await new Promise(resolve => setTimeout(resolve, 250));
  }
  return response;
}
function watchEnsureShareViewer(control) {
  if (WATCH.shareControl !== control || WATCH.shareViewPending || control.starting || control.stopping) return;
  const shareState = control.authority;
  if (!shareState || shareState.status !== 'ACTIVE' || shareState.owner_member_id === WATCH.shareMemberId) return;
  if (watchSharedSuppressed && watchSuppressedGeneration === shareState.generation) return;
  if (control.role === 'viewer' && control.room && control.roomLease &&
      control.roomLease.generation === shareState.generation && control.roomLease.version === shareState.version &&
      control.roomLease.share_room_id === shareState.share_room_id && control.verifiedRoom === control.room) return;
  const requestedGeneration = shareState.generation;
  const pending = Promise.resolve().then(() => control.view());
  WATCH.shareViewPending = pending;
  pending.catch(e => { if (e.code !== 'CANCELLED' && e.code !== 'STALE') toast('观看共享失败：' + e.message); })
    .finally(() => {
      if (WATCH.shareViewPending !== pending) return;
      WATCH.shareViewPending = null;
      if (WATCH.shareControl === control && control.authority && control.authority.generation !== requestedGeneration)
        watchEnsureShareViewer(control);
    });
}
function watchSetupShareControl(info, mainRoom) {
  if (!info.sessionCredential || !info.memberId || !window.KaiTaiShareControl) {
    WATCH.shareControl = null;
    WATCH.shareMemberId = '';
    return;
  }
  const box = $('watchSharedDisplay');
  if (box && !watchSharedDisplayObserver) {
    watchSharedDisplayObserver = new MutationObserver(watchUpdateSharedDisplay);
    watchSharedDisplayObserver.observe(box, { childList: true });
    box.addEventListener('click', event => event.stopPropagation());
  }
  WATCH.shareMemberId = info.memberId;
  const control = new window.KaiTaiShareControl.ShareController({
    code: info.code, sessionCredential: info.sessionCredential, memberId: info.memberId,
    mainRoom, sdk: LivekitClient, apiBase: WATCH.api, container: box, fetch: watchShareFetch,
    onState: shareState => {
      if (WATCH.shareControl !== control) return;
      if (shareState.status !== 'ACTIVE' || shareState.generation !== watchSuppressedGeneration) {
        watchSharedSuppressed = false;
        watchSuppressedGeneration = null;
      }
      if (shareState.status === 'IDLE') control.startMonitoring();
      if (WATCH.screenOn && (shareState.status !== 'ACTIVE' || shareState.owner_member_id !== WATCH.shareMemberId)) {
        WATCH.screenOn = false;
        WATCH.shareKind = '';
        watchUpdateShareButtons();
      }
      watchUpdateSharedDisplay();
      watchEnsureShareViewer(control);
    },
    onError: error => {
      if (WATCH.shareControl !== control) return;
      control.startMonitoring();
      WATCH.screenOn = false;
      WATCH.shareKind = '';
      watchUpdateShareButtons();
      if (error && error.code !== 'CANCELLED' && error.code !== 'STALE') toast('共享连接异常：' + error.message);
    },
  });
  WATCH.shareControl = control;
  control.startMonitoring();
  control.refresh().catch(() => {});
}
async function watchNotifyShare() {
  if (!WATCH.room || !WATCH.joined) return;
  try { await watchSendRaw({ t: 'share-change' }); }
  catch (error) { toast('共享状态通知失败：' + error.message); }
}
async function watchStopShare() {
  const control = WATCH.shareControl;
  WATCH.screenOn = false;
  WATCH.shareKind = '';
  WATCH.screenTrack = null;
  watchUpdateShareButtons();
  if (!control) return;
  try { await control.stop(); }
  finally {
    if (WATCH.shareControl === control && WATCH.joined) {
      control.startMonitoring();
      control.refresh().catch(() => {});
    }
    await watchNotifyShare();
  }
}
async function watchShare(kind) {
  const control = WATCH.shareControl;
  const mainRoom = WATCH.room;
  if (!mainRoom || !WATCH.joined) return;
  if (WATCH.screenOn) {
    try { await watchStopShare(); toast('屏幕共享已停止'); }
    catch (e) { toast('停止共享失败：' + e.message); }
    return;
  }
  if (!control) { toast('当前房间服务不支持共享'); return; }
  if (WATCH.sharePending) { toast('共享操作正在进行'); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    toast('当前环境不支持屏幕共享（请用系统浏览器打开页面再试）');
    return;
  }
  WATCH.sharePending = true;
  watchUpdateShareButtons();
  let stream;
  try {
    // 此调用必须在点击事件中同步发起；不能在此之前等待网络或其他 Promise。
    const selecting = navigator.mediaDevices.getDisplayMedia({
      video: kind === 'desk' ? { displaySurface: 'monitor' } : true, audio: false,
    });
    stream = await selecting;
    const video = stream.getVideoTracks()[0];
    if (!video || video.readyState !== 'live') throw new Error('没有可用的共享视频轨');
    if (!WATCH.joined || WATCH.room !== mainRoom || WATCH.shareControl !== control) throw new Error('房间已离开');
    control.capture = async () => stream;
    await control.startShare();
    if (!WATCH.joined || WATCH.room !== mainRoom || WATCH.shareControl !== control) throw new Error('房间已离开');
    WATCH.screenOn = true;
    WATCH.shareKind = kind;
    watchUpdateShareButtons();
    await watchNotifyShare();
    toast('屏幕共享已开启');
  } catch (e) {
    if (stream) stream.getTracks().forEach(track => track.stop());
    if (e.name !== 'NotAllowedError') toast('屏幕共享未开启：' + e.message);
  } finally {
    WATCH.sharePending = false;
    watchUpdateShareButtons();
  }
}

/* ===== 设备测试：进房前先验麦克风（音量条）和摄像头（预览），
   与通话互不干扰——测试流只在本地跑，不发布 ===== */
let testMicStream = null, testCtx = null, testRaf = 0;
function watchStopMicTest() {
  cancelAnimationFrame(testRaf); testRaf = 0;
  if (testCtx) { testCtx.close().catch(() => {}); testCtx = null; }
  if (testMicStream) { testMicStream.getTracks().forEach((t) => t.stop()); testMicStream = null; }
  const fill = $('watchTestLevel');
  if (fill) fill.style.width = '0';
  const b = $('watchTestMic');
  if (b) { b.textContent = '测试麦克风'; b.classList.toggle('on', false); }
}
async function watchTestMic() {
  if (testMicStream) { watchStopMicTest(); return; }
  try {
    testMicStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    testCtx = new AudioContext();
    const src = testCtx.createMediaStreamSource(testMicStream);
    const ana = testCtx.createAnalyser();
    ana.fftSize = 256;
    src.connect(ana);
    const buf = new Uint8Array(ana.frequencyBinCount);
    const fill = $('watchTestLevel');
    const tick = () => {
      ana.getByteTimeDomainData(buf);
      let peak = 0;
      for (let i = 0; i < buf.length; i++) { const d = Math.abs(buf[i] - 128); if (d > peak) peak = d; }
      fill.style.width = Math.min(100, Math.round((peak / 128) * 160)) + '%';
      testRaf = requestAnimationFrame(tick);
    };
    tick();
    const b = $('watchTestMic');
    b.textContent = '停止测试'; b.classList.toggle('on', true);
    toast('麦克风测试中：对着麦克风说话，看音量条跳动');
  } catch (e) {
    toast('麦克风测试失败：' + e.message);
  }
}
let testCamStream = null;
function watchStopCamTest() {
  if (testCamStream) { testCamStream.getTracks().forEach((t) => t.stop()); testCamStream = null; }
  const v = $('watchTestPreview');
  if (v) { v.srcObject = null; v.hidden = true; }
  const b = $('watchTestCam');
  if (b) { b.textContent = '测试摄像头'; b.classList.toggle('on', false); }
}
async function watchTestCam() {
  if (testCamStream) { watchStopCamTest(); return; }
  try {
    testCamStream = await navigator.mediaDevices.getUserMedia({ video: true });
    const v = $('watchTestPreview');
    v.srcObject = testCamStream;
    v.hidden = false;
    await v.play().catch(() => {});
    const b = $('watchTestCam');
    b.textContent = '停止测试'; b.classList.toggle('on', true);
    toast('摄像头预览已开启');
  } catch (e) {
    toast('摄像头测试失败：' + e.message);
  }
}

function watchInviteUrl() {
  if (!WATCH.code) return '';
  const config = window.KAITAI_WATCH_SERVICE || {};
  if (config.enabled && !WATCH._key) return '';
  const base = config.enabled ? config.inviteBase : 'https://watch.wusi321.top/';
  try {
    if (!base) return '';
    const url = new URL(base, location.href);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    url.searchParams.set('watch', WATCH.code);
    if (WATCH._key) url.searchParams.set('key', WATCH._key);
    else url.searchParams.delete('key');
    return url.toString();
  } catch (_) { return ''; }
}

function watchRefreshInvite() {
  const input = $('watchInviteValue');
  if (!input) return;
  const url = watchInviteUrl();
  input.value = url;
  const button = $('watchInviteCopy');
  if (button) button.disabled = !url;
  const help = $('watchInviteHelp');
  if (!help) return;
  if (!url) help.textContent = WATCH.code ? '当前没有可用的邀请链接，请向房主索取。' : '';
  else {
    const host = new URL(url).hostname;
    help.textContent = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host)
      ? '本机测试链接仅在这台电脑上有效，不能发送给其他设备。'
      : '复制链接后发送给好友。';
  }
}

async function watchCopyInvite() {
  watchRefreshInvite();
  const url = watchInviteUrl();
  if (!url) { toast('当前没有可用的邀请链接，请向房主索取'); return; }
  try {
    await navigator.clipboard.writeText(url);
    toast('邀请链接已复制');
  } catch (e) {
    const input = $('watchInviteValue');
    if (input && !$('watchScrim').hidden) {
      input.focus(); input.select();
      toast('复制失败：' + ((e && e.message) || '剪贴板不可用') + '，请手动复制已选中的链接');
    } else {
      toast('复制失败：' + ((e && e.message) || '剪贴板不可用') + '，请打开面板手动复制链接');
    }
  }
}

async function watchCopyCode() {
  if (!WATCH.code) return;
  try {
    await navigator.clipboard.writeText(WATCH.code);
    toast('房间号已复制');
  } catch (e) {
    toast('复制房间号失败：' + ((e && e.message) || '剪贴板不可用') + '，请手动复制');
  }
}

function setupWatch() {
  try {
    if (nativeBridge && window.KAITAI_WATCH_SERVICE && window.KAITAI_WATCH_SERVICE.enabled && !$('watchBarMeeting')) {
      const button = document.createElement('button');
      button.id = 'watchBarMeeting'; button.className = 'wb-btn'; button.textContent = '会议窗口';
      button.addEventListener('click', () => {
        if (WATCH.delegated) nativeBridge.postMessage({action:'watch-win', op:'focus-meeting'}).catch(e => toast('打开会议窗口失败：' + e.message));
        else if (WATCH.joined) watchDelegateToMeeting();
      });
      $('watchBar').insertBefore(button, $('watchBarPanel'));
    }
    $('watchBtn').addEventListener('click', openWatchDrawer);
    $('watchStart').addEventListener('click', openWatchDrawer);
    $('watchPasswordRow').hidden = !(window.KAITAI_WATCH_SERVICE && window.KAITAI_WATCH_SERVICE.enabled);
    $('watchJoinPasswordRow').hidden = !(window.KAITAI_WATCH_SERVICE && window.KAITAI_WATCH_SERVICE.enabled);
    $('watchPasswordHelp').hidden = !(window.KAITAI_WATCH_SERVICE && window.KAITAI_WATCH_SERVICE.enabled);
    $('watchClose').addEventListener('click', () => closeDrawer('watchScrim'));
    $('watchCreate').addEventListener('click', () => watchCreateOrJoin('/create'));
    $('watchJoin').addEventListener('click', () => watchCreateOrJoin('/join'));
    $('watchCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') watchCreateOrJoin('/join'); });
    const dmBtn = $('watchMic');
    if (dmBtn) dmBtn.addEventListener('click', watchToggleMic);   // 抽屉按钮已收敛到通话条，兼容保留
    const camBtn = $('watchCam');
    if (camBtn) camBtn.addEventListener('click', watchToggleCam);
    for (const [id, kind] of WATCH_SHARE_BTNS) {
      const b = $(id);
      if (b) b.addEventListener('click', () => watchShare(kind));
    }
    const tmBtn = $('watchTestMic');
    if (tmBtn) tmBtn.addEventListener('click', watchTestMic);
    const tcBtn = $('watchTestCam');
    if (tcBtn) tcBtn.addEventListener('click', watchTestCam);
    const goBtn = $('watchFollowGo');
    if (goBtn) goBtn.addEventListener('click', watchGoFollow);
    const autoBtn = $('watchFollowAuto');
    if (autoBtn) autoBtn.addEventListener('click', watchToggleAutoFollow);
    $('watchLeave').addEventListener('click', async () => {
      if (WATCH.delegated && nativeBridge) {
        nativeBridge.postMessage({ action: 'watch-win', op: 'close' });   // 连会议窗口一起关
        watchReset('已离开房间');
        return;
      }
      if (WATCH.isHost) {
        try { await watchSendRaw({ t: 'bye' }); }
        catch (e) { toast('离房通知发送失败：' + e.message); }
      }
      watchReset('已离开房间');
    });
    // 模式卡片（原型第 2 屏）：默认跟随，点选切换
    WATCH.mode = 'follow';
    const cardF = $('watchModeFollow');
    const cardS = $('watchModeShare');
    if (cardF && cardS) {
      const pick = (el) => {
        cardF.classList.toggle('sel', el === cardF);
        cardS.classList.toggle('sel', el === cardS);
        WATCH.mode = el === cardS ? 'share' : 'follow';
      };
      cardF.addEventListener('click', () => pick(cardF));
      cardS.addEventListener('click', () => pick(cardS));
    }
    const rotB = $('watchRotate');
    if (rotB) rotB.addEventListener('click', async () => {
      if (!WATCH.code || !WATCH.isHost) return;
      if (WATCH.delegated) { toast('会议窗口接管中，回到应用内后再撤销链接'); return; }
      try {
        const result = await watchApi('/api/rotate', { code: WATCH.code, hostKey: WATCH._hostKey });
        WATCH._key = result.key || '';
        watchRefreshInvite();
        toast('旧邀请链接已撤销，再复制一次邀请拿新链接');
        watchChatLine('系统', '邀请链接已撤销，旧链接失效', false);
      } catch (e) { toast('撤销失败：' + e.message); }
    });
    let sendingChat = false;
    const send = async () => {
      const inp = $('watchMsg');
      const text = (inp.value || '').trim();
      if (!text || !WATCH.joined || sendingChat) return;
      sendingChat = true;
      try {
        await watchSendRaw({ t: 'chat', text });
        watchChatLine(WATCH.identity, text, true);
        if (inp.value.trim() === text) inp.value = '';
      } catch (e) { toast('消息发送失败：' + e.message); }
      finally { sendingChat = false; }
    };
    $('watchSend').addEventListener('click', send);
    $('watchMsg').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
    // 通话条（原型第 3 屏）：主界面底部常驻控制，不必开抽屉
    const barMic = $('watchBarMic');
    if (barMic) barMic.addEventListener('click', watchToggleMic);
    const barCam = $('watchBarCam');
    if (barCam) barCam.addEventListener('click', watchToggleCam);
    const barShare = $('watchBarShare');
    if (barShare) barShare.addEventListener('click', () => {
      if (WATCH.delegated) return;                       // 会议窗口接管中，共享在窗口里操作
      // 在点击事件内直接发起系统选择器；当前共享在独立 Share Room 中发布。
      watchShare('app');
    });
    const barLink = $('watchBarLink');
    if (barLink) barLink.addEventListener('click', watchCopyInvite);
    const inviteCopy = $('watchInviteCopy');
    if (inviteCopy) inviteCopy.addEventListener('click', watchCopyInvite);
    const copyCode = $('watchCopyCode');
    if (copyCode) copyCode.addEventListener('click', watchCopyCode);
    const barShowShare = $('watchBarShowShare');
    if (barShowShare) barShowShare.addEventListener('click', () => {
      watchSharedSuppressed = false;
      watchSuppressedGeneration = null;
      watchUpdateSharedDisplay();
      if (WATCH.shareControl) watchEnsureShareViewer(WATCH.shareControl);
    });
    const barReturn = $('watchBarReturnFollow');
    if (barReturn) barReturn.addEventListener('click', watchReturnToFollow);
    const barPanel = $('watchBarPanel');
    if (barPanel) barPanel.addEventListener('click', openWatchDrawer);
    const barMem = $('watchBarMembers');
    if (barMem) barMem.addEventListener('click', openWatchDrawer);
    const barLeave = $('watchBarLeave');
    if (barLeave) barLeave.addEventListener('click', () => $('watchLeave').click());
    const pauseButton = $('pause');
    if (pauseButton) pauseButton.addEventListener('click', () => {
      if ($('watchSharedDisplay') && !$('watchSharedDisplay').hidden) mpvCall('overlay', { hidden: true });
    });
    // 用户拖音量时保持避让比例实时重算
    const volEl = $('vol');
    if (volEl) volEl.addEventListener('input', applyWatchDuck);
    // 背景音避让深度滑杆（原型音频体验规则：0%=关闭避让）
    const duckR = $('watchDuckPct');
    if (duckR) {
      duckR.value = String(duckPct);
      const dv = $('watchDuckPctV');
      if (dv) dv.textContent = duckPct + '%';
      duckR.addEventListener('input', () => {
        watchDuckSetPct(parseInt(duckR.value, 10));
        if (dv) dv.textContent = duckPct + '%';
      });
    }
    // 邀请链接：https://watch.wusi321.top/?watch=房间码&key=密钥 打开自动进房（免输入），
    // 对方不用装 App——失败（房间过期/撤销）回退到手动输入面板
    const u = new URLSearchParams(location.search);
    const m = u.get('watch');
    if (m && !WATCH.joined) {
      $('watchCode').value = m.toUpperCase();
      (async () => {
        try {
          const info = await watchApi('/api/join', {
            name: '访客', code: m.toUpperCase(), key: u.get('key') || '',
          });
          await watchConnect(info);
        } catch (e) {
          openWatchDrawer();
          $('watchHint').textContent = '链接进房失败：' + e.message;
        }
      })();
    }
  } catch (e) {
    nativeBridge && nativeBridge.postMessage({ action: 'jslog', msg: 'setupWatch: ' + e.message });
  }
}
setupWatch();
