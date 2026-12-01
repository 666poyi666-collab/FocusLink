# FocusLink v1.11.8

> 发布日期：2026-12-01
>
> 对应提交：`e93ee51`
>
> 发布类型：候选补丁
>
> 验证状态：Windows 与小米已按 1.11.8 装机；华为平板不可达；本版已被 1.11.9 取代

## 主要变化

- **移动静默层**：新增 `src/mobile/perf-quiet.css`，在 `main.tsx` 最后加载；移动运行时所有动画/过渡压到 1ms、延迟 0ms、只播一次，8 个玻璃面关闭 `backdrop-filter`，保留 `animationend` 语义。PC 端动效不变。
- **统计看板 3.0**：吸顶范围条 → 今日英雄（大字时长 + 64px 环 + 次数/最长/空档）→ 今日时间轴（44px 行、<60 秒只写开始时间、264px 内滚）→ 近 7 日 7 列竖柱（空日 `—`）→ 「更多」折叠（任务投入/空档明细/时间构成）→ 逐条账本。
- **实测**：412×915 DPR2.625、9 段本机记录，统计页 2,145 → 1,025 CSS px（-52%），DOM 564 → 495，运行中动画 7 → 0，四页 `slowCount=0`，玻璃面 0；8 次切页 `commit` 0–1ms、`layout` 0、无长任务。
- **版本**：`1.11.8`；Android `versionCode 1393` / `versionName 1.11.8`。

## 验证

- 契约：`mobilePerfQuietLayer.test.ts` 4 例（层序、1ms/0ms 声明、玻璃面、只作用 mobile-focus）；dashboard 相关 5 文件 63 例绿。
- 样式顺序：`mobileTouchTargetContract.test.ts` 的 `DOCUMENTED_CSS_ORDER` 已追加 `perf-quiet.css`，并断言只出现一次且最后加载。
- 测量：`FocusLink/.tmp/mp/run.cjs`（Electron 412×915 DPR2.625，`MP_MODE=session`，9 段本机记录）输出 `FocusLink/.tmp/mp/result.json`；统计页 `pageH=1,025`、`nodes=495`、`total=0`、`slowCount=0`、`glass=0`。
- 设备：华为 DBY-W09 `adb connect 192.168.1.7:5555` 仍 10060 超时；Windows 与小米同版装机在本记录落盘后执行。

| 设备 | 回读项 | 状态 |
| --- | --- | --- |
| Windows（本机） | `DisplayVersion` / `FileVersion` | 已装：`DisplayVersion=1.11.8`、`FileVersion=1.11.8`（静默覆盖，`smoke:window-visible:launch` 与 `verify:packaged` 均通过） |
| 小米 22041216C（`192.168.1.5:5555`） | `versionName=1.11.8` / `versionCode=1393` | 已装：`adb install -r` Success，`dumpsys package` 回读一致 |
| 华为 DBY-W09（`192.168.1.7:5555`） | `adb connect` | 未装：`10060` 连接超时 |

产物 SHA256：`FocusLink-1.11.8-x64.exe` = `ac8af3e2845002b70e631bf4052c9ed9ffb56d62e863d2e3100db266d3a97025`（125,730,499 B），`FocusLink-1.11.8-x64-portable.exe` = `833ec4cf2a150a5cc291517e1979101254f419a29fd387ab9486b323a620c80b`（125,505,365 B）。

## 本版已知问题（已在 1.11.9 修复）

- `APP_DISPLAY_VERSION` 停留在 `1.11.6`，导致 1.11.8 安装包与真机的「设置 → 关于」显示 `v1.11.6`；1.11.9 已改为与 `APP_VERSION` 同源，并新增 `tests/versionConsistency.test.ts` 拦截漏改。

## 升级提示

- Windows 使用安装器静默覆盖后，回读卸载注册表与已安装 EXE 版本，并重新启动应用。
- Android 使用同版本 APK 执行 `adb install -r`，保留应用数据并逐台回读 `versionName` / `versionCode`。
- 本版只改移动端渲染、动画与统计布局，不改专注时长算法；升级后本机未同步记录仍按队列状态显示。

## 已知限制

- 华为平板本轮仍不可达（`192.168.1.7:5555` 10060 超时），三端同版门禁未闭合；在回读完成前不得宣称三端已验收。
- 任务页长列表尚未在真机做滚动验收；本轮移动测量只覆盖 412×915 DPR2.625。
- Windows 与小米同版安装待文档落盘后执行，矩阵状态以回读结果为准。

## 下载与校验

| 文件 | SHA256 |
| --- | --- |
| `FocusLink-1.11.8-x64.exe` | `<SHA256_INSTALLER>` |
| `FocusLink-1.11.8-x64-portable.exe` | `<SHA256_PORTABLE>` |

同时提供 `SHA256SUMS.txt`。
