import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CachedBundle } from '../src/mobile/cache';
import {
  buildCustomQuickRanges,
  CustomRangeSheet,
  DashboardView,
  isSingleDayBounds,
  resolveCustomQuickRange,
  resolveFocusDayBounds,
  resolveFocusDayLabels,
  resolveHeroValueDensity,
} from '../src/mobile/DashboardView';
import {
  buildMobileDashboardInRange,
  mobileStatsRange,
  type MobileDashboardLensView,
} from '../src/mobile/dashboardModel';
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

type TestRange = 'today' | 'yesterday' | '7d' | 'previous-7d' | '30d' | 'previous-30d' | 'custom';

function renderDashboard(
  records: readonly CachedBundle[],
  options: {
    ready?: boolean;
    onStartFocus?: () => void;
    initialRange?: TestRange;
    initialLens?: MobileDashboardLensView;
  } = {},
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
      initialRange: options.initialRange ?? 'today',
      initialLens: options.initialLens,
      onStartFocus: options.onStartFocus,
    }),
  );
}

describe('mobile dashboard 3.0 focus day', () => {
  /* 2026-12-08 真机：选了「昨天」首屏仍写「今日 0 秒」，因为首屏与时间轴被钉死在今天。
     首屏必须跟随所选的那一天。 */
  const referenceNow = new Date(2026, 6, 21, 12, 0, 0, 0).getTime();
  const yesterday = mobileStatsRange('yesterday', referenceNow);
  const today = mobileStatsRange('today', referenceNow);

  it('follows the selected single day and falls back to today for multi-day ranges', () => {
    expect(resolveFocusDayBounds('yesterday', yesterday, referenceNow)).toEqual(yesterday);
    expect(resolveFocusDayBounds('today', today, referenceNow)).toEqual(today);
    expect(resolveFocusDayBounds('7d', mobileStatsRange('7d', referenceNow), referenceNow)).toEqual(
      today,
    );
  });

  it('labels the hero and timeline with the selected day', () => {
    expect(resolveFocusDayLabels('yesterday')).toEqual({
      label: '昨天',
      word: '昨天',
      title: '昨天做了什么',
    });
    expect(resolveFocusDayLabels('today')).toEqual({
      label: '今日',
      word: '今天',
      title: '今天做了什么',
    });
  });
});

