import { describe, expect, it } from 'vitest';
import { buildSessionAnalytics, includesFocusSessionInDailyLedger } from '@shared/sessionAnalytics';
import type { FocusSegment, FocusSession, PauseEvent } from '@shared/types';

const day = new Date(2026, 6, 18, 0, 0, 0, 0).getTime();

function session(overrides: Partial<FocusSession> = {}): FocusSession {
  return {
    id: 'session-1',
    title: null,
    status: 'finished',
    startedAt: day + 9 * 60 * 60 * 1000,
    endedAt: day + 10 * 60 * 60 * 1000,
    activeElapsedMs: 45 * 60 * 1000,
    pauseElapsedMs: 15 * 60 * 1000,
    wallElapsedMs: 60 * 60 * 1000,
    defaultTaskId: 'task-1',
    defaultTaskSource: 'ticktick',
    defaultTaskTitle: '有机化学',
    note: null,
    createdAt: day,
    updatedAt: day,
    ...overrides,
  };
}

function segment(overrides: Partial<FocusSegment> = {}): FocusSegment {
  return {
    id: 'segment-1',
    sessionId: 'session-1',
    taskId: 'task-1',
    taskSource: 'ticktick',
    title: '有机化学',
    startedAt: day + 9 * 60 * 60 * 1000,
    endedAt: day + 9.75 * 60 * 60 * 1000,
    activeElapsedMs: 45 * 60 * 1000,
    note: null,
    cloudFocusId: null,
    tomatodoSubject: null,
    createdAt: day,
    updatedAt: day,
    ...overrides,
  };
}

function pause(overrides: Partial<PauseEvent> = {}): PauseEvent {
  return {
    id: 'pause-1',
    sessionId: 'session-1',
    segmentId: 'segment-1',
    pauseStartedAt: day + 9.75 * 60 * 60 * 1000,
    pauseEndedAt: day + 10 * 60 * 60 * 1000,
    durationMs: 15 * 60 * 1000,
    reason: null,
    createdAt: day,
    updatedAt: day,
    ...overrides,
  };
}

describe('buildSessionAnalytics', () => {
  it('aggregates daily, task, totals and mixed timeline data without mutating records', () => {
    const result = buildSessionAnalytics(
      {
        start: day,
        end: day + 24 * 60 * 60 * 1000 - 1,
        timelineStart: day,
        timelineEnd: day + 24 * 60 * 60 * 1000 - 1,
      },
      { sessions: [session()], segments: [segment()], pauses: [pause()] },
    );

    expect(result.totals).toEqual({
      activeMs: 45 * 60 * 1000,
      pauseMs: 15 * 60 * 1000,
      wallMs: 60 * 60 * 1000,
      sessionCount: 1,
    });
    expect(result.sessionActive).toEqual([{ sessionId: 'session-1', activeMs: 45 * 60 * 1000 }]);
    expect(result.daily).toHaveLength(1);
    expect(result.tasks[0]).toMatchObject({
      taskId: 'task-1',
      title: '有机化学',
      activeMs: 45 * 60 * 1000,
      segmentCount: 1,
    });
    expect(result.timeline.map((item) => item.kind)).toEqual(['focus', 'pause']);
    expect(result.dayLedgers).toHaveLength(1);
    expect(result.dayLedgers[0]).toMatchObject({
      status: 'observed',
      totals: {
        focusMs: 45 * 60 * 1000,
        pauseMs: 15 * 60 * 1000,
        gapMs: 0,
        observationMs: 60 * 60 * 1000,
        estimatedFocusMs: 0,
        estimatedPauseMs: 0,
      },
    });
    expect(result.subjects).toEqual([
      { subject: '化学', activeMs: 45 * 60 * 1000, segmentCount: 1 },
    ]);
    expect(result.hourly[9]).toMatchObject({
      activeMs: 45 * 60 * 1000,
      pauseMs: 15 * 60 * 1000,
    });
    expect(result.stability).toMatchObject({ activeDays: 1, calendarDays: 1, score: 100 });
  });

  it('includes zero days and prevents out-of-range sessions from leaking into analytics', () => {
    const nextDay = new Date(2026, 6, 19, 0, 0, 0, 0).getTime();
    const result = buildSessionAnalytics(
      { start: day, end: nextDay + 24 * 60 * 60 * 1000 - 1 },
      {
        sessions: [
          session(),
          session({
            id: 'outside',
            startedAt: new Date(2026, 6, 21, 9).getTime(),
            activeElapsedMs: 9_999,
          }),
        ],
        segments: [segment()],
        pauses: [pause()],
      },
    );

    expect(result.daily).toHaveLength(2);
    expect(result.daily[1]).toMatchObject({ activeMs: 0, sessionCount: 0 });
    expect(result.sessions.map((item) => item.id)).toEqual(['session-1']);
    expect(result.stability.score).toBe(0);
  });
});

