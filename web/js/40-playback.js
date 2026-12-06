'use strict';
/* ---------- 播放 ---------- */

/* 播放信息条上的源切换：当前频道有多个源时显示，点一下换源接着播 */
function renderSrcSwitch() {
  const box = $('srcSwitch');
  box.innerHTML = '';
  if (!state.current) return;
  // 一比一聚合后同名线路分散在多个 entry：按 normName 跨 entry 收集同频道线路
  const routes = state.aggregated
    .filter((a) => normName(a.name) === normName(state.current.name))
    .flatMap((a) => a.items);
  if (routes.length < 2) return;

  const labelCount = {};
  routes.forEach((it) => {
    let label = it.src.name;
    const q = qualTag(it.ch.name);
    if (q) label += ' · ' + q;
    if (labelCount[label]) {
      labelCount[label] += 1;
      label += ' ' + labelCount[label];
    } else {
      labelCount[label] = 1;
    }

    const b = document.createElement('button');
    b.className = 'ss-btn' + (state.current.url === it.ch.url ? ' on' : '');
    b.textContent = label;
    b.title = '切换到 ' + it.src.name + ' 的线路：' + it.ch.url;
    b.addEventListener('click', () => playChannel(it.ch, it.src));
    box.appendChild(b);
  });
}

function playChannel(ch, src, auto) {
  if (!auto) state.failedUrls = null;   // 主动点击清空失败线路记录；自动换线保留
  state.yspRetried = null;   // 每次播放动作都给中继线路一次自动重连额度（见 __mpv fail）
  // 频道视图播放时带上了所属源：同步高亮 + 修复「上次频道」记录
  if (src) {
    state.activeSource = src;
    document.querySelectorAll('.src').forEach((b) => {
      b.classList.toggle('on', b.dataset.id === src.id);
    });
  }
  state.current = ch;
  // 会议窗口「共享开台窗口」免系统选择器：把当前频道写进 localStorage
  // （同源同 WKWebsiteDataStore，主窗口和会议窗共享），meeting.html 据此拉流 captureStream
  try { localStorage.setItem('__kaitai_current', JSON.stringify({ name: ch.name, url: ch.url })); } catch (e) {}
  // EPG 跟源走：换源后清单头 x-tvg-url 可能变化，loadEpg 的 from 校验会自动重拉；
  // 拉完后频道行 ticker（30s 一轮）自动把「正在播」刷新成新源的数据
  if (typeof loadEpg === 'function') loadEpg().catch(() => {});
  watchBroadcastSwitch(ch.name);   // 一起看：房主切台全员跟随（未加入/非房主时内部直接 return）
  rememberChannel();
  // 记录观看历史（分组取聚合条目的 cat，保证与收藏/列表的键一致）
  const aggEntry = state.aggregated.find((a) => a.items.some((it) => it.ch.url === ch.url));
  recordHistory(aggEntry ? aggEntry.cat : (ch.group || ''), ch.name, ch.url);
  if (state.activeCat === HIS_CAT) { renderGroups(); renderList(); }
  document.querySelectorAll('.chan').forEach((el) => {
    el.classList.toggle('on', el.dataset.url === ch.url);
  });

  $('now').textContent = ch.name + (ch.group ? ' · ' + ch.group : '');
  renderSrcSwitch();
  renderEpg();                // 节目单跟随当前频道刷新（面板关闭时内部直接 return）
  updateNowPlaying(ch);       // iPhone/iPad 锁屏与灵动岛显示正在播的频道
  closeRailOnNarrow();        // 手机窄屏：选完频道自动收起抽屉
  // iOS 外部播放器按钮：选了频道才出现
  if (IS_IOS) {
    $('openVlc').hidden = !ch.url;
    $('openInfuse').hidden = !ch.url;
  }
  const pb = $('player');
  if (pb && !pb.hidden) pb.disabled = false;
  setOverlay('正在连接…', ch.url, false);

  resetPlayer();

  // 换台时解除暂停态，暂停/音量控件立即可用
  mpvPaused = false;
  enablePause(true);
  applyVolume(curVol(), false);

  // 内嵌版优先：libmpv 能吃 FLV / 组播转单播 / HEVC，可播率比 <video> 高一截
  // 播放地址走 resolvePlayUrl：App 内把央视频地址改到本地中继，网页版原样返回。
  // state.current 仍记原始地址，收藏/历史/换线路都按原地址对得上。
  const playUrl = resolvePlayUrl(ch.url);
  if (hasEmbeddedPlayer) {
    mpvPlay(playUrl);
  } else {
    startBrowserPlay(playUrl);
  }
}

