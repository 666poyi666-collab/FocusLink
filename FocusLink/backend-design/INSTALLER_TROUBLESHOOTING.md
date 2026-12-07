# FocusLink Windows 安装器错误索引

## FL-INSTALL-019：release:verify 通过，但已安装包的构建提交仍带 -dirty

**结论**

发布记录格式通过与产物可追溯到干净源码提交是不同门禁；包内 dirty 标识必须通过正确构建流程消除。状态：阻塞，v1.9.9 的具体证据见实施日志 FL-RELEASE-20261102-DIRTY-BUILD。

**事实**

| 序号 | 事实 | 证据位置 | 证据类型 |
| --- | --- | --- | --- |
| ① | 生成器使用当前 HEAD，并在工作区存在变更时追加 -dirty | `FocusLink/scripts/build/gen-version.js:18`、`FocusLink/scripts/build/gen-version.js:49` | 证据记录 |
| ② | 构建规范要求干净提交，且生成文件与包内元数据不得含 -dirty | `FocusLink/backend-design/TEST_AND_RELEASE.md:424` | 证据记录 |
| ③ | 发布记录校验的读取集合不含已安装包或发布产物内嵌提交；记录中的对应提交只通过格式检查 | `FocusLink/scripts/release/verify-release-record.mjs:129`、`FocusLink/scripts/release/verify-release-record.mjs:167` | 证据记录 |

**问题**

P0 不据此推断数据损坏 — 构建追溯失败与运行功能故障分开判断 — 证据①②。

P1 无法按规范确认构建来源 — 后补源码提交不能改变已经生成的二进制元数据 — 证据①②。

P2 校验绿灯范围易误读 — 记录校验不能替代对产物的提交、启动和哈希检查 — 证据③。

**改动**

`FocusLink/backend-design/INSTALLER_TROUBLESHOOTING.md`：追加本条诊断；不修改已安装应用或发布资产。

- 先分别读取当前源码提交、生成文件、实际安装包/便携版内嵌提交和 Release notes；记录时间与构建来源，不把当前 HEAD 自动当成旧包来源。
- 保持对 release EXE 的 Git 排除规则，只读提取本机 app.asar 或在隔离启动中读取元数据；不得借诊断触发全仓 LFS diff，也不得在仓库根提取覆盖 package.json。
- 已装包带 dirty 时保留原值与原始验收记录。完成源码提交后，在干净工作区生成下一实际分发候选，按测试发布规范验证启动、设备安装与版本回读，再重算 SHA256。
- 门禁需核对真实包内提交与构建所用干净源码提交，记录提交与源码提交保持正确祖先关系；禁止手改 APP_COMMIT、移除 dirty 后缀或只调整说明宣称通过。

**收口（2026-11-02，v1.10.0）**

| 序号 | 事实 | 证据位置 | 证据类型 |
| --- | --- | --- | --- |
| ① | 新候选从干净提交 `07cf5a7` 构建，安装版包内 `APP_COMMIT=07cf5a7`，`-dirty` 出现 0 次 | `%LOCALAPPDATA%/Programs/FocusLink/resources/app.asar!/dist-electron/main-WezFA_U8.js:987` | 实测 |
| ② | `verify:packaged`、`installer /S` 安装回读与 `smoke:window-visible` 全部通过；小米同版 1.10.0 / 1376 | `release-v1100/RELEASE_NOTES.md:24`、`release-v1100/RELEASE_NOTES.md:25` | 实测 |

状态：已收口。v1.9.9 的 dirty 产物与原始验收记录保留为历史。记录校验脚本仍不读取二进制，新增门禁按「包内提交实测 + 对应提交必须是记录提交的祖先」执行，未改校验脚本。

## FL-INSTALL-018：Windows 清理测试创建的 junction 未被 Node 识别为链接

### 现象与边界（2026-10-27）

`tests/tempDataCleanup.test.ts:53` 创建 junction 成功，但 `assertSafeDirectChild` 未拒绝，导致完整 `npm test` exit 1。本轮只读探针在同一个测试根观察到：PowerShell 的 `Get-Item` 显示 `ReparsePoint` / `Junction`，Node 22.22.2 的 `lstatSync().isSymbolicLink()` 却为 false，`readlinkSync()` 返回 EINVAL。清理脚本本轮未修改，不能把测试失败归为已修复，具体 Windows 重解析点兼容原因仍待定位。

### 诊断与处理

1. 在隔离测试目录用 `fsp.symlink(target, link, 'junction')` 重现，分别记录 Node 版本、真实根与 ASCII 路径、lstat/readlink 和系统文件属性；不要对发布目录或用户数据试删。
2. 保持“只允许指定根直接子项、拒绝链接”的安全合同。不得跳过该测试、吞掉断言或只改预期来获得全绿；只有补齐可靠的重解析点检测并实测拒绝后才恢复清理/打包门禁。
3. 中文路径的 dida fixture 可通过把仓库父目录临时 `subst` 到空闲 ASCII 盘符、仅将 TEMP/TMP 指向映射下的测试目录来隔离；命令仍从真实 `FocusLink/` 运行，并在 finally 解除映射。这不等于 junction 检测已通过。

## FL-INSTALL-017：`smoke:window-visible:launch` 报「当天日志里没有本次 pid 的 `main window shown` 证据」（假失败）

### 症状

`npm run smoke:window-visible:launch` 退出码 1，输出里同时出现：

- `[launch-verify] window=pid=… handle=…`（窗口确实被枚举到）
- `[launch-verify] cleanup … removed=true`（实例确实被回收）
- 但断言报 `当天日志里没有本次 pid 的 `main window shown` 证据`

