import type { FocusSegment, FocusSession, PauseEvent } from './types';
import { segmentTaskKey } from './analyticsScope';
import { buildCalendarDayLedger } from './dayLedgerAnalytics';
import type {
  SessionAnalyticsComparison,
  SessionAnalyticsDaily,
  SessionAnalyticsHeatmapDay,
  SessionAnalyticsHourly,
  SessionAnalyticsPauseSummary,
  SessionAnalyticsRange,
  SessionAnalyticsResult,
  SessionAnalyticsSubject,
  SessionAnalyticsTask,
  SessionAnalyticsTimelineItem,
  SessionDaySlice,
} from './ipc/api';
import { ALL_SUBJECTS, resolveSegmentSubject, TOMATODO_FALLBACK_SUBJECT } from './tomatodoPolicy';

export interface SessionAnalyticsSource {
  sessions: FocusSession[];
  segments: FocusSegment[];
  pauses: PauseEvent[];
}

/** The daily focus ledger keeps live sessions and uses range-clipped time for completed ones. */
export function includesFocusSessionInDailyLedger(
  session: Pick<FocusSession, 'endedAt'>,
  activeMs: number | undefined,
): boolean {
  return session.endedAt === null || (activeMs ?? 0) > 0;
}

function startOfLocalDay(timestamp: number): number {
  const value = new Date(timestamp);
  value.setHours(0, 0, 0, 0);
  return value.getTime();
}

function endOfLocalDay(timestamp: number): number {
  const value = new Date(timestamp);
  value.setHours(23, 59, 59, 999);
  return value.getTime();
}

function nextLocalDay(timestamp: number): number {
  const value = new Date(startOfLocalDay(timestamp));
  value.setDate(value.getDate() + 1);
  return value.getTime();
}

function dayKey(timestamp: number): string {
  const value = new Date(timestamp);
  return [
    value.getFullYear(),
    String(value.getMonth() + 1).padStart(2, '0'),
    String(value.getDate()).padStart(2, '0'),
  ].join('-');
}

function enumerateDays(start: number, end: number): number[] {
  const result: number[] = [];
  const cursor = new Date(startOfLocalDay(start));
  const last = endOfLocalDay(end);
  while (cursor.getTime() <= last) {
    result.push(cursor.getTime());
    cursor.setDate(cursor.getDate() + 1);
  }
  return result;
}

function effectiveEnd(start: number, end: number | null, durationMs: number): number {
  return Math.max(start, end ?? start + Math.max(0, durationMs));
}

function overlaps(start: number, end: number, rangeStart: number, rangeEnd: number): boolean {
  // 已结束区间使用 [start, end)；恰好在午夜结束的会话不能泄漏成次日 0ms 幽灵轮次。
  return start <= rangeEnd && end > rangeStart;
}

function clippedDuration(start: number, end: number, rangeStart: number, rangeEnd: number): number {
  return Math.max(0, Math.min(end, rangeEnd + 1) - Math.max(start, rangeStart));
}

function addIntervalToDays(
  dailyMap: Map<string, SessionAnalyticsDaily>,
  start: number,
  end: number,
  field: 'activeMs' | 'pauseMs' | 'wallMs',
): void {
  if (end <= start) return;
  let cursor = start;
  while (cursor < end) {
    const nextDay = new Date(cursor);
    nextDay.setHours(24, 0, 0, 0);
    const sliceEnd = Math.min(end, nextDay.getTime());
    const item = dailyMap.get(dayKey(cursor));
    if (item) item[field] += sliceEnd - cursor;
    cursor = sliceEnd;
  }
}

function addRecordedValueToDays(
  dailyMap: Map<string, SessionAnalyticsDaily>,
  start: number,
  end: number,
  rangeStart: number,
  rangeEnd: number,
  recordedMs: number,
  field: 'activeMs' | 'pauseMs',
  onSlice?: (date: string, amount: number) => void,
): void {
  const fullSpan = Math.max(1, end - start);
  let cursor = Math.max(start, rangeStart);
  const clippedEnd = Math.min(end, rangeEnd + 1);
  while (cursor < clippedEnd) {
    const nextDay = new Date(cursor);
    nextDay.setHours(24, 0, 0, 0);
    const sliceEnd = Math.min(clippedEnd, nextDay.getTime());
    const date = dayKey(cursor);
    const amount = recordedMs * ((sliceEnd - cursor) / fullSpan);
    const item = dailyMap.get(date);
    if (item) item[field] += amount;
    onSlice?.(date, amount);
    cursor = sliceEnd;
  }
}