describe('buildSessionAnalytics edge cases', () => {
  it('keeps sessions outside the timeline window in totals but out of the mixed timeline', () => {
    const day2 = new Date(2026, 6, 19, 0, 0, 0, 0).getTime();
    const result = buildSessionAnalytics(
      {
        start: day,
        end: day2 + 24 * 60 * 60 * 1000 - 1,
        timelineStart: day,
        timelineEnd: day + 24 * 60 * 60 * 1000 - 1,
      },
      {
        sessions: [
          session(),
          session({
            id: 'session-2',
            startedAt: day2 + 9 * 60 * 60 * 1000,
            endedAt: day2 + 10 * 60 * 60 * 1000,
          }),
        ],
        segments: [
          segment(),
          segment({
            id: 'segment-2',
            sessionId: 'session-2',
            startedAt: day2 + 9 * 60 * 60 * 1000,
            endedAt: day2 + 10 * 60 * 60 * 1000,
          }),
        ],
        pauses: [pause()],
      },
    );

    // 两天都计入日聚合与总计，但混合时间轴只包含 timeline 窗口内（第一天）的会话。
    expect(result.daily).toHaveLength(2);
    expect(result.totals.sessionCount).toBe(2);
    expect(new Set(result.timeline.map((item) => item.sessionId))).toEqual(new Set(['session-1']));
    expect(result.timeline.map((item) => item.kind)).toEqual(['focus', 'pause']);
  });

  it('normalizes reversed ranges instead of producing empty analytics', () => {
    const result = buildSessionAnalytics(
      { start: day + 24 * 60 * 60 * 1000 - 1, end: day },
      { sessions: [session()], segments: [segment()], pauses: [pause()] },
    );

    expect(result.range.start).toBeLessThan(result.range.end);
    expect(result.daily).toHaveLength(1);
    expect(result.totals.sessionCount).toBe(1);
  });

  it('enumerates daily buckets across month and year boundaries', () => {
    const jan30 = new Date(2026, 0, 30, 0, 0, 0, 0).getTime();
    const feb2End = new Date(2026, 1, 2, 23, 59, 59, 999).getTime();
    const result = buildSessionAnalytics(
      { start: jan30, end: feb2End },
      { sessions: [], segments: [], pauses: [] },
    );

    expect(result.daily.map((item) => item.date)).toEqual([
      '2026-01-30',
      '2026-01-31',
      '2026-02-01',
      '2026-02-02',
    ]);
    expect(result.stability.calendarDays).toBe(4);
    expect(result.stability.activeDays).toBe(0);
    expect(result.totals.sessionCount).toBe(0);
  });

  it('splits a cross-midnight session across both natural days and clips a single-day query', () => {
    const nextDay = new Date(2026, 6, 19, 0, 0, 0, 0).getTime();
    const crossSession = session({
      id: 'cross-midnight',
      startedAt: day + 23.5 * 60 * 60 * 1000,
      endedAt: nextDay + 30 * 60 * 1000,
      activeElapsedMs: 45 * 60 * 1000,
      pauseElapsedMs: 15 * 60 * 1000,
      wallElapsedMs: 60 * 60 * 1000,
    });
    const crossFocus = segment({
      id: 'cross-focus',
      sessionId: crossSession.id,
      startedAt: crossSession.startedAt,
      endedAt: nextDay + 15 * 60 * 1000,
      activeElapsedMs: 45 * 60 * 1000,
    });
    const crossPause = pause({
      id: 'cross-pause',
      sessionId: crossSession.id,
      segmentId: crossFocus.id,
      pauseStartedAt: nextDay + 15 * 60 * 1000,
      pauseEndedAt: nextDay + 30 * 60 * 1000,
      durationMs: 15 * 60 * 1000,
    });

    const bothDays = buildSessionAnalytics(
      { start: day, end: nextDay + 24 * 60 * 60 * 1000 - 1 },
      { sessions: [crossSession], segments: [crossFocus], pauses: [crossPause] },
    );
    expect(bothDays.daily[0]).toMatchObject({
      activeMs: 30 * 60 * 1000,
      pauseMs: 0,
      wallMs: 30 * 60 * 1000,
      sessionCount: 1,
    });
    expect(bothDays.daily[1]).toMatchObject({
      activeMs: 15 * 60 * 1000,
      pauseMs: 15 * 60 * 1000,
      wallMs: 30 * 60 * 1000,
      sessionCount: 1,
    });

    const secondDayOnly = buildSessionAnalytics(
      { start: nextDay, end: nextDay + 24 * 60 * 60 * 1000 - 1 },
      { sessions: [crossSession], segments: [crossFocus], pauses: [crossPause] },
    );
    expect(secondDayOnly.sessions.map((item) => item.id)).toEqual(['cross-midnight']);
    expect(secondDayOnly.totals).toMatchObject({
      activeMs: 15 * 60 * 1000,
      pauseMs: 15 * 60 * 1000,
      wallMs: 30 * 60 * 1000,
      sessionCount: 1,
    });
    expect(secondDayOnly.sessionActive).toEqual([
      { sessionId: 'cross-midnight', activeMs: 15 * 60 * 1000 },
    ]);
  });

  it('does not count a session that ends exactly at the selected day boundary', () => {
    const nextDay = new Date(2026, 6, 19, 0, 0, 0, 0).getTime();
    const result = buildSessionAnalytics(
      { start: nextDay, end: nextDay + 24 * 60 * 60 * 1000 - 1 },
      {
        sessions: [
          session({
            id: 'ends-at-midnight',
            startedAt: nextDay - 30 * 60 * 1000,
            endedAt: nextDay,
            activeElapsedMs: 30 * 60 * 1000,
            pauseElapsedMs: 0,
            wallElapsedMs: 30 * 60 * 1000,
          }),
        ],
        segments: [],
        pauses: [],
      },
    );

    expect(result.sessions).toEqual([]);
    expect(result.totals.sessionCount).toBe(0);
    expect(result.daily[0]).toMatchObject({ activeMs: 0, pauseMs: 0, wallMs: 0 });
  });

  it('keeps identical task ids from different providers separate', () => {
    const result = buildSessionAnalytics(
      { start: day, end: day + 24 * 60 * 60 * 1000 - 1 },
      {
        sessions: [session()],
        segments: [
          segment({
            id: 'local-segment',
            taskId: 'same-id',
            taskSource: 'local',
            title: '本地任务',
          }),
          segment({
            id: 'remote-segment',
            taskId: 'same-id',
            taskSource: 'ticktick',
            title: '滴答任务',
          }),
        ],
        pauses: [],
      },
    );

    expect(result.tasks.map((item) => item.key).sort()).toEqual([
      'local:same-id',
      'ticktick:same-id',
    ]);
  });

  it('groups unlinked segments by trimmed title and falls back to 未关联任务', () => {
    const result = buildSessionAnalytics(
      { start: day, end: day + 24 * 60 * 60 * 1000 - 1 },
      {
        sessions: [session()],
        segments: [
          segment({
            id: 's1',
            taskId: null,
            taskSource: null,
            title: '  ',
            activeElapsedMs: 60000,
          }),
          segment({
            id: 's2',
            taskId: null,
            taskSource: null,
            title: '自由专注',
            activeElapsedMs: 120000,
          }),
          segment({
            id: 's3',
            taskId: null,
            taskSource: null,
            title: '自由专注',
            activeElapsedMs: 60000,
          }),
        ],
        pauses: [],
      },
    );

    expect(result.tasks).toHaveLength(2);
    const untitled = result.tasks.find((item) => item.title === '未关联任务');
    const free = result.tasks.find((item) => item.title === '自由专注');
    expect(untitled).toMatchObject({ taskId: null, activeMs: 60000, segmentCount: 1 });
    expect(free).toMatchObject({ taskId: null, activeMs: 180000, segmentCount: 2 });
    // 时间轴标题同样回退为 未关联任务，且不产生空字符串标题。
    expect(result.timeline.every((item) => item.title.trim().length > 0)).toBe(true);
  });

  it('derives a non-trivial stability score from daily variance without fabricating data', () => {
    const day2 = new Date(2026, 6, 19, 0, 0, 0, 0).getTime();
    const result = buildSessionAnalytics(
      { start: day, end: day2 + 24 * 60 * 60 * 1000 - 1 },
      {
        sessions: [
          session({ activeElapsedMs: 30 * 60 * 1000 }),
          session({
            id: 'session-2',
            startedAt: day2 + 9 * 60 * 60 * 1000,
            endedAt: day2 + 11 * 60 * 60 * 1000,
            activeElapsedMs: 90 * 60 * 1000,
          }),
        ],
        segments: [],
        pauses: [],
      },
    );

    expect(result.stability.calendarDays).toBe(2);
    expect(result.stability.activeDays).toBe(2);
    expect(result.stability.averageDailyActiveMs).toBe(60 * 60 * 1000);
    expect(result.stability.standardDeviationMs).toBeCloseTo(30 * 60 * 1000, 3);
    expect(result.stability.score).toBe(50);
  });

  it('keeps manual subjects above inference and uses 学习 only as the fallback', () => {
    const result = buildSessionAnalytics(
      { start: day, end: day + 24 * 60 * 60 * 1000 - 1 },
      {
        sessions: [session()],
        segments: [
          segment({
            id: 'manual',
            title: '数学函数',
            tomatodoSubject: '物理',
            activeElapsedMs: 120000,
          }),
          segment({
            id: 'fallback',
            title: '整理错题',
            taskId: null,
            taskSource: null,
            activeElapsedMs: 60000,
          }),
        ],
        pauses: [],
      },
    );

    expect(result.subjects).toEqual([
      { subject: '物理', activeMs: 120000, segmentCount: 1 },
      { subject: '学习', activeMs: 60000, segmentCount: 1 },
    ]);
  });

  it('sorts the mixed timeline by start time and preserves running segments with null endedAt', () => {
    const result = buildSessionAnalytics(
      { start: day, end: day + 24 * 60 * 60 * 1000 - 1 },
      {
        sessions: [session()],
        segments: [
          segment({
            id: 'segment-late',
            startedAt: day + 11 * 60 * 60 * 1000,
            endedAt: null,
            activeElapsedMs: 5 * 60 * 1000,
          }),
          segment(),
        ],
        pauses: [pause()],
      },
    );

    expect(result.timeline.map((item) => item.id)).toEqual([
      'segment-1',
      'pause-1',
      'segment-late',
    ]);
    expect(result.timeline[2].endedAt).toBeNull();
  });

  it('keeps cross-midnight focus on the day it happened instead of spreading it into today', () => {
    const nextDay = new Date(2026, 6, 19, 0, 0, 0, 0).getTime();
    const hour = 60 * 60 * 1000;
    // 昨天 22:00 开始、跨夜暂停到今早 08:00 结束：41 分钟专注全部发生在昨天。
    const crossNight = session({
      id: 'cross-night',
      startedAt: day + 22 * hour,
      endedAt: nextDay + 8 * hour,
      activeElapsedMs: 41 * 60 * 1000,
      pauseElapsedMs: 9 * hour,
      wallElapsedMs: 10 * hour,
    });
    const source = {
      sessions: [crossNight],
      segments: [
        segment({
          id: 'segment-cross',
          sessionId: 'cross-night',
          startedAt: day + 22 * hour,
          endedAt: day + 22 * hour + 41 * 60 * 1000,
          activeElapsedMs: 41 * 60 * 1000,
        }),
      ],
      pauses: [
        pause({
          id: 'pause-cross',
          sessionId: 'cross-night',
          segmentId: 'segment-cross',
          pauseStartedAt: day + 22 * hour + 41 * 60 * 1000,
          pauseEndedAt: nextDay + 8 * hour,
          durationMs: 9 * hour,
        }),
      ],
    };

    // 今天：没有任何片段落在今天，专注必须是 0，而不是把 41 分钟按墙钟比例摊成约 22 分钟。
    const today = buildSessionAnalytics({ start: nextDay, end: nextDay + 24 * hour - 1 }, source);
    expect(today.daily).toHaveLength(1);
    /* v1.6.0：daily.sessionCount 与 totals.sessionCount 都改成「当天真的发生过专注的
       会话数」。此前按「会话与当天重叠」计数，于是同一条跨夜会话在昨天和今天各 +1，
       页头「N 个专注会话」比真实专注过的会话数虚高。 */
    expect(today.daily[0]).toMatchObject({ activeMs: 0, sessionCount: 0 });
    // 区间相交的记录保留给暂停统计，单日专注账本单独判断可见性。
    expect(today.sessions).toHaveLength(1);
    expect(today.sessionActive).toEqual([{ sessionId: 'cross-night', activeMs: 0 }]);
    expect(includesFocusSessionInDailyLedger(crossNight, today.sessionActive[0].activeMs)).toBe(
      false,
    );
    expect(today.totals.activeMs).toBe(0);
    expect(today.totals.sessionCount).toBe(0);
    /* v1.6.0：暂停也按自然日 0 点切分，今天「观察」到了 00:00–08:00 那段暂停，
       所以日账本状态是 observed（此前是 not-started）—— 但专注仍为 0、且不得转成估算。 */
    expect(today.dayLedgers[0].status).toBe('observed');
    expect(today.dayLedgers[0].estimated).toBe(false);
    expect(today.dayLedgers[0].sessionFocus).toEqual([]);
    expect(today.dayLedgers[0].totals).toMatchObject({
      focusMs: 0,
      pauseMs: 8 * hour,
      estimatedFocusMs: 0,
      estimatedPauseMs: 0,
    });

    const yesterday = buildSessionAnalytics({ start: day, end: nextDay - 1 }, source);
    expect(includesFocusSessionInDailyLedger(crossNight, yesterday.sessionActive[0].activeMs)).toBe(
      true,
    );

    // 覆盖两天的范围：同一份数据必须把 41 分钟完整算在昨天。
    const bothDays = buildSessionAnalytics({ start: day, end: nextDay + 24 * hour - 1 }, source);
    expect(bothDays.daily[0]).toMatchObject({ activeMs: 41 * 60 * 1000, sessionCount: 1 });
    expect(bothDays.daily[1]).toMatchObject({ activeMs: 0, sessionCount: 0 });
    // Σdaily.sessionCount 必须等于 totals.sessionCount（页头读数与图表同源）。
    expect(bothDays.daily.reduce((sum, item) => sum + item.sessionCount, 0)).toBe(
      bothDays.totals.sessionCount,
    );
    expect(bothDays.dayLedgers[0].totals).toMatchObject({
      focusMs: 41 * 60 * 1000,
      estimatedFocusMs: 0,
      estimatedPauseMs: 0,
    });
    expect(bothDays.dayLedgers[1].totals).toMatchObject({
      focusMs: 0,
      estimatedFocusMs: 0,
    });
  });

  it('keeps an active session and a sub-minute finished session visible on its selected day', () => {
    expect(includesFocusSessionInDailyLedger(session({ status: 'active', endedAt: null }), 0)).toBe(
      true,
    );
    expect(includesFocusSessionInDailyLedger(session(), 1_000)).toBe(true);
    expect(includesFocusSessionInDailyLedger(session(), undefined)).toBe(false);
  });
});

