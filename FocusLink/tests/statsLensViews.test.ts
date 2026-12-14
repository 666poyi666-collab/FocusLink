import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SessionAnalyticsResult, SessionAnalyticsPauseSummary } from '@shared/ipc/api';
import { buildSessionAnalytics } from '@shared/sessionAnalytics';
import type { FocusSegment, FocusSession, PauseEvent } from '@shared/types';
import { localDateKey } from '@shared/dayLedgerAnalytics';
import {
  HistoryInsights,
  STATS_LENSES,
  type StatsLens,
} from '../src/features/history/HistoryInsights';
import { summarizeAnalyticsRange } from '../src/features/history/historyStats';

/* ────────────────────────────────────────────────────────────────────────────
   桌面统计「视角」层契约（FL-STATS-LENS）

   范围（今日看板 / 近 7 天 / 近 30 天 / 每日记录）决定窗口，视角决定主区域画什么：
     时间轴 / 小时分布 / 任务 / 暂停 / 对比 / 热力。
   主区域一次只渲染一个视角；切换是 120ms opacity，不重排、不跳滚动。
   暂停、对比、热力分别读 shared 的 pauseSummary / comparison / heatmap + streak，
   字段缺失时必须用同一份范围数据兜底，而不是显示假数字。 */
const DAY = new Date(2026, 6, 21, 0, 0, 0, 0).getTime();
const DAY_MS = 24 * 60 * 60_000;
const MIN = 60_000;

const at = (hour: number, minute = 0) => new Date(2026, 6, 21, hour, minute, 0, 0).getTime();

function session(id: string, start: number, end: number, activeMs: number, pauseMs: number) {
  const value: FocusSession = {
    id,
    title: id,
    status: 'finished',
    startedAt: start,
    endedAt: end,
    activeElapsedMs: activeMs,
    pauseElapsedMs: pauseMs,
    wallElapsedMs: end - start,
    defaultTaskId: null,
    defaultTaskSource: null,
    defaultTaskTitle: null,
    note: null,
    createdAt: start,
    updatedAt: end,
  };
  return value;
}

function segment(id: string, sessionId: string, start: number, end: number, activeMs: number) {
  const value: FocusSegment = {
    id,
    sessionId,
    taskId: null,
    taskSource: null,
    title: id,
    startedAt: start,
    endedAt: end,
    activeElapsedMs: activeMs,
    note: null,
    tomatodoSubject: null,
    cloudFocusId: null,
    createdAt: start,
    updatedAt: end,
  };
  return value;
}

function pause(
  id: string,
  sessionId: string,
  segmentId: string | null,
  start: number,
  end: number,
) {
  const value: PauseEvent = {
    id,
    sessionId,
    segmentId,
    pauseStartedAt: start,
    pauseEndedAt: end,
    durationMs: end - start,
    reason: null,
    createdAt: start,
    updatedAt: end,
  };
  return value;
}

function buildAnalytics(): SessionAnalyticsResult {
  const sessions = [
    session('s1', at(9), at(10), 50 * MIN, 10 * MIN),
    session('s2', at(15), at(15, 30), 30 * MIN, 10 * MIN),
  ];
  const segments = [
    segment('g1', 's1', at(9), at(10), 50 * MIN),
    segment('g2', 's2', at(15), at(15, 30), 30 * MIN),
  ];
  const pauses = [
    pause('p1', 's1', 'g1', at(9, 20), at(9, 30)),
    pause('p2', 's2', 'g2', at(15, 10), at(15, 20)),
  ];
  return buildSessionAnalytics(
    {
      start: DAY,
      end: DAY + DAY_MS - 1,
      timelineStart: DAY,
      timelineEnd: DAY + DAY_MS - 1,
    },
    { sessions, segments, pauses },
    DAY + DAY_MS,
  );
}

