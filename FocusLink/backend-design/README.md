# FocusLink 后端设计索引

> 适用版本：v1.x，Windows 基线 v1.13
>
> 当前版本：v1.13（手机/平板 renderer：任务页按滴答清单复刻、本机通知链路、时间之带三表现与九种仪表；v1.7.4 起本机会话进入原生前台服务；不改数据库、IPC 语义、同步协议、设备配对与第三方投递逻辑）（v1.10.7 切页常驻面板与主题强调色令牌）（v1.11.0 版本常量与发布目录同步至 release-v1110；PC-only 轮次）（v1.11.1 版本常量与发布目录同步至 release-v1111；华为平板 DBY-W09 纳入三端装机矩阵）（v1.11.2 实时断线接管补齐 lastTick 之后的时长，修短记账）（v1.11.3 本机已结束会话拒绝复活；服务端幂等收口 live 残留；DO 代码更新改为 immediate）（v1.11.4 本机 running/paused 会话通过 adopt 交接给实时权威；暂停边界用暂停起点收口最后一段；服务端按 serverTime-clientNow 平移时间线，并按 pause 与 segment 的交集扣减嵌套暂停；wrangler 升至 4.167.0 以启用 Durable Objects 立即更新策略）（v1.11.5 版本常量与发布目录同步至 release-v1115；PC 看板 UI 重设与全局样式细节收敛，PC-only 轮次）（v1.11.6 版本常量与发布目录同步至 release-v1116；统计页中列与右栏并成一张纸，PC-only 轮次）（v1.11.7 移动端切页改成瞬时切换并压下整页动画；v1.11.8 移动看板结构重做与动画静默层；v1.11.9 移动四页常驻，切页稳态 12–22ms；v1.12.0 PC 时间之带刻度连续化与位移预算）（v1.12.2 移动统计改走 buildSessionAnalytics 与桌面端同源；PC 统计下钻与任务页乐观更新回滚；PC-only 轮次）
>
> 文档责任：Electron 主进程、SQLite、IPC、任务 Provider、同步、测试与发布。

这个目录是后端设计与维护的唯一规范入口。`electron/` 和 `shared/` 是运行时事实，本文档负责解释不变量与验收边界；不再维护 `docs/`、`backend/` 或 `shared-contract/` 的平行文稿。

## 后端档案

### 架构与数据

- [BACKEND_SPEC.md](BACKEND_SPEC.md)：架构、数据、IPC、计时、任务、第三方投递与跨设备同步的单一真相。
- [本地自动化接口方案](BACKEND_SPEC.md#本地自动化接口方案2026-11-02待实现)：CLI/HTTP、专注补录与修正、人工与 AI 并发、显示收敛及番茄投递；设计已写入，尚未实现。

### 测试与发布

- [TEST_AND_RELEASE.md](TEST_AND_RELEASE.md)：自动化、真实服务、打包、校验和 GitHub Release 门禁。
- [INSTALLER_TROUBLESHOOTING.md](INSTALLER_TROUBLESHOOTING.md)：Windows 安装、升级、卸载错误编号与可复现排查命令。
- [SYNC_TROUBLESHOOTING.md](SYNC_TROUBLESHOOTING.md)：跨设备实时专注、账本同步和本地孤立暂停的稳定故障编号、诊断顺序与可逆处理。
- v0.12.53 已完成移动端本地优先、公网 Cloudflare 同步、Android 悬浮条性能、Windows 覆盖安装修复和三端同版门禁；小米超级岛在指定 HyperOS ROM 上得到明确的 OEM Focus 授权拒绝兼容性结论，标准通知与悬浮条继续可用。
- [根 CHANGELOG](../../CHANGELOG.md)：跨版本历史的唯一索引；最近三个版本的完整正文保留在根 `release-v*/` 目录。

### 开发与交接

- [AI_HANDOFF_CHECKLIST.md](AI_HANDOFF_CHECKLIST.md)：维护者接手、实现和交付清单。
- [IMPLEMENTATION_LOG.md](IMPLEMENTATION_LOG.md)：产品级 Bug/事故证据与根因、关键实现决策、三端验证矩阵、部署结果和遗留风险。
- [../frontend-design/FRONTEND_SPEC.md](../frontend-design/FRONTEND_SPEC.md)：用户可见行为、主题、动效与小窗表现。

## 源码责任

| 路径 | 责任 |
| --- | --- |
| `electron/main.ts` | 生命周期、窗口、renderer 受控恢复、托盘、开机启动和后台任务 |
| `electron/ipc.ts` / `preload.ts` | IPC 实现与 context-isolated API |
| `electron/timer/` | 状态机、三时间账本、持久化与恢复 |
| `electron/db/` | SQLite schema、迁移、查询和事务 |
| `electron/tasks/` | 滴答工作台、本地兼容任务与 dida CLI Provider |
| `electron/integrations/` | TickTick OAuth 与番茄 To-do 适配 |
| `electron/sync/` | dida 队列与番茄持久补传 |
| `cloud/` | FocusLink 已结束账本与实时会话协议的本地测试 HTTP 后端；不承载生产身份承诺 |
| `shared/` | 跨进程类型、IPC API 和纯策略 |
| `shared/sync/` | 多端传输 DTO、校验、幂等指纹与端点安全策略 |
| `tests/` | 快速、隔离、可重复的回归测试 |
| `scripts/` | 构建、回归和真实 smoke |

## 产品标准

以下五条原在仓库根 `docs/PROJECT-STANDARDS.md`，`docs/` 于 v1.6.6 删除后并入本节，仍是产品级硬标准：

- 产品正式名是 FocusLink；`Foxlink` 只作历史兼容标识。
- 云端 MCP、同步适配器和主应用共享同一份合同与同一条发布记录，不得各自另立一套字段语义。
- Account Durable Object 是业务权威；D1 里的 MCP 投影只读，不接受独立业务写入。
- MCP 只暴露经批准的专注与任务字段，不返回备注、标签、设备标识、凭据或本地诊断信息。
- 旧的本机 MCP 链路只保留迁移兼容，不得再被描述为「电脑关机后仍可用」的能力。

## 文档维护规则

- 稳定规则只写一处；前端文稿描述体验，后端文稿描述事实和副作用。
- 产品级 Bug/事故只在 `IMPLEMENTATION_LOG.md` 留事实记录；可重复故障只在对应 troubleshooting 文档分配稳定编号。每轮开始前必须先读当前实施日志、相关故障编号和完整 `TEST_AND_RELEASE.md`，不得另建平行 Bug 日志。
- 一次性调试报告、命令输出、截图和生成 JSON 不进入仓库。
- 新增 IPC、数据字段、Provider 能力或同步状态时，同一变更必须更新后端规范、类型、测试和 Release 正文源。
- 每个发布目录只保留安装版、便携版、`SHA256SUMS.txt` 与 `RELEASE_NOTES.md`。
