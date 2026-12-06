# 开台直播 · 验证地图（Validation Map）

> 改了什么，最低成本跑什么。原则：**先跑最便宜的能证明改动的验证，再谈更贵的**。
> 所有脚本默认从仓库根目录执行。

## 0. 通用前置

冒烟脚本需要本机可解析的 `playwright-core` 和系统 Chrome；也可用
`PLAYWRIGHT_CORE_PATH` 指向该包，或用 `NODE_PATH` 指向包含该包的目录。
推荐使用 Node 24 与 pnpm 11.25.0，运行 `pnpm install --frozen-lockfile`。
`CHROME_PATH` 可指定 Chrome 可执行文件；默认使用 macOS 系统 Chrome。
先启动测试网页；下面的隔离服务使用 39108 端口，避免干扰用户的 39107 房间。

```bash
python3 tools/watch_test_stack.py  # 需要 LIVEKIT_TEST_BIN，或本机已配置的 .runtime 二进制
WATCH_TEST_BASE=http://127.0.0.1:39108 bash tools/smoke/run-all.sh --with-watch
node tools/smoke/watch-authority.js http://127.0.0.1:39108
```

CI 在独立环境下载校验过哈希的 LiveKit 并使用内存房间数据；旧版线上协议不具备可信房主身份保证。屏幕共享环境不支持时报告跳过，设置 `WATCH_REQUIRE_SHARE=1` 可要求该项必须通过。
隔离 LiveKit 日志默认追加至 `.runtime/diagnostics/livekit-test.log`，可用 `WATCH_TEST_LOG` 指定位置；日志可能包含参与者标识，应按本地调试资料处理。

```bash
# JS 语法（改任何 web/*.js 后第一件事，1 秒）
for f in web/js/*.js web/watch-config.js tools/smoke/*.js; do node --check "$f" || exit 1; done
python3 tools/check_inline_scripts.py

# 构建产物核对（构建后必做，防误装旧包）
./mac-app/build.sh && ls -la mac-app/build/
# ⚠️ 禁止 `./mac-app/build.sh | grep xxx` —— 管道吞退出码，构建失败也会"成功"
```

## 1. 改动 → 验证对照表

