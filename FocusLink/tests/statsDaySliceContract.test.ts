import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SessionAnalyticsResult } from '@shared/ipc/api';
import { buildSessionAnalytics } from '@shared/sessionAnalytics';
import type { FocusSegment, FocusSession } from '@shared/types';
import { HistoryInsights } from '../src/features/history/HistoryInsights';
import { SessionLedger } from '../src/features/history/SessionLedger';
import { summarizeAnalyticsRange } from '../src/features/history/historyStats';

/* ────────────────────────────────────────────────────────────────────────────
   桌面统计「按天切片」契约（FL-STATS-DAY-SLICE）

   用户报告：跨午夜会话在当天时间线上是一条从 18:43 拖到次日 10:28 的红柱。
   根因不是画法，而是把「整段会话」当成了「当天切片」。这一轮按共享层
   analytics.daySlices 的契约重做三块：
     ① 当天时间线：专注实心块 / 暂停细线 / 空闲留白；跨天进入、离开画断口；
     ② 会话账本行：读当前范围切片起止与时长，跨天带角标；点开看整段；
     ③ 按小时分布：只画专注细柱，暂停不再叠加成红墙。
   字段名与 shared/sessionAnalytics.ts 的 SessionDaySlice 保持一致。
   ──────────────────────────────────────────────────────────────────────────── */

const DAY1 = new Date(2026, 6, 21, 0, 0, 0, 0).getTime();
const DAY2 = new Date(2026, 6, 22, 0, 0, 0, 0).getTime();
const DAY_MS = 24 * 60 * 60_000;
const START = DAY1 + 18 * 60 * 60_000 + 43 * 60_000;
const END = DAY2 + 10 * 60 * 60_000 + 28 * 60_000;

function crossDaySession(): FocusSession {
  return {
    id: 'cross-day-session',
    title: '跨天复习',
    status: 'finished',
    startedAt: START,
    endedAt: END,
    activeElapsedMs: END - START,
    pauseElapsedMs: 0,
    wallElapsedMs: END - START,
    defaultTaskId: null,
    defaultTaskSource: null,
    defaultTaskTitle: null,
    note: null,
    createdAt: START,
    updatedAt: END,
  };
}

function crossDaySegment(): FocusSegment {
  return {
    id: 'cross-day-segment',
    sessionId: 'cross-day-session',
    taskId: null,
    taskSource: null,
    title: '跨天复习',
    startedAt: START,
    endedAt: END,
    activeElapsedMs: END - START,
    note: null,
    tomatodoSubject: null,
    cloudFocusId: null,
    createdAt: START,
    updatedAt: END,
  };
}

function analyticsForDay(day: number) {
  const session = crossDaySession();
  const segment = crossDaySegment();
  return buildSessionAnalytics(
    {
      start: day,
      end: day + DAY_MS - 1,
      timelineStart: day,
      timelineEnd: day + DAY_MS - 1,
    },
    { sessions: [session], segments: [segment], pauses: [] },
    day + DAY_MS,
  );
}

function renderInsights(day: number, analytics: SessionAnalyticsResult) {
  return renderToStaticMarkup(
    createElement(HistoryInsights, {
      summary: summarizeAnalyticsRange(analytics.daily, analytics.sessions.length),
      range: { start: day, end: day + DAY_MS - 1 },
      analytics,
      slideDirection: 0,
      onSelectRange: () => undefined,
    }),
  );
}