function addRecordedValueToHours(
  hourly: SessionAnalyticsHourly[],
  start: number,
  end: number,
  rangeStart: number,
  rangeEnd: number,
  recordedMs: number,
  field: 'activeMs' | 'pauseMs',
): void {
  const fullSpan = Math.max(1, end - start);
  let cursor = Math.max(start, rangeStart);
  const clippedEnd = Math.min(end, rangeEnd + 1);
  while (cursor < clippedEnd) {
    const nextHour = new Date(cursor);
    nextHour.setMinutes(60, 0, 0);
    const sliceEnd = Math.min(clippedEnd, nextHour.getTime());
    hourly[new Date(cursor).getHours()][field] += recordedMs * ((sliceEnd - cursor) / fullSpan);
    cursor = sliceEnd;
  }
}

function clippedRecordedDuration(
  start: number,
  end: number,
  rangeStart: number,
  rangeEnd: number,
  recordedMs: number,
): number {
  const fullSpan = Math.max(1, end - start);
  return recordedMs * (clippedDuration(start, end, rangeStart, rangeEnd) / fullSpan);
}

function addProportionalSessionValue(
  dailyMap: Map<string, SessionAnalyticsDaily>,
  session: FocusSession,
  rangeStart: number,
  rangeEnd: number,
  amount: number,
  field: 'activeMs' | 'pauseMs',
  onSlice?: (date: string, amount: number) => void,
): void {
  const end = effectiveEnd(session.startedAt, session.endedAt, session.wallElapsedMs);
  const fullSpan = Math.max(1, end - session.startedAt);
  let cursor = Math.max(session.startedAt, rangeStart);
  const clippedEnd = Math.min(end, rangeEnd + 1);
  while (cursor < clippedEnd) {
    const nextDay = new Date(cursor);
    nextDay.setHours(24, 0, 0, 0);
    const sliceEnd = Math.min(clippedEnd, nextDay.getTime());
    const date = dayKey(cursor);
    const slice = amount * ((sliceEnd - cursor) / fullSpan);
    const item = dailyMap.get(date);
    if (item) item[field] += slice;
    onSlice?.(date, slice);
    cursor = sliceEnd;
  }
}

/**
 * Split one recorded value across the day window using its wall-clock span.
 * Zero-length rows still carry their recorded value on the day they start on,
 * otherwise the whole-session sum invariant would silently lose it.
 */
function shareInDayWindow(
  start: number,
  end: number,
  recordedMs: number,
  windowStart: number,
  windowEnd: number,
): number {
  if (recordedMs <= 0) return 0;
  const span = end - start;
  if (span <= 0) {
    return start >= windowStart && start < windowEnd ? recordedMs : 0;
  }
  const overlap = Math.min(end, windowEnd) - Math.max(start, windowStart);
  return overlap > 0 ? recordedMs * (overlap / span) : 0;
}

function clipSegmentToDay(
  segment: FocusSegment,
  windowStart: number,
  windowEnd: number,
  sessionEnd: number,
): FocusSegment | null {
  const recordedEnd = effectiveEnd(segment.startedAt, segment.endedAt, segment.activeElapsedMs);
  const start = Math.max(segment.startedAt, windowStart);
  const end = Math.min(recordedEnd, windowEnd);
  if (end <= start) return null;
  // An open segment keeps endedAt=null only on the session's final day; earlier
  // days must close at local midnight so a cross-day block can be drawn as a break.
  const openAtSessionEnd = segment.endedAt === null && windowEnd >= sessionEnd;
  return {
    ...segment,
    startedAt: start,
    endedAt: openAtSessionEnd ? null : end,
    activeElapsedMs: shareInDayWindow(
      segment.startedAt,
      recordedEnd,
      segment.activeElapsedMs,
      windowStart,
      windowEnd,
    ),
  };
}

function clipPauseToDay(
  pause: PauseEvent,
  windowStart: number,
  windowEnd: number,
  sessionEnd: number,
): PauseEvent | null {
  const recordedEnd = effectiveEnd(pause.pauseStartedAt, pause.pauseEndedAt, pause.durationMs);
  const start = Math.max(pause.pauseStartedAt, windowStart);
  const end = Math.min(recordedEnd, windowEnd);
  if (end <= start) return null;
  const openAtSessionEnd = pause.pauseEndedAt === null && windowEnd >= sessionEnd;
  return {
    ...pause,
    pauseStartedAt: start,
    pauseEndedAt: openAtSessionEnd ? null : end,
    durationMs: shareInDayWindow(
      pause.pauseStartedAt,
      recordedEnd,
      pause.durationMs,
      windowStart,
      windowEnd,
    ),
  };
}

