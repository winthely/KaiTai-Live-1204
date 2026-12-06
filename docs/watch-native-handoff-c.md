# macOS 会议窗口交接

主页面先停止自身共享连接并释放主会议连接，再通过受限原生桥向会议窗口一次性交接会话。会议窗口读取会话、向房间服务验证并连接主会议后报告 ready；窗口创建本身不代表接管成功。启动失败、主会议意外断开、WebKit 进程终止或 20 秒内未 ready 时关闭窗口，主页面尝试重新接管。共享者切换窗口时当前采集会结束，不能视为无缝转移。

交接诊断默认写入 `~/Library/Application Support/IPTVWeb/diagnostics/watch-handoff.jsonl`，可在隔离测试中通过 `KAITAI_HANDOFF_LOG_DIR` 指定目录。日志使用字段白名单，包含随机窗口 ID、会话摘要、时间、阶段、连接状态、代次和轨道 SID；不包含完整 Token、成员凭证、密钥或认证 URL。

`node tools/poc/native-c/run.js <场景>` 在独立临时目录构建真实 AppKit 和 WKWebView，启动本地隔离服务；支持 `normal`、`pair`、`broken`、`session`、`handoff_timeout`、`main_failure` 和 `pair_share_failure`。`pair` 使用 Chrome Canvas 模拟共享，不验证系统选择器或真实摄像头与麦克风。测试需要本地 LiveKit 1.13.11、Chrome、Xcode 命令行工具、mpv 头文件和已有 App 的 mpv 动态库；可通过 `KAITAI_MPV_HEADERS` 和 `KAITAI_NATIVE_TEMPLATE` 指定路径。端口 17880、17883、39108、39109 和 UDP 17900 必须空闲。`KAITAI_NATIVE_REUSE` 仅在源码摘要一致时复用已构建的临时二进制。报告明确标注测试或前置条件失败，不保存认证凭证。

隔离测试现默认启动仅绑定 `127.0.0.1:17901` 的临时 STUN，并在测试副本中将 ICE 服务限定到该地址；端口必须空闲。`KAITAI_TEST_LOOPBACK_STUN=0` 可关闭该服务进行对照。`pair_idle` 只验证双端主会议、未开启共享的窗口交接；`navigation` 在测试副本中访问不可达的回环地址，以验证真正的 WKWebView 导航失败回退。浏览器原生 ICE 事件、统计和候选类别仅用于测试诊断，不记录候选地址。无 STUN 对照与本机 STUN 的三次单客户端测试分别全部失败和全部通过，但双端窗口交接仍可失败；不能据此宣称正式网络连接问题已修复。

后续定位发现临时 STUN 在收到非回环来源请求时可能因回复失败退出，早期运行器未检查中途退出。现只回应回环来源；已知不可达错误记录后继续服务，其他错误仍抛出；测试在开始和结束均探测服务，并把中途退出或响应失败判为失败。修复后单一回环 STUN 的双端原生窗口空闲交接和 Canvas 共享交接各连续三次通过；这些结果仅验证本地隔离环境，不证明跨网络连接稳定。早期未检查 STUN 存活的报告保留为历史记录，不作为该项通过的独立证据。

`node tools/poc/native-c/sample.js A|B|C|D` 按显式指定的 `KAITAI_APP_PIDS`、`KAITAI_WEBKIT_PIDS`、`KAITAI_CHROME_PIDS`、`KAITAI_LIVEKIT_PIDS` 采集 CPU 和 RSS；未能确认归属的进程标记 BLOCKED。`KAITAI_SAMPLE_SECONDS` 控制采样时间。它不自动识别 WebRTC 连接或帧统计，不构成完整性能验收。

初始 WebRTC 连接在部分本机运行中失败，正式网络中的根因尚未确认。早期隔离实验没有限制 ICE 服务，不能作为完全离线的证据；新版测试适配器使用上述本机 ICE 配置。旧高权限 Token 在有效期内仍可能重连旧 Share Room，房间代次隔离并不等于即时吊销。
