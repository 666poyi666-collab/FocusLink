> 发布日期：2026-12-02
> 对应提交：`d029312`
> 发布类型：候选补丁
> 验证状态：三端已同版（Windows / 小米 / 华为 1.12.0）

# FocusLink 1.12.0

## 本次改动

时间之带（PC 专注页底部）的两处运动改造：

- 总览刻度默认改成连续映射（`continuous`）：820ms 变焦里两档刻度按对数距离同时存在、权重合计恒为 1，不再有整层刻度成批换档的跳变。诊断开关 `__flTickMode` 仍可显式切回 `ladder` / `crossfade`。
- 连续镜头加位移预算：画面移动不足 0.12px 时不重绘。165Hz 屏上由约 154 次/秒降到约 66 次/秒，60Hz 屏不受影响；变焦、暂停离子、结束退场仍然满帧。

## 实测（隔离实例，软件光栅，主线程口径）

| 项目 | 改前 | 改后 |
| --- | --- | --- |
| 6 秒窗口 `TaskDuration` | 616ms | 350ms |
| `RecalcStyleDuration` | 142ms | 34ms |
| rAF 间隔 p50 / p95 | 6.4ms / — | 6.3ms / 6.3ms |
| 长任务 | 0 | 0 |

## 验证

- 源码门禁：`format:check` 0、`lint` 0、`typecheck` 0、`npm test` 189 文件 / 1660 用例全绿。
- 新增契约：`tests/desktopRibbonMotionBudget.test.ts`（3 例）。
- Windows：静默覆盖安装，回读 `DisplayVersion=1.12.0`、`FileVersion=1.12.0`；`smoke:window-visible:launch` 与 `verify:packaged` 通过。
- Android：`versionCode=1395`、`versionName=1.12.0`；小米 192.168.1.5:5555、华为 192.168.1.7:5555 已装。
- 已知限制：本机测量环境关闭 GPU（`--disable-gpu`），绘制与栅格数字不可外推；主线程与帧间隔数字可信。

## 产物

- `FocusLink-1.12.0-x64.exe` — SHA256 `fe906b3912ec63e83e68942bdba4c53ab4f6a3a1b687f2dd95096b932a13a97f`
- `FocusLink-1.12.0-x64-portable.exe` — SHA256 `13f5b1555c2f53b2b20af4c2f457f5bbf18428258586d89474ad2508c1b1afc6`

## 三端安装矩阵

| 端 | 版本 | 回读 |
| --- | --- | --- |
| Windows x64 | 1.12.0 | `DisplayVersion=1.12.0`、`FileVersion=1.12.0` |
| 小米 22041216C | 1.12.0 | `versionCode=1395`、`versionName=1.12.0` |
| 华为 DBY-W09 | 1.12.0 | `versionCode=1395`、`versionName=1.12.0` |