describe('SessionDaySlice natural-day slices', () => {
  const HOUR = 60 * 60 * 1000;
  const nextDay = new Date(2026, 6, 19, 0, 0, 0, 0).getTime();

  function expectWithinOneMs(actual: number, expected: number): void {
    expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1);
  }

  function crossDayFixture() {
    const crossSession = session({
      id: 'cross-day',
      startedAt: day + 22 * HOUR,
      endedAt: nextDay + 2 * HOUR,
      activeElapsedMs: 3 * HOUR,
      pauseElapsedMs: HOUR,
      wallElapsedMs: 4 * HOUR,
    });
    const firstSegment = segment({
      id: 'cross-first',
      sessionId: crossSession.id,
      startedAt: day + 22 * HOUR,
      endedAt: day + 23.5 * HOUR,
      activeElapsedMs: 1.5 * HOUR,
    });
    const crossPause = pause({
      id: 'cross-pause',
      sessionId: crossSession.id,
      segmentId: firstSegment.id,
      pauseStartedAt: day + 23.5 * HOUR,
      pauseEndedAt: nextDay + 0.5 * HOUR,
      durationMs: HOUR,
    });
    const secondSegment = segment({
      id: 'cross-second',
      sessionId: crossSession.id,
      startedAt: nextDay + 0.5 * HOUR,
      endedAt: nextDay + 2 * HOUR,
      activeElapsedMs: 1.5 * HOUR,
    });
    return {
      crossSession,
      firstSegment,
      crossPause,
      secondSegment,
      source: {
        sessions: [crossSession],
        segments: [firstSegment, secondSegment],
        pauses: [crossPause],
      },
    };
  }

  it('splits a cross-midnight session by natural day and keeps the active sum invariant', () => {
    const { crossSession, source } = crossDayFixture();
    const result = buildSessionAnalytics({ start: day, end: nextDay + 24 * HOUR - 1 }, source);

    expect(result.daySlices.map((slice) => slice.date)).toEqual(['2026-07-18', '2026-07-19']);
    expect(result.daySlices[0]).toMatchObject({
      sessionId: 'cross-day',
      start: day + 22 * HOUR,
      end: nextDay,
      activeMs: 1.5 * HOUR,
      pauseMs: 0.5 * HOUR,
      crossDay: true,
    });
    expect(result.daySlices[1]).toMatchObject({
      sessionId: 'cross-day',
      start: nextDay,
      end: nextDay + 2 * HOUR,
      activeMs: 1.5 * HOUR,
      pauseMs: 0.5 * HOUR,
      crossDay: true,
    });
    expectWithinOneMs(
      result.daySlices.reduce((sum, slice) => sum + slice.activeMs, 0),
      crossSession.activeElapsedMs,
    );
  });

  it('keeps a single-day query free of the neighbouring day slice', () => {
    const { source } = crossDayFixture();
    const result = buildSessionAnalytics({ start: nextDay, end: nextDay + 24 * HOUR - 1 }, source);

    expect(result.daySlices).toHaveLength(1);
    expect(result.daySlices[0]).toMatchObject({
      date: '2026-07-19',
      start: nextDay,
      end: nextDay + 2 * HOUR,
      activeMs: 1.5 * HOUR,
      pauseMs: 0.5 * HOUR,
      crossDay: true,
    });
    expect(result.daySlices.some((slice) => slice.date === '2026-07-18')).toBe(false);
    // 范围内不变式：切片之和必须等于同一次调用的 sessionActive，不能因裁剪丢时间。
    const sessionActive = result.sessionActive.find((item) => item.sessionId === 'cross-day');
    expectWithinOneMs(
      result.daySlices.reduce((sum, slice) => sum + slice.activeMs, 0),
      sessionActive?.activeMs ?? 0,
    );
  });

  it('does not emit a next-day 0ms ghost slice when the session ends exactly at midnight', () => {
    const halfHour = 30 * 60 * 1000;
    const endsAtMidnight = session({
      id: 'ends-at-midnight',
      startedAt: nextDay - halfHour,
      endedAt: nextDay,
      activeElapsedMs: halfHour,
      pauseElapsedMs: 0,
      wallElapsedMs: halfHour,
    });
    const result = buildSessionAnalytics(
      { start: day, end: nextDay + 24 * HOUR - 1 },
      {
        sessions: [endsAtMidnight],
        segments: [
          segment({
            id: 'midnight-segment',
            sessionId: endsAtMidnight.id,
            startedAt: endsAtMidnight.startedAt,
            endedAt: nextDay,
            activeElapsedMs: halfHour,
          }),
        ],
        pauses: [],
      },
    );

    expect(result.daySlices).toHaveLength(1);
    expect(result.daySlices[0]).toMatchObject({
      date: '2026-07-18',
      start: nextDay - halfHour,
      end: nextDay,
      crossDay: false,
    });
    expect(result.daySlices.some((slice) => slice.date === '2026-07-19')).toBe(false);
  });

  it('clips a running session to now and keeps fullEnd null', () => {
    const now = nextDay + 30 * 60 * 1000;
    const running = session({
      id: 'running-cross',
      status: 'active',
      startedAt: day + 23.5 * HOUR,
      endedAt: null,
      activeElapsedMs: HOUR,
      pauseElapsedMs: 0,
      wallElapsedMs: HOUR,
    });
    const result = buildSessionAnalytics(
      { start: day, end: nextDay + 24 * HOUR - 1 },
      {
        sessions: [running],
        segments: [
          segment({
            id: 'running-segment',
            sessionId: running.id,
            startedAt: running.startedAt,
            endedAt: null,
            activeElapsedMs: HOUR,
          }),
        ],
        pauses: [],
      },
      now,
    );

    expect(result.daySlices.map((slice) => slice.date)).toEqual(['2026-07-18', '2026-07-19']);
    expect(result.daySlices[0]).toMatchObject({
      start: running.startedAt,
      end: nextDay,
      fullStart: running.startedAt,
      fullEnd: null,
      crossDay: true,
    });
    expect(result.daySlices[1]).toMatchObject({
      start: nextDay,
      end: now,
      fullStart: running.startedAt,
      fullEnd: null,
      crossDay: true,
    });
    expectWithinOneMs(
      result.daySlices.reduce((sum, slice) => sum + slice.activeMs, 0),
      running.activeElapsedMs,
    );
  });

  it('clips cross-midnight pause copies to each day without returning originals', () => {
    const { crossPause, source } = crossDayFixture();
    const result = buildSessionAnalytics({ start: day, end: nextDay + 24 * HOUR - 1 }, source);

    const firstDayPause = result.daySlices[0].pauses[0];
    const secondDayPause = result.daySlices[1].pauses[0];
    expect(firstDayPause).not.toBe(crossPause);
    expect(secondDayPause).not.toBe(crossPause);
    expect(firstDayPause).toMatchObject({
      pauseStartedAt: day + 23.5 * HOUR,
      pauseEndedAt: nextDay,
      durationMs: 0.5 * HOUR,
    });
    expect(secondDayPause).toMatchObject({
      pauseStartedAt: nextDay,
      pauseEndedAt: nextDay + 0.5 * HOUR,
      durationMs: 0.5 * HOUR,
    });
    expect(crossPause.pauseStartedAt).toBe(day + 23.5 * HOUR);
    expect(crossPause.pauseEndedAt).toBe(nextDay + 0.5 * HOUR);
  });

  it('keeps crossDay=false for a single-day session and returns fresh copies', () => {
    const source = { sessions: [session()], segments: [segment()], pauses: [pause()] };
    const result = buildSessionAnalytics({ start: day, end: day + 24 * HOUR - 1 }, source);

    expect(result.daySlices).toHaveLength(1);
    expect(result.daySlices[0]).toMatchObject({
      sessionId: 'session-1',
      date: '2026-07-18',
      start: day + 9 * HOUR,
      end: day + 10 * HOUR,
      activeMs: 45 * 60 * 1000,
      pauseMs: 15 * 60 * 1000,
      crossDay: false,
      fullStart: day + 9 * HOUR,
      fullEnd: day + 10 * HOUR,
    });
    expect(result.daySlices[0].segments[0]).not.toBe(source.segments[0]);
    expect(result.daySlices[0].pauses[0]).not.toBe(source.pauses[0]);
    expect(source.segments[0].startedAt).toBe(day + 9 * HOUR);
    expect(source.pauses[0].pauseStartedAt).toBe(day + 9.75 * HOUR);
  });

  it('allocates a duration-only session across natural days without inventing records', () => {
    const legacy = session({
      id: 'legacy-cross',
      startedAt: day + 22 * HOUR,
      endedAt: nextDay + 2 * HOUR,
      activeElapsedMs: 2 * HOUR,
      pauseElapsedMs: 0,
      wallElapsedMs: 4 * HOUR,
    });
    const result = buildSessionAnalytics(
      { start: day, end: nextDay + 24 * HOUR - 1 },
      { sessions: [legacy], segments: [], pauses: [] },
    );

    expect(result.daySlices).toHaveLength(2);
    expect(
      result.daySlices.every((slice) => slice.segments.length === 0 && slice.pauses.length === 0),
    ).toBe(true);
    expectWithinOneMs(
      result.daySlices.reduce((sum, slice) => sum + slice.activeMs, 0),
      legacy.activeElapsedMs,
    );
  });

  it('marks every day of a multi-day session as crossDay and preserves the sum', () => {
    const thirdDay = new Date(2026, 6, 20, 0, 0, 0, 0).getTime();
    const multi = session({
      id: 'multi-day',
      startedAt: day + 23 * HOUR,
      endedAt: thirdDay + HOUR,
      activeElapsedMs: 2 * HOUR,
      pauseElapsedMs: 0,
      wallElapsedMs: 26 * HOUR,
    });
    const result = buildSessionAnalytics(
      { start: day, end: thirdDay + 24 * HOUR - 1 },
      {
        sessions: [multi],
        segments: [
          segment({
            id: 'multi-segment',
            sessionId: multi.id,
            startedAt: multi.startedAt,
            endedAt: multi.endedAt,
            activeElapsedMs: 2 * HOUR,
          }),
        ],
        pauses: [],
      },
    );

    expect(result.daySlices.map((slice) => slice.date)).toEqual([
      '2026-07-18',
      '2026-07-19',
      '2026-07-20',
    ]);
    expect(result.daySlices.map((slice) => slice.crossDay)).toEqual([true, true, true]);
    expectWithinOneMs(
      result.daySlices.reduce((sum, slice) => sum + slice.activeMs, 0),
      multi.activeElapsedMs,
    );
  });
});

