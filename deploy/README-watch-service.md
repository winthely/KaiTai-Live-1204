# 一起看房间服务

`watch_service.py` 是根据仓库中客户端调用和设计记录重新编写的房间服务，**不是原线上服务的源码**。它负责创建和加入房间、签发 LiveKit 令牌、切换模式、更新会议窗口心跳和撤销邀请；音视频仍由单独的 LiveKit 服务处理。

该服务最初用于本地开发和协议验证，不能直接覆盖旧版线上服务。新版独立入口的实际部署、旧版兼容边界和回滚方法见 `docs/watch-online-v2.md`；仓库默认配置仍供隔离测试使用。

## 配置和运行

macOS arm64 新机器可先运行 `python3 tools/setup_watch_livekit.py`，它从 Homebrew 官方发布源下载并校验固定版本到 `.runtime`，不会安装到系统目录或覆盖已有文件。其他平台通过 `LIVEKIT_TEST_BIN` 指向另行安装的 LiveKit 程序，用于隔离测试。

本机测试环境已配置 LiveKit 后，可双击仓库根目录的 `启动一起看本地测试.command`，或在仓库根目录运行 `python3 tools/watch_local.py`，然后打开 `http://127.0.0.1:39107/`。脚本在本机启动网页、房间服务和 LiveKit；按 Ctrl+C 停止。它使用临时房间数据，停止后房间消失。邀请地址只对本机有效，不能让其他设备或朋友通过互联网加入。