而 `%APPDATA%\FocusLink\logs\focuslink-<日期>.log` 里明明有那一行：
`main window shown {"trigger":"ready-to-show","force":false,"visible":true,"pid":<本次 pid>,…`。

### 根因（两个叠加，v1.6.8 实测）

1. **日志是「按文件分别增长」的**：日志按天分文件，新行追加在**最新**文件尾部。旧实现把最新两个文件拼成一条数组，再 `slice(启动前的总行数)` 取尾部 —— 新行其实插在数组**中间**（最新文件末尾），尾部拿到的是次新文件的旧行。只要目录里有两个以上日志文件，这个判定就永远看不到新行。
2. **窗口出现与日志落盘有时间差**：轮询循环里 `if (visibleWindow || failureLine) break;` 会在窗口可见的第一时间跳出，此时日志可能还没缓冲写盘，`shownLine` 仍为 `null`。

### 修法

- 按文件比行数差：`logSnapshot()` 记下每个文件的基线行数，`linesSince()` 只取每个文件超出基线的部分。
- 循环跳出后补一段**只等日志行**的短轮询（上限 2s、120ms 间隔），拿到就停。

修后实测：`通过：pid 82900 主窗口 handle=33886818 可见，且实例已回收。` 退出码 0。

### 判定规则（别放宽）

- 这条门禁的「通过」必须同时具备：本次 pid 的进程树里出现标题恰为 `FocusLink` 的可见顶层窗口、当日日志有本次 pid 的 `main window shown` 且 `"visible":true`、实例已回收（pid 消失）。
- 日志里随后出现的 `render process gone … reason crashed exitCode -1` 是脚本 `finally` 杀进程树导致的，属预期，不要当成崩溃证据。
- 端口/进程判据不要用「目录里最近的日志行」代替「本次 pid」，否则多实例并存时会误判。

## FL-INSTALL-016：新打包产物启动即崩（`verify-startup` 报 code 2147483651 / 0x80000003）

### 症状

`node scripts/review/verify-startup.cjs <exe>` 直接报 `Electron exited before exposing a page (code 2147483651)`；双击安装版/便携版无任何窗口、不写业务日志，`cmd` 重定向的 stdout/stderr 为空。同一台机器上的旧版本安装包照常启动。

### 三步定位（按成本从低到高，2026-10-20 实测有效）

1. **先证明外壳没问题**：新建一个临时目录，把新 `win-unpacked` 整份复制过去，只把其中的 `resources/app.asar` 与
   `resources/app.asar.unpacked` 换成「已知能跑的旧版本安装目录里的同名内容」，再用隔离 `--user-data-dir` 启动。
   能起窗口就说明 Electron 外壳（dll / pak / 二进制）是好的，问题在应用内容。
2. **再证明打包配置没问题**：把所有 `electron-builder.yml` 的额外排除项撤回到旧版本原样重新打包。
   仍然崩就说明与排除项无关，不要继续在配置上试。
3. **最后二分应用内容**：两个 asar 的文件条目数与目录结构往往完全一致，差异只在重建后的
   `dist-electron/*` 与 `dist/assets/*` chunk 上；把旧版本的 `dist-electron` 换进新 asar（或反之）即可二分出是主进程
   bundle 还是 renderer bundle。`npx asar pack/unpack` 都可用。

### 关键前置条件（否则整轮排查结论无效）

- `Remove-Item Env:ELECTRON_RUN_AS_NODE`：继承该变量会让 Electron 静默退化为纯 Node（退出码 9 或静默 0、不写日志）。
- 本机已有在跑的 FocusLink 实例时，必须用 `--user-data-dir=<临时目录>` 启动新构建，否则会撞单实例锁，表现为「启动即退」。
- `Start-Process` 在受限 shell 里可能直接挂住（进程根本不被创建）：改用 `node` + `child_process.spawn` 且
  `stdio: 'ignore'`，需要看输出时用 `cmd /c "... > out.txt 2>&1"` 重定向到文件。
- `npx asar extract-file <asar> package.json` **会写到当前工作目录**：不要在仓库根执行，否则会把仓库的
  `package.json` 覆盖成 asar 里那份精简版（2026-10-20 实际踩过，用 `git checkout -- package.json` 复原）。

### 真实根因（2026-10-20 收口）：从本仓库那条长中文路径直接拉起产物

不是产物缺陷，是**拉起位置**的环境效应。同一份产物（文件树 76 项零字节差异、exe 逐字节相同）实测：

