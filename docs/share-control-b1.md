# B1：独立共享控制模块

`web/js/share-control.js` 提供 `KaiTaiShareControl.ShareController`，当前没有接入主页面或会议窗口。每个控制器绑定一个已认证成员会话和一个由调用方持有的 Main Room；模块只创建、发布和断开自己的 Share Room，绝不向 Main Room 发布共享轨道。无需额外状态管理依赖。

## 接口

构造参数：`code`、`sessionCredential`、`memberId`、`mainRoom`、`sdk`；`apiBase`、`container`、`capture`、`onState`、`onError`、`pollMs`、`requestMs`、`freshnessMs`、`stopWaitMs` 可选。SDK 应为项目内置的 `LivekitClient`。`container` 用于挂载模块创建的视频元素，调用方不应把共享视频元素移动到其他位置。调用方负责安全保存凭证，不得把凭证写入日志或 URL。

- `refresh()` 通过房间服务查询权威状态；`notify()` 忽略通知载荷，只触发查询。调用方在 `onState` 收到新 ACTIVE 代次后，需要主动调用 `view()` 连接该代次。
- `view()` 查询 ACTIVE 状态，申请本代 Viewer Token，创建独立 Room，核对实际连接房间名，重新查询服务端状态，然后才显示订阅到的 screen_share 轨道。
- `startShare()` 原子申请租约，获取 Publisher Token，创建独立 Room，调用 `capture` 采集视频，发布 screen_share，再使用实际 Participant SID 和 Track SID 向服务端确认。
- `stop()` 停止本地采集，所有者请求服务端停止并等待 IDLE 或其他代次，最后断开共享 Room 并移除模块创建的元素。观看者仅断开自己的共享连接。并发重复调用合并为同一个操作；错误向调用方抛出。
- `close()` 停止轮询并清理共享连接和成员凭证；调用方自行管理 Main Room。

B3.1 增加可选的 `onPending`、`onReleaseStatus` 回调与 `retryStop` 开关。会议页面启用停止重试：回调状态 `STOPPING`、`RELEASE_PENDING`、`IDLE` 只表示本地释放流程，不替代 `onState` 返回的服务端权威状态；超过有界等待后保留原代次标识并继续核对。共享 Room 意外断开时先核对服务端代次，再决定正常结束、待确认或报连接异常。使用旧默认参数的其他调用方继续沿用原停止接口。

开始发布或观看后自动启动状态轮询。默认轮询 3 秒，请求超时 5 秒，权威状态的新鲜度时限默认为二者之和；查询失败或新鲜度超时后撤除当前共享画面并关闭共享连接。状态通知不直接改变代次或呈现媒体。旧代次异步结果、事件及状态回退不会使旧画面恢复。新连接须等待旧连接及其未完成的连接尝试结束；若不能确认旧连接结束，后续连接保持失败状态。浏览器可能暂停后台页面计时器，不能承诺后台页面在精确时限内立即清理；恢复执行时仍须重新核对状态。

服务端接口使用 `Authorization: Bearer <sessionCredential>`。写接口为 JSON POST：`claim` 接收 `code`；`publisher-token`、`viewer-token`、`stop` 额外接收 `generation` 和 `version`；`confirm` 再接收 `participantSid` 和 `trackSid`。状态查询为 GET `/api/share/state?code=...`。不要将旧 Token 可以连接旧房间视为当前代次仍有效。

## 本地验证

运行 `node tools/smoke/share-control-b1.js`。测试清单位于 `tools/smoke/share-control-b1-plan.json`，使用 `tools/test-harness/result.js` 输出逐项状态和退出码。测试需要 LiveKit Server 1.13.11、内置 JS SDK 2.13.0、Chrome、Python 以及空闲回环端口 19880、19883、19908 和 UDP 19900；使用临时密钥、临时 SQLite 和 Canvas 合成共享画面。真实屏幕选择器和 WKWebView 不包含在该自动化验收内。

## 接入限制

- 浏览器屏幕选择器通常要求用户手势。`startShare()` 在房间申请、授权及连接完成后才调用 `capture`；用户手势是否仍有效取决于浏览器与平台。主页面和会议窗口接入前必须在真实 Chrome 和 WKWebView 验证此时序，不得用 Canvas 测试代替。
- 单个共享者多条共享轨道的产品规则仍待确认，模块没有新增单轨限制。当前发布流程只采集一条视频轨道；系统音频不在本批次范围。
- 主页面、会议窗口的连接所有权、窗口交接及消息触发接入由后续批次完成。旧 Token 在有效期内仍可能重建旧房间；本模块的权威代次过滤不是 Token 吊销。
