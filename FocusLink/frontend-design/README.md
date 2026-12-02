# FocusLink 前端设计索引

> 当前版本：v1.12（任务页按滴答清单复刻：1.7.6 起按真机反查实现列表/抽屉/新建/详情，1.7.8 起用 APK 资源真值（颜色、dimens）与布局 XML 直译任务行，1.8.0 补详情面板；此前 v1.7.1 的时间之带三表现与九种仪表保留）（v1.10.7 切页瞬时、配色跟随主题、被提升的子任务加父路径抬头）（v1.11.0 PC 看板/任务页动效收敛：时长 token 120/200/320ms、叠加层 token、任务行状态矩阵、信息密度三档）（v1.11.1 移动端任务页分组卡与待办/已完成筛选芯片、系统原生切页过渡、统计看板卡片化与连续专注天数）（v1.11.2 实时断线接管补齐 lastTick 之后的时长，修「58 分钟专注只记 21 分钟」）（v1.11.3 本机已结束的会话拒绝被过期远端快照复活；今日统计日期改为本地日期）（v1.11.4 路由层改为单页不透明根，旧页不再淡出；页内内容 94%→100%/3px 轻入场，Framer presence 动画移除）（v1.11.5 PC 统计看板重设成纸质台账与整体 UI 细节打磨：双栏 Hero 有效占比卡、时长数字与单位分层、四格 KPI 合成一条发丝线台账、排行与分类占比去盒子改台账行、分类色板改成主题令牌 --alloc-1..6、柱体暂停损耗去斜纹、修复节律 Y 轴刻度与比例尺（刻度单位只在最上一格写）、热力图由 24 列挤左改为按卡片宽度均分铺满、热力图与主题色暗黑模式对比度修正、紧凑账本与搜索框/设置行/滚动条统一）（v1.11.6 统计页并成一张纸：中列五块改成同纸面的发丝线分节、右栏账本与详情并入同一纸面、列表截断淡出、排行刻度贴到读数左侧）（v1.11.7 移动端重做：切页瞬时、任务页单滚动、统计看板接本机记录）（v1.11.8 统计看板重做：静默层压掉旧入场/脉冲动画与玻璃面，范围条→今日英雄→时间轴→7 日柱→更多折叠，页高 2145→1025 CSS px）（v1.11.9 移动四页常驻：切走只 hidden 不卸载，空闲预挂载，真机点击到首帧 60ms→20ms 级）（v1.12.1 小窗内棱与秒尺：删掉被窗口裁掉的外阴影改窗内倒角、秒轨改 4px 胶囊轨道 + 2px 游标、展开态指标 tabular-nums 与 18px 按钮）
>
> 文档责任：只描述产品体验、renderer 结构和可验收的视觉/交互规则。

这个目录是 FocusLink 前端设计的唯一规范入口。旧截图、一次性改版报告和已经废弃的视觉概念不具有约束力；发现实现与文档冲突时，先核对当前测试与运行行为，再在同一个变更中修正文档。

## 前端档案

### 产品与交互

- **时间之带下一版交互实验（2026-10-27）**：[打开独立 HTML](mobile-next-preview.html)。包含可切换的时间之带表现和有样例的任务/统计看板；不连接真实账号，不作为系统超级岛的验收证据。
- **移动端 UI 重设计（2026-10-26）**：先读 [FRONTEND_SPEC.md 的移动设计语言](FRONTEND_SPEC.md#移动端重设计设计语言与设计文件2026-10-26待实现)，再打开 [四页 / 深色 / 平板 SVG 设计板](mobile-design-board.svg)。官方 Material 3 与 Android UI kit 链接、组件尺寸、页面布局和交付顺序均在同一规范内；当前为设计提案，未宣称产品已改版。
- [FRONTEND_SPEC.md](FRONTEND_SPEC.md)：界面信息架构、主题 token、字体、计时仪表、时间之带、账本、小窗和验收标准的单一真相。
- [USER_REQUIREMENTS.md](USER_REQUIREMENTS.md)：长期维护的用户需求摘要、三端验收标准、状态与关联改动。

### 开发与维护

- [AI_HANDOFF_CHECKLIST.md](AI_HANDOFF_CHECKLIST.md)：开始修改、视觉验收和交付前必须逐项核对的清单。

### 后端边界

- [../backend-design/BACKEND_SPEC.md](../backend-design/BACKEND_SPEC.md)：IPC、数据、任务 Provider 和同步事实。
- [../backend-design/TEST_AND_RELEASE.md](../backend-design/TEST_AND_RELEASE.md)：自动化、真实服务、打包和发布门禁。

## 源码责任

| 路径 | 责任 |
| --- | --- |
| `src/app/` | 应用骨架、顶级导航和 renderer 状态编排 |
| `src/features/focus/` | 专注计时、五套计时仪表（TimerDial）、canvas 时间之带与当前会话账本 |
| `src/features/tasks/` | 固定滴答语义的任务工作台、完成历史和统一任务选择器 |
| `src/features/history/` | 结论优先统计、双尺度单日时间轴、堆叠日柱、任务构成带与带请求版本保护的历史详情 |
| `src/features/settings/` | 连接、同步与体验设置 |
| `src/features/mini/` | 固定两态小窗及边缘自动收起表现 |
| `src/mobile/` | Web/PWA/Android 共用的多端专注控制台与同步账本；能力边界与桌面端分开声明 |
| `src/ui/` | 无业务含义的基础 UI 组件 |
| `mobile/` | 移动端 HTML、manifest、service worker 与图标，不保存业务逻辑 |
| `src/styles/` | `main.css` / `mini.css`（入口组合导入）、`temporal-foundation.css`（token）、`font-faces.css`（全站字体表）/ `mini-font-faces.css`（小窗可达字体表，v1.6.7 起拆开）、`legacy-support.css`（沿用规则清理版）、`linear-workbench.css`（唯一表现层）、`temporal-mini.css`（小窗） |
| `shared/focus/bandMath.ts` | 时间之带缩放/步进/变焦纯函数内核 |
| `shared/timerInstruments.ts` | 7×9 像素点阵、翻页状态机与专注核心几何 |
| `shared/ipc/api.ts` | renderer 唯一允许调用的主进程 API 类型 |

## 文档维护规则

- 不新增 `FINAL_REPORT.md`、`FIX_REPORT.md`、截图证据或第二份“设计总纲”。可复用结论直接并入 `FRONTEND_SPEC.md`。
- 功能入口、状态文案、尺寸、主题 token 或动效节奏发生变化时，必须同步更新前端规范和 AI 清单。
- IPC 或数据语义改变时，只在前端文稿说明用户可见结果，底层真值写入后端规范。
- 发布说明不放在本目录；每个发布目录保存自己的 `RELEASE_NOTES.md`，GitHub Release 使用同一份正文。