| 拉起位置 | 结果 |
| --- | --- |
| `C:\Users\<user>\Desktop\开发\foucslink\release-v167\win-unpacked\FocusLink.exe` | 必崩 `0x80000003`（四连复现，无窗口无日志） |
| `C:\fltest\win-unpacked\`、`Desktop\foucslink-copy\`、`Desktop\测试目录\`、`%TEMP%\` | 全部通过 |

同一条中文路径下执行 NSIS 安装器也会**静默退出 0、什么都不装**（曾经被误判成「安装器坏了」）。

排除清单（都试过，均不是原因）：asar 完整性资源与 `disableAsarIntegrity`、exe 编辑与 `signAndEditExecutable`、
electron fuses、`--config.electronDist` 与原生 electron 目录、打包排除项、Electron 版本、`ELECTRON_RUN_AS_NODE`、
单实例锁、残留实例。上面任一项改动都不会改变「同路径必崩、短路径全绿」这个事实。

处置：
1. 验收、冒烟、门禁**一律先复制产物到短 ASCII 路径再拉起**（`npm run verify:packaged` 已内置暂存）。
2. 安装走安装器本身（安装目标 `%LOCALAPPDATA%\Programs\FocusLink` 是短路径），从短路径复制出安装器再执行。
3. 用户机器上安装目录与用户名都是常规 ASCII，不受此影响；用户可见行为正常。

2026-12-07 v1.12.5 补充：当前自动化环境从短 ASCII 路径拉起解包版也返回 `0x80000003`。同时用正在用户桌面运行的已安装 v1.12.2 作隔离对照，自动化启动返回相同退出码。用资源管理器启动各候选，再通过每个候选的独立用户目录与回环调试端口验证版本、提交、主界面和暂停色。只退出测试实例并回读其 PID 消失。窗口可见性复核使用用户桌面的独立窗口句柄和同 PID 的 `main window shown`、`visible:true` 日志。保留自动化命令的失败回执。

这是一份可重复使用的安装排错页，不是某次发布的临时报告。安装器默认只处理当前 Windows 账户的 `FocusLink.exe`；不会结束其他账户的同名进程，也不会用 `/T` 遍历 Chromium 进程树。

## FL-INSTALL-001：FocusLink 无法关闭

典型提示：

> FocusLink 无法关闭。请手动关闭它，然后单击重试以继续。

### 先做什么

1. 点击“取消”，不要连续点击“重试”。
2. 从 FocusLink 主窗口、托盘菜单和小窗退出；确认没有隐藏的小窗或沉浸窗口。
3. 打开任务管理器的“详细信息”，只结束当前账户下的 `FocusLink.exe`。不要结束其他账户或 Codex/其他应用的同名进程。
4. 重新运行工作区内的安装包：`release-v*/FocusLink-x.y.z-x64.exe`。

### PowerShell 核对命令

以下命令只列出当前账户可见的 FocusLink 进程，先核对路径和 PID，再决定是否结束：

```powershell
Get-Process -Name FocusLink -IncludeUserName -ErrorAction SilentlyContinue |
  Where-Object UserName -eq "$env:USERDOMAIN\$env:USERNAME" |
  Select-Object Id, UserName, Path
```

如果确认是自己的残留进程，可以按 PID 结束；不要使用不带账户过滤的全局强杀：

```powershell
Stop-Process -Id <当前账户的PID> -Force
```

### 仍然重复出现时

这通常是以下几类情况之一：

- 旧版卸载器在升级路径中仍持有文件句柄；
- 托盘/小窗的 Chromium 子进程在主进程退出后短暂重生；
- FocusLink 以管理员或另一个 Windows 账户运行，当前安装器没有权限结束它；
- 快捷方式或卸载注册项指向旧安装目录，导致安装器反复进入旧升级路径。

安装器会执行两轮有界的当前账户强制关闭，并等待子进程退出。若仍失败，请记录：

- 提示框中的错误文本和时间；
- `FocusLink.exe` 的 PID、完整路径和 `UserName`；
- 当前安装包完整路径；
- 是否存在 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall` 下的旧 FocusLink 项。

不要直接删除 `%APPDATA%\FocusLink`；那里可能包含 SQLite 账本和设置。先备份，再处理旧卸载项或安装目录。

### 安装日志

需要日志时，从 PowerShell 启动安装器并保留 NSIS 日志：

```powershell
& .\release-v01222\FocusLink-0.12.22-x64.exe /LOG="$env:TEMP\focuslink-installer.log"
```

日志和截图只放在临时目录，不要提交到 release 目录。修复后仍必须从工作区 release 重新安装验证；不能用旧的 `%TEMP%` 包替代。

## FL-INSTALL-005：双击后像“没有反应”

FocusLink 使用分步安装器。首屏标题是「FocusLink 安装」，需要先选择「仅为我安装」或「为所有用户安装」，再点击「下一步」；首屏不会在未选择范围时直接复制文件。「为所有用户安装」还会等待 Windows UAC 确认，窗口可能出现在其他窗口后面。

优先选择「仅为我安装」，并从工作区 `release-v01222/FocusLink-0.12.22-x64.exe` 启动。安装器现在按 `域/电脑名\\用户名` 精确筛选当前账户的 `FocusLink.exe`，并进行有界强制关闭；若 10 秒后任务栏和 `Alt+Tab` 中仍没有「FocusLink 安装」，用上面的日志命令启动并记录安装器 PID；不要连续双击生成多个安装器。当前候选包应在 4 秒内显示该窗口。

## FL-INSTALL-002：安装后没有看到窗口

先检查托盘区和任务管理器。FocusLink 可能以隐藏模式启动；从托盘打开主窗口，或直接运行安装目录下的 `FocusLink.exe`。如果进程不存在，重新运行安装包并保留上面的日志。

**2026-09-29 修正**：上句「直接运行安装目录下的 `FocusLink.exe`」在**进程存在但窗口不存在**时是无效建议 —— 单实例锁会拦下第二实例，而 v1.3.13 之前 `second-instance` 处理器没有重建分支，于是每次点击都被静默吞掉。这种情况请改用 `FL-INSTALL-011` 的诊断顺序，不要再反复双击。

## FL-INSTALL-011：进程在、窗口不在（安装后「打不开」，2026-09-29 实测）

**症状**：安装完成后应用打不开。任务管理器里 `FocusLink.exe` 在跑、CPU 有占用，托盘可能也没有图标；反复双击桌面图标没有任何反应，日志里也看不到新的启动记录。

