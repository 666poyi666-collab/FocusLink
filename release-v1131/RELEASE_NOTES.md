# FocusLink v1.13.1

> 发布日期：2026-12-15
>
> 对应提交：`522fcf8`
>
> 发布类型：候选补丁
>
> 验证状态：Windows 覆盖安装、窗口可见性、Electron 回归、性能预算与实时断线兜底通过；小米 22041216C 覆盖安装并回读 1.13.1 / 1406。手机与 PC 的真实跨端统计联调未在本轮执行。

## 主要变化

- **PC 操作即时显示**：开始、暂停、继续、结束点击后下一帧切换界面并标「同步确认中」；云端 ACK 后收敛，拒绝或超时回滚。小窗、托盘、快捷键共用同一入口，自动化和 MCP 仍等待权威确认。
- **结束画面保持完整**：结束 ACK 后保留已完成画面，直到本机账本导入完成；导入期间不触发滴答清单或番茄 To Do 的结束写入。
- **移动统计补上进行中会话**：手机用与桌面相同的账本口径计入云端实时会话和本机离线会话，按 sessionId 去重；PC 统计读取已确认快照。
- **自动对齐**：手机进入统计页、回前台或收到远端结束后拉取完成账本；统计页可见时低频增量校对，后台停止，失败沿用既有退避。
- **清缓存可重建**：一个事务清空完成账本、v2 实体状态和游标起点，保留未上传会话、本机专注、冲突和操作历史；下次同步从 epoch 起点全量重拉，且清缓存后的强制重建不适用前台 freshness 去重。

## 验证

- Node 22.22.2：`format:check`、`typecheck`、`lint`（0 错误，2 项历史警告）、207 文件 / 1,886 项测试、官方源运行依赖审计 0 漏洞通过；`npm run build` 通过。
- Windows：`npm run dist` 产出安装版与便携版；便携版启动自检 PASS（`version=1.13.1 commit=522fcf8`）；Electron 回归与性能预算 PASS；实时断线兜底 smoke 通过。
- Windows 实装：从 1.13.0 静默覆盖退出 0，卸载登记 `DisplayVersion=1.13.1`、安装 EXE `FileVersion=1.13.1`；`smoke:window-visible:launch` 回读主窗口可见并回收实例。
- Android：`testDebugUnitTest` 41 项全过，`lintDebug` 与 `assembleRelease` 成功；小米 22041216C `adb install -r` 成功，回读 `versionName=1.13.1` / `versionCode=1406`，原有安装时间保留，启动 Status ok。
- 华为 DBY-W09 未安装；按仓库 2026-10-29 的 Windows + 小米设备范围，不作为本轮阻塞项。

## 已知限制

- 手机端统计包含进行中会话、自动拉取和清缓存重建目前由共享内核用例、IndexedDB 用例和安装后的启动验收支撑；未在本轮用两台真实设备读取同一账号账本做逐项对照。
- 端到端实时的 1ms 计时边界用例曾在高负载全量运行中偶发失败，随后定向复跑与全量运行均通过；未改核心计时语义。
- 历史 `smoke:ui` / `smoke:mini` 脚本仍断言已废弃的任务页文案与小窗字号，运行即失败；本轮未改这些脚本，也未将其结果计为通过。
- 本轮未创建 tag、未上传 GitHub Release。

## 下载与校验

| 文件 | SHA256 |
| --- | --- |
| `FocusLink-1.13.1-x64.exe` | `0368C398996D61246891BBA557D105431683154B3822E56530C2AA96F031738A` |
| `FocusLink-1.13.1-x64-portable.exe` | `DC05CF3B9E4FE826CB12EE67DF878E8B6CFF33B975C7034F4A24B2C683F3A506` |

同时提供 `SHA256SUMS.txt`。Android APK 备份位于 `.tmp/android-apk-backups/FocusLink-1.13.1-1406-release.apk`，SHA256 `0C56C4FB6AECCA0578276176A613CCE14B5AAB11E44DC4C87496C40BF1DCA3C0`。
