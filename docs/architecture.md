# 开台直播 · 架构总览

> 本文档是 AI 与人改代码前的必读入口。改动涉及任何一层，请先读对应章节的"坑位清单"。

## 一、进程与视图层级（内嵌 macOS 版）

```
NSWindow (KaiTaiMainWindow, fullSizeContentView, 标题栏透明)
└─ HostContainerView (container, contentView)
   ├─ EditingWebView (WKWebView, 铺满)          ← 全部 UI 是网页
   │   ├─ 127.0.0.1:<动态端口> 本地 HTTP 服务（StaticServer，进程退出即消失）
   │   ├─ web/index.html + web/js/*.js（经典 script，非 module）
   │   └─ JSBridge via window.webkit.messageHandlers.iptv (WKScriptMessageHandlerWithReply)
   ├─ MpvPlayerView (mpv 内嵌视图, 叠在 webview 之上)   ← 位置由网页上报 #screen 矩形
   └─ DragStripView (顶栏拖动条, 叠在最上, x≥80 高52px) ← hitTest 穿透网页控件矩形
```

**关键事实（都是踩过的坑）：**

1. **mpv 视图在网页之上**：任何居中弹层（抽屉/设置面板）打开时必须 `mpvCall('overlay', {hidden:true})` 收画面层，关闭时 `closeDrawer` 按暂停态恢复。漏了的表现是"只见背景模糊、面板弹不出来"。
2. **DragStripView 覆盖顶栏整条**：网页按钮想可点，必须通过 `headerrects` 桥消息上报矩形（见 `web/js/80-watch.js` 的 `sendHeaderControls`），原生 `hitTest` 命中即穿透。改顶栏布局后要确认上报逻辑仍覆盖新按钮。
3. **reply 异步回写**：WKScriptMessageHandlerWithReply 的 replyHandler 必须先退出调用栈再回调（`DispatchQueue.main.async`），同步回会偶发 Promise 永挂。
4. **窗口 autosave**：`setFrameUsingName` 先于 `setFrameAutosaveName`；系统状态恢复 `isRestorable=false` 关闭（它会把全屏状态一起恢复）。
5. **焦点**：窗口首次 makeKey 后必须显式 `makeFirstResponder(wv)`，否则网页 keydown 收不到键盘。

## 二、JS→Swift 桥（action 一览，新增必登记）

| action | 方向 | 用途 |
|---|---|---|
| `probe` | JS→Swift→JS | 外部播放器列表 / embedded 标记 / 版本号 |
| `open` | JS→Swift→JS | 用外部播放器打开 URL |
| `mpv` | JS→Swift | 播放控制（play/pause/seek/overlay/pip 等，op 分发） |
| `save` / `download` | JS→Swift | 写文件（playlists 目录）/ 下载源 |
| `editing` | JS→Swift | 搜索框聚焦态（键盘监视器兜底用） |
| `uistate` | JS→Swift | 主题/密度等设置（菜单勾选态用） |
| `headerrects` | JS→Swift | 顶栏控件矩形（DragStripView 穿透判断） |
| `rec-notif-status` / `rec-notif-test` | JS→Swift→JS | 录制通知授权状态/测试通知 |
| `pip` | JS→Swift | 画中画开关 |
| `watch-win` | JS→Swift→JS | 会议窗口打开、关闭、状态与焦点；成员会话只在原生内存中一次性交接，会议页面验证会话并连接主会议后报告 ready，失败或超时关闭窗口并触发主页面回接；播放控制由房主窗口转发 |

窗口交接诊断、隔离测试方法和已知限制见 [macOS 会议窗口交接](watch-native-handoff-c.md)。诊断仅记录允许的状态字段和脱敏会话标识，不记录凭证、Token 或认证 URL。
| `rec-list` / `rec-create` / `rec-stop` / `rec-remove` / `rec-reveal` / `rec-open` / `rec-folder` / `rec-dir` / `rec-pickdir` | JS→Swift | 录制任务和目录管理 |
| `ai` / `ai-models` | JS→Swift | AI 请求与模型列表 |
| `appupdate` | JS→Swift | 检查与安装应用更新 |
| `jslog` | JS→Swift | JS 错误回传统一日志（任何 setup 失败都要打） |

本地新房间服务的点播进度跟随使用 `mpv` 的 `watch-position` / `watch-seek`：仅对与播放器当前路径完全一致、可定位且正在播放的媒体读取或定位；网页侧进一步限制为明确的文件视频地址。原生直播与回看时间对齐尚未验证。

新增 action 的三件事：JSBridge switch 加 case / 本表登记 / 前端调用处写 `.catch(()=>{})`。

## 三、快捷键注册三步法（缺一即静默失效）

1. 在 `web/js/` 内的 `window.__kaitaiMenu` switch 加 case（原生菜单 action 同名）
2. `mac-app/main.swift` 的 `buildMenu` 加 `menuItem("…", action: "同名")`
3. 需要全局快捷键时 `cmdShortcut` 表加 `(keyCode, shift)` 映射

三处漏任何一边的症状：菜单能点但什么都不发生，sendAction 返回 true、evaluateJavaScript 不报错。改完跑 `IPTV_MENU_ACT=1 /Applications/开台直播.app/Contents/MacOS/KaiTai` 自检，判定标准是**网页状态真的变了**。

## 四、构建与发布

- `./mac-app/build.sh`：产物 `mac-app/build/开台直播.app`。版本号取 git describe（**只有打了 tag 版本号才对**）
- **严禁 `build.sh | grep` 管道吞退出码**——grep 匹配到 error 也返回 0，会把旧包装上。验收标准：`ls -la mac-app/build/` 核对 bundle mtime
- 发版：双 tag `v<ver>` + `windows-<ver>` → push 触发双 CI → `gh release view <tag>` 核对资产（mac zip + windows zip）
- Windows 版共享同一套 web/（UI 自动可用），但 WebView2 麦克风权限未实现（一起看连麦无声，待补）

## 五、文档索引

- `docs/validation-map.md`：改了什么，最低成本跑什么验证
- `docs/watch-contract.md`：一起看状态、消息权限及服务边界
- `docs/ui-contract.md`：网页 UI 的结构约定（抽屉同构/选中态/响应式降级）
- `.changes/`：发布笔记（每个用户可见改动一份，发版汇总）