/** 模拟 shared 已落地的四个视角字段（字段名与 SessionAnalyticsResult 一致）。 */
function withLensFields(analytics: SessionAnalyticsResult): SessionAnalyticsResult {
  const currentMs = analytics.totals.activeMs;
  const previousActiveMs = 60 * MIN;
  const pauseSummary: SessionAnalyticsPauseSummary = {
    count: 7,
    totalMs: 65 * MIN,
    longestMs: 20 * MIN,
    averageMs: (65 * MIN) / 7,
    items: [
      { start: at(9, 20), end: at(9, 30), durationMs: 10 * MIN },
      { start: at(15, 10), end: at(15, 20), durationMs: 10 * MIN },
    ],
  };
  const today = localDateKey(Date.now());
  const heatmap = Array.from({ length: 30 }, (_, index) => {
    const offset = 29 - index;
    const cursor = new Date();
    cursor.setHours(0, 0, 0, 0);
    cursor.setDate(cursor.getDate() - offset);
    const date = localDateKey(cursor.getTime());
    return {
      date,
      activeMs: date === today ? 90 * MIN : 0,
      level: (date === today ? 4 : 0) as 0 | 1 | 2 | 3 | 4,
      inRange: date === today,
    };
  });
  return {
    ...analytics,
    pauseSummary,
    comparison: {
      previousActiveMs,
      deltaMs: currentMs - previousActiveMs,
      deltaRatio: (currentMs - previousActiveMs) / previousActiveMs,
    },
    heatmap,
    streak: 4,
  };
}

function render(
  analytics: SessionAnalyticsResult,
  lens: StatsLens,
  extra: Record<string, unknown> = {},
): string {
  return renderToStaticMarkup(
    createElement(HistoryInsights, {
      summary: summarizeAnalyticsRange(analytics.daily, analytics.sessions.length),
      range: { start: DAY, end: DAY + DAY_MS - 1 },
      analytics,
      slideDirection: 0,
      onSelectRange: () => undefined,
      lens,
      ...extra,
    }),
  );
}

function crossDayAnalytics(): SessionAnalyticsResult {
  const start = at(18, 43);
  const end = DAY + DAY_MS + 10 * 60 * MIN + 28 * MIN;
  const crossSession = session('cross', start, end, end - start, 0);
  const crossSegment = segment('cross-g', 'cross', start, end, end - start);
  const nextDay = DAY + DAY_MS;
  return buildSessionAnalytics(
    {
      start: nextDay,
      end: nextDay + DAY_MS - 1,
      timelineStart: nextDay,
      timelineEnd: nextDay + DAY_MS - 1,
    },
    { sessions: [crossSession], segments: [crossSegment], pauses: [] },
    nextDay + DAY_MS,
  );
}

