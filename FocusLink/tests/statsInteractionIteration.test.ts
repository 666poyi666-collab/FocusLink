import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * PC 统计页交互契约（v1.12.2）。
 *
 * 这一轮解决两个「点了没反应 / 切了就闪」的交互缺陷：
 *
 *   ① 切换范围或分类时整页白屏。旧实现每次都先 `setAnalytics(null)`，
 *      画卷塌成一行「正在读取统计…」，切一次范围闪一次。
 *      现在保留上一份读数继续显示，只用一枚轻标记说明正在换数据。
 *
 *   ② 图表的选择是假的。「按小时分布」的柱子与下方五个时段胶囊点了只把柱子调暗，
 *      账本和读数纹丝不动 —— 用户以为筛选生效了，其实什么都没发生。
 *      现在点击真正下钻：账本只列落在该钟点窗口内的会话，工具栏出现可取消的时段 chip。
 */
describe('PC 统计页交互（v1.12.2）', () => {
  const panel = readFileSync(resolve('src/features/history/HistoryPanel.tsx'), 'utf8');
  const insights = readFileSync(resolve('src/features/history/HistoryInsights.tsx'), 'utf8');
  const css = readFileSync(resolve('src/styles/stats-workbench.css'), 'utf8');
  // prettier 会按行宽折行，语义断言一律在折叠空白后的源码上做。
  const panelFlat = panel.replace(/\s+/g, ' ');
  const insightsFlat = insights.replace(/\s+/g, ' ');

  describe('切换范围不白屏', () => {
    it('取数期间不再把 analytics 置空', () => {
      expect(panel).not.toContain('setAnalytics(null);');
      expect(panel).not.toContain('setScopedAnalytics(null);\n    const loadScoped');
    });

    it('用独立的 pending 标记表达「正在换数据」，而不是清空内容', () => {
      expect(panel).toContain('const [analyticsPending, setAnalyticsPending] = useState(false);');
      expect(panel).toContain('setAnalyticsPending(true);');
      expect(panel).toContain('setAnalyticsPending(false);');
    });

    it('pending 只在已经有旧读数时显示，首次进入仍然显示骨架', () => {
      expect(panel).toContain('{analyticsPending && viewAnalytics ? (');
      expect(panel).toContain('className="stats-pending-dot"');
      expect(css).toContain('.stats-pending-dot');
    });

    it('读数替换是原子的：拿到新结果才写 state，失败时保留旧读数', () => {
      expect(panel).toContain('if (!cancelled && id === requestId) {');
      expect(panel).toContain('setAnalytics(res);');
    });
  });

  describe('时段下钻真正筛账本', () => {
    it('页面层持有钟点窗口并用它过滤会话', () => {
      expect(panelFlat).toContain(
        'const [hourFilter, setHourFilter] = useState<{ start: number; end: number } | null>(null);',
      );
      expect(panelFlat).toContain('const matchesHour =');
      // 必须按裁剪后的片段判断，不能按会话起止 —— 跨小时的会话有一部分在窗口里也要出现。
      expect(panelFlat).toContain(
        'item.startedAt < hourFilter.end && item.endedAt > hourFilter.start',
      );
      expect(panelFlat).toContain('return matchesCategory && matchesQuery && matchesHour;');
    });

    it('切范围/切分类时清掉时段窗口，否则新范围会被旧钟点筛空', () => {
      expect(panel).toContain('setHourFilter(null);');
      expect(panel).toContain('}, [curRange, dayCursor, projectFilter]);');
    });

    it('工具栏有可见、可取消的时段 chip', () => {
      expect(panel).toContain('id="activeHourChip"');
      expect(panel).toContain('时段：{formatHourWindow(hourFilter)}');
      expect(panel).toContain('onClick={() => setHourFilter(null)}');
    });

    it('柱子是可点的按钮，空柱仍占位但不可点', () => {
      expect(insightsFlat).toContain('<button');
      expect(insightsFlat).toContain('type="button"');
      expect(insightsFlat).toContain("className={`bar-col${drilled ? ' is-drilled' : ''}`}");
      expect(insightsFlat).toContain('disabled={!isActive}');
      expect(insightsFlat).toContain('aria-pressed={drilled}');
      expect(insightsFlat).toContain('onClick={() => toggleHour(item.h)}');
    });

    it('时段胶囊同时驱动高亮与下钻', () => {
      expect(insightsFlat).toContain('onClick={() => togglePeriod(idx)}');
      expect(insightsFlat).toContain('onHourDrill?.(isWindowActive(window) ? null : window);');
    });

    it('钟点窗口以范围起点那天为基准，与 hourly 的累加口径一致', () => {
      expect(insightsFlat).toContain('const hourWindow = useCallback(');
      expect(insightsFlat).toContain('base.setHours(0, 0, 0, 0);');
      expect(insightsFlat).toContain('end.setHours(endHourInclusive + 1, 0, 0, 0);');
    });

    it('下钻选中态在图上可见，不只靠工具栏 chip', () => {
      expect(css).toContain('.bar-col.is-drilled::before');
      expect(css).toContain('.period-cap-card.is-drilled');
      // 柱子改成 button 后必须清掉默认外观，否则会读成 24 个按钮而不是 24 根柱子。
      expect(css).toContain('appearance: none;');
    });
  });

  describe('既有数据对齐契约不被破坏', () => {
    it('单日账本用范围内专注时长排除只留下跨午夜暂停的已结束会话', () => {
      const mobile = readFileSync(resolve('src/mobile/DashboardView.tsx'), 'utf8');
      expect(panelFlat).toContain(
        'includesFocusSessionInDailyLedger(session, clippedActiveBySession[session.id])',
      );
      expect(mobile.replace(/\s+/g, ' ')).toContain(
        'includesFocusSessionInDailyLedger(record.bundle.session, dayFocus.get(record.entityId))',
      );
    });

    it('页头读数仍然只用 totals，不用被下钻改写', () => {
      expect(panel).toContain('formatMinutes(viewAnalytics?.totals?.activeMs ?? 0)');
      expect(panel).toContain('viewAnalytics?.totals?.sessionCount ?? 0');
    });

    it('侧栏分类与环形图仍然同源同分母', () => {
      expect(panel).toContain('buildStatsSidebarCategories(');
      expect(panel).toContain('analytics?.totals?.activeMs ?? 0, 3');
    });
  });
});