**关键判据（先分清事实，不要用「进程存在」当作「应用已打开」）**：

```powershell
# 1. 进程在不在，以及**有没有可见顶层窗口**
Get-Process -Name FocusLink -IncludeUserName -ErrorAction SilentlyContinue |
  Where-Object UserName -eq "$env:USERDOMAIN\$env:USERNAME" |
  Select-Object Id, UserName, MainWindowHandle, MainWindowTitle, Responding
```

`MainWindowHandle = 0` 且 `MainWindowTitle` 为空 → 该进程没有可见主窗口，**不算「已打开」**。

```powershell
# 2. 回读窗口可见性证据（v1.3.13 起）
Get-Content "$env:APPDATA\focuslink\logs\focuslink-$(Get-Date -Format yyyy-MM-dd).log" |
  Select-String 'main window shown|main window failed to become visible|first paint timed out'
```

v1.3.13 起每次呈现主窗口都会写 `main window shown {trigger, force, visible, bounds, pid}`。**没有这一行、或 `visible: false`，就是没打开。**

**必须先排除的自动化环境坑**：本机 agent shell 里 `ELECTRON_RUN_AS_NODE=1` 可能处于开启状态。用它拉起 GUI 会继承该变量，Electron 退化为纯 Node：实测**退出码 9**，或静默退出 0 且日志一行不写。

```powershell
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue   # 拉起 GUI 前必须先清
```

**处置顺序**：

1. 先按上面两条判据确认是「无窗口」而不是「没进程」。
2. 清掉 `ELECTRON_RUN_AS_NODE`，**由用户自己从桌面或开始菜单启动**；不要用后台自动化代替用户拉起 GUI。
3. 仍然打不开时，按 `FL-INSTALL-001` 的账户过滤方式结束当前账户下的 `FocusLink.exe`（先核对 PID 与路径，不做全局强杀），再从桌面图标启动一次。
4. v1.3.13 之前的老版本若已陷入该状态，只能靠第 3 步结束进程；v1.3.13 起第二个实例会自行重建主窗口，首帧超时也会强制显示，无需人工干预。

**根因（两处，均已修复）**：

- `second-instance` 处理器此前只有 `if (mainWindow) { show/focus }`、没有 else：主窗口不存在时，用户每一次点图标都被静默吞掉。
- `ready-to-show` 此前没有超时兜底：渲染进程未完成首帧时窗口永远停在 `show: false`，且不写任何日志。

**验收口径（发布门禁已同步收紧）**：安装后必须**同时**回读到①应用日志里的 `main window shown` 且 `visible: true`，②在**交互桌面**上独立检查到非零 `MainWindowHandle`。二者缺一不构成通过。

> **2026-10-01 修正**：本条原先写的是「日志证据与 `MainWindowHandle` 二者至少有一条」——**这条被证伪了**。v1.3.15 的事故里，应用写下了 `main window shown {"visible":true}`，但窗口在用户看不到的地方，`MainWindowHandle` 为 0。**日志证据可以为真而窗口仍然不可见**，所以两条缺一不可。集成命令：`npm run smoke:window-visible`。

## FL-INSTALL-012：进程在跑、日志说「窗口已显示」，但用户看不到窗口（2026-10-01 实测复发）

**2026-10-02 10:37 补充证据（v1.3.20）**：既有 `smoke:window-visible` 会接受 `FocusLink Mini` 的非零句柄，且两天日志按文件倒序拼接后可能引用旧成功记录。本次首启当天日志明确 `visible:false`，脚本仍输出 PASS，因此不能直接采信。复核应只取本次主进程 PID / 启动之后的日志，并以只读 `EnumWindows` 枚举同 PID、标题恰为 `FocusLink`、`IsWindowVisible=True` 的主窗口；小窗单独统计。普通打开后当前 PID 21420 的主窗口 330220 可见，当天 `second-instance visible:true`，此独立回读通过。脚本判据缺口尚未修改；后续使用必须补做这项独立核验。

**2026-10-15 22:28–22:33 复发（v1.6.5 验收后遗留实例）**：安装 1.6.5 后用户点桌面图标「打不开」。只读实测：5 个 `FocusLink` 进程（pid 20036/22160/23596/27052/46636，同一 session）`MainWindowHandle` 全为 0，`EnumWindows` 在这些 PID 下枚举不到任何顶层窗口，而同一次启动的当天日志确实写过 `main window shown {"trigger":"ready-to-show","force":false,"visible":true,"pid":46636}` —— 日志证据为真、窗口仍不可见，与本条原判据一致。该实例由本轮 `npm run smoke:window-visible` 验收期拉起（同一 pid 被记为验收通过），验收结束后未被回收，于是占着单实例锁：22:28:08 用户点击拉起的新实例走到 `createMainWindow` / `mini window pre-warmed` / `ipc handlers registered` 后退出，日志里没有 `main window shown`，用户看到的就是「点了没反应」。按本条处置顺序（确认无窗口 → 结束当前账户下的 `FocusLink.exe` → 由用户从桌面启动）后 22:33:47 恢复，`MainWindowHandle=1641632`。**教训**：验收脚本必须回收自己拉起的实例；`smoke:window-visible` 通过只证明「验收上下文里窗口可见」，既不等于用户桌面可见，也不等于实例已被清理。

**症状**：安装新版本后应用打不开。进程长期存活（本次实测跑了 2 天），事件循环正常，**应用自己的日志里有 `main window shown {"trigger":"ready-to-show","visible":true}`**，但从用户桌面看不到任何窗口、`MainWindowHandle` 为 0、`EnumWindows` 也枚举不到该进程的任何顶层窗口；实例占着单实例锁，用户之后每次点图标都只拉起一个注定退出的第二实例。