| 改动范围 | 必跑 | 补充 |
|---|---|---|
| web/*.js 任何改动 | `node --check` + 构建 + 无头 Chrome 冒烟（§2.1） | |
| 顶栏 / 控制条 / header 布局 | §2.2 按钮可点性 | 确认 `sendHeaderControls` 仍覆盖新按钮 |
| 频道列表 / EPG 渲染 | §2.1 + 人工看一眼列表渲染 | 大清单（5k+ 频道）滚动流畅性 |
| 一起看 watch | §2.3 双端链路 + §2.6 音视频链路 | 默认使用上面的本机隔离测试栈；真实原生桥和设备另行验证 |
| 一起看邀请链接 / 房间号复制 | `node tools/smoke/watch-invite.js` | 本机隔离服务和 Chrome；验证直接复制、房间号复制、加入及撤销 |
| 一起看播放位置跟随 | `KAITAI_TEST_VIDEO=/path/to/video.mp4 KAITAI_TEST_HLS_DIR=/path/to/hls node tools/smoke/watch-position.js` | 需要至少 40 秒、可定位的 MP4，以及目录中的 `live.m3u8` 和本地 `segmentN.ts`；本机隔离服务和 Chrome；缺少任一素材为 BLOCKED；真实直播与原生联调另验 |
| 央视频中继 / 播放失败处理 | §2.1 + §2.7 中继失败自愈 4 断言 | 原生侧重编译后手检一次真实频道 |
| 抽屉（新增/改动） | §2.2 + 手检：打开时 mpv 画面层收起、关闭恢复 | 抽屉同构见 docs/ui-contract.md |
| 快捷键 / 菜单 | `IPTV_MENU_ACT=1` 自检（§2.4） | 三步法缺一即静默失效（docs/architecture.md §3） |
| mac-app/*.swift | 构建（编译即验证）+ §2.2 + 相关功能手检 | Swift 编译错误 build.sh 会报，看 exit code |
| 发版前 | §2.5 冒烟全量 + 双 tag + release 资产核对 | |

## 2. 冒烟脚本（tools/smoke/）

### 2.1 页面健康检查（最快，无头 Chrome 一次跑完）

```bash
node tools/smoke/health.js
```

断言：页面标题 / `hasLivekit` SDK 加载 / 频道列表元素存在 / 无 JS pageerror。**改动 web 层后跑这个 + 构建，就是最低成本闭环。**

### 2.2 按钮可点性（顶栏穿透回归）

```bash
node tools/smoke/buttons.js
```

断言：bookBtn 点击 → bookScrim 打开。背景：DragStripView 曾吃掉整条顶栏点击（2026-12-02）。浏览器端只能验 JS 层；原生 hitTest 穿透靠 App 内人工点一下预约/录制确认。

### 2.3 一起看双端链路

```bash
node tools/smoke/watch-pair.js http://127.0.0.1:39108
```

断言 9 项：建房（6位码）/ 加入成员互见 / B→A 聊天 / A→B 聊天 / 房主切台跟随 / 房主离开成员自动回大厅 / 进房自动开播（成员 hello 握手 → 房主应答当前频道+线路，成员自动跟上）/ 手动选线不被房主广播打回（同台多线路时）/ 关自动跟随只提示 + 「跟上」手动同步。运行时显式传入隔离网页地址：`node tools/smoke/watch-pair.js http://127.0.0.1:39108`。

### 2.4 菜单端到端自检（App 内，人工配合）
```bash
IPTV_MENU_ACT=1 /Applications/开台直播.app/Contents/MacOS/KaiTai
```

判定标准：网页状态真的变了（不是菜单能点）。

### 2.5 发版全量清单

1. `node tools/smoke/health.js && node tools/smoke/buttons.js`
2. `node tools/smoke/watch-pair.js && node tools/smoke/watch-audio.js`（若动了 watch 或桥）
3. 构建 + 核对 mtime + 装包人工冒烟（播放一个频道 / 开一次抽屉）
4. 双 tag → CI 绿 → release 双资产齐全 → `gh release edit <tag> --latest` 确认

### 2.6 一起看音视频链路

```bash
node tools/smoke/watch-audio.js http://127.0.0.1:39108
```

检查音轨发布与订阅、回声消除、视频及屏幕共享；具体结果以脚本输出为准。运行时显式传入隔离网页地址：`node tools/smoke/watch-audio.js http://127.0.0.1:39108`。使用模拟媒体设备，不能替代真实设备验收；屏幕共享跳过时须单独报告，不能视为该功能通过。

### 2.7 央视频中继失败自愈

```bash
node tools/smoke/ysp-retry.js
```

断言 5 项：fail 后透出中继真实原因 / 延迟补枪失败后才亮 mpv 原始错误 / 中继恢复时自动重播一次 / 同一播放动作只补一轮 / ended（EOF）同样自动重播。纯网页层 stub，不需要真机播放。脚本会 stub `__yspRelay`+`yspIds` 模拟 App 环境——不 stub 的话 resolvePlayUrl 走网页分支把地址映射到远程中继，自愈按设计不接管。延迟补枪间隔由 `yspHealRetryMs`（let）控制，测试调到 300ms。

## 3. 已知坑位（验证时要特别盯的）

- **build.sh 管道吞退出码**：`| grep` 后 grep 匹配 error 也返回 0 → 必须核对产物 mtime
- **版本号取 git describe**：不打 tag 构建出的版本号是旧的，自更新不会命中
- **watch 模块**：`watchState` 是 const 不挂 window，DOM 断言用 `#watchRoom.hidden` 等
- **无头 Chrome 里 stageTop/REC 按钮 hidden**：REC_SUPPORT=false，recBtn 点击无反应是正常现象，别误判为回归
- **双端测试房服务器残留**：watch-svc 有 cleanup 自动清理，测试房间码无需手工删
- **网页端访问密码门**：演示/冒烟脚本先 `localStorage.setItem('kaitai-auth-ok','ok')` 再 reload 绕过（密码 8800，App 内免密）
- **测试服务输出阻塞**：大量并发请求时，若临时 HTTP 服务的日志管道没人读取，脚本加载可能卡住并造成误报；将服务日志重定向或持续读取后再复测。
- **视频轨绑定不等于画面可见**：小窗也要校验几何尺寸和每路视频帧；避免播放器全局 video 样式影响嵌套小窗。
- **已有视频与连接竞态**：连接前注册轨道事件，房间 UI 初始化不能在订阅之后清空已创建的小窗；`watch-existing-track.js` 覆盖后加入场景。
- **房主回接重试**：不得在连接成功之前清除会议窗口托管状态；旧 `watch-delegate.js` 依赖 URL 凭证入口，B3 后须迁移并重新验证，当前不能作为通过证据。
- **B3 窗口与权限**：`watch-meeting-b3.js` 以模拟桥和媒体测试实际会议页面；不能代替实际原生桥、真实设备与屏幕选择器验收。旧会议测试的 URL 凭证入口已关闭，迁移之前不能把旧测试视为通过。
- **本机 STUN 测试服务**：只监听回环不等于所有收到的 UDP 请求都来自回环；向非回环来源回复可能失败。隔离测试必须拒绝非回环来源、验证 STUN 进程在场景前后仍存活且能响应，并保留异常计数。修复前未验证服务存活的历史结果不可单独作为通过证据；这不证明正式网络上的所有 ICE 问题均已解决。
- **中继重复响应头（2026-12-02 已修）**：YspRelay 的 `.ts`/`.m3u8` 曾自带 Content-Length/Cache-Control，与 main.swift respond 统一拼装层重复——curl 能忍但 Node 等严格客户端直接 `Parse Error` 断开。已改为只在响应体构造层写 Content-Type，长度与缓存头一律由拼装层出
- **无头截图黑画面**：Chrome CDP 截图不含视频合成层，且 4K 台多为 HEVC 无法解码（videoWidth=0）；要真实画面用 H.264 台（如湖南卫视 /ysp 中继线）+ canvas drawImage 抓帧
- **连麦无声根因（2026-12-02 已修）**：LiveKit SDK 订阅远端音轨后**不会自动挂载** `<audio>` 元素（`attachedElements` 为空），订阅成功≠能出声。必须监听 `trackSubscribed` 显式 `track.attach()`。验证音频链路看 `attachedElements.length`，别数 DOM 里的 `<audio>`——attach 的元素不进 DOM 也能出声。WKWebView 侧另需 `mediaTypesRequiringUserActionForPlayback = []` 放开有声 autoplay
- **视频轨同样不自动渲染（v1.8.0）**：远端摄像头/屏幕共享订阅成功后 SDK 只给 track，画面要自己 `track.attach(video)` 挂到小窗；本端画面靠 `localTrackPublished` 事件渲染。屏幕共享被系统「停止共享」按钮结束时走 `localTrackUnpublished`（`pub.source==='screen_share'`），开关状态要在这里复位，不能只听按钮点击
- **屏幕共享在 WKWebView 的版本门槛**：macOS Sonoma 之前的 WebKit 没有 getDisplayMedia（WebKit 274896），App 需 Sonoma+ 且首次弹系统「屏幕录制」授权；headless Chrome 冒烟用 `--auto-select-desktop-capture-source` 自动选源，无源环境断言跳过不判负
- **中继上游误走系统代理（2026-12-02 已修）**：URLSession 默认跟随系统代理；Clash 类订阅规则没覆盖 `cctv.cn`（只写了 `cctv.com`）时，取票/分片从境外节点出，被上游地域限制——症状是「源有效但间歇播不了，IINA 稍后能播」。YspRelay 已显式关代理（`connectionProxyDictionary` 三个 Enable=false）。自验：系统代理开着时 `curl http://127.0.0.1:<port>/ysp/cctv1.m3u8` 仍应秒回 200
- **网页版信令分流（2026-12-03）**：watch-svc 下发的 `livekitWsUrl` 保持 `ws://101.132.78.110:7880`（App/本地直连不绕 nginx）；https 网页版（https://watch.wusi321.top）在客户端强制改写为 `wss://watch.wusi321.top/lk`。**不要把 config.json 直接改成 wss 域名**——域名 DNS 若失效，App 连麦会跟着全断。媒体流量永远走 ECS UDP 7881-7891（SFU），App 与网页版流量消耗相同，不存在 P2P 省流路径
- **ECS 部署要点**：站点 `/etc/nginx/sites-enabled/watch.wusi321.top`（静态 `/var/www/kaitai` + `/api`→7882 + `/lk`→7880 wss），通配证书 `*.wusi321.top`；DNS 在阿里云解析（无通配记录，新子域要单独加 A 记录）；watch-svc 配置备份在 `/opt/livekit/config.json.bak-20261203`
- **上游 CDN 按 token 拒清单（2026-12-03，v1.8.1 已加回退）**：本机直连取票成功后，清单 URL 可能被 CDN WAF 按 token 403（`access control configuration`，错误页带本机真实 IP——证明请求是直连的），**同 IP 拉别的出口签的票却 200**；分片（.ts）不受影响。与代理、代码、UA 均无关，疑为上游对密集取票的临时风控，几小时自行恢复。排查时**别急着怀疑本地网络/代理**，先用对照实验（别的出口签的票同机拉取）分清「IP 被封」还是「token 被封」。验证回退：`curl -i http://127.0.0.1:<port>/ysp/cctv1.m3u8` 在本地失败时应返回远程中继的 `#EXTM3U` 清单（远程也不可用时 502 + 双方原因）；远程中继频道表与本机一致（ysp-<id>），分片为绝对上游地址播放器直连
- **裸 302 回退是毒丸（2026-12-03 二修）**：v1.8.1 的 302 回退没考虑远程中继自身失败时回的是「200 + 错误文本」——mpv 当清单解析失败抛 EOF，界面显示「播放已结束」，比直接报错更误导，自动重连也落空。**任何把播放器指给第三方地址的回退，都要先由中继验证响应是合法 HLS（#EXTM3U 头）再放行**。ysp 线路的 `ended` 事件现已纳入自动重连（直播没有「播完」，EOF 即故障）
- **resolvePlayUrl 分支改动别丢声明（2026-12-03 已修）**：网页分支改动把 `let m` 移进分支后，App 分支第一处 `m` 引用变成未声明变量——strict 模式 ReferenceError，App 内每次选台必炸、且 node --check 查不出（语法合法）。改动后必须跑 ysp-retry.js（它 stub App 环境走这条路径），别只跑 health
- **票据复用后的换票前提（2026-12-03）**：refresh 默认复用 `st.urls` 里的旧票，**任何需要"真的换一张票"的场景（分片全灭换 CDN 家族、票被 403）都必须先清空 `st.urls`/`firstSid`/`sameWindow` 再调 refresh**，否则 refresh 只会拿旧票刷清单，换票静默不发生。验证复用是否生效看日志：`票#N` 应远小于 `复用#N`（健康时买票 1~2 张/分钟）；`票#` 还在持续上涨说明复用没生效（比如上游清单地址真的是一次性快照——sameWindow≥4 的废票兜底会自动退回旧行为，功能不坏但降频失效，要回来查）
- **央视频 403 的官方对照**：akira/iptv 作者 issue #247 实锤「央视频 403 是探测太多太频繁」；其 kankanews 模块（commit d8bb3c83）同款 token 限频的官方修法=在途合并+按 token 排队+403 即弃票+换票限频。我们票据层改动先看这套范式，别另起炉灶
- **风控冷却期的现象不是回归（2026-12-03）**：买票成功但清单仍 403 会触发 5 分钟冷却，期间 `/ysp/<id>.m3u8` 毫秒级回 502（不撞上游）——这是设计行为，别当成中继挂了。判断是否冷却看日志「疑似上游风控 → 冷却 5 分钟走回退」。刷新间隔已随机化（st.nextRefreshGap 3.5~7s），minTicketGap 只剩远程回退缓存在用，改它不再影响本地节奏

## 4. 维护规则

新增功能交付时**顺手补一行对照表 + 一个断言**（如果适用）——这就是验证地图的生长方式。验证脚本坏了要修，不许注释掉断言让它"绿"。