describe('SessionAnalyticsPauseSummary', () => {
  const MIN = 60 * 1000;
  const HOUR = 60 * MIN;
  const windowStart = day + 10 * HOUR;
  const range = { start: windowStart, end: windowStart + HOUR - 1 };

  function sourceWithPauses(pauses: PauseEvent[]) {
    return {
      sessions: [
        session({
          id: 'session-1',
          startedAt: windowStart - 30 * MIN,
          endedAt: windowStart + 2 * HOUR,
          activeElapsedMs: HOUR,
          pauseElapsedMs: 40 * MIN,
          wallElapsedMs: 2.5 * HOUR,
        }),
      ],
      segments: [],
      pauses,
    };
  }

  it('clips intersecting pauses into the window and counts only in-window starts', () => {
    const crossingStart = pause({
      id: 'pause-cross-start',
      sessionId: 'session-1',
      segmentId: null,
      pauseStartedAt: windowStart - 30 * MIN,
      pauseEndedAt: windowStart + 20 * MIN,
      durationMs: 50 * MIN,
    });
    const inside = pause({
      id: 'pause-inside',
      sessionId: 'session-1',
      segmentId: null,
      pauseStartedAt: windowStart + 25 * MIN,
      pauseEndedAt: windowStart + 35 * MIN,
      durationMs: 10 * MIN,
    });
    const crossingEnd = pause({
      id: 'pause-cross-end',
      sessionId: 'session-1',
      segmentId: null,
      pauseStartedAt: windowStart + 50 * MIN,
      pauseEndedAt: windowStart + 90 * MIN,
      durationMs: 40 * MIN,
    });

    const result = buildSessionAnalytics(
      range,
      sourceWithPauses([crossingStart, inside, crossingEnd]),
    );

    // 起点在窗口外的暂停不计入 count，但裁剪后的 20 分钟仍要进 totalMs。
    expect(result.pauseSummary.count).toBe(2);
    expect(result.pauseSummary.totalMs).toBe(40 * MIN);
    expect(result.pauseSummary.longestMs).toBe(20 * MIN);
    expect(result.pauseSummary.averageMs).toBe(20 * MIN);
    expect(result.pauseSummary.items).toEqual([
      { start: windowStart, end: windowStart + 20 * MIN, durationMs: 20 * MIN },
      { start: windowStart + 25 * MIN, end: windowStart + 35 * MIN, durationMs: 10 * MIN },
      { start: windowStart + 50 * MIN, end: windowStart + HOUR, durationMs: 10 * MIN },
    ]);
    // 汇总与日聚合的暂停总时长必须同源。
    expect(result.totals.pauseMs).toBe(40 * MIN);
    // items 是裁剪后的新对象，原记录不得被改写。
    expect(result.pauseSummary.items[0]).not.toBe(crossingStart);
    expect(crossingStart.pauseStartedAt).toBe(windowStart - 30 * MIN);
    expect(crossingStart.pauseEndedAt).toBe(windowStart + 20 * MIN);
    expect(crossingStart.durationMs).toBe(50 * MIN);
  });

  it('returns zeros for an empty window and ignores pauses from out-of-range sessions', () => {
    const outsideSession = session({
      id: 'outside-session',
      startedAt: day - 24 * HOUR,
      endedAt: day - 23 * HOUR,
      activeElapsedMs: HOUR,
      pauseElapsedMs: 0,
      wallElapsedMs: HOUR,
    });
    const outsidePause = pause({
      id: 'outside-pause',
      sessionId: 'outside-session',
      pauseStartedAt: day - 23.5 * HOUR,
      pauseEndedAt: day - 23 * HOUR,
      durationMs: 30 * MIN,
    });
    const result = buildSessionAnalytics(range, {
      sessions: [outsideSession],
      segments: [],
      pauses: [outsidePause],
    });

    expect(result.pauseSummary).toEqual({
      count: 0,
      totalMs: 0,
      longestMs: 0,
      averageMs: 0,
      items: [],
    });
  });
});