**与 `FL-INSTALL-011` 的区别**：011 是「窗口从未创建 / 从未显示」；012 是**窗口显示成功了，但不在用户所在的桌面上**。用户侧表现与处置一样，但判据不同 —— 012 的日志证据是「为真」的，所以**不能只靠日志**。

### 一条命令的判据（v1.3.16 起）

```powershell
npm run smoke:window-visible
```

它做两件事：从**当前桌面**独立检查当前账户的 FocusLink 进程里是否至少有一个非零 `MainWindowHandle`（Windows 只给「当前桌面可见且有标题」的顶层窗口返回句柄），并回读当天日志里的窗口可见性记录。任一不满足即退出码非 0。

手工对照：

```powershell
Get-Process -Name FocusLink -ErrorAction SilentlyContinue |
  Select-Object Id, MainWindowHandle, MainWindowTitle, Responding
# 全是 0 → 就是「打不开」，不要写成「进程已拉起运行」
```

### 处置顺序

1. 确认是「无窗口」而不是「没进程」。
2. 结束当前账户下的 `FocusLink.exe`（按 `FL-INSTALL-001` 过滤账户，不做全局强杀）。
3. **由用户自己从桌面或开始菜单启动**；不要用后台自动化代替用户拉起 GUI。
4. v1.3.16 起应用会自愈：窗口落在所有显示器之外时自动移回主显示器并记 `main window was off every display; recentering into the primary work area`；若整个会话一个显示器都没有，应用会记 `no display in this session; quitting to release the single-instance lock` 并主动退出，把锁让给用户的下一次点击。

### 为什么会被创建在不可见的桌面上

被**自动化/服务上下文**拉起的进程可能落在另一个窗口站/桌面上，此时窗口在它自己的上下文里「正常显示」，用户永远看不到。2026-09-29 与 2026-10-01 两次事故都发生在「由 agent 脚本执行 `Start-Process FocusLink.exe` 拉起」之后，而在用户自己双击桌面图标时从未复现。

**因此**：发布门禁明确禁止自动化代替用户拉起 GUI；脚本化拉起前必须清 `ELECTRON_RUN_AS_NODE`，且拉起后必须跑 `smoke:window-visible`，不能只看进程。


## FL-INSTALL-014：打包任务页点新增清单无反应

先检查 renderer 是否调用原生 prompt，尤其是 try 外的调用；不要把无对话框当成数据库创建失败或 cloud 掉线。任务页应使用应用内 Portal 表单，通过本地 createProject/updateProject IPC 写入，错误可见且输入保留。隔离验收覆盖空名称零 mutation、失败重试、取消零 mutation、成功清单出现；真实 local provider 在临时 DB 回读。不调用生产 create 来试验、不依赖宿主浏览器原生弹窗。

## FL-INSTALL-015：卸载注册表版本比已安装 EXE 旧（2026-10-03 实测）

现象：控制面板／设置里的 FocusLink 版本落后于实际运行的程序。2026-10-03 09:42 只读实测：HKCU 卸载项 `DisplayName="FocusLink 1.3.21"`、`DisplayVersion=1.3.21`，而 `%LOCALAPPDATA%\Programs\FocusLink\FocusLink.exe` 与 `Uninstall FocusLink.exe` 都是 1.5.1。这是本机登记信息陈旧，既不等于应用文件损坏，也不等于安装失败。

先取证，再决定动作：

1. 同时读两个版本，不要只看其中一个：

```powershell
Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' |
  Where-Object DisplayName -Like '*FocusLink*' | Select-Object DisplayName,DisplayVersion
(Get-Item "$env:LOCALAPPDATA\Programs\FocusLink\FocusLink.exe").VersionInfo |
  Select-Object FileVersion,ProductVersion
```

2. 用 `RegQueryInfoKey` 的 `lpftLastWriteTime` 读该键的**最后写入时间**（PowerShell 的注册表提供程序不暴露它）。它能区分「安装器从未写过这个键」和「读错了键或注册表视图」：卸载键 GUID 由 appId 派生、跨版本稳定，`DisplayName` 模板是 `${productName} ${version}` —— 一次跑完的安装必然把当前版本写进去。键名可从上面第一条命令的 `PSChildName` 取得。
3. 对照 `build/installer.nsh` 的执行顺序：`installApplicationFiles`（复制约 500 MB 载荷）在 `registryAddInstallInfo`（写 DisplayName／DisplayVersion／EstimatedSize）**之前**。只有在这两步之间被中断，才会同时出现「新二进制 + 旧注册表」。本机已实测：「同版本重装」与「应用正在运行时静默安装」都**会**正常更新注册表，不要预设它们能解释旧值。

处理：确认安装前 `focus_sessions` 没有 `active` 记录后，用工作区内已校验 SHA256 的安装包重新执行 `/S /currentuser`（不要设置 `FOCUSLINK_INSTALLER_SKIP_CLOSE`），退出码 0 后回读 `DisplayName`／`DisplayVersion` 与 EXE／卸载器文件版本，三者必须一致；再拉起应用并跑 `npm run smoke:window-visible`。**禁止**手工 `reg add` 数字去凑一致，也**禁止**把历史日志里的「已回读」当作当前证据——安装结论只能来自当次实际探测。

## FL-INSTALL-013：断电后交付副本校验失败

