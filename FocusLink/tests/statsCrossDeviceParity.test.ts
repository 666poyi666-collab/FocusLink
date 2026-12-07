import { describe, expect, it } from 'vitest';
import { buildSessionAnalytics } from '../shared/sessionAnalytics';
import { buildMobileDashboardInRange } from '../src/mobile/dashboardModel';
import type { FocusSegment, FocusSession, PauseEvent } from '../shared/types';

/* ────────────────────────────────────────────────────────────────────────────
   跨端统计同源契约（FL-STATS-PARITY）

   用户报告「移动端的统计和 PC 端的似乎不同步」。根因不是缓存也不是同步队列，而是
   **两端跑的是两套不同的统计内核**：

     · 桌面端 HistoryPanel → IPC sessions.analytics → buildSessionAnalytics
       记账口径：按 segment.activeElapsedMs 记账，跨日按墙钟比例裁剪。
     · 移动端 dashboardModel → buildCalendarDayLedger 的 totals
       区间口径：按 [startedAt, endedAt) 的墙钟跨度切分，重叠区间合并去重。

   同一份账本在三类真实数据上会给出不同答案：
     B 片段 wall span > activeElapsedMs（片段内有未记账空隙）—— 区间口径按 span 算；
     D 两个会话时间重叠（并发）—— 区间口径合并去重，记账口径各自累加；
     E 暂停压在专注区间上 —— 区间口径整段判为暂停，记账口径两边都记。

   本文件锁住「移动端 KPI 与桌面端 totals 逐项相等」，防止任一端再退回私有内核。
   ──────────────────────────────────────────────────────────────────────────── */

const day = new Date(2026, 6, 21, 0, 0, 0, 0).getTime();
const now = new Date(2026, 6, 21, 23, 0, 0, 0).getTime();
const at = (hour: number, minute = 0) => new Date(2026, 6, 21, hour, minute, 0, 0).getTime();
const MIN = 60_000;

function session(
  id: string,
  startedAt: number,
  endedAt: number,
  activeMs: number,
  pauseMs: number,
): FocusSession {
  return {
    id,
    title: id,
    status: 'finished',
    startedAt,
    endedAt,
    activeElapsedMs: activeMs,
    pauseElapsedMs: pauseMs,
    wallElapsedMs: endedAt - startedAt,
    defaultTaskId: null,
    defaultTaskSource: null,
    defaultTaskTitle: null,
    note: null,
    createdAt: startedAt,
    updatedAt: endedAt,
  } as FocusSession;
}

function segment(
  id: string,
  sessionId: string,
  startedAt: number,
  endedAt: number | null,
  activeMs: number,
): FocusSegment {
  return {
    id,
    sessionId,
    taskId: null,
    taskSource: null,
    title: '自由专注',
    startedAt,
    endedAt,
    activeElapsedMs: activeMs,
    note: null,
    tomatodoSubject: null,
    createdAt: startedAt,
    updatedAt: endedAt ?? startedAt,
  } as FocusSegment;
}

function pause(
  id: string,
  sessionId: string,
  segmentId: string | null,
  startedAt: number,
  endedAt: number,
): PauseEvent {
  return {
    id,
    sessionId,
    segmentId,
    pauseStartedAt: startedAt,
    pauseEndedAt: endedAt,
    durationMs: endedAt - startedAt,
    reason: null,
    createdAt: startedAt,
    updatedAt: endedAt,
  } as PauseEvent;
}

interface Fixture {
  name: string;
  sessions: FocusSession[];
  segments: FocusSegment[];
  pauses: PauseEvent[];
}

/** 六类真实形态：正常 / 片段内有空隙 / 开放片段 / 并发重叠 / 暂停压专注 / legacy 无片段。 */
const FIXTURES: Fixture[] = [
  {
    name: '正常片段（span == activeElapsedMs）',
    sessions: [session('s1', at(9), at(9, 30), 25 * MIN, 5 * MIN)],
    segments: [segment('g1', 's1', at(9), at(9, 25), 25 * MIN)],
    pauses: [pause('p1', 's1', 'g1', at(9, 25), at(9, 30))],
  },
  {
    name: '片段 wall span 大于 activeElapsedMs（片段内有未记账空隙）',
    sessions: [session('s2', at(10), at(10, 30), 20 * MIN, 0)],
    segments: [segment('g2', 's2', at(10), at(10, 30), 20 * MIN)],
    pauses: [],
  },
  {
    name: '片段 endedAt 为 null（未结束 / 遗留开放片段）',
    sessions: [session('s3', at(11), at(11, 30), 30 * MIN, 0)],
    segments: [segment('g3', 's3', at(11), null, 30 * MIN)],
    pauses: [],
  },
  {
    name: '两个会话时间重叠（并发）',
    sessions: [
      session('s4a', at(13), at(13, 30), 30 * MIN, 0),
      session('s4b', at(13, 10), at(13, 40), 30 * MIN, 0),
    ],
    segments: [
      segment('g4a', 's4a', at(13), at(13, 30), 30 * MIN),
      segment('g4b', 's4b', at(13, 10), at(13, 40), 30 * MIN),
    ],
    pauses: [],
  },
  {
    name: '暂停压在专注区间之上',
    sessions: [session('s5', at(15), at(15, 40), 40 * MIN, 10 * MIN)],
    segments: [segment('g5', 's5', at(15), at(15, 40), 40 * MIN)],
    pauses: [pause('p5', 's5', 'g5', at(15, 20), at(15, 30))],
  },
  {
    name: 'legacy 会话（没有任何片段记录）',
    sessions: [session('s6', at(17), at(17, 45), 45 * MIN, 0)],
    segments: [],
    pauses: [],
  },
];