describe('SessionAnalyticsComparison', () => {
  const MIN = 60 * 1000;
  const HOUR = 60 * MIN;
  const range = { start: day, end: day + 24 * HOUR - 1 };
  const previousRange = { start: day - 24 * HOUR, end: day - 1 };

  function focusOn(id: string, startedAt: number, activeMs: number) {
    return {
      session: session({
        id,
        startedAt,
        endedAt: startedAt + activeMs,
        activeElapsedMs: activeMs,
        pauseElapsedMs: 0,
        wallElapsedMs: activeMs,
      }),
      segment: segment({
        id: `${id}-segment`,
        sessionId: id,
        startedAt,
        endedAt: startedAt + activeMs,
        activeElapsedMs: activeMs,
      }),
    };
  }

  function sourceFor(...items: Array<ReturnType<typeof focusOn>>) {
    return {
      sessions: items.map((item) => item.session),
      segments: items.map((item) => item.segment),
      pauses: [],
    };
  }

  it('reports a positive delta and matches the previous window queried directly', () => {
    const previous = focusOn('previous', day - 15 * HOUR, HOUR);
    const current = focusOn('current', day + 9 * HOUR, 2 * HOUR);
    const source = sourceFor(previous, current);

    const result = buildSessionAnalytics(range, source);
    const direct = buildSessionAnalytics(previousRange, source);

    expect(result.totals.activeMs).toBe(2 * HOUR);
    expect(result.comparison).toEqual({
      previousActiveMs: HOUR,
      deltaMs: HOUR,
      deltaRatio: 1,
    });
    expect(result.comparison.previousActiveMs).toBe(direct.totals.activeMs);
  });

  it('keeps negative deltas signed and reports zero change as a 0 ratio', () => {
    const down = buildSessionAnalytics(
      range,
      sourceFor(
        focusOn('previous-down', day - 15 * HOUR, 2 * HOUR),
        focusOn('current-down', day + 9 * HOUR, HOUR),
      ),
    );
    expect(down.comparison).toEqual({
      previousActiveMs: 2 * HOUR,
      deltaMs: -HOUR,
      deltaRatio: -0.5,
    });

    const flat = buildSessionAnalytics(
      range,
      sourceFor(
        focusOn('previous-flat', day - 15 * HOUR, HOUR),
        focusOn('current-flat', day + 9 * HOUR, HOUR),
      ),
    );
    expect(flat.comparison).toEqual({ previousActiveMs: HOUR, deltaMs: 0, deltaRatio: 0 });
  });

  it('returns a null ratio instead of dividing by an empty previous period', () => {
    const result = buildSessionAnalytics(
      range,
      sourceFor(focusOn('current-only', day + 9 * HOUR, HOUR)),
    );

    expect(result.comparison).toEqual({
      previousActiveMs: 0,
      deltaMs: HOUR,
      deltaRatio: null,
    });
  });

  it('clips a straddling session at the boundary so the previous period never includes it', () => {
    const straddling = focusOn('straddling', day - 30 * MIN, HOUR);
    const result = buildSessionAnalytics(range, sourceFor(straddling));

    expect(result.totals.activeMs).toBe(30 * MIN);
    expect(result.comparison.previousActiveMs).toBe(30 * MIN);
    expect(result.comparison.deltaMs).toBe(0);
    expect(result.comparison.deltaRatio).toBe(0);
  });
});