2026-10-02：Windows 已安装 EXE/注册表同为 1.3.21，SQLite quick_check=ok；但交付副本的 SHA 文件全零、portable 哈希改变，原始构建包哈希仍一致。这是交付文件完整性问题，不等于安装或账本失败。

分别验证数据库只读 quick_check、记录三表、注册表/EXE、主窗实际可见性、已安装 app.asar 与原包，以及安装器/portable 的完整 SHA256；禁止用文件名/长度判断有效。只能从已验证原包重建损坏副本，重新生成校验文件及说明，显式刷盘并读取校验；原包也损坏时从记录的干净源码重新构建。修复后使用隔离 profile 启动 portable，不能清用户库或修改注册表数字掩盖失败。

## FL-INSTALL-003：卸载后仍显示旧版本

核对桌面快捷方式目标、开始菜单快捷方式目标和卸载注册项的 `InstallLocation`。它们必须指向同一个工作区 release 安装目录。不要只看文件名判断版本；同时核对安装器内的版本号和 `SHA256SUMS.txt`。

## FL-INSTALL-004：安装器退出码 `0xC0000005`

这是 NSIS 在 Windows 文件访问冲突时可能出现的瞬时退出码，不等同于“FocusLink 无法关闭”。先确认没有残留的安装器或 `FocusLink.exe` 进程，再从工作区 `release-v01222/` 重新运行一次；发布门禁只允许对这个退出码做最多 4 次、每次清理临时安装目录后的递增退避。其他退出码不能静默重试，应立即保留日志并停止。

### 退出码 2 且旧卸载器缺失

2026-09-09 实测：登记版本 0.12.103、EXE 1.3.0，`UninstallString` 指向的卸载器不存在，候选 `/S` 返回 2。先验证此文件确实缺失、登记和真实安装目录属于当前用户，不把所有 exit 2 都当成此问题。备份 SQLite 和配置、导出确切旧登记后，临时重命名失效登记键，并明确 `/currentuser /D=<原安装目录>` 原位安装。失败且未生成新登记时立即恢复旧键；成功必须回读新登记与 EXE 同版、卸载器存在、原账本保留并重启应用，再移除临时旧键，保留导出备份。不要全局删除 FocusLink 登记、删除应用数据或跳过未知安装错误。

## FL-INSTALL-006：生成 release EXE 后 `.git/lfs/tmp` 快速增长

典型现象是打包本身已结束，但 `.git/lfs/tmp` 仍持续出现几十到几百 MiB 的新文件；进程树可见桌面 Git/review watcher 执行 `git diff --no-index`，并派生 `git-lfs filter-process` 读取尚未暂存的 release EXE。2026-08-10 的实证触发源是 Codex desktop 自动 review，不是 electron-builder；约 3 分钟内临时文件增长到 1,094,854,656 B。

处理顺序必须固定：

1. 立即停止会重复发现 release EXE 的 review/status 扫描，记录命令行、PID、父 PID、文件数、字节数和最后写入时间。
2. 只把本轮生成的 EXE 暂移到工作区内忽略目录，禁止删除或改写候选；不得清理 `.git/lfs/objects`。
3. 确认所有 `git-lfs filter-process` 退出，且 `.git/lfs/tmp` 至少一个完整 watcher 周期不再增长；两项缺一不可。
4. 仅清理已确认的 `.git/lfs/tmp` 普通文件并回读 0 文件 / 0 B。
5. 在未提交的 `.git/info/exclude` 中精确排除本轮两个 EXE，并保留本地 attributes 防护；先恢复 installer、观察，再恢复 portable、观察。恢复后重新计算 SHA-256，必须与暂移前一致；任一文件不一致或 tmp 重新增长都立即停止晋级。
6. 正式暂存前移除 attributes 防护，运行 `git check-attr filter diff -- <installer> <portable>`，两者必须同时显示 `filter: lfs` 与 `diff: lfs`；使用显式路径一次性暂存，不运行无边界 GUI change scan。

只看“当前没有 git-lfs 进程”不够：filter-process 可能在两次采样之间完成一次大文件转换。必须同时保存稳定时间窗口和 tmp 字节数。历史大文件仍存在也不能直接判断当前仍在增长；按时间戳分别记录历史残留和当前进程事实。

## FL-INSTALL-007：packaged smoke 等待 renderer 时报告 `fetch failed`

先区分三类事实，不要把同一句 `fetch failed` 直接写成产品启动失败：

1. 用 smoke 的独立 `--user-data-dir` 检查 `logs/focuslink-YYYY-MM-DD.log`，确认候选 commit、数据库初始化和 `createMainWindow` 是否发生；日志在 profile 的 `logs/` 子目录，不在 profile 根目录。
2. 只列出 executable path 指向本轮 `release-v*/win-unpacked/FocusLink.exe`、且命令行包含该 profile 或 `--remote-debugging-port` 的候选进程；不得结束 `%LOCALAPPDATA%\Programs\FocusLink\FocusLink.exe` 的已安装实例。
3. 用明确空闲的 loopback 端口启动同一候选并读取 `http://127.0.0.1:<port>/json/list`。若可返回 `title=FocusLink` 的 page target，则产品 renderer 正常，优先检查 smoke 的 CDP 端口分配与清理；若日志有 `EADDRINUSE 127.0.0.1:18770`，则另行检查 Foxlink business API 是否在隔离 profile 中被禁用。

