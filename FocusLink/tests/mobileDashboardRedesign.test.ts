import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CachedBundle } from '../src/mobile/cache';
import { DashboardView } from '../src/mobile/DashboardView';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss, { type Declaration, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readProjectFile(...segments: string[]): string {
  return fs.readFileSync(path.join(projectRoot, ...segments), 'utf8');
}

const dashboardSource = readProjectFile('src', 'mobile', 'DashboardView.tsx');
// prettier 会按行宽折行，语义断言在折叠空白后的源码上做。
const dashboardSourceFlat = dashboardSource.replace(/\s+/g, ' ');
const v2CssSource = readProjectFile('src', 'mobile', 'dashboard-v2.css');
const v2CssRoot = postcss.parse(v2CssSource);

function declarationsFor(selectorPart: string): Record<string, string>[] {
  const rows: Record<string, string>[] = [];
  v2CssRoot.walkRules((rule: Rule) => {
    if (!rule.selectors.some((selector) => selector.replace(/\s+/g, ' ').includes(selectorPart))) {
      return;
    }
    const declarations = (rule.nodes ?? []).filter(
      (node) => node.type === 'decl',
    ) as unknown as Declaration[];
    rows.push(Object.fromEntries(declarations.map((node) => [node.prop, node.value])));
  });
  return rows;
}

function expectDeclaration(selectorPart: string, property: string, value: string): void {
  const matched = declarationsFor(selectorPart).some((row) => row[property] === value);
  expect(matched, `${selectorPart} should declare ${property}: ${value}`).toBe(true);
}

function renderDashboard(
  records: readonly CachedBundle[],
  options: { ready?: boolean; onStartFocus?: () => void } = {},
): string {
  return renderToStaticMarkup(
    createElement(DashboardView, {
      records,
      ready: options.ready ?? true,
      configured: true,
      lastSyncAt: 0,
      cursor: 'cursor-1',
      tasks: [],
      referenceNow: new Date(2026, 6, 21, 12, 0, 0, 0).getTime(),
      onStartFocus: options.onStartFocus,
    }),
  );
}

describe('mobile dashboard 3.0 structure', () => {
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
    expect(dashboardSourceFlat).toContain('const timelineRows = useMemo<DashboardTimelineRow[]>');
    expect(dashboardSourceFlat).toContain('const weekRows = useMemo<DashboardWeekRow[]>');
    expect(dashboardSourceFlat).toContain('const sessionLedgerRecords = useMemo<CachedBundle[]>(');
  });

  it('uses the required page order: 范围 → 英雄区 → 今日时间轴 → 近 7 日 → 更多 → 账本', () => {
    const order = [
      'className="dashboard-range-bar"',
      'className="dashboard-hero-v3"',
      'className="dashboard-today-timeline"',
      'className="dashboard-week"',
      'className="dashboard-fold"',
      'className="dashboard-ledger-drawer"',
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

  it('does not pull in a chart dependency', () => {
    expect(dashboardSource).not.toContain('recharts');
    expect(dashboardSource).not.toContain('chart.js');
    expect(dashboardSource).not.toContain('echarts');
  });
});

describe('mobile dashboard 3.0 CSS', () => {
  it('keeps the range selector as a single sticky 44px row', () => {
    expectDeclaration('.dashboard-range-bar', 'position', 'sticky');
    expectDeclaration('.dashboard-range-bar', 'top', '0');
    expectDeclaration('.dashboard-tabs > button', 'min-height', '44px');
    expectDeclaration('.dashboard-tabs', 'overflow-x', 'auto');
  });

  it('sizes the hero for a phone first screen and keeps the ring at 64px', () => {
    expectDeclaration('.dashboard-hero-v3', 'padding', '14px 16px 12px');
    expectDeclaration('.dashboard-hero-value', 'font-size', 'clamp(40px, 13vw, 56px)');
    expectDeclaration('.dashboard-ring', 'width', '64px');
    expectDeclaration('.dashboard-local-line', 'font-size', '12px');
  });

  it('gives the vertical timeline a 264px inner scroll and a visible marker line', () => {
    expectDeclaration('.dashboard-timeline-list', 'max-height', '264px');
    expectDeclaration(
      '.dashboard-timeline-row',
      'grid-template-columns',
      '56px 12px minmax(0, 1fr) auto',
    );
    expectDeclaration('.dashboard-timeline-row', 'min-height', '44px');
    expectDeclaration('.dashboard-timeline-marker', 'position', 'relative');
    expectDeclaration('.dashboard-timeline-marker::before', 'width', '1px');
    expectDeclaration('.dashboard-timeline-duration', 'text-align', 'right');
  });

  it('draws seven equal vertical day bars with a baseline for empty days', () => {
    expectDeclaration('.dashboard-week-list', 'grid-template-columns', 'repeat(7, minmax(0, 1fr))');
    expectDeclaration('.dashboard-week-bar-track', 'height', '72px');
    expectDeclaration('.dashboard-week-bar', 'min-height', '2px');
    expectDeclaration(
      '.dashboard-week-column.has-data .dashboard-week-bar',
      'background',
      'color-mix(in srgb, var(--m-accent) 28%, var(--m-border))',
    );
    expectDeclaration(
      '.dashboard-week-column.is-today .dashboard-week-bar',
      'background',
      'var(--m-accent)',
    );
    expectDeclaration('.dashboard-week-column.is-today .dashboard-week-day', 'font-weight', '700');
  });

  it('puts the ring percentage and 日均 label on two readable lines', () => {
    expectDeclaration('.dashboard-ring-label strong', 'font-size', '11px');
    expectDeclaration('.dashboard-ring-label', 'font-size', '9px');
  });

  it('collapses 更多 by default with a 44px toggle and compact summary rows', () => {
    expectDeclaration('.dashboard-fold-toggle', 'min-height', '44px');
    expectDeclaration('.dashboard-fold-summary div', 'border-top', '1px solid var(--m-border)');
    expectDeclaration('.dashboard-fold-panel', 'border-top', '1px solid var(--m-border)');
  });

  it('keeps empty blocks to one compact line and empty-state buttons at 46px', () => {
    expectDeclaration('.dashboard-v2-inline-empty', 'min-height', '36px');
    expectDeclaration('.dashboard-v2-empty .m-button-primary', 'min-height', '46px');
  });

  it('uses only existing mobile tokens and no shadow, blur, gradient or animation', () => {
    expect(v2CssSource).not.toMatch(/\banimation(?:-[a-z-]+)?\s*:/);
    expect(v2CssSource).not.toMatch(/\bbackdrop-filter\s*:/);
    expect(v2CssSource).not.toMatch(/\bbox-shadow\s*:/);
    expect(v2CssSource).not.toMatch(/\bfilter\s*:\s*blur\(/);
    expect(v2CssSource).not.toContain('gradient(');
  });

  it('only permits opacity transitions and never animates layout properties', () => {
    v2CssRoot.walkDecls(/^transition(?:-[a-z-]+)?$/, (declaration) => {
      const value = declaration.value;
      expect(value).toContain('opacity');
      expect(value).not.toMatch(/\b(width|height|transform|left|top|margin|padding)\b/);
      const durations = value.match(/(\d+)ms/g) ?? [];
      expect(durations.every((duration) => Number.parseInt(duration, 10) <= 120)).toBe(true);
    });
  });
});

describe('mobile dashboard 3.0 render', () => {
  it('renders range, hero, vertical timeline, seven day bars and a collapsed 更多', () => {
    const markup = renderDashboard([
      makeRecord('morning', new Date(2026, 6, 21, 9, 0, 0, 0).getTime(), '函数复习', 'task-1'),
      makeRecord('noon', new Date(2026, 6, 21, 10, 30, 0, 0).getTime(), '整理化学错题', 'task-2'),
    ]);

    expect(markup).toContain('class="dashboard-range-bar"');
    expect(markup).toContain('class="dashboard-hero-v3"');
    expect(markup).toContain('class="dashboard-timeline-list"');
    expect(markup).toContain('class="dashboard-week-list"');
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain('id="dashboard-fold-panel"');
    expect(markup).toContain('class="dashboard-ledger-drawer"');
    expect(markup).not.toContain('dashboard-v2-kpis');
    expect(markup).not.toContain('dashboard-v2-sync"');
  });

  it('shows today duration, ring, three metrics and local sync labels', () => {
    const markup = renderDashboard([
      makeRecord('morning', new Date(2026, 6, 21, 9, 0, 0, 0).getTime(), '函数复习', 'task-1'),
      makeRecord('noon', new Date(2026, 6, 21, 10, 30, 0, 0).getTime(), '整理化学错题', 'task-2'),
    ]);

    expect(markup).toContain('dashboard-hero-value');
    expect(markup).toContain('55分钟');
    expect(markup).toContain('今日专注为 7 日日均有记录日平均的 100%');
    expect(markup).toContain('<strong>100%</strong><small>日均</small>');
    expect(markup).toContain('2 次');
    expect(markup).toContain('25分钟');
    expect(markup).toContain('30分钟');
    expect(markup).toContain('今天 2 段 · 55分钟');
    expect(markup).toContain('10:30–11:00');
    expect(markup).toContain('整理化学错题');
    expect(markup).toContain('专注 44% · 空档 52%');
    expect(markup).toContain('2 条');
  });

  it('shows only the start time for a session shorter than one minute', () => {
    const markup = renderDashboard([
      makeRecord(
        'short',
        new Date(2026, 6, 21, 11, 59, 40, 0).getTime(),
        '函数复习',
        'task-1',
        7_000,
      ),
    ]);

    expect(markup).toContain('<time class="dashboard-timeline-time">11:59</time>');
    expect(markup).not.toContain('11:59–11:59');
    expect(markup).toContain('<span class="dashboard-timeline-duration">7秒</span>');
  });

  it('renders a free-focus title when the session has no linked task', () => {
    const markup = renderDashboard([
      makeRecord('free', new Date(2026, 6, 21, 10, 0, 0, 0).getTime(), null, null),
    ]);

    expect(markup).toContain('自由专注');
    expect(markup).toContain('10:00–10:30');
  });

  it('renders seven week columns with today highlighted and empty days as em dashes', () => {
    const markup = renderDashboard([
      makeRecord('today', new Date(2026, 6, 21, 9, 0, 0, 0).getTime(), '函数复习', 'task-1'),
    ]);

    expect(markup.split('class="dashboard-week-column').length - 1).toBe(7);
    expect(markup).toContain('class="dashboard-week-column is-today has-data"');
    expect(markup).toContain('dashboard-week-column  is-empty');
    expect(markup.split('>—</span>').length - 1).toBe(6);
  });

  it('renders the task-page-style empty state with a primary start button', () => {
    const markup = renderDashboard([], { onStartFocus: () => undefined });

    expect(markup).toContain('class="dashboard-empty dashboard-v2-empty"');
    expect(markup).toContain('还没有任何专注记录');
    expect(markup).toContain('今天做了什么、每个任务花了多久都会记在这里。');
    expect(markup).toContain('开始专注');
    expect(markup).toContain('m-button-primary');
    expect(markup).not.toContain('dashboard-v2-kpis');
    expect(markup).not.toContain('dashboard-timeline-list');
    expect(markup).not.toContain('dashboard-more');
  });

  it('renders the skeleton only while ready is false', () => {
    const markup = renderDashboard([], { ready: false });

    expect(markup).toContain('class="dashboard-skeleton"');
    expect(markup).not.toContain('dashboard-v2-empty');
    expect(markup).not.toContain('dashboard-timeline-list');
  });

  it('explains how to recover when the selected range has no finished session', () => {
    const markup = renderDashboard([
      makeRecord('old', new Date(1970, 0, 1, 9, 0, 0, 0).getTime(), '函数复习', 'task-1'),
    ]);

    expect(markup).toContain('这个时间范围里没有结束的专注');
    expect(markup).toContain('换一个范围');
    expect(markup).not.toContain('dashboard-more');
  });
});

function makeRecord(
  suffix: string,
  startedAt: number,
  title: string | null,
  taskId: string | null,
  activeMs?: number,
): CachedBundle {
  const entityId = `session-${suffix}`;
  const activeElapsedMs = activeMs ?? (suffix === 'noon' ? 30 * 60_000 : 25 * 60_000);
  const pauseElapsedMs = suffix === 'noon' ? 0 : 5 * 60_000;
  const wallElapsedMs = activeElapsedMs + pauseElapsedMs;
  return {
    entityId,
    revision: 1,
    changeSeq: 1,
    sourceDeviceId: 'desktop-1',
    bundle: {
      session: {
        id: entityId,
        title,
        status: 'finished',
        startedAt,
        endedAt: startedAt + wallElapsedMs,
        activeElapsedMs,
        pauseElapsedMs,
        wallElapsedMs,
        defaultTaskId: taskId,
        defaultTaskSource: taskId ? 'local' : null,
        defaultTaskTitle: title,
        note: null,
        createdAt: startedAt,
        updatedAt: startedAt + wallElapsedMs,
      },
      segments: [
        {
          id: `segment-${suffix}`,
          sessionId: entityId,
          taskId,
          taskSource: taskId ? 'local' : null,
          title,
          startedAt,
          endedAt: startedAt + activeElapsedMs,
          activeElapsedMs,
          note: null,
          tomatodoSubject: null,
          createdAt: startedAt,
          updatedAt: startedAt + activeElapsedMs,
        },
      ],
      pauses: [],
    },
  };
}
