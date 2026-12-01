# FocusLink v1.11.7

> 发布日期：2026-12-01
>
> 对应提交：`59a82fa`
>
> 发布类型：候选补丁
>
> 验证状态：全量测试通过（186 文件 / 1,646 用例）；Windows 与小米已安装回读，华为平板本轮不可达

## 主要变化

- **切页瞬时**：删除 View Transition 与 `flushSync`，底栏切页改为同步 `setActiveView`；1Hz 秒表下放到 `MobileShellStatus.tsx` 的状态条组件，根组件不再因跳秒重渲染任务列表。412×915 DPR2.625 实测 8 次切页 `commit` 0–1ms、`layout` 0、`vt: []`（改前每次等 `finished` 266–303ms）。
- **任务页单滚动**：删掉自绘 `.tt-appbar`，只留外壳一套 chrome；`.tt-page` 锁外层滚动，`.tt-sheet` 是页内唯一滚动容器，底部留 84px；FAB 改页内绝对定位 `right/bottom:16px`；列表按 120 条分批渲染，`TaskRow` 与页面 `memo`，选任务/开始专注回调稳定。
- **统计看板接本机记录**：挂载时读本机 `pendingBundles`，与云端记录按 `entityId` 合并（云端优先）；未同步记录标「本机 · 未同步」，页头显示「本机 N 段 / 未同步 N」并说明已计入统计、尚未同步云端。IDB `bundles=0` / `pendingBundles=3` 时看板已能画出完整 KPI 与模块。
- **版本**：`1.11.7`；Android `versionCode 1392` / `versionName 1.11.7`。

## 验证

- 源码门禁：`format:check` / `lint` / `typecheck` 全 0；全量 `npx vitest run tests/` 186 文件 / 1,646 用例全绿。
- 契约：`mobileViewTransition.test.ts` 5 例反向契约；`mobileTaskWorkbench.test.ts` 23 例；`mobileDashboardModel.test.ts` 16 例。
- 移动端实测：412×915 DPR2.625，8 次切页 `commit` 0–1ms、`layout` 0、`vt: []`，DOM 节点空数据 95–153、带记录时任务页 439，`docWidth` 恒 412；IDB `bundles=0` / `pendingBundles=3` 时看板完整。
- 小米真机（22041216C）：`adb pull` 回的已安装 `base.apk` 内 `assets/public/assets/index-wZ67lxwT.js` 611,298 字符，含「写下第一件事」「本机 · 未同步」，不含 `view-transition-name` —— 装机产物确为新 UI。
- 一次 `dumpsys gfxinfo` 读数（700 帧 / Janky 22 帧 3.14% / 95th 14ms）未核验当时屏幕是否仍处于解锁前台，按参考值记录，不作验收依据。
- 打包门禁：`npm run dist` exit 0；`npm run verify:packaged` PASS（便携版 `version=1.11.7`）；`smoke:window-visible:launch` 通过（pid 34176、4,495ms、实例已回收）。
- 三端安装矩阵：

| 设备 | 回读项 | 状态 |
| --- | --- | --- |
| Windows（本机） | `DisplayVersion=1.11.7` / `FileVersion=1.11.7` | 已安装 |
| 小米 22041216C（`192.168.1.5:5555`） | `versionName=1.11.7` / `versionCode=1392` | 已安装 |
| 华为 DBY-W09（`192.168.1.7:5555`） | `192.168.1.6/7/8/9:5555` 均 10060 超时 | 未安装（设备不可达） |

## 升级提示

- Windows 使用安装器静默覆盖后，必须回读卸载注册表与已安装 EXE 版本，并重新启动应用。
- Android 使用同一 APK 执行 `adb install -r`，保留应用数据并逐台回读 `versionName` / `versionCode`。
- 本版只改移动端渲染与统计口径，不改专注时长算法；升级后本机未同步记录会首次出现在统计看板，同步完成后状态词自动消失。

## 已知限制

- 华为平板本轮网络不可达（`192.168.1.6/7:5555` 均 10060 超时，16:27 复测同），三端同版门禁未闭合；不得据此宣称三端已验收。
- 小米真机在测量后进入锁屏，未取得任务页与统计页的真机截图；这两页的验收依据为 412×915 DPR2.625 的本地 WebView 截图与已安装包内 bundle 标记。
- 移动端统计看板的本机记录只覆盖当前能读到的 `pendingBundles`；已被清理的本机队列不会回填。
- 未做手机与平板高分屏的逐张截图核对，只覆盖 412×915 DPR2.625 的移动视口。

## 下载与校验

| 文件 | SHA256 |
| --- | --- |
| `FocusLink-1.11.7-x64.exe` | `7734210516a5e2abdac366fd6a2e2021afad502df8bbdee609e738e753038ce8` |
| `FocusLink-1.11.7-x64-portable.exe` | `1892617168d904ac236f19a45a0f3af09a75b80de946ca17d40ef689676f257b` |

同时提供 `SHA256SUMS.txt`。