/** 桌面端 HistoryPanel 请求 analytics 时用的范围：闭区间到当日 23:59:59.999。 */
const desktopRange = { start: day, end: at(23, 59) + 59_999 };
/** 移动端 mobileStatsRange('today') 的半开区间：次日零点收尾。 */
const mobileBounds = { start: day, end: day + 86_400_000 };

describe('跨端统计同源（FL-STATS-PARITY）', () => {
  for (const fixture of FIXTURES) {
    it(`移动端 KPI 与桌面端 totals 逐项相等 · ${fixture.name}`, () => {
      const source = {
        sessions: fixture.sessions,
        segments: fixture.segments,
        pauses: fixture.pauses,
      };
      const desktop = buildSessionAnalytics(
        {
          start: desktopRange.start,
          end: desktopRange.end,
          timelineStart: desktopRange.start,
          timelineEnd: desktopRange.end,
        },
        source,
        now,
      );
      const mobile = buildMobileDashboardInRange(
        fixture.sessions.map((current) => ({
          bundle: {
            session: current,
            segments: fixture.segments
              .filter((item) => item.sessionId === current.id)
              .map((item) => ({ ...item, cloudFocusId: null })),
            pauses: fixture.pauses.filter((item) => item.sessionId === current.id),
          },
        })),
        mobileBounds,
        now,
      );

      expect(mobile.totals.focusMs).toBe(desktop.totals.activeMs);
      expect(mobile.totals.pauseMs).toBe(desktop.totals.pauseMs);
      expect(mobile.activeDays).toBe(desktop.stability.activeDays);
      expect(mobile.tasks.map((task) => ({ key: task.key, activeMs: task.activeMs }))).toEqual(
        desktop.tasks.map((task) => ({ key: task.key, activeMs: task.activeMs })),
      );
    });
  }

  it('空账本两端都如实为 0，不凭空兜底', () => {
    const desktop = buildSessionAnalytics(
      {
        start: desktopRange.start,
        end: desktopRange.end,
        timelineStart: desktopRange.start,
        timelineEnd: desktopRange.end,
      },
      { sessions: [], segments: [], pauses: [] },
      now,
    );
    const mobile = buildMobileDashboardInRange([], mobileBounds, now);

    expect(mobile.totals.focusMs).toBe(0);
    expect(mobile.totals.pauseMs).toBe(0);
    expect(desktop.totals.activeMs).toBe(0);
    expect(mobile.activeDays).toBe(0);
    expect(mobile.tasks).toEqual([]);
  });

  it('半开范围不会让移动端多枚举出一天', () => {
    const fixture = FIXTURES[0];
    const mobile = buildMobileDashboardInRange(
      fixture.sessions.map((current) => ({
        bundle: {
          session: current,
          segments: fixture.segments.map((item) => ({ ...item, cloudFocusId: null })),
          pauses: fixture.pauses,
        },
      })),
      mobileBounds,
      now,
    );

    expect(mobile.dayLedgers).toHaveLength(1);
    expect(mobile.dayLedgers[0].date).toBe('2026-07-21');
  });

  it('精确空档仍然来自日账本，记账内核不产出它', () => {
    // 09:00–09:30 专注，10:30–11:00 专注，中间 09:30–10:30 是真实空档。
    const sessions = [
      session('a', at(9), at(9, 30), 30 * MIN, 0),
      session('b', at(10, 30), at(11), 30 * MIN, 0),
    ];
    const segments = [
      segment('ga', 'a', at(9), at(9, 30), 30 * MIN),
      segment('gb', 'b', at(10, 30), at(11), 30 * MIN),
    ];
    const mobile = buildMobileDashboardInRange(
      sessions.map((current) => ({
        bundle: {
          session: current,
          segments: segments
            .filter((item) => item.sessionId === current.id)
            .map((item) => ({ ...item, cloudFocusId: null })),
          pauses: [],
        },
      })),
      mobileBounds,
      now,
    );

    expect(mobile.totals.focusMs).toBe(60 * MIN);
    expect(mobile.totals.gapMs).toBe(60 * MIN);
    expect(mobile.dayLedgers[0].gaps).toHaveLength(1);
  });
});