describe('SessionAnalyticsHeatmap', () => {
  const HOUR = 60 * 60 * 1000;
  const referenceNow = day + 12 * HOUR;
  const rangeStart = new Date(2026, 6, 13, 0, 0, 0, 0).getTime();
  const range = { start: rangeStart, end: day + 24 * HOUR - 1 };

  function at(dayOffset: number, hour = 9): number {
    return new Date(2026, 6, 18 + dayOffset, hour, 0, 0, 0).getTime();
  }

  function focusHours(id: string, startedAt: number, hours: number): FocusSession {
    return session({
      id,
      startedAt,
      endedAt: startedAt + hours * HOUR,
      activeElapsedMs: hours * HOUR,
      pauseElapsedMs: 0,
      wallElapsedMs: hours * HOUR,
    });
  }

  it('always returns the latest 30 natural days and grades levels by the window maximum', () => {
    const result = buildSessionAnalytics(
      range,
      {
        sessions: [
          focusHours('jul13', at(-5), 1),
          focusHours('jul14', at(-4), 2),
          focusHours('jul15', at(-3), 3),
          focusHours('jul16', at(-2), 3.5),
          focusHours('jul17', at(-1), 4),
          // 区间外（7/12）有真实专注，也不许漏进热力。
          focusHours('outside', at(-6), 2),
        ],
        segments: [],
        pauses: [],
      },
      referenceNow,
    );

    expect(result.heatmap).toHaveLength(30);
    expect(result.heatmap[0].date).toBe('2026-06-19');
    expect(result.heatmap[29].date).toBe('2026-07-18');

    const byDate = new Map(result.heatmap.map((item) => [item.date, item]));
    expect(byDate.get('2026-07-12')).toMatchObject({ activeMs: 0, level: 0, inRange: false });
    expect(byDate.get('2026-07-13')).toMatchObject({
      activeMs: HOUR,
      level: 1,
      inRange: true,
    });
    expect(byDate.get('2026-07-14')).toMatchObject({ activeMs: 2 * HOUR, level: 2 });
    expect(byDate.get('2026-07-15')).toMatchObject({ activeMs: 3 * HOUR, level: 3 });
    expect(byDate.get('2026-07-16')).toMatchObject({ activeMs: 3.5 * HOUR, level: 4 });
    expect(byDate.get('2026-07-17')).toMatchObject({ activeMs: 4 * HOUR, level: 4 });
    expect(byDate.get('2026-07-18')).toMatchObject({ activeMs: 0, level: 0, inRange: true });

    expect(result.heatmap.filter((item) => item.inRange).map((item) => item.date)).toEqual([
      '2026-07-13',
      '2026-07-14',
      '2026-07-15',
      '2026-07-16',
      '2026-07-17',
      '2026-07-18',
    ]);
    // 窗口外的 24 天固定归零，不拿范围外账本凑色块。
    expect(
      result.heatmap.filter((item) => !item.inRange).every((item) => item.activeMs === 0),
    ).toBe(true);
  });

  it('keeps every level at 0 when the window has no focus at all', () => {
    const result = buildSessionAnalytics(
      range,
      { sessions: [], segments: [], pauses: [] },
      referenceNow,
    );

    expect(result.heatmap.every((item) => item.level === 0)).toBe(true);
    expect(result.heatmap.filter((item) => item.inRange)).toHaveLength(6);
  });
});