/* hls.js（541KB）按需加载：只有「浏览器播放 + 非 HLS 原生（Chrome 系）+ m3u8 源」
 * 才真正需要。App 内嵌走 mpv、Safari/iOS 走原生 HLS、网页版非 m3u8 走 video——
 * 这三类场景占绝大多数，此前无条件 <script> 让 App 每次启动都白解析 541KB JS。
 * 首次需要时动态注入，成功后走原 MSE 逻辑（2026-12-02）。 */
let hlsScriptPromise = null;
function ensureHlsLib() {
  if (window.Hls) return Promise.resolve();
  if (!hlsScriptPromise) {
    hlsScriptPromise = new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = './hls.min.js';
      s.onload = res;
      s.onerror = () => { hlsScriptPromise = null; rej(new Error('hls.js 加载失败')); };
      document.head.appendChild(s);
    });
  }
  return hlsScriptPromise;
}

function startBrowserPlay(url) {
  const video = $('video');
  const isHls = /m3u8/i.test(url);
  // Safari / WKWebView 原生支持 HLS，且媒体元素请求不受 CORS 约束——
  // 这种情况下优先用原生，可播率远高于 MSE；Chrome 走 hls.js。
  const nativeHls =
    document.createElement('video').canPlayType('application/vnd.apple.mpegurl') !== '';
  // During a trusted watch room, hls.js exposes segment programme timestamps.
  // Retain native HLS as the fallback when MediaSource or hls.js is unavailable.
  const syncHls = !!(window.KAITAI_WATCH_SERVICE && window.KAITAI_WATCH_SERVICE.enabled &&
    typeof WATCH !== 'undefined' && WATCH.joined && window.MediaSource);

  if (isHls && (!nativeHls || syncHls)) {
    ensureHlsLib().then(() => {
      if (!window.Hls || !window.Hls.isSupported()) { nativeFallback(url, 'HLS 播放器不支持此环境'); return; }
      const hls = new window.Hls({
        manifestLoadingMaxRetry: 1,
        levelLoadingMaxRetry: 1,
        fragLoadingMaxRetry: 1,
        manifestLoadingTimeOut: 8000
      });
      state.hls = hls;
      let done = false;

      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        if (done) return;
        setOverlay(null);
        video.play().catch(() => {});
      });

      hls.on(window.Hls.Events.ERROR, (_evt, data) => {
        if (!data.fatal || done) return;
        done = true;
        destroyHls();
        nativeFallback(url, data.details || data.type);
      });

      hls.on(window.Hls.Events.FRAG_LOADED, () => {
        if (done) return;
        setOverlay(null);
      });

      hls.loadSource(url);
      hls.attachMedia(video);
      armTimeout();
    }).catch((e) => {
      // hls.js 拉不下来（断网/文件缺失）：直接走原生兜底路径
      nativeFallback(url, e.message);
    });
    return;
  }

  nativeFallback(url);
}

// 用 no-cors + Range 的探测区分「服务器有应答但内容不对」和「根本连不上服务器」。
// 只声明取 2 字节、拿到响应头就 abort，几乎不耗流量。
async function classifySrc(url) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 6000);
  try {
    await fetch(url, {
      mode: 'no-cors',
      cache: 'no-store',
      headers: { Range: 'bytes=0-1' },
      signal: ac.signal
    });
    return '服务器有应答，但返回的格式 Safari 解不了——最常见的是 FLV 直播流；也可能是 404/502 错误页或地址已换。';
  } catch (e) {
    return '连不上这个服务器（' + ((e && e.name) || '失败') + '），域名可能已失效。';
  } finally {
    clearTimeout(t);
    ac.abort();
  }
}

function nativeFallback(url, hlsDetail) {
  const video = $('video');
  destroyHls();
  video.src = url;

  const onErr = async () => {
    video.removeEventListener('error', onErr);
    const e = video.error;
    const code = e ? e.code : 0;
    let detail = MEDIA_ERR[code] || ('未知错误 code=' + code);
    // 只有「网络失败 / 内容不是流」这两种才值得再探一次，其余是解码问题
    if ((code === 2 || code === 4) && !urlHint(url)) {
      detail += ' ' + (await classifySrc(url));
    }
    if (hlsDetail) detail += ' MSE 阶段报错：' + hlsDetail + '。';
    failPlayback(detail);
  };
  video.addEventListener('error', onErr);

  video.load();
  video.play().then(() => setOverlay(null)).catch(() => {});
  armTimeout();
}