function buildSessionDaySlices(
  sessions: FocusSession[],
  segments: FocusSegment[],
  pauses: PauseEvent[],
  referenceNow: number,
  rangeStart: number,
  rangeEnd: number,
): SessionDaySlice[] {
  const segmentsBySession = new Map<string, FocusSegment[]>();
  for (const segment of segments) {
    const list = segmentsBySession.get(segment.sessionId) ?? [];
    list.push(segment);
    segmentsBySession.set(segment.sessionId, list);
  }
  const pausesBySession = new Map<string, PauseEvent[]>();
  for (const pause of pauses) {
    const list = pausesBySession.get(pause.sessionId) ?? [];
    list.push(pause);
    pausesBySession.set(pause.sessionId, list);
  }

  const slices: SessionDaySlice[] = [];
  for (const session of sessions) {
    const sessionSegments = segmentsBySession.get(session.id) ?? [];
    const sessionPauses = pausesBySession.get(session.id) ?? [];
    // Running sessions stop at now; completed sessions keep their real endedAt.
    const rawEnd =
      session.endedAt === null
        ? Math.max(session.startedAt, referenceNow)
        : Math.max(session.startedAt, session.endedAt);
    const hasAnyRecord =
      session.activeElapsedMs > 0 ||
      session.pauseElapsedMs > 0 ||
      sessionSegments.length > 0 ||
      sessionPauses.length > 0;
    if (rawEnd <= session.startedAt && !hasAnyRecord) continue;
    // A zero-length legacy row can still carry recorded milliseconds; give it a
    // 1ms window so the invariant has somewhere to land instead of dropping it.
    const sessionEnd = rawEnd > session.startedAt ? rawEnd : session.startedAt + 1;
    const hasRecordedSegments = sessionSegments.length > 0;
    const hasRecordedPauses = sessionPauses.length > 0;

    const windowStart = Math.max(session.startedAt, rangeStart);
    const windowEnd = Math.min(sessionEnd, rangeEnd + 1);
    if (windowEnd <= windowStart) continue;

    let dayStart = startOfLocalDay(windowStart);
    while (dayStart < windowEnd) {
      const dayEnd = nextLocalDay(dayStart);
      const start = Math.max(windowStart, dayStart);
      const end = Math.min(windowEnd, dayEnd);
      if (end > start) {
        let activeMs = 0;
        if (hasRecordedSegments) {
          for (const segment of sessionSegments) {
            const segmentEnd = effectiveEnd(
              segment.startedAt,
              segment.endedAt,
              segment.activeElapsedMs,
            );
            activeMs += shareInDayWindow(
              segment.startedAt,
              segmentEnd,
              segment.activeElapsedMs,
              start,
              end,
            );
          }
        } else {
          activeMs = shareInDayWindow(
            session.startedAt,
            sessionEnd,
            session.activeElapsedMs,
            start,
            end,
          );
        }

        let pauseMs = 0;
        if (hasRecordedPauses) {
          for (const pause of sessionPauses) {
            const pauseEnd = effectiveEnd(
              pause.pauseStartedAt,
              pause.pauseEndedAt,
              pause.durationMs,
            );
            pauseMs += shareInDayWindow(
              pause.pauseStartedAt,
              pauseEnd,
              pause.durationMs,
              start,
              end,
            );
          }
        } else {
          pauseMs = shareInDayWindow(
            session.startedAt,
            sessionEnd,
            session.pauseElapsedMs,
            start,
            end,
          );
        }

        const daySegments = sessionSegments.flatMap((segment) => {
          const clipped = clipSegmentToDay(segment, start, end, sessionEnd);
          return clipped ? [clipped] : [];
        });
        const dayPauses = sessionPauses.flatMap((pause) => {
          const clipped = clipPauseToDay(pause, start, end, sessionEnd);
          return clipped ? [clipped] : [];
        });

        if (activeMs <= 0 && pauseMs <= 0 && daySegments.length === 0 && dayPauses.length === 0) {
          dayStart = dayEnd;
          continue;
        }

        slices.push({
          sessionId: session.id,
          date: dayKey(dayStart),
          start,
          end,
          activeMs,
          pauseMs,
          // "Crossed this day" means the whole session has real time on the
          // other side of local midnight; a session ending exactly at 00:00
          // must not mark the previous day as crossDay. A running session uses
          // its clipped now as the effective end.
          crossDay: session.startedAt < dayStart || sessionEnd > dayEnd,
          fullStart: session.startedAt,
          fullEnd: session.endedAt,
          segments: daySegments,
          pauses: dayPauses,
        });
      }
      dayStart = dayEnd;
    }
  }

  return slices.sort(
    (left, right) =>
      left.date.localeCompare(right.date) ||
      left.start - right.start ||
      left.sessionId.localeCompare(right.sessionId),
  );
}