describe('SessionAnalyticsStreak', () => {
  const HOUR = 60 * 60 * 1000;
  const referenceNow = day + 12 * HOUR;
  const range = { start: new Date(2026, 6, 13, 0, 0, 0, 0).getTime(), end: day + 24 * HOUR - 1 };

  function at(dayOffset: number): number {
    return new Date(2026, 6, 18 + dayOffset, 9, 0, 0, 0).getTime();
  }

  function focusHours(id: string, dayOffset: number): FocusSession {
    const startedAt = at(dayOffset);
    return session({
      id,
      startedAt,
      endedAt: startedAt + HOUR,
      activeElapsedMs: HOUR,
      pauseElapsedMs: 0,
      wallElapsedMs: HOUR,
    });
  }

  it('counts consecutive active days backwards from today and stops at the first gap', () => {
    const result = buildSessionAnalytics(
      range,
      {
        sessions: [
          focusHours('today', 0),
          focusHours('yesterday', -1),
          focusHours('two-days-ago', -2),
          focusHours('five-days-ago', -5),
        ],
        segments: [],
        pauses: [],
      },
      referenceNow,
    );

    expect(result.streak).toBe(3);
  });

  it('returns 0 when today has no focus, even if earlier days do', () => {
    const result = buildSessionAnalytics(
      range,
      {
        sessions: [focusHours('yesterday', -1), focusHours('two-days-ago', -2)],
        segments: [],
        pauses: [],
      },
      referenceNow,
    );

    expect(result.streak).toBe(0);
  });

  it('anchors on the range end when the requested window ends in the past', () => {
    const pastRange = {
      start: new Date(2026, 6, 15, 0, 0, 0, 0).getTime(),
      end: new Date(2026, 6, 17, 23, 59, 59, 999).getTime(),
    };
    const result = buildSessionAnalytics(
      pastRange,
      {
        sessions: [
          focusHours('range-end', -1),
          focusHours('range-middle', -2),
          focusHours('range-start', -3),
          focusHours('today-outside', 0),
        ],
        segments: [],
        pauses: [],
      },
      referenceNow,
    );

    expect(result.streak).toBe(3);
  });
});
