# 测试结果协议（首轮）

`manifest.json` 指定视觉测试各项 ID 和必测属性。`result.js` 使用明确的 `expectTrue` / `Reporter.check`，只有严格的 `true` 才通过；普通函数返回 `undefined` 不影响已经执行的断言。`skip` 和 `blocked` 需要说明原因。结果 JSON 写入标准输出，包含 schemaVersion、逐项结果、计数和退出码。

退出码：0 为必测通过，1 为存在 FAIL，2 为必测 SKIP / BLOCKED，3 为清单、结果或运行器协议错误；优先级为 3 > 1 > 2 > 0。可选项 SKIP / BLOCKED 单独统计，不记 PASS。任何已执行的 FAIL 都阻断。

运行框架元测试：`node tools/test-harness/meta-test.js`。每个场景在独立子进程检查状态和退出码。运行视觉测试需先启动隔离测试栈；默认页面 `127.0.0.1:39108`、房间 API `127.0.0.1:17883` 和 LiveKit 健康地址 `127.0.0.1:17880`。可以用位置参数、`WATCH_TEST_API`、`WATCH_TEST_LIVEKIT_HEALTH` 和 `CHROME_PATH` 指定环境。截图写入 `WATCH_SHOTS_DIR` 或系统临时目录下的新目录。环境缺失报告 BLOCKED，不自动连接旧线上服务。

首轮只迁移会议视觉测试；其他脚本和 CI 尚未接入。`runCase` 的时间限制能判定超时，但不能强制停止任意脱管异步工作；有外部进程或资源的测试还需要专门的取消和清理机制。视觉测试使用 Playwright 操作超时及既有等待，尚无完整的测试进程总超时。