`mini-ui-smoke.cjs` 必须用 `net.Server.listen(0, '127.0.0.1')` 让 OS 分配端口，再关闭预留 socket并启动候选；不得回退为固定范围随机数。packaged smoke 的隔离环境还必须把 `FOXLINK_BUSINESS_API_TOKEN` 设为空，并把 token file 指向 profile 内不存在的文件，避免读取全局凭据或与已安装实例争用业务端口。修复后要复跑完整 smoke，而不是只验证 `/json/list`。

## FL-INSTALL-008：回归/打包临时目录删除被执行策略拦截

典型现象是 smoke 已结束、`.git/lfs/tmp` 也已停止增长，但工作区 `.tmp`、`FocusLink/.tmp` 或 `%TEMP%\focuslink-*` 仍保留大量旧目录；直接运行 `Remove-Item -Recurse -Force` 在命令启动前被系统策略拒绝，导致只清空文件内容而目录长期残留。

统一使用项目内的 Node 清理器。默认只输出经过路径白名单和 24 小时年龄门槛筛选的计划；确认结果后再加 `--apply`：

```powershell
Set-Location <workspace>\FocusLink
npm run clean:temp-data
npm run clean:temp-data -- --apply
```

清理器只接受批准根目录的直接子项，拒绝根目录和符号链接，保护 `FocusLink\.tmp\android-apk-backups`、设备截图、应用 `%APPDATA%\focuslink`、SQLite、凭据和待补传队列。Windows `EPERM/EACCES/EBUSY/ENOTEMPTY` 只做有限退避重试；最终 JSON 的 `failed` 非空时退出码为 1。不要用全局强杀进程来“解锁”目录，也不要把 `.git\lfs\objects` 当临时目录清理。

## FL-WIN-001：electron-builder 打包末步目录改名被拒（2026-09-10 实测）

**症状**：`npm run dist:win` 一路成功到打包末步，然后稳定失败：

```
EPERM: operation not permitted, rename '...\win-unpacked.tmp' -> '...\win-unpacked'
```

**已排除项（都实测过，不要重复试）**：不是目标目录已存在（`.tmp` 是唯一产物）；不是沙箱或文件护栏（`dangerouslyDisableSandbox` 非沙箱执行同样复现）；不是目录特殊属性（属性是普通 `Directory`）；不是批量阈值（该目录只有 21 个直接子项）；不是进程占用（无 app-builder/7z 残留）；也**不是路径问题**（三个全新输出目录均复现）。反证：同一目录内**单个文件改名成功**、我 `cp -r` 出来的同内容大目录**改名成功**、新建小目录**改名成功**。结论是这台机器对"electron-builder 刚解包出的那个目录实例"的改名拒绝，属环境行为。

**绕过路径（已完整验证产出可用安装器）**：
1. 解压 Electron 发行包到目标目录（缓存见 `%LOCALAPPDATA%\electron\Cache\<hash>\electron-v<ver>-win32-x64.zip`），得到 `win-unpacked`。
2. 组装应用载荷：暂存目录放 `dist/`、`dist-electron/`、`package.json`，以及**运行时真正需要的外置依赖**。桌面主进程只 `require` 两个外置包：`better-sqlite3` 与 `ws`（其余已在 vite 产物内）。用 `node_modules/@electron/asar/bin/asar.js pack <staging> resources/app.asar --unpack-dir "node_modules/better-sqlite3"` 打包，原生 `.node` 必须落在 `app.asar.unpacked`。
3. 把 `electron.exe` 改名为 `FocusLink.exe`（单文件改名允许），并把 `build/` 复制到 `resources/build/`（对应 `extraResources`）。
4. **必须改写 EXE 版本资源**，否则门禁回读会拿到 Electron 版本号（实测为 `43.4.1`）而不是产品版本：
   `%LOCALAPPDATA%\electron-builder\Cache\winCodeSign\<hash>\rcedit-x64.exe FocusLink.exe --set-file-version 1.3.1 --set-product-version 1.3.1 --set-version-string ProductName FocusLink --set-version-string FileDescription FocusLink --set-version-string OriginalFilename FocusLink.exe --set-version-string CompanyName FocusLink`
5. 只跑安装器这一步，完全跳过打包与那次改名：
   `npx electron-builder --win --prepackaged <win-unpacked 路径> -c.directories.output=<输出目录>`
6. 自检：先直接运行组装出的 `FocusLink.exe`（用独立 `--user-data-dir` 绕开单实例锁），确认打印 `FocusLink version: 1.3.1` 且无 `MODULE_NOT_FOUND`，再出安装器。

**注意**：失败时 `win-unpacked.tmp` 的 `resources/` 里只有 `default_app.asar`，说明改名发生在注入 app 之前，所以直接对该 `.tmp` 目录用 `--prepackaged` 是无效的，必须先自己注入载荷。

## FL-AND-001：Android 签名不匹配导致无法覆盖安装（2026-09-10 根治）

**症状**：`adb install -r` 报 `INSTALL_FAILED_UPDATE_INCOMPATIBLE: ... signatures do not match`。

**根因**：项目此前**没有任何 signingConfig**，一直使用本机自动生成的 `~/.android/debug.keystore`。该文件一旦被删除或换机器就会重新生成，签名随之改变——同一产品出现两个不同签名，于是无法覆盖安装。实测证据：手机内已装包证书 SHA-256 为 `7eb76b41…5fcd`，而本机 debug.keystore 为 `7046abad…a099`，两者都是 `CN=Android Debug` 但密钥不同。**旧私钥已不在机器上，因此"覆盖安装"在物理上不可能**。