function armTimeout() {
  clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    const video = $('video');
    if (video.readyState < 2) {
      const e = video.error;
      const code = e ? e.code : 0;
      failPlayback(
        '等了 9 秒还没出画面（readyState=' + video.readyState + '，error.code=' + code + '）。' +
          '源站可能已下线、限速，或是运营商内网专网源。'
      );
    }
  }, 9000);
}

// HTMLMediaElement.error.code 的标准含义
const MEDIA_ERR = {
  1: '播放被中断（MEDIA_ERR_ABORTED）',
  2: '网络层失败，连不上源站（MEDIA_ERR_NETWORK）',
  3: '解码失败，编码格式不支持（MEDIA_ERR_DECODE）',
  4: '地址不是可播放的 HLS 流，或已失效、被源站限制访问（MEDIA_ERR_SRC_NOT_SUPPORTED）'
};

/* 先天的「地址级」限制：这类源在任何浏览器里都注定播不了，和 CORS 无关 */
function urlHint(url) {
  const u = String(url || '');
  const m = /^(rtp|rtsp|udp|igmp):\/\//i.exec(u);
  if (m) {
    return (
      '这是 ' + m[1].toLowerCase() + ':// 组播/专网地址，浏览器没法直连，' +
      '必须先用 udpxy / msd_lite 转成 http 单播。'
    );
  }
  if (/\.flv(\?|$)/i.test(u)) {
    return '这是 FLV 直连流，Safari 内核不支持 FLV 封装（换 Chrome 或 PotPlayer / FongMi 可以播）。';
  }
  let host = '';
  try { host = new URL(u).hostname; } catch (e) {}
  if (
    /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) ||
    /\.local$/i.test(host) ||
    /^(localhost)$/i.test(host)
  ) {
    return '这个地址指向内网（' + host + '），只有当地运营商的宽带用户能访问，你这里连不进去。';
  }
  return '';
}

/* 浏览器端播放失败时自动换下一条线路（FLV/HLS 混合聚合的兜底体验） */
function tryNextItemOnFail() {
  if (!state.current) return false;
  const failed = state.current.url;
  state.failedUrls = state.failedUrls || new Set();
  state.failedUrls.add(failed);   // 记住失败过的线路，试遍为止不循环
  // 一比一聚合后同名线路分散在多个 entry，按 normName 跨 entry 收集候选
  const cands = state.aggregated
    .filter((a) => normName(a.name) === normName(state.current.name))
    .flatMap((a) => a.items)
    .filter(
      (it) => !state.failedUrls.has(it.ch.url) && /\.(m3u8|mp4)(\?|$)/i.test(it.ch.url)
    );
  if (!cands.length) return false;
  const it = cands[0];
  setOverlay(
    '这条线路不行，自动换线…',
    '换到「' + it.src.name + '」线路，还剩 ' + (cands.length - 1) + ' 条可试',
    false
  );
  setTimeout(() => playChannel(it.ch, it.src, true), 1500);
  return true;
}

function failPlayback(detail) {
  clearTimeout(state.timer);
  // 浏览器端自动换线路：同频道聚合了多条线路（如 FLV 失败切 HLS），试遍为止
  if (!hasEmbeddedPlayer && tryNextItemOnFail()) return;
  const hint = state.current ? urlHint(state.current.url) : '';
  // https 页面下浏览器拦截明文流（mixed content）：清单里 1141 条 http 源会被整体拦截，
  // 给出可操作的切换指引而不是让用户对着「域名可能已失效」发懵
  if (location.protocol === 'https:' && state.current && /^http:\/\//i.test(state.current.url)) {
    setOverlay(
      'https 页面播不了明文源',
      '这个频道是 http:// 开头的流，浏览器会拦截 https 页面里的明文媒体（mixed content）。' +
      '点下面按钮切到 http 版即可播放全部频道，建议重新「添加到主屏幕」收藏 http 地址。',
      true,
      { href: 'http://' + location.host + location.pathname, text: '→ 切换到 http 版（可播全部频道）' }
    );
    return;
  }
  const body = [hint, detail || '未知原因'].filter(Boolean).join(' ');
  const tail = externalPlayers.length
    ? '点上方「用 ' + externalPlayers[0] + ' 打开」交给原生播放器，或复制直链用别的播放器。'
    : '可点「复制直链」换一个播放器再试。';
  setOverlay('这个源播不了', body + ' ' + tail, true);
}