const HEATMAP_DAY_COUNT = 30;

/**
 * 与请求窗口等长的紧邻前一段：右端停在窗口起点前 1ms，两段不会重叠。
 * range.end 是闭区间上界，所以长度用 end - start + 1。
 */
function previousPeriod(range: SessionAnalyticsRange): { start: number; end: number } {
  const length = range.end - range.start + 1;
  return { start: range.start - length, end: range.start - 1 };
}

/**
 * 任意窗口内的有效专注，口径与主统计的 totals.activeMs 一致：
 * 有片段记录的会话按片段裁剪，无片段的 legacy 会话按墙钟比例裁剪会话总量。
 */
function activeMsInRange(
  sessions: FocusSession[],
  segments: FocusSegment[],
  rangeStart: number,
  rangeEnd: number,
): number {
  const segmentsBySession = new Map<string, FocusSegment[]>();
  for (const segment of segments) {
    const list = segmentsBySession.get(segment.sessionId) ?? [];
    list.push(segment);
    segmentsBySession.set(segment.sessionId, list);
  }
  let totalMs = 0;
  for (const session of sessions) {
    const sessionEnd = effectiveEnd(session.startedAt, session.endedAt, session.wallElapsedMs);
    if (!overlaps(session.startedAt, sessionEnd, rangeStart, rangeEnd)) continue;
    const sessionSegments = segmentsBySession.get(session.id) ?? [];
    if (sessionSegments.length > 0) {
      for (const segment of sessionSegments) {
        totalMs += clippedRecordedDuration(
          segment.startedAt,
          effectiveEnd(segment.startedAt, segment.endedAt, segment.activeElapsedMs),
          rangeStart,
          rangeEnd,
          segment.activeElapsedMs,
        );
      }
      continue;
    }
    if (session.activeElapsedMs > 0) {
      totalMs += clippedRecordedDuration(
        session.startedAt,
        sessionEnd,
        rangeStart,
        rangeEnd,
        session.activeElapsedMs,
      );
    }
  }
  return totalMs;
}

/**
 * 暂停汇总：只收与窗口有交集的暂停，时长一律取裁剪后的值。
 * count 按契约只数「起点落在窗口内」的暂停，跨窗口暂停只进 items 与 totalMs。
 */
function buildPauseSummary(
  pauses: PauseEvent[],
  range: SessionAnalyticsRange,
): SessionAnalyticsPauseSummary {
  const items: Array<{ start: number; end: number; durationMs: number }> = [];
  let count = 0;
  let totalMs = 0;
  let longestMs = 0;
  for (const pause of pauses) {
    const recordedEnd = effectiveEnd(pause.pauseStartedAt, pause.pauseEndedAt, pause.durationMs);
    const start = Math.max(pause.pauseStartedAt, range.start);
    // 与 timeline 一致：range.end 是闭区间上界，裁剪右端取 end + 1。
    const end = Math.min(recordedEnd, range.end + 1);
    if (end <= start) continue;
    const durationMs = clippedRecordedDuration(
      pause.pauseStartedAt,
      recordedEnd,
      range.start,
      range.end,
      pause.durationMs,
    );
    if (pause.pauseStartedAt >= range.start && pause.pauseStartedAt <= range.end) count += 1;
    totalMs += durationMs;
    longestMs = Math.max(longestMs, durationMs);
    // items 是裁剪后的新对象，绝不把原始 PauseEvent 交给 renderer 改。
    items.push({ start, end, durationMs });
  }
  items.sort((left, right) => left.start - right.start || left.end - right.end);
  return {
    count,
    totalMs,
    longestMs,
    averageMs: count > 0 ? totalMs / count : 0,
    items,
  };
}

function heatmapLevel(activeMs: number, maxActiveMs: number): SessionAnalyticsHeatmapDay['level'] {
  if (activeMs <= 0 || maxActiveMs <= 0) return 0;
  const ratio = activeMs / maxActiveMs;
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.75) return 3;
  return 4;
}