**根治做法（已落地）**：随仓库携带项目专属密钥 `android/keystore/focuslink-release.jks`（SHA-256 `09:41:b5:dd…63:d7`）与 `android/keystore.properties`，并在 `android/app/build.gradle` 中新增 `signingConfigs.focuslinkStable`，**debug 与 release 都指向它**。此后任何机器、任何重建都得到同一签名，该问题不再复现。注意：密钥库与口令随仓库分发，任何拿到仓库的人都能签出同签名包；若将来上架应用商店，应改为专用发布密钥并单独保管。

**必须保留数据的迁移步骤（本次实测通过）**：
1. 确认旧包是 debuggable：`adb -s <serial> shell run-as <pkg> ls -la /data/data/<pkg>`。非 debuggable 则无法读出私有数据，只能走文档第 92 行的并行 applicationId 路径（那条路会改变包名，属发布契约变更）。
2. 备份：`adb -s <serial> exec-out run-as <pkg> tar czf - -C /data/data/<pkg> . > data.tgz`，并校验包内含 `databases/`、`shared_prefs/`、`files/`、`app_webview/`。
3. 卸载旧包 → 安装新签名包 → 回读 `versionName`/`versionCode`。
4. 恢复：`adb push data.tgz /data/local/tmp/`，再 `adb -s <serial> shell run-as <pkg> tar xzf /data/local/tmp/data.tgz -C /data/data/<pkg>`。
5. 校验：`run-as` 下列出 `shared_prefs`（本次 15 个 xml）与 `app_webview`，确认属主是应用自身 uid、时间戳保留；再启动应用确认不崩溃。

## FL-INSTALL-009：Android JVM 测试在中文路径报告 ClassNotFoundException

2026-09-08 候选构建中，8 个测试类全部报告 ClassNotFoundException，但对应 class 文件已经生成。将同一源码目录映射到空闲的 ASCII 盘符后，41 项 JVM 测试、lint 和 APK 构建通过；不把首轮失败解释为业务测试通过。

先核对失败报告和 class 文件是否存在，再检查准备使用的盘符确实空闲。使用 `subst` 将该盘符指向 `FocusLink/`，通过映射路径运行 `gradlew.bat -p <盘符>:\android :app:testDebugUnitTest :app:lintDebug :app:assembleDebug`，并在 `finally` 解除映射。不要覆盖已有盘符、复制平行源码树或跳过测试。测试仍失败时保留具体失败，不继续包装为已通过。

并行 applicationId 的候选必须同时显式传入独立的 `focuslinkExpectedApplicationId`，测试回读 BuildConfig 与该预期一致；默认预期仍为正式包 `app.focuslink.mobile`。此项验证包身份，不能消除既有安装的签名不匹配，也不得通过卸载或清数据绕过覆盖安装失败。

## FL-INSTALL-010：覆盖安装不清理旧版本遗留文件（2026-09-11 实测）

**症状**：从 1.3.5 覆盖安装到 1.3.6 后，`%LOCALAPPDATA%\Programs\FocusLink\resources\app.asar.unpacked` 仍是 **48.4MB / 781 文件**，而干净安装同一版本只有 **26.03MB / 66 文件**。两者差的 22MB 是 1.3.4/1.3.5 打进包里的 Capacitor Gradle 产物（`@capacitor/**/build/` 下的 `.transforms`、`intermediates`、`outputs`、`tmp`），1.3.6 起已在 `electron-builder.yml` 排除，但旧文件没被删。

**根因判定（用时间戳区分，不要靠猜）**：NSIS 覆盖安装只做「写入与替换」，不删除新版本不再包含的文件。判定命令：

```powershell
$res = "$env:LOCALAPPDATA\Programs\FocusLink\resources"
(Get-Item "$res\app.asar").LastWriteTime                    # 应为本次安装时间
(Get-Item "$res\app.asar.unpacked\node_modules\@capacitor\android\capacitor\build").LastWriteTime
```

实测 `app.asar` 是 `17:01:28`（新版已替换），而两个 `build` 目录是 `16:38:28`（上一版本时间）——**本体已更新、附加文件残留**，据此排除「打包配置没生效」这一错误方向。反证：安装到全新目录（`installer /S /D=<空目录>`）实测为 26.03MB / 66 文件，证明新包本身不含这些文件。

**当前状态**：**未修复**。`build/installer.nsh` 未改动，故每次覆盖升级都会累积上一版本被移除的文件。若某版本的附加载荷变大再变小，安装目录会持续膨胀而不收敛。

**可逆处理**：升级后如需回收，直接删残留目录即可（它们是新版本已不携带的产物）：

```powershell
$p = "$env:LOCALAPPDATA\Programs\FocusLink\resources\app.asar.unpacked\node_modules\@capacitor"
if (Test-Path $p) { [System.IO.Directory]::Delete('\\?\' + (Resolve-Path $p).Path, $true) }
```

**必须用 `\\?\` 前缀**：这些路径含 `build\.transforms\<hash>\transformed\bundleLibRuntimeToDirDebug\...`，会超过 Windows 260 字符上限，普通 `Remove-Item -Recurse -Force` 报 `PathTooLong` 并只删掉一部分（实测如此）。这是 FL-INSTALL-008 之外的另一类删除失败——008 是执行策略拦截，本条是路径长度。

## 维护规则

- 新增安装错误时，先分配稳定错误编号，再补充触发条件、可逆处理和验证命令。
- 只记录当前账户、当前安装包和可复现的 Windows 状态；不记录用户数据内容。
- 安装器策略源文件是 `build/installer.nsh`，发布门禁是 `TEST_AND_RELEASE.md`；本页只提供查错入口。