需要 Python 3.9+ 和另行部署的 LiveKit。测试环境可参考 [LiveKit 本地运行说明](https://docs.livekit.io/transport/self-hosting/local/) 启动独立的开发实例。不要将生产密钥写入仓库或命令历史，建议通过受保护的环境变量注入。

```sh
mkdir -p .runtime
export WATCH_DB="$PWD/.runtime/watch-rooms.sqlite3"
# 通过受保护的环境注入 LIVEKIT_API_KEY、LIVEKIT_API_SECRET 和 LIVEKIT_URL
python3 deploy/watch_service.py
```

默认只监听 `127.0.0.1:7882`。`WATCH_HOST`、`WATCH_PORT` 可调整监听地址；跨域开发时用 `WATCH_ALLOWED_ORIGINS` 指定逗号分隔的允许来源，默认不允许跨域。反向代理需处理 TLS。生产环境不得使用 LiveKit 开发模式密钥。

仅在隔离测试副本中，修改 `web/watch-config.js`，将 `enabled` 设置为 `true`，`api` 设为测试房间服务地址（同源代理可填空字符串），`inviteBase` 设为测试网页地址（以 `/` 结尾）。HTTPS 网页必须配套 HTTPS API 和 WSS LiveKit。未设置密码的房间可通过房间号或有效邀请链接加入；设置密码的房间可使用房间号和密码，或有效邀请链接加入。

运行测试：

```sh
python3 tools/smoke/watch_service_test.py
```

客户端协议联调使用 `tools/smoke/watch-service-client.js`，需要在本机 39107 端口启动 `web/` 静态服务，并在 17882 端口启动允许来源 `http://127.0.0.1:39107` 的测试房间服务。该测试模拟 LiveKit 连接，不能证明音视频传输可用。

## 接口

所有写操作为 JSON POST；`GET /healthz` 检查服务，`GET /api/room?code=...` 查询模式和心跳。

| 接口 | 请求字段 | 说明 |
| --- | --- | --- |
| `/api/create` | `name`, `mode`, 可选 `password` | 返回 `code`, `key`（邀请密钥）, `hostKey`（房主密钥）, `hostIdentity`, `token`, `wsUrl`, `isHost`, `mode` |
| `/api/join` | `code`, `name`, 可选 `key` 或 `password` | 无密码房间允许仅凭房间号加入；否则须提供有效邀请密钥或房间密码，返回访客令牌。显式传入无效凭证不会回退到仅凭房间号加入。 |
| `/api/rotate` | `code`, `hostKey` | 返回新 `key`，旧邀请密钥立即失效 |
| `/api/mode` | `code`, `hostKey`, `mode` | 更新为 `follow` 或 `share` |
| `/api/resume` | `code`, `hostKey`, 可选 `key` | 重新签发房主令牌 |
| `/api/meeting` | `code`, `hostKey`, `open` | 更新或清除会议心跳 |

房主密钥不得放入邀请链接。访客令牌只允许发布麦克风和摄像头轨道；客户端聊天和播放同步仍使用 LiveKit 数据通道。

## 尚未完成

- 需要在隔离的 LiveKit 环境做真实双端测试；旧房间数据、旧邀请链接和房主凭证无法自动迁移。
- 房间从创建起 12 小时过期，并非在线期间自动续期；重启后 SQLite 中的房间保留。令牌有效期为一小时，尚未实现刷新。
- 撤销邀请只阻止使用旧链接再次申请令牌，不会踢出已加入的成员或撤销已签发令牌。踢人、服务端限流、数据备份及运维监控未实现。
- 当前拒绝 E2EE 请求；房间密码和 HTTPS 不等于媒体端到端加密。
- 本服务自身不提供 HTTPS、生产级限流或用户身份系统，未经过生产安全审查，不应直接暴露公网。

## A1 共享控制面（本地开发，待审核）

创建、加入和房主回接响应新增 `memberId`、`sessionId` 和 `sessionCredential`。共享接口使用 `Authorization: Bearer <sessionCredential>`，不得将凭证放入 URL、日志或报告。服务端根据已验证的创建、加入或房主回接生成身份和角色，成员凭证摘要存于 SQLite，不能以昵称、`host` 参数或客户端自报 ID 证明身份。旧客户端不会自动使用新增字段。

`GET /api/session?code=...` 使用同一成员凭证认证，返回 `code`、`memberId`、`sessionId`、`identity`、`role` 和 `hostIdentity`，用于会议窗口校验身份；响应不包含令牌或凭证，禁止缓存。凭证无效、过期或不属于指定房间时拒绝请求。该接口不创建会话、不延长凭证有效期，也不修改数据库。

新增数据表 `member_sessions`、`share_leases`、`used_share_rooms`；租约按会议主键唯一，使用 SQLite 写事务申请，生成独立共享房间并永久记录已分配 ID。租约保存所有者成员／会话、代次、版本、状态、预留期限、参与者 SID 和轨道 SID。`AUTHORIZING`、`UNAVAILABLE` 为保留状态；A1 基线不实现自动恢复或租约超时释放，A2 行为见下节。

| 接口 | 输入与效果 |
| --- | --- |
| `POST /api/share/claim` | JSON `code`；认证后原子申请，成功返回 `generation`、`version`、`share_room_id` 与 `RESERVED`，占用时返回 409。 |
| `POST /api/share/publisher-token` | JSON `code`、`generation`、`version`；仅当前所有者会话可申请，状态转为 `PUBLISHING`，返回发布凭证。 |
| `POST /api/share/confirm` | 上述字段及 `participantSid`、`trackSid`；服务端查询 LiveKit，确认本代房间中签发身份、参与者 SID、轨道 SID 和 SCREEN_SHARE 来源后转为 `ACTIVE`。 |
| `POST /api/share/viewer-token` | JSON `code`、`generation`、`version`；当前房间成员在 `ACTIVE` 时申请仅订阅凭证。 |
| `POST /api/share/stop` | JSON `code`、`generation`、`version`；仅所有者可停止或重复停止，先转为 `RELEASING` 并阻止新申请，随后由后台对账清理。 |
| `GET /api/share/state?code=...` | 认证房间成员，返回当前状态和代次；会话凭证放在请求头。 |

主会议 Token 的房主和成员均只允许发布 camera / microphone；共享发布 Token 仅允许 screen_share，观看 Token 禁止发布和数据发送。`WATCH_SHARE_TOKEN_TTL_SECONDS` 默认 300 秒，允许 30～3600 秒；`WATCH_LIVEKIT_API_URL` 可显式配置服务端 API 地址，未配置时仅在 WebSocket 地址无路径时从其来源推导。Token 明文不写入 SQLite 或日志。

**A1 基线的生命周期限制**：A1 原本仅进入 `RELEASING`；后台清理和恢复行为见下节。旧高权限 Token 不能即时撤销。LiveKit 1.13.11 本地实测：声明到期后 1、10、30 秒的测试 Token 仍被接受，过期 60 秒被拒绝；因此不能把声明 `exp` 当作严格断开或即时撤销边界。现有主页面仍按旧单 Room 流程发共享，主会议新权限会使该旧共享路径失效；前端接入阶段 B 之前不能视为完整功能。

A1 测试：`node tools/smoke/share-control-a1.js` 使用隔离回环服务、临时 SQLite 和临时密钥，输出统一结果协议；Token 到期检查以同一原始 Token 的 exp + 65 秒和 exp + 90 秒新连接均被拒绝为标准。先前 exp + 1 秒的 FAIL 原始结果仍保留；容忍期内可能被接受，不等于即时撤销。完整租约生命周期和旧 Token 安全边界仍须 A2 验证，不得据此用于生产。

## A2 共享租约对账（本地开发）

服务启动时自动开始后台对账。默认每 5 秒检查一次，`WATCH_SHARE_RECONCILE_SECONDS` 可配置（最小 0.1 秒）；活动共享须连续 3 次成功查询均发现房间、指定参与者、指定轨道或轨道来源异常，才进入 `RELEASING`。连续次数可通过 `WATCH_SHARE_RECONCILE_MISSES` 配置（最小 2）。查询失败不算作轨道缺失，并中断连续缺失计数。重启后的首次对账尚未确认时，共享申请、状态查询及发放新凭证返回 503；允许所有者请求停止。

准备中的 `RESERVED`、`AUTHORIZING`、`PUBLISHING` 超过 `lease_deadline` 后，条件更新为 `RELEASING`。停止或异常进入 `RELEASING` 后，服务端检查并删除旧 Share Room，再独立查询确认房间不存在，才条件更新为 `IDLE`。错误会记入对账表并继续重试；无法确认时不释放。所有租约变更使用会议、代次、版本、所有者会话及 Share Room 条件，旧代次不会更改新租约。

数据库迁移为增量建表 `share_recovery`：记录房间 ID、退役标识、连续缺失次数、最近检查时间、最近错误和更新时间。启动时从 A1 的 `used_share_rooms` 补齐记录，当前非空闲租约关联的房间不标记退役；保留原有表及数据。部署前应备份现有 SQLite 数据库，先对副本验证迁移；不要删除旧数据库。

已退役房间持续接受后台核查，若旧 Token 再次创建房间则再次尝试删除。删除房间并非撤销 Token；旧 Token 在有效期及服务端时钟容忍窗口内仍可能重建旧房间，服务端轮询间隔内可能存在短暂旧房间。客户端必须只使用服务端当前权威代次，不能把这种清理当成生产级 Token 撤销或实时安全边界。当前轮询每个退役房间，不是大规模部署方案。

本地隔离回归：`node tools/smoke/share-control-a2.js`。需要本机 LiveKit Server 1.13.11、Chrome、项目内置 JS SDK 2.13.0 和可用回环端口 18880、18883、18884、18889、UDP 18900。测试使用临时 SQLite 和临时签名密钥；共享为合成轨道，不代表真实设备验收。测试清单位于 `tools/smoke/share-control-a2-plan.json`。

A2 不接入现有网页或原生窗口；恢复及旧房间清理也不改变单个共享者可以发布多条共享轨道的既有事实。