function buildHeatmap(
  dailyMap: Map<string, SessionAnalyticsDaily>,
  referenceNow: number,
  range: SessionAnalyticsRange,
): SessionAnalyticsHeatmapDay[] {
  const days: SessionAnalyticsHeatmapDay[] = [];
  let dayStart = startOfLocalDay(referenceNow);
  for (let index = 0; index < HEATMAP_DAY_COUNT; index += 1) {
    const dayEnd = nextLocalDay(dayStart);
    const date = dayKey(dayStart);
    const inRange = dayStart <= range.end && dayEnd > range.start;
    days.push({
      date,
      // 窗口外按契约强制归零：热力只展示请求区间内的真实账本，不拿范围外数据凑色块。
      activeMs: inRange ? (dailyMap.get(date)?.activeMs ?? 0) : 0,
      level: 0,
      inRange,
    });
    const previous = new Date(dayStart);
    previous.setDate(previous.getDate() - 1);
    dayStart = previous.getTime();
  }
  days.reverse();
  const maxActiveMs = days.reduce((max, item) => Math.max(max, item.activeMs), 0);
  for (const item of days) item.level = heatmapLevel(item.activeMs, maxActiveMs);
  return days;
}

/**
 * 从今天（区间末尾晚于今天时截到今天）往前数连续 activeMs>0 的自然日，断一天即停。
 * 只认 dailyMap 里有的自然日：区间之前没有账本，不能凭空续上。
 */
function buildStreak(
  dailyMap: Map<string, SessionAnalyticsDaily>,
  referenceNow: number,
  range: SessionAnalyticsRange,
): number {
  const firstDay = startOfLocalDay(range.start);
  let cursor = Math.min(startOfLocalDay(referenceNow), startOfLocalDay(range.end));
  let streak = 0;
  while (cursor >= firstDay) {
    const item = dailyMap.get(dayKey(cursor));
    if (!item || item.activeMs <= 0) break;
    streak += 1;
    const previous = new Date(cursor);
    previous.setDate(previous.getDate() - 1);
    cursor = previous.getTime();
  }
  return streak;
}

function normalizeRange(range: SessionAnalyticsRange): SessionAnalyticsRange {
  const start = Math.min(range.start, range.end);
  const end = Math.max(range.start, range.end);
  const timelineStart =
    range.timelineStart === undefined || range.timelineEnd === undefined
      ? undefined
      : Math.min(range.timelineStart, range.timelineEnd);
  const timelineEnd =
    range.timelineStart === undefined || range.timelineEnd === undefined
      ? undefined
      : Math.max(range.timelineStart, range.timelineEnd);
  return { start, end, timelineStart, timelineEnd };
}