describe('mobile dashboard 3.0 structure', () => {
  it('reads local pending bundles and merges them into the stats source', () => {
    expect(dashboardSourceFlat).toContain('readPendingDeviceSyncBundles');
    expect(dashboardSourceFlat).toContain('mergeMobileDashboardRecords(');
    expect(dashboardSourceFlat).toContain('activeFocus');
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

  it('keeps the shared order: 范围 → 英雄区 → 单日时间轴 / 区间每日条 → 任务构成 → 更多 → 账本', () => {
    const order = [
      'className="dashboard-range-bar"',
      'className="dashboard-hero-v3"',
      'className="dashboard-today-timeline"',
      'className="dashboard-week"',
      'className="dashboard-task-composition"',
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
  it('keeps the range bar sticky with a scrollable text group and a fixed single-day group', () => {
    expectDeclaration('.dashboard-range-bar', 'position', 'sticky');
    expectDeclaration('.dashboard-range-bar', 'top', '0');
    expectDeclaration('.dashboard-range-row', 'display', 'flex');
    expectDeclaration('.dashboard-tabs', 'overflow-x', 'auto');
    expectDeclaration('.dashboard-tabs > button', 'min-height', '48px');
    expectDeclaration('.dashboard-tabs > button', 'border-radius', '0');
    expectDeclaration('.dashboard-tabs > button', 'background', 'transparent');
    expectDeclaration('.dashboard-range-pinned', 'flex', '0 0 auto');
    expectDeclaration('.dashboard-range-pinned > button', 'min-height', '48px');
    expectDeclaration('.dashboard-range-pinned > button:last-child', 'min-width', '84px');
    expectDeclaration(
      '.dashboard-range-pinned > button.is-active',
      'background',
      'var(--m-accent)',
    );
    expectDeclaration('.dashboard-range-pinned > button.is-active', 'color', 'var(--m-accent-fg)');
    expectDeclaration('.dashboard-tabs > button::after', 'background', 'var(--m-accent)');
  });

  it('sizes the hero for a phone first screen and keeps the card at radius 16', () => {
    expectDeclaration('.dashboard-hero-v3', 'padding', '16px');
    expectDeclaration('.dashboard-hero-v3', 'border-radius', '16px');
    expectDeclaration('.dashboard-hero-value', 'font-size', 'clamp(40px, 13vw, 56px)');
    expectDeclaration(
      ".dashboard-hero-value[data-density='medium']",
      'font-size',
      'clamp(40px, 11vw, 48px)',
    );
    expectDeclaration(".dashboard-hero-value[data-density='long']", 'font-size', '40px');
    expectDeclaration('.dashboard-local-line', 'font-size', '12px');
  });

  it('gives the lens body a fixed scroll view and keeps the timeline marker line visible', () => {
    expectDeclaration('.dashboard-lens-body', 'height', '320px');
    expectDeclaration('.dashboard-lens-body', 'overflow-y', 'auto');
    expect(declarationsFor('.dashboard-timeline-list').some((row) => 'max-height' in row)).toBe(
      false,
    );
    expectDeclaration(
      '.dashboard-timeline-row',
      'grid-template-columns',
      '80px 12px minmax(0, 1fr) auto',
    );
    expectDeclaration('.dashboard-timeline-row', 'min-height', '48px');
    expectDeclaration('.dashboard-timeline-marker', 'position', 'relative');
    expectDeclaration('.dashboard-timeline-marker::before', 'width', '1px');
    expectDeclaration('.dashboard-timeline-duration', 'text-align', 'right');
    expectDeclaration('.dashboard-timeline-copy strong', 'font-size', '14px');
  });

  it('draws one horizontal bar per day and highlights today with the accent bar', () => {
    expectDeclaration('.dashboard-week-list', 'display', 'flex');
    expectDeclaration('.dashboard-week-list', 'flex-direction', 'column');
    expectDeclaration('.dashboard-week-row', 'grid-template-columns', '48px minmax(0, 1fr) auto');
    expectDeclaration('.dashboard-week-track', 'height', '10px');
    expectDeclaration('.dashboard-week-track', 'border-radius', '5px');
    expectDeclaration('.dashboard-week-bar', 'border-radius', '5px');
    expectDeclaration('.dashboard-week-row.has-data .dashboard-week-bar', 'min-width', '2px');
    expectDeclaration(
      '.dashboard-week-row.has-data .dashboard-week-bar',
      'background',
      'var(--m-muted)',
    );
    expectDeclaration(
      '.dashboard-week-row.is-today .dashboard-week-bar',
      'background',
      'var(--m-accent)',
    );
    expectDeclaration('.dashboard-week-row.is-today .dashboard-week-day', 'font-weight', '700');
    expectDeclaration('.dashboard-week-day', 'font-size', '12px');
    expectDeclaration('.dashboard-week-duration', 'font-size', '14px');
    // 每日专注的文字必须完整显示：不能有省略号或 overflow hidden。
    const weekTextRows = [
      ...declarationsFor('.dashboard-week-day'),
      ...declarationsFor('.dashboard-week-duration'),
    ];
    expect(weekTextRows.some((row) => row['text-overflow'] === 'ellipsis')).toBe(false);
    expect(weekTextRows.some((row) => row['overflow'] === 'hidden')).toBe(false);
    expectDeclaration('.dashboard-week-day', 'white-space', 'nowrap');
    expectDeclaration('.dashboard-week-duration', 'white-space', 'nowrap');
  });

  it('marks cross-day timeline slices with an accent badge and the full span', () => {
    expectDeclaration('.dashboard-timeline-crossday', 'color', 'var(--m-accent)');
    expectDeclaration('.dashboard-timeline-full', 'font-size', '12px');
    expectDeclaration('.dashboard-timeline-meta', 'display', 'flex');
  });

  it('collapses 更多 by default with a 48px toggle and compact summary rows', () => {
    expectDeclaration('.dashboard-fold-toggle', 'min-height', '48px');
    expectDeclaration('.dashboard-fold-toggle', 'font-size', '15px');
    expectDeclaration('.dashboard-fold-toggle-hint', 'font-size', '12px');
    expectDeclaration('.dashboard-fold-summary div', 'border-top', '1px solid var(--m-border)');
    expectDeclaration('.dashboard-fold-panel', 'border-top', '1px solid var(--m-border)');
  });

  it('keeps empty blocks to one compact line and empty-state buttons at 48px', () => {
    expectDeclaration('.dashboard-v2-inline-empty', 'min-height', '40px');
    expectDeclaration('.dashboard-v2-empty .m-button-primary', 'min-height', '48px');
    expectDeclaration('.dashboard-empty-title', 'font-size', '15px');
  });

  it('opens the custom range in a bottom sheet with quick ranges and apply/clear', () => {
    expectDeclaration('.dashboard-custom-sheet', 'display', 'flex');
    expectDeclaration(
      '.dashboard-custom-quick',
      'grid-template-columns',
      'repeat(4, minmax(0, 1fr))',
    );
    expectDeclaration(
      '.dashboard-custom-sheet-actions',
      'grid-template-columns',
      'minmax(0, 1fr) minmax(0, 1fr)',
    );
    expectDeclaration('.dashboard-custom-dates input', 'font-size', '16px');
    expectDeclaration('.dashboard-custom-sheet-close', 'width', '48px');
    expectDeclaration('.dashboard-custom-quick > button', 'min-height', '48px');
  });

  it('uses an 8pt card grid: radius 16, padding 16, gap 12 and a 10px bar', () => {
    expectDeclaration('.dashboard-view', 'gap', '12px');
    expectDeclaration('.dashboard-hero-v3', 'padding', '16px');
    expectDeclaration('.dashboard-hero-v3', 'border-radius', '16px');
    expectDeclaration('.dashboard-today-timeline', 'padding', '16px');
    expectDeclaration('.dashboard-today-timeline', 'border-radius', '16px');
    expectDeclaration('.dashboard-week', 'padding', '16px');
    expectDeclaration('.dashboard-week', 'border-radius', '16px');
    expectDeclaration('.dashboard-task-composition', 'padding', '16px');
    expectDeclaration('.dashboard-task-composition', 'border-radius', '16px');
    expectDeclaration('.dashboard-fold', 'padding', '16px');
    expectDeclaration('.dashboard-fold', 'border-radius', '16px');
    expectDeclaration('.dashboard-week-track', 'height', '10px');
    expectDeclaration('.dashboard-week-track', 'border-radius', '5px');
    expectDeclaration('.dashboard-week-bar', 'border-radius', '5px');
  });

  it('keeps interactive targets at least 48px', () => {
    expectDeclaration('.dashboard-tabs > button', 'min-height', '48px');
    expectDeclaration('.dashboard-range-pinned > button', 'min-height', '48px');
    expectDeclaration('.dashboard-fold-toggle', 'min-height', '48px');
    expectDeclaration('.dashboard-ledger-summary', 'min-height', '48px');
    expectDeclaration('.dashboard-custom-quick > button', 'min-height', '48px');
    expectDeclaration('.dashboard-custom-sheet-close', 'width', '48px');
    expectDeclaration('.dashboard-custom-sheet-close', 'height', '48px');
    expectDeclaration('.dashboard-v2-empty .m-button-primary', 'min-height', '48px');
  });

  it('keeps long task and timeline text wrapping instead of truncating', () => {
    const taskRows = declarationsFor('.mobile-task-allocation-row > strong');
    expect(taskRows.some((row) => row['overflow'] === 'visible')).toBe(true);
    expect(taskRows.some((row) => row['text-overflow'] === 'clip')).toBe(true);
    expect(taskRows.some((row) => row['white-space'] === 'normal')).toBe(true);
    expectDeclaration('.dashboard-timeline-copy strong', 'white-space', 'normal');
    expectDeclaration('.dashboard-timeline-copy strong', 'overflow-wrap', 'anywhere');
  });

  it('converges the page type scale to 12 / 14 / 15 / 22 / 40–56', () => {
    const allowed = new Set([
      '12px',
      '14px',
      '15px',
      '16px',
      '22px',
      '40px',
      'clamp(40px, 13vw, 56px)',
      'clamp(40px, 11vw, 48px)',
    ]);
    const sizes: string[] = [];
    v2CssRoot.walkDecls('font-size', (declaration) => {
      sizes.push(declaration.value.trim());
    });
    expect(sizes.length).toBeGreaterThan(20);
    for (const size of sizes) {
      expect(allowed.has(size), `unexpected stats font-size: ${size}`).toBe(true);
    }
    expectDeclaration(
      '.mobile-shell.view-history .mobile-topbar .brand-title-line h1',
      'font-size',
      '22px',
    );
  });

  it('uses only existing mobile tokens, one opacity-only lens fade and no shadow, blur or gradient', () => {
    const animations: Array<{ selector: string; value: string }> = [];
    v2CssRoot.walkRules((rule: Rule) => {
      for (const node of rule.nodes ?? []) {
        if (node.type !== 'decl' || node.prop !== 'animation') continue;
        animations.push({ selector: rule.selector, value: node.value.trim() });
      }
    });
    expect(animations.map((item) => item.value).sort()).toEqual([
      'dashboard-lens-fade-in 120ms ease-out',
      'none',
    ]);
    expect(animations.every((item) => item.selector.includes('.dashboard-lens-fade'))).toBe(true);
    const animatedProps = new Set<string>();
    v2CssRoot.walkAtRules('keyframes', (keyframes) => {
      keyframes.walkDecls((declaration) => {
        animatedProps.add(declaration.prop);
      });
    });
    expect([...animatedProps]).toEqual(['opacity']);
    expect(v2CssSource).not.toMatch(/\bbackdrop-filter\s*:/);
    expect(v2CssSource).not.toMatch(/\bbox-shadow\s*:/);
    expect(v2CssSource).not.toMatch(/\bfilter\s*:\s*blur\(/);
    // mask 的渐隐是“这里还能往右滑”的可达性提示，不是视觉装饰；
    // 允许它出现在 mask-image 上，但任何 background 渐变仍然禁止。
    const gradientLines = v2CssSource
      .split('\n')
      .filter((line) => line.includes('gradient('))
      .filter((line) => !/mask-image\s*:/.test(line));
    expect(gradientLines).toEqual([]);
  });

  it('only permits color and background transitions at 120ms or less', () => {
    let transitionCount = 0;
    v2CssRoot.walkDecls(/^transition(?:-[a-z-]+)?$/, (declaration) => {
      const value = declaration.value.replace(/\s+/g, ' ');
      // 下划线本身不做过渡；显式 none 是为了压掉旧层对 ::after 的 opacity 过渡。
      if (value === 'none') return;
      transitionCount += 1;
      expect(value).not.toMatch(/\bopacity\b/);
      expect(value).not.toMatch(/\b(width|height|transform|left|top|margin|padding)\b/);
      expect(value).toMatch(/\bcolor\b/);
      expect(value).toMatch(/\bbackground-color\b/);
      const durations = value.match(/(\d+)ms/g) ?? [];
      expect(durations.length).toBeGreaterThan(0);
      expect(durations.every((duration) => Number.parseInt(duration, 10) <= 120)).toBe(true);
    });
    expect(transitionCount).toBeGreaterThan(0);
  });
});

describe('mobile dashboard custom range sheet', () => {
  const referenceNow = new Date(2026, 6, 21, 12, 0, 0, 0).getTime();

  it('resolves this week, last week, this month and last month in local dates', () => {
    expect(resolveCustomQuickRange('this-week', referenceNow)).toEqual({
      start: '2026-07-20',
      end: '2026-07-21',
    });
    expect(resolveCustomQuickRange('last-week', referenceNow)).toEqual({
      start: '2026-07-13',
      end: '2026-07-19',
    });
    expect(resolveCustomQuickRange('this-month', referenceNow)).toEqual({
      start: '2026-07-01',
      end: '2026-07-21',
    });
    expect(resolveCustomQuickRange('last-month', referenceNow)).toEqual({
      start: '2026-06-01',
      end: '2026-06-30',
    });
    expect(buildCustomQuickRanges(referenceNow).map((item) => item.label)).toEqual([
      '本周',
      '上周',
      '本月',
      '上月',
    ]);
  });

  it('renders a modal sheet with quick ranges, two date inputs and apply/clear actions', () => {
    const markup = renderToStaticMarkup(
      createElement(CustomRangeSheet, {
        start: '2026-07-01',
        end: '2026-07-21',
        maxDate: '2026-07-21',
        quickRanges: buildCustomQuickRanges(referenceNow),
        invalid: false,
        onStartChange: () => undefined,
        onEndChange: () => undefined,
        onQuickRange: () => undefined,
        onApply: () => undefined,
        onClear: () => undefined,
        onClose: () => undefined,
      }),
    );

    expect(markup).toContain('class="m-sheet dashboard-custom-sheet"');
    expect(markup).toContain('role="dialog"');
    expect(markup).toContain('aria-modal="true"');
    expect(markup).toContain('id="dashboard-custom-sheet-title"');
    expect(markup).toContain('aria-label="关闭自定义范围"');
    expect(markup.match(/<input/g)).toHaveLength(2);
    expect(markup).toContain('type="date"');
    expect(markup).toContain('本周');
    expect(markup).toContain('上周');
    expect(markup).toContain('本月');
    expect(markup).toContain('上月');
    expect(markup).toContain('>应用</button>');
    expect(markup).toContain('>清除</button>');
    expect(markup).toContain('7月1日 — 7月21日');
  });

  it('marks the matching quick range and disables apply for an invalid range', () => {
    const valid = renderToStaticMarkup(
      createElement(CustomRangeSheet, {
        start: '2026-07-20',
        end: '2026-07-21',
        maxDate: '2026-07-21',
        quickRanges: buildCustomQuickRanges(referenceNow),
        invalid: false,
        onStartChange: () => undefined,
        onEndChange: () => undefined,
        onQuickRange: () => undefined,
        onApply: () => undefined,
        onClear: () => undefined,
        onClose: () => undefined,
      }),
    );
    expect(valid).toContain('class="is-active" aria-pressed="true">本周</button>');

    const invalid = renderToStaticMarkup(
      createElement(CustomRangeSheet, {
        start: '2026-07-21',
        end: '2026-07-01',
        maxDate: '2026-07-21',
        quickRanges: buildCustomQuickRanges(referenceNow),
        invalid: true,
        onStartChange: () => undefined,
        onEndChange: () => undefined,
        onQuickRange: () => undefined,
        onApply: () => undefined,
        onClear: () => undefined,
        onClose: () => undefined,
      }),
    );
    expect(invalid).toContain('role="alert"');
    expect(invalid).toContain('请选择有效的开始和结束日期。');
    expect(invalid).toMatch(
      /<button type="button" class="m-button-primary" disabled="">应用<\/button>/,
    );
  });
});

describe('mobile dashboard 3.0 render', () => {
  it('renders single-day layout: range, hero, default timeline lens and a collapsed 更多', () => {
    const markup = renderDashboard([
      makeRecord('morning', new Date(2026, 6, 21, 9, 0, 0, 0).getTime(), '函数复习', 'task-1'),
      makeRecord('noon', new Date(2026, 6, 21, 10, 30, 0, 0).getTime(), '整理化学错题', 'task-2'),
    ]);

    expect(markup).toContain('class="dashboard-range-bar"');
    expect(markup).toContain('class="dashboard-range-row"');
    expect(markup).toContain('class="dashboard-tabs" role="group" aria-label="统计范围"');
    expect(markup).toContain('class="dashboard-range-pinned" role="group" aria-label="单日范围"');
    expect(markup).toContain('dashboard-range-pinned-button is-active" aria-pressed="true">今天');
    expect(markup).toContain('dashboard-range-pinned-button " aria-pressed="false">昨天');
    expect(markup).toContain('dashboard-hero-v3');
    expect(markup).toContain('data-density="short"');
    expect(markup).toContain('class="dashboard-heatmap"');
    expect(markup).toContain('class="dashboard-lens-bar" role="group" aria-label="统计视角"');
    expect(markup).toContain(
      'aria-pressed="true" aria-controls="dashboard-lens-panel">时间轴</button>',
    );
    expect(markup).toContain('class="dashboard-timeline-list"');
    expect(markup).not.toContain('class="dashboard-task-composition"');
    expect(markup).not.toContain('class="dashboard-week-list"');
    expect(markup).not.toContain('近 7 日趋势');
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain('id="dashboard-fold-panel"');
    expect(markup).toContain('class="dashboard-ledger-drawer"');
    expect(markup).not.toContain('dashboard-v2-kpis');
    expect(markup).not.toContain('dashboard-v2-sync"');
  });

  it('degrades the hero number by character width instead of overflowing', () => {
    expect(resolveHeroValueDensity('55分钟')).toBe('short');
    expect(resolveHeroValueDensity('1小时07分25秒')).toBe('medium');
    expect(resolveHeroValueDensity('1234小时56分78秒')).toBe('long');
  });

  it('shows today duration and three metrics in the overview, and task composition in the task lens', () => {
    const records = [
      makeRecord('morning', new Date(2026, 6, 21, 9, 0, 0, 0).getTime(), '函数复习', 'task-1'),
      makeRecord('noon', new Date(2026, 6, 21, 10, 30, 0, 0).getTime(), '整理化学错题', 'task-2'),
    ];
    const markup = renderDashboard(records);

    expect(markup).toContain('dashboard-hero-value');
    expect(markup).toContain('55分钟');
    expect(markup).toContain('2 次');
    expect(markup).toContain('25分钟');
    expect(markup).toContain('30分钟');
    expect(markup).toContain('今天 2 段 · 55分钟');
    expect(markup).toContain('10:30–11:00');
    expect(markup).toContain('整理化学错题');
    expect(markup).toContain('专注 44% · 暂停 4% · 空档 52%');
    expect(markup).toContain('2 条');

    const taskMarkup = renderDashboard(records, { initialLens: 'tasks' });
    expect(taskMarkup).toContain('class="dashboard-task-composition"');
    expect(taskMarkup).toContain('今天任务投入');
    expect(taskMarkup).toContain('任务专注时间构成，整理化学错题 55%，函数复习 45%');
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

  it('renders the 7-day interval with daily bars, today highlighted and no single-day timeline', () => {
    const markup = renderDashboard(
      [makeRecord('today', new Date(2026, 6, 21, 9, 0, 0, 0).getTime(), '函数复习', 'task-1')],
      { initialRange: '7d' },
    );

    expect(markup).toContain('<p class="dashboard-hero-eyebrow">近 7 天</p>');
    expect(markup.split('class="dashboard-week-row').length - 1).toBe(7);
    expect(markup).toContain('class="dashboard-week-row is-today has-data"');
    expect(markup).toContain('dashboard-week-row  is-empty');
    expect(markup.split('>—</span>').length - 1).toBe(6);
    expect(markup).toContain('<span class="dashboard-week-day">周二</span>');
    expect(markup).toContain('<span class="dashboard-week-duration">25分钟</span>');
    expect(markup).toContain(
      'aria-pressed="true" aria-controls="dashboard-lens-panel">趋势</button>',
    );
    expect(markup).not.toContain('class="dashboard-task-composition"');
    expect(markup).not.toContain('class="dashboard-timeline-list"');
  });

  it('renders the 30-day interval with short date labels and no single-day timeline', () => {
    const markup = renderDashboard(
      [makeRecord('today', new Date(2026, 6, 21, 9, 0, 0, 0).getTime(), '函数复习', 'task-1')],
      { initialRange: '30d' },
    );

    expect(markup).toContain('<p class="dashboard-hero-eyebrow">近 30 天</p>');
    expect(markup.split('class="dashboard-week-row').length - 1).toBe(30);
    expect(markup).toContain('<span class="dashboard-week-day">6/22</span>');
    expect(markup).toContain('<span class="dashboard-week-day">7/21</span>');
    expect(markup).not.toContain('class="dashboard-timeline-list"');
  });

  it('keeps the single-day layout for yesterday', () => {
    const markup = renderDashboard(
      [makeRecord('yesterday', new Date(2026, 6, 20, 9, 0, 0, 0).getTime(), '函数复习', 'task-1')],
      { initialRange: 'yesterday' },
    );

    expect(markup).toContain('<p class="dashboard-hero-eyebrow">昨天</p>');
    expect(markup).toContain('class="dashboard-timeline-list"');
    expect(markup).toContain('昨天 1 段 · 25分钟');
    expect(markup).not.toContain('class="dashboard-week-list"');
  });

  it('marks a cross-day slice with a badge and the full real span', () => {
    const markup = renderDashboard([
      makeRecord(
        'cross',
        new Date(2026, 6, 20, 23, 0, 0, 0).getTime(),
        '函数复习',
        'task-1',
        140 * 60_000,
      ),
    ]);

    expect(markup).toContain('data-crossday="true"');
    expect(markup).toContain('跨天');
    expect(markup).toContain('完整 23:00–01:20');
    expect(markup).toContain('00:00–01:20');
    expect(markup).toContain('1 次');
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

describe('mobile dashboard lens contract', () => {
  const referenceNow = new Date(2026, 6, 21, 12, 0, 0, 0).getTime();
  const today = makeRecord(
    'lens-today',
    new Date(2026, 6, 21, 9, 0, 0, 0).getTime(),
    '函数复习',
    'task-1',
  );
  const yesterday = makeRecord(
    'lens-yesterday',
    new Date(2026, 6, 20, 9, 0, 0, 0).getTime(),
    '函数复习',
    'task-1',
    30 * 60_000,
    0,
  );
  const records = [today, yesterday];

  it('defaults to timeline on a single day and trend on a range', () => {
    expect(isSingleDayBounds(mobileStatsRange('today', referenceNow))).toBe(true);
    expect(isSingleDayBounds(mobileStatsRange('7d', referenceNow))).toBe(false);

    const singleDay = renderDashboard(records);
    expect(singleDay).toContain(
      'aria-pressed="true" aria-controls="dashboard-lens-panel">时间轴</button>',
    );
    expect(singleDay).toContain('>对比</button>');
    expect(singleDay).not.toContain('>趋势</button>');

    const range = renderDashboard(records, { initialRange: '7d' });
    expect(range).toContain(
      'aria-pressed="true" aria-controls="dashboard-lens-panel">趋势</button>',
    );
    expect(range).not.toContain('>对比</button>');
  });

  it('renders five lens targets, a fixed scroll body and a 30-cell heatmap with streak', () => {
    const markup = renderDashboard([today]);

    expect(markup).toContain('class="dashboard-lens-bar" role="group" aria-label="统计视角"');
    for (const label of ['时间轴', '小时', '任务', '暂停', '对比']) {
      expect(markup).toContain(`>${label}</button>`);
    }
    expect(markup).toContain('id="dashboard-lens-panel"');
    expect(markup).toContain('class="dashboard-lens-body"');
    expect(markup.match(/class="dashboard-heatmap-cell"/g)).toHaveLength(30);
    expect(markup).toContain('连续 1 天');
    expect(markup).toContain('近 30 天每日专注');
  });

  it('renders hourly bars, pause summary and the single-day comparison lens', () => {
    const hourly = renderDashboard(records, { initialLens: 'hourly' });
    expect(hourly).toContain('class="dashboard-hourly-chart"');
    expect(hourly.match(/class="dashboard-hourly-column/g)).toHaveLength(24);
    expect(hourly).toContain('dashboard-hourly-column is-current');
    expect(hourly).toContain('0 时');
    expect(hourly).toContain('24 时');

    const paused = makeRecord(
      'lens-pause',
      new Date(2026, 6, 21, 14, 0, 0, 0).getTime(),
      '整理化学错题',
      'task-2',
      25 * 60_000,
      5 * 60_000,
    );
    withPause(paused, new Date(2026, 6, 21, 14, 25, 0, 0).getTime(), 5 * 60_000);
    const pauses = renderDashboard([paused], { initialLens: 'pauses' });
    expect(pauses).toContain('class="dashboard-pauses"');
    expect(pauses).toContain('暂停分布');
    expect(pauses).toContain('1 次');
    expect(pauses).toContain('最长一次');
    expect(pauses).toContain('class="dashboard-pause-track"');

    const compare = renderDashboard(records, { initialLens: 'trend' });
    expect(compare).toContain('class="dashboard-compare"');
    expect(compare).toContain('与上一周期对比');
    expect(compare).toContain('上一周期');
    expect(compare).toContain('25分钟');
    expect(compare).toContain('30分钟');
    expect(compare).toContain('−5分钟');
  });
});

describe('mobile dashboard lens analytics', () => {
  it('derives pause summary, previous-period comparison, 30-day heatmap and streak', () => {
    const referenceNow = new Date(2026, 6, 21, 12, 0, 0, 0).getTime();
    const today = makeRecord(
      'analytics-today',
      new Date(2026, 6, 21, 9, 0, 0, 0).getTime(),
      '函数复习',
      'task-1',
      25 * 60_000,
      5 * 60_000,
    );
    withPause(today, new Date(2026, 6, 21, 9, 25, 0, 0).getTime(), 5 * 60_000);
    const yesterday = makeRecord(
      'analytics-yesterday',
      new Date(2026, 6, 20, 9, 0, 0, 0).getTime(),
      '函数复习',
      'task-1',
      30 * 60_000,
      0,
    );
    const analytics = buildMobileDashboardInRange(
      [today, yesterday],
      mobileStatsRange('today', referenceNow),
      referenceNow,
    );

    expect(analytics.hourly).toHaveLength(24);
    expect(analytics.pauseSummary.count).toBe(1);
    expect(analytics.pauseSummary.totalMs).toBe(5 * 60_000);
    expect(analytics.pauseSummary.longestMs).toBe(5 * 60_000);
    expect(analytics.pauseSummary.averageMs).toBe(5 * 60_000);
    expect(analytics.pauseSummary.items).toHaveLength(1);
    expect(analytics.comparison.previousActiveMs).toBe(30 * 60_000);
    expect(analytics.comparison.deltaMs).toBe(-5 * 60_000);
    expect(analytics.comparison.deltaRatio).toBeCloseTo(-1 / 6, 5);
    expect(analytics.heatmap).toHaveLength(30);
    expect(analytics.heatmap.at(-1)).toMatchObject({
      date: '2026-07-21',
      inRange: true,
    });
    expect(analytics.heatmap.filter((day) => day.inRange)).toHaveLength(1);

    const week = buildMobileDashboardInRange(
      [today, yesterday],
      mobileStatsRange('7d', referenceNow),
      referenceNow,
    );
    expect(week.heatmap.filter((day) => day.inRange)).toHaveLength(7);
    expect(week.streak).toBe(2);
  });
});

describe('mobile day slices contract', () => {
  const referenceNow = new Date(2026, 6, 21, 12, 0, 0, 0).getTime();

  it('splits a cross-day session into per-day slices without losing active time', () => {
    const record = makeRecord(
      'cross',
      new Date(2026, 6, 20, 23, 0, 0, 0).getTime(),
      '函数复习',
      'task-1',
      140 * 60_000,
    );
    const analytics = buildMobileDashboardInRange(
      [record],
      mobileStatsRange('7d', referenceNow),
      referenceNow,
    );
    const slices = analytics.daySlices.filter((slice) => slice.sessionId === 'session-cross');

    expect(slices.map((slice) => slice.date)).toEqual(['2026-07-20', '2026-07-21']);
    expect(slices[0]).toMatchObject({
      start: new Date(2026, 6, 20, 23, 0, 0, 0).getTime(),
      end: new Date(2026, 6, 21, 0, 0, 0, 0).getTime(),
      crossDay: true,
      fullStart: new Date(2026, 6, 20, 23, 0, 0, 0).getTime(),
      fullEnd: new Date(2026, 6, 21, 1, 20, 0, 0).getTime(),
    });
    expect(slices[1]).toMatchObject({
      start: new Date(2026, 6, 21, 0, 0, 0, 0).getTime(),
      end: new Date(2026, 6, 21, 1, 20, 0, 0).getTime(),
      crossDay: true,
    });
    expect(slices[0].activeMs + slices[1].activeMs).toBeCloseTo(140 * 60_000, -3);
  });

  it('does not create a 0ms ghost slice when a session ends exactly at midnight', () => {
    const record = makeRecord(
      'midnight',
      new Date(2026, 6, 20, 22, 0, 0, 0).getTime(),
      '函数复习',
      'task-1',
      120 * 60_000,
    );
    const analytics = buildMobileDashboardInRange(
      [record],
      mobileStatsRange('7d', referenceNow),
      referenceNow,
    );
    const slices = analytics.daySlices.filter((slice) => slice.sessionId === 'session-midnight');

    expect(slices.map((slice) => slice.date)).toEqual(['2026-07-20']);
    expect(slices.every((slice) => slice.end > slice.start)).toBe(true);
  });
});

function makeRecord(
  suffix: string,
  startedAt: number,
  title: string | null,
  taskId: string | null,
  activeMs?: number,
  pauseMs?: number,
): CachedBundle {
  const entityId = `session-${suffix}`;
  const activeElapsedMs = activeMs ?? (suffix === 'noon' ? 30 * 60_000 : 25 * 60_000);
  const pauseElapsedMs =
    pauseMs ?? (suffix === 'noon' || suffix === 'cross' || suffix === 'midnight' ? 0 : 5 * 60_000);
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

function withPause(record: CachedBundle, startedAt: number, durationMs: number): void {
  record.bundle.pauses.push({
    id: `pause-${record.entityId}`,
    sessionId: record.entityId,
    segmentId: record.bundle.segments[0]?.id ?? null,
    pauseStartedAt: startedAt,
    pauseEndedAt: startedAt + durationMs,
    durationMs,
    reason: null,
    createdAt: startedAt,
    updatedAt: startedAt + durationMs,
  });
}