describe('桌面统计视角层（FL-STATS-LENS）', () => {
  const panel = readFileSync(resolve('src/features/history/HistoryPanel.tsx'), 'utf8');
  const insights = readFileSync(resolve('src/features/history/HistoryInsights.tsx'), 'utf8');
  const css = readFileSync(resolve('src/styles/stats-workbench.css'), 'utf8');
  const panelFlat = panel.replace(/\s+/g, ' ');

  it('六个视角按固定顺序提供，侧栏拆成「范围 + 视角」两层', () => {
    expect(STATS_LENSES.map((item) => item.label)).toEqual([
      '时间轴',
      '小时分布',
      '任务',
      '暂停',
      '对比',
      '热力',
    ]);
    expect(panelFlat).toContain('data-nav-layer="range"');
    expect(panelFlat).toContain('data-nav-layer="lens"');
    expect(panelFlat).toContain('role="tablist"');
    expect(panelFlat).toContain('aria-label="统计视角"');
    expect(panelFlat).toContain("const [lens, setLens] = useState<StatsLens>('timeline')");
    expect(panelFlat).toContain('onClick={() => onSelectLens(item.id)}');
    expect(panelFlat).toContain('lens={lens}');
    // 两层同处「统计视图」段：范围行 + 一行小标题 + 视角网格。
    expect(insights).toContain('STATS_LENSES');
    expect(css).toContain('.stats-page .lens-grid');
    expect(css).toContain('.stats-page .nav-section-title-sub');
  });

  it('主区域一次只渲染一个视角', () => {
    const analytics = withLensFields(buildAnalytics());
    const timeline = render(analytics, 'timeline');
    expect(timeline).toContain('id="tileTimeline"');
    expect(timeline).not.toContain('id="tileRhythm"');
    expect(timeline).not.toContain('id="tileDonut"');
    expect(timeline).not.toContain('id="tilePause"');
    expect(timeline).not.toContain('id="tileCompare"');
    expect(timeline).not.toContain('id="tileHeat30"');

    const hourly = render(analytics, 'hourly');
    expect(hourly).toContain('id="tileRhythm"');
    expect(hourly).not.toContain('id="tileTimeline"');

    const tasks = render(analytics, 'tasks');
    expect(tasks).toContain('id="tileDonut"');
    expect(tasks).toContain('id="tileRanking"');
    expect(tasks).not.toContain('id="tileTimeline"');

    const pauseLens = render(analytics, 'pause');
    expect(pauseLens).toContain('id="tilePause"');
    expect(pauseLens).not.toContain('id="tileTimeline"');

    const compareLens = render(analytics, 'compare');
    expect(compareLens).toContain('id="tileCompare"');
    expect(compareLens).not.toContain('id="tileTimeline"');

    const heat = render(analytics, 'heatmap');
    expect(heat).toContain('id="tileHeat30"');
    expect(heat).not.toContain('id="tileTimeline"');
  });

  it('切换视角只做 120ms opacity，动画不碰布局属性', () => {
    const section = css.slice(css.indexOf('── 17. 桌面统计「视角」层'));
    expect(section).toContain('animation: stats-lens-fade var(--stats-motion-120) ease both;');
    expect(section).toMatch(
      /@keyframes stats-lens-fade \{[\s\S]*?opacity: 0;[\s\S]*?opacity: 1;[\s\S]*?\}/,
    );
    expect(section).toContain('grid-template-columns: repeat(12, minmax(0, 1fr));');
    expect(section).toContain('min-height: 420px;');
    expect(section).not.toMatch(/linear-gradient|radial-gradient|backdrop-filter/);
    const shadows = [...section.matchAll(/box-shadow:\s*([^;]+);/g)].map((match) =>
      match[1].trim(),
    );
    expect(shadows.every((value) => value === 'none')).toBe(true);
    const transitions = [...section.matchAll(/transition:\s*([^;]+);/g)].map((match) => match[1]);
    expect(transitions.length).toBeGreaterThan(0);
    for (const transition of transitions) {
      expect(transition).not.toMatch(/\b(height|width|background|border|color|filter)\b/);
    }
    expect(section).toContain('font-variant-numeric: tabular-nums;');
    expect(section).toContain('text-align: right;');
  });

  it('时间轴：左侧 00/06/12/18/24 刻度、暂停细线、跨天断口', () => {
    const analytics = withLensFields(buildAnalytics());
    const markup = render(analytics, 'timeline');
    const axis = markup.match(/class="spectrum-axis"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '';
    for (const label of ['00', '06', '12', '18', '24']) {
      expect(axis, '时间轴左侧应有 ' + label + ' 刻度').toContain('>' + label + '<');
    }
    expect(markup).toContain('spectrum-block focus');
    expect(markup).toContain('spectrum-block pause');
    expect(markup).toContain('id="spectrumBar"');

    const cross = render(crossDayAnalytics(), 'timeline');
    expect(cross).toContain('data-cross-entry="true"');
    expect(cross).toContain('跨天');
  });

  it('暂停视角：次数 / 总时长 / 最长一次 + 分布条（pauseSummary）', () => {
    const analytics = withLensFields(buildAnalytics());
    const markup = render(analytics, 'pause');
    expect(markup).toContain('暂停');
    expect(markup).toContain('7 次');
    expect(markup).toContain('1 小时 5 分钟');
    expect(markup).toContain('20 分钟');
    expect(markup).toContain('id="pauseDistribution"');
    expect(markup).toContain('data-pause-index="0"');
    expect(markup).toContain('data-pause-index="1"');
  });

  it('暂停视角：shared 缺字段时用已裁剪的 timeline 暂停兜底', () => {
    const fallback = new Proxy(buildAnalytics(), {
      get(target, key) {
        if (
          key === 'pauseSummary' ||
          key === 'comparison' ||
          key === 'heatmap' ||
          key === 'streak'
        ) {
          return undefined;
        }
        return Reflect.get(target, key);
      },
    }) as SessionAnalyticsResult;
    const markup = render(fallback, 'pause');
    expect(markup).toContain('2 次');
    expect(markup).toContain('20 分钟');
    expect(markup).toContain('data-pause-index="1"');
  });

  it('对比视角：当前与上一周期并列，显示 delta 与比例', () => {
    const analytics = withLensFields(buildAnalytics());
    const markup = render(analytics, 'compare');
    // 夹具范围是历史单日：这里不能写「今天 / 昨天」，要按真实日期标注两段。
    expect(markup).toContain('7/21');
    expect(markup).toContain('7/20');
    expect(markup).toContain('compare-bar');
    expect(markup).toContain('--compare-fill');
    // 当前 80 分钟，上一周期 60 分钟 → 多 20 分钟、+33%。
    expect(markup).toContain('↑ 多 20 分钟');
    expect(markup).toContain('+33%');
  });

  it('对比视角：只有真的看今天才用「今天 / 昨天」', () => {
    const todayStart = new Date(Date.now()).setHours(0, 0, 0, 0);
    const analytics = buildSessionAnalytics(
      {
        start: todayStart,
        end: todayStart + DAY_MS - 1,
        timelineStart: todayStart,
        timelineEnd: todayStart + DAY_MS - 1,
      },
      { sessions: [], segments: [], pauses: [] },
      Date.now(),
    );
    const markup = renderToStaticMarkup(
      createElement(HistoryInsights, {
        summary: summarizeAnalyticsRange(analytics.daily, 0),
        range: { start: todayStart, end: todayStart + DAY_MS - 1 },
        analytics,
        slideDirection: 0,
        onSelectRange: () => undefined,
        lens: 'compare',
      }),
    );
    expect(markup).toContain('今天');
    expect(markup).toContain('昨天');
  });

  it('对比视角：上一周期为 0 时只说「上一周期无记录」，不造比例', () => {
    const base = buildAnalytics();
    const analytics: SessionAnalyticsResult = {
      ...base,
      comparison: { previousActiveMs: 0, deltaMs: base.totals.activeMs, deltaRatio: null },
    };
    const markup = render(analytics, 'compare');
    expect(markup).toContain('上一周期无记录');
    expect(markup).toContain('0 分钟');
  });

  it('热力视角：30 个方块、今天描边、streak 在标题右侧', () => {
    const analytics = withLensFields(buildAnalytics());
    const markup = render(analytics, 'heatmap');
    expect((markup.match(/class="heat30-cell"/g) ?? []).length).toBe(30);
    expect(markup).toContain('data-today="true"');
    expect(markup).toContain('data-level="4"');
    expect(markup).toContain('heatmap-streak');
    expect(markup).toMatch(/连续 <strong>4<\/strong> 天/);
    expect(markup).toContain('id="tileHeatmap"');
    expect(markup).toContain('heatmap-strip-wrap');
  });

  it('热力视角：shared heatmap 缺失时按契约兜底最近 30 天', () => {
    const fallback = new Proxy(buildAnalytics(), {
      get(target, key) {
        if (
          key === 'pauseSummary' ||
          key === 'comparison' ||
          key === 'heatmap' ||
          key === 'streak'
        ) {
          return undefined;
        }
        return Reflect.get(target, key);
      },
    }) as SessionAnalyticsResult;
    const markup = render(fallback, 'heatmap');
    expect((markup.match(/class="heat30-cell"/g) ?? []).length).toBe(30);
    expect(markup).toContain('data-in-range="false"');
    expect(markup).toContain('data-today="true"');
  });
});