describe('桌面统计按天切片渲染（FL-STATS-DAY-SLICE）', () => {
  it('跨天进入当天时在 00:00 画断口，柱宽只到真实结束时间', () => {
    const analytics = analyticsForDay(DAY2);
    const markup = renderInsights(DAY2, analytics);
    const spectrum = markup.match(/id="spectrumBar"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '';

    expect(spectrum).toContain('data-cross-entry="true"');
    expect(spectrum).toContain('spectrum-block focus');
    expect(spectrum).toContain('跨天');
    // 10 小时 28 分 / 24 小时 ≈ 43.6%，不是覆盖整天的 100%。
    expect(spectrum).toMatch(/width:43\.\d+%/);
    expect(markup).toContain('spectrum-cross-badge');
  });

  it('跨天离开当天时在 24:00 画断口，不再把次日时长拖进当天', () => {
    const analytics = analyticsForDay(DAY1);
    const markup = renderInsights(DAY1, analytics);
    const spectrum = markup.match(/id="spectrumBar"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '';

    expect(spectrum).toContain('data-cross-exit="true"');
    // 18:43 到 24:00 只有约 22.0%，次日 10:28 不属于这一天。
    expect(spectrum).toMatch(/width:22\.\d+%/);
    expect(spectrum).not.toMatch(/width:100%/);
  });

  it('单日只认 daySlices：切片为空时保持留白，不回落日账本区间', () => {
    const analytics = { ...analyticsForDay(DAY2), daySlices: [] } as SessionAnalyticsResult;
    const markup = renderInsights(DAY2, analytics);
    expect(markup).toContain('id="spectrumBar"');
    expect(markup).not.toContain('spectrum-block focus');
  });

  it('按小时分布只画专注柱，暂停不再叠加成红墙', () => {
    const analytics = analyticsForDay(DAY2);
    const markup = renderInsights(DAY2, analytics);

    expect(markup).not.toContain('bar-seg-pause');
    expect(markup).not.toContain('chart-legend-swatch is-pause');
    expect(markup).toContain('暂停不叠加');
    expect(markup).toContain('专注 / 在场');
    expect(markup).not.toContain('有效占比');
  });
});

describe('会话账本按天切片（FL-STATS-DAY-SLICE）', () => {
  const session = crossDaySession();
  const markup = renderToStaticMarkup(
    createElement(SessionLedger, {
      sessions: [session],
      selectedId: session.id,
      onSelect: () => undefined,
      onLink: () => undefined,
      onDeleted: () => undefined,
      reloadToken: 0,
      recordRevision: 0,
      notify: () => undefined,
      range: { start: DAY2, end: DAY2 + DAY_MS - 1 },
      onResetFilter: () => undefined,
      clippedActiveBySession: { [session.id]: END - DAY2 },
    }),
  );

  it('行首显示当天切片起止与时长，并带跨天角标', () => {
    expect(markup).toContain('00:00 – 10:28');
    expect(markup).toContain('10 小时 28 分钟');
    expect(markup).toContain('跨天');
    expect(markup).toContain('sc-scope-note');
  });

  it('点开显示整段真实起止，不再用解释长句替代角标', () => {
    expect(markup).toContain('7/21 · 18:43 – 7/22 10:28');
    expect(markup).toContain('整段');
    expect(markup).toContain('按范围裁切');
    expect(markup).not.toContain('当前范围之外的时长不计入统计');
  });
});

describe('桌面统计视觉规格（FL-STATS-DAY-SLICE）', () => {
  const css = readFileSync(resolve('src/styles/stats-workbench.css'), 'utf8');
  const section = css.slice(css.indexOf('── 16. 桌面统计按天切片'));

  it('12 列、1440 上限、左右 32、间距 16、圆角 12、内边距 20、1px 描边', () => {
    expect(section).toContain('grid-template-columns: repeat(12, minmax(0, 1fr));');
    expect(section).toContain('--stats-content-max: 1440px;');
    expect(section).toContain('--stats-gutter: 32px;');
    expect(section).toContain('--stats-card-gap: 16px;');
    expect(section).toContain('--stats-card-radius: 12px;');
    expect(section).toContain('--stats-card-pad: 20px;');
    expect(section).toContain('1px solid var(--border-subtle)');
  });

  it('字号 20/44/14/12/13，数字 tabular-nums 右对齐、单位小一号', () => {
    for (const size of ['20px', '44px', '14px', '12px', '13px']) {
      expect(section).toContain(`font-size: ${size};`);
    }
    expect(section).toContain('font-variant-numeric: tabular-nums;');
    expect(section).toContain('text-align: right;');
    expect(section).toContain('font-size: 0.72em;');
  });

  it('柱宽 10、圆角 2、间距 4、基线 1px', () => {
    expect(section).toContain('max-width: 10px;');
    expect(section).toContain('border-radius: 2px 2px 0 0;');
    expect(section).toContain('gap: 4px;');
    expect(section).toContain('border-bottom: 1px solid var(--border-subtle);');
  });

  it('不用阴影/毛玻璃/渐变，动效只允许 120/200/320ms 的 opacity/transform', () => {
    expect(section).not.toMatch(/linear-gradient|radial-gradient|backdrop-filter/);
    const shadows = [...section.matchAll(/box-shadow:\s*([^;]+);/g)].map((match) =>
      match[1].trim(),
    );
    expect(shadows.every((value) => value === 'none')).toBe(true);
    expect(section).toContain('--stats-motion-120: 120ms;');
    expect(section).toContain('--stats-motion-200: 200ms;');
    expect(section).toContain('--stats-motion-320: 320ms;');
    const transitions = [...section.matchAll(/transition:\s*([^;]+);/g)].map((match) => match[1]);
    expect(transitions.length).toBeGreaterThan(0);
    for (const transition of transitions) {
      expect(transition).not.toMatch(/\b(height|width|background|border|color|filter)\b/);
    }
  });

  it('组件源码接的是 daySlices，而不是整段会话', () => {
    const insights = readFileSync(resolve('src/features/history/HistoryInsights.tsx'), 'utf8');
    const ledger = readFileSync(resolve('src/features/history/SessionLedger.tsx'), 'utf8');
    expect(insights).toContain('daySlices');
    expect(insights).toContain("if (spectrum.mode === 'day')");
    expect(insights).not.toContain('ledger?.intervals');
    expect(insights).toContain('data-cross-entry');
    expect(insights).toContain('data-cross-exit');
    expect(insights).toContain('spectrum-cross-badge');
    expect(insights).not.toContain('bar-seg-pause');
    expect(ledger).toContain('isSameLedgerDay');
    expect(ledger).toContain('formatLedgerSpan(sliceStart, sliceEnd, range.start)');
    expect(ledger).toContain('scope-badge');
    expect(ledger).not.toContain('当前范围之外的时长不计入统计');
  });
});