function resetPlayer() {
  clearTimeout(state.timer);
  destroyHls();
  const video = $('video');
  video.pause();
  video.removeAttribute('src');
  video.load();
  if (mpvOn) mpvStop();
  mpvPaused = false;
  $('pause').disabled = true;
}

function destroyHls() {
  if (state.hls) {
    try { state.hls.destroy(); } catch (e) {}
    state.hls = null;
  }
}

/* ---------- 覆盖层 ---------- */

function setOverlay(title, sub, bad, link) {
  const ov = $('overlay');
  if (!title) {
    ov.classList.add('hide');
    return;
  }
  ov.classList.remove('hide');
  ov.classList.toggle('bad', !!bad);
  ov.innerHTML = '';

  const t = document.createElement('div');
  t.className = 'ov-title';
  t.textContent = title;

  const s = document.createElement('div');
  s.className = 'ov-sub';
  s.textContent = sub || '';

  ov.append(t, s);
  if (link) {
    const a = document.createElement('a');
    a.href = link.href;
    a.textContent = link.text;
    a.className = 'ov-link';
    ov.append(a);
  }
}

/* ---------- m3u 解析 ---------- */

function parseM3U(text, meta) {
  const out = [];
  const lines = text.split(/\r?\n/);
  let pending = null;

  // 同频道同地址的重复行只留第一条（2026-12-02）：
  // 上游清单常把同一条线路写进两个分组（如 广东体育 体育组 + 广东组，URL 完全一致），
  // 按频道名聚合后会变成两个「换线路」按钮，点哪个都是同一条流。
  // 去重键 = normName(name) + url —— 只用 url 会误删「不同频道共用一路流」的条目，
  // 只用频道名会误删真实的多上游线路（浙江/江苏/深圳卫视各 3 条），两者都不能单用。
  // 只做读取时过滤，落盘原文不动：上游清单可回溯，更新源后同样生效。
  const seen = new Set();

  // 清单头元数据：#EXTM3U x-tvg-url="…" catchup="append" catchup-source="…"
  if (meta) {
    const head = lines.find((l) => l.trim().startsWith('#EXTM3U'));
    if (head) {
      const tv = /x-tvg-url="([^"]*)"/i.exec(head);
      if (tv) meta.tvgUrl = tv[1];
      const cs = /catchup-source="([^"]*)"/i.exec(head);
      if (cs) meta.catchupSource = cs[1];
      const cu = /catchup="([^"]*)"/i.exec(head);
      if (cu) meta.catchup = cu[1];
    }
  }

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith('#EXTINF')) {
      pending = parseInfo(line);
      continue;
    }
    if (line.startsWith('#EXTGRP')) {
      if (pending) {
        const g = line.slice(line.indexOf(':') + 1).trim();
        if (g) pending.group = g;
      }
      continue;
    }
    if (line.startsWith('#')) continue;

    // 接受两种地址：绝对 URL（scheme://…）与站内相对路径（/ysp/…，App 内置中继的
    // 内置清单写法；web 版同样能解析，只是播放需要 /ysp/* 网关）。其余行视为坏行丢弃
    if (pending && (/^[a-z][a-z0-9+.-]*:\/\//i.test(line) || /^\/[^/]/.test(line))) {
      const dupKey = normName(pending.name) + '|' + line;
      if (seen.has(dupKey)) { pending = null; continue; }   // 同频道同地址的重复行，丢弃
      seen.add(dupKey);
      pending.url = line;
      out.push(pending);
      pending = null;
    }
  }
  return out;
}

function parseInfo(line) {
  const info = { name: '', logo: '', group: '', url: '', tvgId: '', catchup: '' };

  const logo = /tvg-logo="([^"]*)"/i.exec(line);
  if (logo) info.logo = logo[1];

  const grp = /group-title="([^"]*)"/i.exec(line);
  if (grp) info.group = grp[1];

  const nm = /tvg-name="([^"]*)"/i.exec(line);
  if (nm) info.name = nm[1];

  // 节目单匹配键（akira 的 tvg-id 就是频道名）与频道级回看开关（"none" 表示不回看）
  const id = /tvg-id="([^"]*)"/i.exec(line);
  if (id) info.tvgId = id[1];
  const cu = /catchup="([^"]*)"/i.exec(line);
  if (cu) info.catchup = cu[1];

  const comma = line.lastIndexOf(',');
  if (comma > -1) {
    const disp = line.slice(comma + 1).trim();
    if (disp) info.name = disp;
  }

  if (!info.group) info.group = '未分组';
  if (!info.name) info.name = '未命名频道';
  return info;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (m) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));
}