export function buildSessionAnalytics(
  requestedRange: SessionAnalyticsRange,
  source: SessionAnalyticsSource,
  referenceNow = Date.now(),
): SessionAnalyticsResult {
  const range = normalizeRange(requestedRange);
  const sessions = source.sessions
    .filter((session) =>
      overlaps(
        session.startedAt,
        effectiveEnd(session.startedAt, session.endedAt, session.wallElapsedMs),
        range.start,
        range.end,
      ),
    )
    .sort((left, right) => right.startedAt - left.startedAt);
  const sessionIds = new Set(sessions.map((session) => session.id));
  const segments = source.segments.filter((segment) => {
    const end = effectiveEnd(segment.startedAt, segment.endedAt, segment.activeElapsedMs);
    return (
      sessionIds.has(segment.sessionId) && overlaps(segment.startedAt, end, range.start, range.end)
    );
  });
  const pauses = source.pauses.filter((pause) => {
    const end = effectiveEnd(pause.pauseStartedAt, pause.pauseEndedAt, pause.durationMs);
    return (
      sessionIds.has(pause.sessionId) && overlaps(pause.pauseStartedAt, end, range.start, range.end)
    );
  });

  const dailyMap = new Map<string, SessionAnalyticsDaily>();
  for (const timestamp of enumerateDays(range.start, range.end)) {
    const date = dayKey(timestamp);
    dailyMap.set(date, {
      date,
      activeMs: 0,
      pauseMs: 0,
      wallMs: 0,
      sessionCount: 0,
    });
  }
  // 「N 次专注」按「这一天真的有专注时长」计数：跨午夜会话当天专注为 0 时不该算成当天的一次专注。
  // 每段专注（含无片段会话按比例摊分的那部分）在某天的份额 > 0，才把该会话记进那一天的 sessionCount。
  const focusDatesBySession = new Map<string, Set<string>>();
  const markFocusSlice = (sessionId: string, date: string, amount: number): void => {
    if (amount <= 0) return;
    const dates = focusDatesBySession.get(sessionId) ?? new Set<string>();
    dates.add(date);
    focusDatesBySession.set(sessionId, dates);
  };
  for (const session of sessions) {
    const end = effectiveEnd(session.startedAt, session.endedAt, session.wallElapsedMs);
    const clippedStart = Math.max(session.startedAt, range.start);
    const clippedEnd = Math.min(end, range.end + 1);
    addIntervalToDays(dailyMap, clippedStart, clippedEnd, 'wallMs');
  }
  for (const segment of segments) {
    const end = effectiveEnd(segment.startedAt, segment.endedAt, segment.activeElapsedMs);
    addRecordedValueToDays(
      dailyMap,
      segment.startedAt,
      end,
      range.start,
      range.end,
      segment.activeElapsedMs,
      'activeMs',
      (date, amount) => markFocusSlice(segment.sessionId, date, amount),
    );
  }
  for (const pause of pauses) {
    const end = effectiveEnd(pause.pauseStartedAt, pause.pauseEndedAt, pause.durationMs);
    addRecordedValueToDays(
      dailyMap,
      pause.pauseStartedAt,
      end,
      range.start,
      range.end,
      pause.durationMs,
      'pauseMs',
    );
  }
  // 「这个会话有没有精确记录」必须按会话在库里的全部记录判断，而不是只按落在本次范围内的记录判断：
  // 跨午夜会话的片段可能全在昨天、只有暂停伸到今天，此时范围内的片段集为空 ——
  // 若据此把会话总量按墙钟比例摊进每一天，昨天的专注就会漏进今天的统计。
  const sessionSegments = source.segments.filter((segment) => sessionIds.has(segment.sessionId));
  const sessionPauses = source.pauses.filter((pause) => sessionIds.has(pause.sessionId));
  const sessionsWithRecordedSegments = new Set(sessionSegments.map((segment) => segment.sessionId));
  const sessionsWithRecordedPauses = new Set(sessionPauses.map((pause) => pause.sessionId));
  // Day slices stay inside the requested range but split at local natural-day
  // boundaries: a session spanning midnight must not lose or double-count time, and
  // a single-day query must not leak the neighbouring day's slice.
  const daySlices = buildSessionDaySlices(
    sessions,
    sessionSegments,
    sessionPauses,
    referenceNow,
    range.start,
    range.end,
  );
  for (const session of sessions) {
    if (!sessionsWithRecordedSegments.has(session.id) && session.activeElapsedMs > 0) {
      addProportionalSessionValue(
        dailyMap,
        session,
        range.start,
        range.end,
        session.activeElapsedMs,
        'activeMs',
        (date, amount) => markFocusSlice(session.id, date, amount),
      );
    }
    if (!sessionsWithRecordedPauses.has(session.id) && session.pauseElapsedMs > 0) {
      addProportionalSessionValue(
        dailyMap,
        session,
        range.start,
        range.end,
        session.pauseElapsedMs,
        'pauseMs',
      );
    }
  }

  for (const dates of focusDatesBySession.values()) {
    for (const date of dates) {
      const item = dailyMap.get(date);
      if (item) item.sessionCount += 1;
    }
  }

  const sessionActiveMap = new Map<string, number>(
    sessions.map((session) => [session.id, 0] as const),
  );
  for (const segment of segments) {
    const end = effectiveEnd(segment.startedAt, segment.endedAt, segment.activeElapsedMs);
    sessionActiveMap.set(
      segment.sessionId,
      (sessionActiveMap.get(segment.sessionId) ?? 0) +
        clippedRecordedDuration(
          segment.startedAt,
          end,
          range.start,
          range.end,
          segment.activeElapsedMs,
        ),
    );
  }
  for (const session of sessions) {
    if (sessionsWithRecordedSegments.has(session.id) || session.activeElapsedMs <= 0) continue;
    const end = effectiveEnd(session.startedAt, session.endedAt, session.wallElapsedMs);
    sessionActiveMap.set(
      session.id,
      clippedRecordedDuration(
        session.startedAt,
        end,
        range.start,
        range.end,
        session.activeElapsedMs,
      ),
    );
  }
  const sessionActive = sessions.map((session) => ({
    sessionId: session.id,
    activeMs: sessionActiveMap.get(session.id) ?? 0,
  }));
  const daily = Array.from(dailyMap.values()).sort((left, right) =>
    left.date.localeCompare(right.date),
  );
  const hourly: SessionAnalyticsHourly[] = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    activeMs: 0,
    pauseMs: 0,
  }));

  for (const segment of segments) {
    const end = effectiveEnd(segment.startedAt, segment.endedAt, segment.activeElapsedMs);
    addRecordedValueToHours(
      hourly,
      segment.startedAt,
      end,
      range.start,
      range.end,
      segment.activeElapsedMs,
      'activeMs',
    );
  }
  for (const pause of pauses) {
    const end = effectiveEnd(pause.pauseStartedAt, pause.pauseEndedAt, pause.durationMs);
    addRecordedValueToHours(
      hourly,
      pause.pauseStartedAt,
      end,
      range.start,
      range.end,
      pause.durationMs,
      'pauseMs',
    );
  }
  for (const session of sessions) {
    const end = effectiveEnd(session.startedAt, session.endedAt, session.wallElapsedMs);
    if (!sessionsWithRecordedSegments.has(session.id) && session.activeElapsedMs > 0) {
      addRecordedValueToHours(
        hourly,
        session.startedAt,
        end,
        range.start,
        range.end,
        session.activeElapsedMs,
        'activeMs',
      );
    }
    if (!sessionsWithRecordedPauses.has(session.id) && session.pauseElapsedMs > 0) {
      addRecordedValueToHours(
        hourly,
        session.startedAt,
        end,
        range.start,
        range.end,
        session.pauseElapsedMs,
        'pauseMs',
      );
    }
  }

  const taskMap = new Map<string, SessionAnalyticsTask>();
  for (const segment of segments) {
    const title = segment.title?.trim() || '未关联任务';
    // key 只保留 analyticsScope 一份实现，统计页的分类筛选与这里的 tasks[].key 天然同源。
    const key = segmentTaskKey(segment);
    const item =
      taskMap.get(key) ??
      ({
        key,
        taskId: segment.taskId,
        title,
        activeMs: 0,
        segmentCount: 0,
      } satisfies SessionAnalyticsTask);
    const end = effectiveEnd(segment.startedAt, segment.endedAt, segment.activeElapsedMs);
    item.activeMs += clippedRecordedDuration(
      segment.startedAt,
      end,
      range.start,
      range.end,
      segment.activeElapsedMs,
    );
    item.segmentCount += 1;
    taskMap.set(key, item);
  }
  const tasks = Array.from(taskMap.values()).sort(
    (left, right) => right.activeMs - left.activeMs || left.title.localeCompare(right.title),
  );

  const subjectMap = new Map(
    ALL_SUBJECTS.map(
      (subject) =>
        [
          subject,
          { subject, activeMs: 0, segmentCount: 0 } satisfies SessionAnalyticsSubject,
        ] as const,
    ),
  );
  for (const segment of segments) {
    const end = effectiveEnd(segment.startedAt, segment.endedAt, segment.activeElapsedMs);
    const activeMs = clippedRecordedDuration(
      segment.startedAt,
      end,
      range.start,
      range.end,
      segment.activeElapsedMs,
    );
    if (activeMs <= 0) continue;
    const subject = resolveSegmentSubject(segment, TOMATODO_FALLBACK_SUBJECT);
    const item = subjectMap.get(subject);
    if (!item) continue;
    item.activeMs += activeMs;
    item.segmentCount += 1;
  }
  const subjects: SessionAnalyticsSubject[] = Array.from(subjectMap.values())
    .filter((item) => item.activeMs > 0)
    .sort(
      (left, right) => right.activeMs - left.activeMs || left.subject.localeCompare(right.subject),
    );

  const timelineStart = range.timelineStart ?? range.start;
  const timelineEnd = range.timelineEnd ?? range.end;
  const timelineSessionIds = new Set(
    sessions
      .filter((session) =>
        overlaps(
          session.startedAt,
          effectiveEnd(session.startedAt, session.endedAt, session.wallElapsedMs),
          timelineStart,
          timelineEnd,
        ),
      )
      .map((session) => session.id),
  );
  const timeline: SessionAnalyticsTimelineItem[] = [
    ...segments
      .filter((segment) => {
        const end = effectiveEnd(segment.startedAt, segment.endedAt, segment.activeElapsedMs);
        return (
          timelineSessionIds.has(segment.sessionId) &&
          overlaps(segment.startedAt, end, timelineStart, timelineEnd)
        );
      })
      .map((segment): SessionAnalyticsTimelineItem => {
        const end = effectiveEnd(segment.startedAt, segment.endedAt, segment.activeElapsedMs);
        const startedAt = Math.max(segment.startedAt, timelineStart);
        const clippedEnd = Math.min(end, timelineEnd + 1);
        return {
          id: segment.id,
          sessionId: segment.sessionId,
          kind: 'focus',
          title: segment.title?.trim() || '未关联任务',
          startedAt,
          endedAt: segment.endedAt === null && end <= timelineEnd ? null : clippedEnd,
          durationMs: clippedRecordedDuration(
            segment.startedAt,
            end,
            timelineStart,
            timelineEnd,
            segment.activeElapsedMs,
          ),
          taskId: segment.taskId,
        };
      }),
    ...pauses
      .filter((pause) => {
        const end = effectiveEnd(pause.pauseStartedAt, pause.pauseEndedAt, pause.durationMs);
        return (
          timelineSessionIds.has(pause.sessionId) &&
          overlaps(pause.pauseStartedAt, end, timelineStart, timelineEnd)
        );
      })
      .map((pause): SessionAnalyticsTimelineItem => {
        const end = effectiveEnd(pause.pauseStartedAt, pause.pauseEndedAt, pause.durationMs);
        const startedAt = Math.max(pause.pauseStartedAt, timelineStart);
        const clippedEnd = Math.min(end, timelineEnd + 1);
        return {
          id: pause.id,
          sessionId: pause.sessionId,
          kind: 'pause',
          title: pause.reason?.trim() || '暂停',
          startedAt,
          endedAt: pause.pauseEndedAt === null && end <= timelineEnd ? null : clippedEnd,
          durationMs: clippedRecordedDuration(
            pause.pauseStartedAt,
            end,
            timelineStart,
            timelineEnd,
            pause.durationMs,
          ),
          taskId: null,
        };
      }),
  ].sort((left, right) => left.startedAt - right.startedAt);

  const totals = daily.reduce(
    (result, item) => {
      result.activeMs += item.activeMs;
      result.pauseMs += item.pauseMs;
      result.wallMs += item.wallMs;
      return result;
    },
    {
      activeMs: 0,
      pauseMs: 0,
      wallMs: 0,
      // 「N 次专注」= 本次范围内真的有专注时长的会话数（跨午夜但当天专注为 0 的会话不计）。
      sessionCount: sessionActive.filter((item) => item.activeMs > 0).length,
    },
  );

  const pauseSummary = buildPauseSummary(pauses, range);
  const previousRange = previousPeriod(range);
  const previousActiveMs = activeMsInRange(
    source.sessions,
    source.segments,
    previousRange.start,
    previousRange.end,
  );
  const deltaMs = totals.activeMs - previousActiveMs;
  const comparison: SessionAnalyticsComparison = {
    previousActiveMs,
    deltaMs,
    deltaRatio: previousActiveMs > 0 ? deltaMs / previousActiveMs : null,
  };
  // 热力与连续天数始终以 referenceNow 为「今天」，与请求区间是不是历史范围无关。
  const heatmap = buildHeatmap(dailyMap, referenceNow, range);
  const streak = buildStreak(dailyMap, referenceNow, range);

  const activeValues = daily.map((item) => item.activeMs);
  const averageDailyActiveMs =
    activeValues.length === 0
      ? 0
      : activeValues.reduce((sum, value) => sum + value, 0) / activeValues.length;
  const variance =
    activeValues.length === 0
      ? 0
      : activeValues.reduce((sum, value) => sum + Math.pow(value - averageDailyActiveMs, 2), 0) /
        activeValues.length;
  const standardDeviationMs = Math.sqrt(variance);
  const score =
    averageDailyActiveMs <= 0
      ? 0
      : Math.round(
          Math.max(0, Math.min(100, 100 * (1 - standardDeviationMs / averageDailyActiveMs))),
        );

  // 日账本必须拿到「会话的完整记录」而不是「落在本范围内的记录」：
  // 日账本按自然日逐天切窗口，跨午夜会话的片段属于别的自然日，但它是这个会话的精确记录 ——
  // 只喂范围内片段会让 10/07 的账本把 10/06 那 41 分钟专注当成「无明细 legacy 行」按墙钟比例摊一份假的估算值。
  const dayLedgers = enumerateDays(range.start, range.end).map((day) =>
    buildCalendarDayLedger(
      { day, now: referenceNow },
      {
        sessions,
        segments: sessionSegments,
        pauses: sessionPauses,
      },
    ),
  );

  return {
    range,
    daily,
    tasks,
    subjects,
    hourly,
    sessions,
    sessionActive,
    timeline,
    daySlices,
    dayLedgers,
    totals,
    pauseSummary,
    comparison,
    heatmap,
    streak,
    stability: {
      activeDays: daily.filter((item) => item.activeMs > 0).length,
      calendarDays: daily.length,
      averageDailyActiveMs,
      standardDeviationMs,
      score,
    },
  };
}
