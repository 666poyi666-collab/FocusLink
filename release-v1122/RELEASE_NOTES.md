> 发布日期：2026-12-04
> 对应提交：`477fbb0a1deae4b9710cc44b931285bbf465fa27`
> 发布类型：候选补丁
> 验证状态：Windows 已实装并回读 1.12.2；Android 本轮未构建未安装

# FocusLink 1.12.2

## 本次改动

- **跨端统计同源**：手机与电脑此前跑两套统计内核——桌面端按 `segment.activeElapsedMs` 记账，移动端按 `[startedAt, endedAt)` 墙钟区间切分。实测在片段内有空隙、会话并发重叠、暂停压在专注区间上三类真实数据上分别差 +10 / −20 / −10 分钟。移动端改走 `buildSessionAnalytics`，与桌面端同一内核，六类场景全部对齐，空档明细保留。
- **时间之带重绘去噪点**：刻度、指针、断口、蒸发区边界此前全部 `Math.round(x)`，而镜头以约 8px/s 连续滑动，整层刻度一起跳；材料右缘每跨一个整数像素跳 1px；离子是 0.35–2.2px 的亚像素方块。改为按物理像素覆盖率分配亮度的亚像素内核，离子改抗锯齿圆点，DPR 上限 2→3。
- **PC 统计页交互**：切范围/分类不再白屏，保留旧读数并显示「更新中」；「按小时分布」柱子与时段胶囊真正下钻筛账本，工具栏出现可取消的时段 chip。
- **PC 任务页交互**：8 处乐观更新失败后只打日志的问题全部补上精确回滚与在途保护；删除失败会把任务放回原位。
- **移动端数据来源透明**：统计页常驻显示「云端账本截至 HH:mm」/ 未连接同步说明。

## 实测

| 项目 | 结果 |
| --- | --- |
| 静态门禁 | `format:check` 0、`lint` 0、`typecheck` 0、`npm audit --omit=dev` 0 漏洞（ws 升至 8.23.1） |
| 测试 | 194 文件 / 1706 用例通过；4 例 `desktopLiveFocusController` 失败为基线既有（`git stash` 验证） |
| 构建与预算 | 安装包 119.91 MB（≤130）、便携版 119.69 MB、运行期依赖 3 个（≤5）、切页 p75 98 ms（≤200） |
| 打包自检 | `verify:packaged` PASS，version=1.12.2 commit=477fbb0-dirty |
| Windows 实装 | 安装器 `/S` 覆盖安装完成；exe FileVersion=1.12.2、卸载注册表 DisplayVersion=1.12.2 |
| 窗口 smoke | pid=31788 主窗口可见，实例已回收（子进程树全部消失） |
| 新增契约 | 5 个测试文件共 45 例 |

## 校验

- `FocusLink-1.12.2-x64.exe` SHA256 `9f18aaf63cb8081eacb68216f798434728d6e28f93bee9b7ff30c9895a3b65ff`
- `FocusLink-1.12.2-x64-portable.exe` SHA256 `34ab08769f1c53c1da50168c49b7e3ed133a4822d900474aefa9491914888ca4`

## 已知限制

- 安装器从含中文的路径（`/Desktop/开发/...`）启动时 NSIS 报 Error 对话框；复制到纯 ASCII 路径后正常。本轮实际安装用的是 `C:\Users\16408\fl-setup.exe`。
- Android 本轮未构建、未安装，不声称三端齐。
- 未提交、未推送、未创建 tag、未发布 GitHub Release。
