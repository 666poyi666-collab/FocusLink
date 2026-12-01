import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CachedBundle } from '../src/mobile/cache';
import { DashboardView } from '../src/mobile/DashboardView';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss, { type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readProjectFile(...segments: string[]): string {
  return fs.readFileSync(path.join(projectRoot, ...segments), 'utf8');
}

const dashboardSource = readProjectFile('src', 'mobile', 'DashboardView.tsx');
// prettier 会按行宽折行，语义断言在折叠空白后的源码上做。
const dashboardSourceFlat = dashboardSource.replace(/\s+/g, ' ');
const v2CssRoot = postcss.parse(readProjectFile('src', 'mobile', 'dashboard-v2.css'));

function declarationsFor(selectorPart: string): Record<string, string>[] {
  const rows: Record<string, string>[] = [];
  v2CssRoot.walkRules((rule: Rule) => {
    if (!rule.selectors.some((selector) => selector.includes(selectorPart))) return;
    const declarations = (rule.nodes ?? []).filter(
      (node) => node.type === 'decl',
    ) as unknown as Array<{ prop: string; value: string }>;
    rows.push(Object.fromEntries(declarations.map((node) => [node.prop, node.value])));
  });
  return rows;
}

function expectDeclaration(selectorPart: string, property: string, value: string): void {
  const matched = declarationsFor(selectorPart).some((row) => row[property] === value);
  expect(matched, `${selectorPart} should declare ${property}: ${value}`).toBe(true);
}

describe('mobile dashboard 2.0 structure', () => {
  it('reads local pending bundles and merges them into the stats source', () => {
    expect(dashboardSourceFlat).toContain('readPendingDeviceSyncBundles');
    expect(dashboardSourceFlat).toContain('mergeMobileDashboardRecords(records, pendingRecords)');
    expect(dashboardSourceFlat).toContain('summarizeMobileDashboardRecords(mergedRecords)');
    expect(dashboardSourceFlat).toContain('const [pendingRecords, setPendingRecords]');
  });

  it('memoizes the view and keeps the list props stable', () => {
    expect(dashboardSourceFlat).toContain(
      'export const DashboardView = memo(function DashboardView(',
    );
    expect(dashboardSourceFlat).toContain('const recentSessions = useMemo<RecentSessionRow[]>');
    expect(dashboardSourceFlat).toContain('const visibleRecords = useMemo(');
    expect(dashboardSourceFlat).toContain('const sessionLedgerRecords = useMemo<CachedBundle[]>(');
  });

  it('renders the four phone KPIs in the required order', () => {
    expect(dashboardSourceFlat).toContain('className="dashboard-v2-kpis"');
    const labels = [
      '<span>今日专注时长</span>',
      '<span>本周专注时长</span>',
      '<span>连续专注天数</span>',
      '<span>今日专注次数</span>',
    ];
    const positions = labels.map((label) => dashboardSourceFlat.indexOf(label));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
  });

  it('keeps the page order: 范围 → KPI → 趋势 → 今日时间轴 → 最近记录 → 任务构成', () => {
    const order = [
      'className="dashboard-tabs"',
      'className="dashboard-v2-kpis"',
      'className="dashboard-band dashboard-trend"',
      'className="dashboard-band dashboard-hours"',
      'className="dashboard-band dashboard-recent"',
      'task-allocation-band',
    ];
    const positions = order.map((token) => dashboardSourceFlat.indexOf(token));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
  });

  it('shows the skeleton only before the cache is ready, not on every visit', () => {
    expect(dashboardSourceFlat).toContain('{!ready ? (');
    expect(dashboardSourceFlat).toContain('<DashboardSkeleton />');
    expect(dashboardSourceFlat).not.toContain('loading ? (');
  });

  it('uses one compact line when a single block has no data', () => {
    expect(dashboardSourceFlat).toContain('function InlineEmpty');
    expect(dashboardSourceFlat).toContain('className="dashboard-v2-inline-empty"');
    expect(dashboardSourceFlat).toContain('最近 7 天还没有专注记录。');
    expect(dashboardSourceFlat).toContain('今天还没有专注时段。');
    expect(dashboardSourceFlat).toContain('这个范围还没有已结束的专注。');
  });

  it('does not pull in a chart dependency', () => {
    expect(dashboardSource).not.toContain('recharts');
    expect(dashboardSource).not.toContain('chart.js');
    expect(dashboardSource).not.toContain('echarts');
  });
});

describe('mobile dashboard 2.0 CSS', () => {
  it('lays the KPIs out as a 2×2 phone grid with card tiles', () => {
    expectDeclaration('.dashboard-v2-kpis', 'grid-template-columns', 'repeat(2, minmax(0, 1fr))');
    expectDeclaration('.dashboard-v2-kpi', 'min-height', '78px');
    expectDeclaration('.dashboard-v2-kpi', 'border-radius', '14px');
  });

  it('keeps range chips and empty-state buttons at a 44px touch target', () => {
    expectDeclaration('.dashboard-tabs > button', 'min-height', '44px');
    expectDeclaration('.dashboard-tabs > button', 'border-radius', '999px');
    expectDeclaration('.dashboard-v2-empty .m-button-primary', 'min-height', '46px');
  });

  it('distinguishes local sync states and gives empty blocks one compact line', () => {
    expectDeclaration(
      ".dashboard-v2-sync-badge[data-sync='conflict']",
      'background',
      'rgb(var(--app-danger) / 0.09)',
    );
    expectDeclaration('.dashboard-v2-inline-empty', 'min-height', '36px');
    expectDeclaration('.dashboard-v2-sync', 'border-radius', '12px');
  });

  it('keeps the 360px axis labels readable and the trend bar from overflowing', () => {
    expectDeclaration('.daily-ledger-bar > i.focus', 'width', '16px');
    expectDeclaration('.daily-ledger-trend > button > small', 'font-size', '10px');
    expectDeclaration('.dashboard-recent-row', 'grid-template-columns', '44px minmax(0, 1fr) auto');
  });

  it('keeps short timeline slots visible and names each one for touch', () => {
    expectDeclaration('.dashboard-hour-slot', 'min-width', '4px');
    expect(dashboardSourceFlat).toContain('slot.startLabel');
    expect(dashboardSourceFlat).toContain('slot.durationLabel');
    expect(dashboardSourceFlat).toContain('title={`${slot.startLabel} 起 ${slot.durationLabel}`}');
  });

  it('draws a full-width trend baseline instead of leaving six empty gaps', () => {
    expectDeclaration('.daily-ledger-trend::after', 'height', '1px');
    expectDeclaration('.daily-ledger-trend::after', 'bottom', '22px');
    expectDeclaration('.daily-ledger-trend', 'position', 'relative');
  });

  it('keeps the 24-hour range on one line and leaves room above the bottom nav', () => {
    expectDeclaration('.dashboard-hours .dashboard-v2-heading-detail', 'white-space', 'nowrap');
    expectDeclaration('.dashboard-view', 'padding-bottom', '10px');
    expectDeclaration('.dashboard-recent-time', 'white-space', 'nowrap');
  });

  it('adapts KPI surfaces for the dark theme', () => {
    expectDeclaration(
      '.dark .dashboard-view .dashboard-v2-kpi',
      'background',
      'rgb(var(--app-surface) / 0.72)',
    );
    expectDeclaration(
      '.dark .dashboard-view .dashboard-v2-empty',
      'background',
      'rgb(var(--app-surface) / 0.72)',
    );
  });
});

describe('mobile dashboard 2.0 render', () => {
  it('renders the four KPI tiles, trend, today timeline and recent rows', () => {
    const records = [
      makeRecord('today-1', new Date(2026, 6, 21, 9, 0, 0, 0).getTime()),
      makeRecord('yesterday-1', new Date(2026, 6, 20, 9, 0, 0, 0).getTime()),
      makeRecord('before-yesterday-1', new Date(2026, 6, 19, 9, 0, 0, 0).getTime()),
    ];
    const markup = renderToStaticMarkup(
      createElement(DashboardView, {
        records,
        ready: true,
        configured: true,
        lastSyncAt: 0,
        cursor: 'cursor-1',
        referenceNow: new Date(2026, 6, 21, 12, 0, 0, 0).getTime(),
      }),
    );

    expect(markup).toContain('class="dashboard-v2-kpis"');
    expect(markup).toContain('今日专注时长');
    expect(markup).toContain('本周专注时长');
    expect(markup).toContain('连续专注天数');
    expect(markup).toContain('今日专注次数');
    expect(markup).toContain('3 天');
    expect(markup).toContain('1 次');
    expect(markup).toContain('近 7 日趋势');
    expect(markup).toContain('今日时间轴');
    expect(markup).toContain('最近记录');
    expect(markup).toContain('任务构成');
    expect(markup).toContain('class="dashboard-v2-sync-badge"');
    expect(markup).toContain('data-sync="synced"');
    expect(markup).toContain('已同步');
    expect(markup).toContain('class="dashboard-band dashboard-recent"');
    expect(markup).not.toContain('dashboard-v2-sync"');
  });

  it('renders the task-page-style empty state with a primary start button', () => {
    const markup = renderToStaticMarkup(
      createElement(DashboardView, {
        records: [],
        ready: true,
        configured: false,
        lastSyncAt: null,
        cursor: null,
        onStartFocus: () => undefined,
        referenceNow: new Date(2026, 6, 21, 12, 0, 0, 0).getTime(),
      }),
    );

    expect(markup).toContain('class="dashboard-empty dashboard-v2-empty"');
    expect(markup).toContain('还没有任何专注记录');
    expect(markup).toContain('今天做了什么、每个任务花了多久都会记在这里。');
    expect(markup).toContain('开始专注');
    expect(markup).toContain('m-button-primary');
    expect(markup).not.toContain('dashboard-more');
    expect(markup).not.toContain('dashboard-v2-kpis');
  });

  it('renders the skeleton only while ready is false', () => {
    const markup = renderToStaticMarkup(
      createElement(DashboardView, {
        records: [],
        ready: false,
        configured: false,
        lastSyncAt: null,
        cursor: null,
        referenceNow: new Date(2026, 6, 21, 12, 0, 0, 0).getTime(),
      }),
    );

    expect(markup).toContain('class="dashboard-skeleton"');
    expect(markup).not.toContain('dashboard-v2-empty');
    expect(markup).not.toContain('dashboard-v2-kpis');
  });

  it('explains how to recover when the selected range has no finished session', () => {
    const markup = renderToStaticMarkup(
      createElement(DashboardView, {
        records: [makeRecord('old', new Date(1970, 0, 1, 9, 0, 0, 0).getTime())],
        ready: true,
        configured: true,
        lastSyncAt: 0,
        cursor: 'cursor-1',
        onStartFocus: () => undefined,
        referenceNow: new Date(2026, 6, 21, 12, 0, 0, 0).getTime(),
      }),
    );

    expect(markup).toContain('这个时间范围里没有结束的专注');
    expect(markup).toContain('换一个范围');
    expect(markup).not.toContain('dashboard-more');
  });
});

function makeRecord(suffix: string, startedAt: number): CachedBundle {
  const entityId = `session-${suffix}`;
  return {
    entityId,
    revision: 1,
    changeSeq: 1,
    sourceDeviceId: 'desktop-1',
    bundle: {
      session: {
        id: entityId,
        title: '函数复习',
        status: 'finished',
        startedAt,
        endedAt: startedAt + 30 * 60_000,
        activeElapsedMs: 25 * 60_000,
        pauseElapsedMs: 5 * 60_000,
        wallElapsedMs: 30 * 60_000,
        defaultTaskId: null,
        defaultTaskSource: null,
        defaultTaskTitle: '函数复习',
        note: null,
        createdAt: startedAt,
        updatedAt: startedAt + 30 * 60_000,
      },
      segments: [
        {
          id: `segment-${suffix}`,
          sessionId: entityId,
          taskId: null,
          taskSource: null,
          title: '函数复习',
          startedAt,
          endedAt: startedAt + 25 * 60_000,
          activeElapsedMs: 25 * 60_000,
          note: null,
          tomatodoSubject: null,
          createdAt: startedAt,
          updatedAt: startedAt + 25 * 60_000,
        },
      ],
      pauses: [],
    },
  };
}
