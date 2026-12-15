import type {
  DayLedgerAnalytics,
  DayLedgerInterval,
  DayLedgerTask,
} from '@shared/dayLedgerAnalytics';
import type { SessionAnalyticsResult, SessionDaySlice } from '@shared/ipc/api';
import type { PauseEvent } from '@shared/types';
import { buildSessionAnalytics, type SessionAnalyticsSource } from '@shared/sessionAnalytics';
import type { DeviceSyncSessionBundle } from '@shared/sync/deviceProtocol';
import type { SyncedTask } from '@shared/sync/taskSnapshotProtocol';
import type { CachedBundle, PendingDeviceSyncBundle, PendingDeviceSyncState } from './cache';

export type MobileStatsRange =
  'today' | 'yesterday' | '7d' | 'previous-7d' | '30d' | 'previous-30d';

/** 统计层只关心一次会话的完整 bundle，云端与待上传记录都能直接投影成这个形状。 */
export interface MobileDashboardBundleRecord {
  bundle: DeviceSyncSessionBundle;
}

export type MobileDashboardRecordOrigin = 'cloud' | 'local';

/** 云端记录没有队列状态，统一记为已同步；本机记录沿用同步队列的五种状态。 */
export type MobileDashboardSyncState = PendingDeviceSyncState | 'synced';

/**
 * 统计页统一的记录形状：云端缓存与本机待同步队列合并后都用它渲染。
 * cacheKey 把同一次会话的云端副本与本机副本区分开，避免 React 列表键冲突。
 */
export interface MobileDashboardRecord extends MobileDashboardBundleRecord {
  entityId: string;
  sourceDeviceId: string | null;
  /** 云端账本版本；本机记录没有云版本，统一记 0，只供逐条账本展示。 */
  revision: number;
  changeSeq: number;
  origin: MobileDashboardRecordOrigin;
  syncState: MobileDashboardSyncState;
  /** True for the in-progress session projected as a display-only ledger record. */
  active?: boolean;
  cacheKey: string;
}

export interface MobileDashboardSyncSummary {
  total: number;
  cloud: number;
  local: number;
  pending: number;
  uploading: number;
  retry: number;
  conflict: number;
  rejected: number;
}

export type MobileTimelineTaskState =
  'completed' | 'pending' | 'missing' | 'unknown' | 'unlinked' | 'not-applicable';

export interface MobileTimelineTaskDetail {
  key: string;
  title: string;
  state: MobileTimelineTaskState;
}

export interface MobileDashboardTotals {
  focusMs: number;
  pauseMs: number;
  gapMs: number;
  observationMs: number;
  estimatedFocusMs: number;
  estimatedPauseMs: number;
}

/** 统计页五个视角；区间末项是「趋势」，单日末项是「对比」。 */
export type MobileDashboardLensView = 'timeline' | 'hourly' | 'tasks' | 'pauses' | 'trend';

export interface MobilePauseSummaryItem {
  start: number;
  end: number;
  durationMs: number;
}

/** 共享契约 SessionAnalyticsPauseSummary 的本地镜像；共享层未就绪时由 dashboardModel 兜底。 */
export interface MobilePauseSummary {
  count: number;
  totalMs: number;
  longestMs: number;
  averageMs: number;
  items: MobilePauseSummaryItem[];
}

/** 共享契约 SessionAnalyticsComparison 的本地镜像。 */
export interface MobileAnalyticsComparison {
  previousActiveMs: number;
  deltaMs: number;
  deltaRatio: number | null;
}

export type MobileHeatmapLevel = 0 | 1 | 2 | 3 | 4;

/** 共享契约 SessionAnalyticsHeatmapDay 的本地镜像。 */
export interface MobileHeatmapDay {
  date: string;
  activeMs: number;
  level: MobileHeatmapLevel;
  inRange: boolean;
}

export interface MobileDashboardAnalytics {
  range: { start: number; end: number };
  daily: SessionAnalyticsResult['daily'];
  hourly: SessionAnalyticsResult['hourly'];
  sessionActive: SessionAnalyticsResult['sessionActive'];
  dayLedgers: DayLedgerAnalytics[];
  daySlices: SessionDaySlice[];
  tasks: DayLedgerTask[];
  totals: MobileDashboardTotals;
  pauseSummary: MobilePauseSummary;
  comparison: MobileAnalyticsComparison;
  /** 固定最近 30 个自然日（含今天）；inRange 标出是否落在本次请求区间。 */
  heatmap: MobileHeatmapDay[];
  streak: number;
  activeDays: number;
  estimated: boolean;
}

export function mobileStatsRange(
  range: MobileStatsRange,
  now = Date.now(),
): { start: number; end: number } {
  const today = startOfLocalDay(now);
  const tomorrow = shiftLocalDays(today, 1);
  switch (range) {
    case 'today':
      return { start: today, end: tomorrow };
    case 'yesterday':
      return { start: shiftLocalDays(today, -1), end: today };
    case '7d':
      return { start: shiftLocalDays(today, -6), end: tomorrow };
    case 'previous-7d':
      return { start: shiftLocalDays(today, -13), end: shiftLocalDays(today, -6) };
    case '30d':
      return { start: shiftLocalDays(today, -29), end: tomorrow };
    case 'previous-30d':
      return { start: shiftLocalDays(today, -59), end: shiftLocalDays(today, -29) };
  }
}

/** Converts inclusive local calendar dates to the half-open range used by the shared ledger. */
export function mobileCustomStatsRange(
  startDate: string,
  endDate: string,
): { start: number; end: number } | null {
  const start = parseLocalDate(startDate);
  const inclusiveEnd = parseLocalDate(endDate);
  if (start === null || inclusiveEnd === null || inclusiveEnd < start) return null;
  return { start, end: shiftLocalDays(inclusiveEnd, 1) };
}

/**
 * 本周指本机时区里周一到周日的自然周。KPI 与「近 7 天」刻意分开：
 * 前者回答“这周做了多久”，后者永远是滚动 7 天趋势。
 */
export function mobileDashboardWeekRange(now = Date.now()): { start: number; end: number } {
  const today = startOfLocalDay(now);
  const weekday = new Date(today).getDay();
  const daysSinceMonday = weekday === 0 ? 6 : weekday - 1;
  const start = shiftLocalDays(today, -daysSinceMonday);
  return { start, end: shiftLocalDays(start, 7) };
}

/**
 * 合并云端已确认账本与本机待同步队列。同一次会话按 entityId 去重，
 * 云端副本优先：已经同步成功的记录不再以「本机」身份重复出现。
 * 输出顺序保持云端在前、本机按队列顺序在后，调用方无需再排序。
 */
export function mergeMobileDashboardRecords(
  cloud: readonly CachedBundle[],
  local: readonly PendingDeviceSyncBundle[],
  active?: {
    entityId: string;
    bundle: DeviceSyncSessionBundle;
    origin?: MobileDashboardRecordOrigin;
  } | null,
): MobileDashboardRecord[] {
  const merged = new Map<string, MobileDashboardRecord>();
  for (const record of cloud) {
    merged.set(record.entityId, {
      entityId: record.entityId,
      bundle: record.bundle,
      sourceDeviceId: record.sourceDeviceId,
      revision: record.revision,
      changeSeq: record.changeSeq,
      origin: 'cloud',
      syncState: 'synced',
      cacheKey: `cloud:${record.entityId}`,
    });
  }
  for (const record of local) {
    if (merged.has(record.entityId)) continue;
    merged.set(record.entityId, {
      entityId: record.entityId,
      bundle: record.bundle,
      sourceDeviceId: record.syncDeviceId,
      revision: 0,
      changeSeq: 0,
      origin: 'local',
      syncState: record.state,
      cacheKey: `local:${record.entityId}`,
    });
  }
  if (active && !merged.has(active.entityId)) {
    merged.set(active.entityId, {
      entityId: active.entityId,
      bundle: active.bundle,
      sourceDeviceId: null,
      revision: 0,
      changeSeq: 0,
      origin: active.origin ?? 'cloud',
      syncState: 'synced',
      active: true,
      cacheKey: `active:${active.entityId}`,
    });
  }
  return Array.from(merged.values());
}

export function summarizeMobileDashboardRecords(
  records: readonly MobileDashboardRecord[],
): MobileDashboardSyncSummary {
  const summary: MobileDashboardSyncSummary = {
    total: records.length,
    cloud: 0,
    local: 0,
    pending: 0,
    uploading: 0,
    retry: 0,
    conflict: 0,
    rejected: 0,
  };
  for (const record of records) {
    if (record.active) continue;
    if (record.syncState === 'synced') {
      summary.cloud += 1;
      continue;
    }
    summary.local += 1;
    switch (record.syncState) {
      case 'pending':
        summary.pending += 1;
        break;
      case 'uploading':
        summary.uploading += 1;
        break;
      case 'retry':
        summary.retry += 1;
        break;
      case 'conflict':
        summary.conflict += 1;
        break;
      case 'rejected':
        summary.rejected += 1;
        break;
    }
  }
  return summary;
}

/** 单条记录的唯一状态文案；云同步状态词只在这里出现，避免页面各处口径漂移。 */
export function mobileDashboardRecordSyncLabel(record: MobileDashboardRecord): string {
  if (record.active) return '进行中';
  switch (record.syncState) {
    case 'synced':
      return '已同步';
    case 'pending':
      return '本机 · 未同步';
    case 'uploading':
      return '本机 · 上传中';
    case 'retry':
      return '本机 · 待重试';
    case 'conflict':
      return '本机 · 同步冲突';
    case 'rejected':
      return '本机 · 同步失败';
  }
  return '未知状态';
}

/** 供徽标 data 属性使用的稳定短状态，测试与 CSS 都以它为准。 */
export function mobileDashboardRecordSyncTone(record: MobileDashboardRecord): string {
  if (record.active) return 'active';
  return record.syncState;
}

/** 预设范围的便捷入口；真正的取数在 buildMobileDashboardInRange。 */
export function buildMobileDashboard(
  records: readonly MobileDashboardBundleRecord[],
  range: MobileStatsRange,
  now = Date.now(),
): MobileDashboardAnalytics {
  return buildMobileDashboardInRange(records, mobileStatsRange(range, now), now);
}

/**
 * 统计页读数必须与桌面端**同一个内核**。
 *
 * 此前这里直接用 buildCalendarDayLedger 的 totals 做 KPI，而桌面端用的是
 * buildSessionAnalytics 的 totals.activeMs —— 两套算法在三类真实数据上会给出不同答案：
 *   · 片段 wall span > activeElapsedMs（片段内有未记账空隙）：区间口径按 span 算，记账口径按 active 算；
 *   · 两个会话时间重叠（并发）：区间口径合并去重，记账口径各自累加；
 *   · 暂停压在专注区间上：区间口径整段判为暂停，记账口径两边都记。
 * 于是同一份账本在手机上和电脑上能差出十几分钟，用户看到的就是「两端统计不同步」。
 *
 * 现在统一走 buildSessionAnalytics：它本来就同时产出 totals（记账口径）与 dayLedgers
 * （精确区间，供空档与时间轴），所以两端 KPI 必然一致，而空档明细一点没丢。
 *
 * bounds 是半开区间 [start, end)，end 为次日零点；buildSessionAnalytics 的 range.end 是
 * 闭区间上界（内部按 rangeEnd + 1 裁剪），所以传 end - 1 才不会让 enumerateDays 多出一天。
 */
export function buildMobileDashboardInRange(
  records: readonly MobileDashboardBundleRecord[],
  bounds: { start: number; end: number },
  now = Date.now(),
): MobileDashboardAnalytics {
  const source = {
    sessions: records.map((record) => record.bundle.session),
    segments: records.flatMap((record) =>
      record.bundle.segments.map((segment) => ({ ...segment, cloudFocusId: null })),
    ),
    pauses: records.flatMap((record) => record.bundle.pauses),
  };
  const inclusiveEnd = Math.max(bounds.start, bounds.end - 1);
  const analytics = buildSessionAnalytics(
    {
      start: bounds.start,
      end: inclusiveEnd,
      timelineStart: bounds.start,
      timelineEnd: inclusiveEnd,
    },
    source,
    now,
  );
  const dayLedgers = analytics.dayLedgers;
  // 空档与观察窗口只有精确区间口径才有，记账内核不产出它们 —— 从日账本求和。
  const gapMs = dayLedgers.reduce((total, ledger) => total + ledger.totals.gapMs, 0);
  const observationMs = dayLedgers.reduce(
    (total, ledger) => total + ledger.totals.observationMs,
    0,
  );
  // 共享层已按 range 裁剪并按自然日切分，渲染层直接消费，不再维护第二套切片算法。
  const daySlices = analytics.daySlices;
  // 共享层与渲染层由两个任务并行开发：字段存在就直读，不存在时用同一份 source
  // 在移动端兜底，保证统计页在两边合流前也能跑通；合流后两套口径结构一致。
  const lens = buildLensAnalytics(source, bounds, analytics, now);

  return {
    range: bounds,
    daily: analytics.daily,
    hourly: analytics.hourly,
    sessionActive: analytics.sessionActive,
    dayLedgers,
    daySlices,
    // 任务排行同样换成记账口径，与桌面端 analytics.tasks 逐项相同。
    tasks: analytics.tasks.map((task) => ({ ...task, estimated: false as const })),
    totals: {
      focusMs: analytics.totals.activeMs,
      pauseMs: analytics.totals.pauseMs,
      gapMs,
      observationMs,
      // 记账内核已把无片段的 legacy 会话按墙钟比例摊进 totals.activeMs，
      // 不再需要单独叠加一份估算值；保留字段是为了不改动消费方形状。
      estimatedFocusMs: 0,
      estimatedPauseMs: 0,
    },
    pauseSummary: lens.pauseSummary,
    comparison: lens.comparison,
    heatmap: lens.heatmap,
    streak: lens.streak,
    activeDays: analytics.stability.activeDays,
    estimated: dayLedgers.some((ledger) => ledger.estimated),
  };
}

interface LensAnalyticsFields {
  pauseSummary?: MobilePauseSummary;
  comparison?: MobileAnalyticsComparison;
  heatmap?: MobileHeatmapDay[];
  streak?: number;
}

interface LensAnalytics {
  pauseSummary: MobilePauseSummary;
  comparison: MobileAnalyticsComparison;
  heatmap: MobileHeatmapDay[];
  streak: number;
}

/**
 * 视角数据优先取共享 analytics 的新字段；共享层尚未产出时按同一契约兜底。
 * 返回值一律是完整形状，页面不用再判断字段是否存在。
 */
function buildLensAnalytics(
  source: SessionAnalyticsSource,
  bounds: { start: number; end: number },
  analytics: SessionAnalyticsResult,
  now: number,
): LensAnalytics {
  const shared = analytics as unknown as LensAnalyticsFields;
  const pauseSummary = shared.pauseSummary ?? buildPauseSummaryFallback(source.pauses, bounds);
  const comparison =
    shared.comparison ?? buildComparisonFallback(source, bounds, analytics.totals.activeMs, now);
  // 共享层的 heatmap 按请求区间裁剪，只适合当“区间内”读数；
  // 页面上的 30 天热力条要的是完整背景，所以固定用 30 天窗口重算。
  const heatmap = buildHeatmapFallback(source, bounds, now);
  const streak = buildStreakFallback(heatmap, bounds, now);
  return { pauseSummary, comparison, heatmap, streak };
}

export function selectMobileDashboardLedger(
  ledgers: readonly DayLedgerAnalytics[],
  selectedDate: string | null,
): DayLedgerAnalytics | undefined {
  if (selectedDate) return ledgers.find((ledger) => ledger.date === selectedDate);
  for (let index = ledgers.length - 1; index >= 0; index -= 1) {
    if (ledgers[index].status !== 'not-started') return ledgers[index];
  }
  return ledgers.at(-1);
}

/** Half-open interval lookup keeps adjacent timeline bars unambiguous at their shared boundary. */
export function mobileTimelineIntervalAt(
  intervals: readonly DayLedgerInterval[],
  timestamp: number,
): DayLedgerInterval | undefined {
  return intervals.find(
    (interval) => timestamp >= interval.startedAt && timestamp < interval.endedAt,
  );
}

/**
 * Resolve a timeline interval against the current task snapshot. Session state is intentionally
 * ignored: a finished focus session does not imply that its linked task is complete.
 */
export function resolveMobileTimelineTasks(
  interval: DayLedgerInterval,
  records: readonly MobileDashboardBundleRecord[],
  tasks: readonly SyncedTask[] | null,
): MobileTimelineTaskDetail[] {
  if (interval.kind === 'gap') {
    return [{ key: 'gap', title: '观察空档', state: 'not-applicable' }];
  }

  const segments = records.flatMap((record) => record.bundle.segments);
  const segmentsById = new Map(segments.map((segment) => [segment.id, segment] as const));
  const pausesById = new Map(
    records.flatMap((record) => record.bundle.pauses).map((pause) => [pause.id, pause] as const),
  );
  const sourceSegments =
    interval.kind === 'focus'
      ? interval.sourceIds.flatMap((sourceId) => {
          const segment = segmentsById.get(sourceId);
          return segment ? [segment] : [];
        })
      : interval.sourceIds.flatMap((sourceId) => {
          const segmentId = pausesById.get(sourceId)?.segmentId;
          const segment = segmentId ? segmentsById.get(segmentId) : undefined;
          return segment ? [segment] : [];
        });

  if (sourceSegments.length === 0) {
    return [
      {
        key: `${interval.kind}:unlinked`,
        title: interval.kind === 'pause' ? '暂停区间' : '未关联任务',
        state: interval.kind === 'pause' ? 'not-applicable' : 'unlinked',
      },
    ];
  }

  const currentTasks = new Map(
    (tasks ?? []).map((task) => [`${task.source}:${task.id}`, task] as const),
  );
  const details = new Map<string, MobileTimelineTaskDetail>();
  for (const segment of sourceSegments) {
    const historicalTitle = segment.title?.trim() || '未关联任务';
    if (!segment.taskId) {
      details.set(`unlinked:${historicalTitle}`, {
        key: `unlinked:${historicalTitle}`,
        title: historicalTitle,
        state: 'unlinked',
      });
      continue;
    }

    const source = segment.taskSource;
    const key = source ? `${source}:${segment.taskId}` : `unknown:${segment.taskId}`;
    const current = source ? currentTasks.get(`${source}:${segment.taskId}`) : undefined;
    details.set(key, {
      key,
      title: current?.title.trim() || historicalTitle,
      state:
        tasks === null
          ? 'unknown'
          : current
            ? current.isCompleted
              ? 'completed'
              : 'pending'
            : 'missing',
    });
  }
  return Array.from(details.values());
}

function buildPauseSummaryFallback(
  pauses: readonly PauseEvent[],
  bounds: { start: number; end: number },
): MobilePauseSummary {
  const items: MobilePauseSummaryItem[] = [];
  let count = 0;
  let totalMs = 0;
  let longestMs = 0;
  for (const pause of pauses) {
    const rawEnd =
      pause.pauseEndedAt ?? pause.pauseStartedAt + Math.max(0, Math.floor(pause.durationMs));
    const start = Math.max(pause.pauseStartedAt, bounds.start);
    const end = Math.min(rawEnd, bounds.end);
    if (end <= start) continue;
    const durationMs = end - start;
    items.push({ start, end, durationMs });
    totalMs += durationMs;
    longestMs = Math.max(longestMs, durationMs);
    // 次数口径按契约只数「起点落在窗口内」的暂停；跨窗口暂停只按时长裁剪计入 total。
    if (pause.pauseStartedAt >= bounds.start && pause.pauseStartedAt < bounds.end) count += 1;
  }
  items.sort((left, right) => left.start - right.start);
  return {
    count,
    totalMs,
    longestMs,
    averageMs: count > 0 ? totalMs / count : 0,
    items,
  };
}

function buildComparisonFallback(
  source: SessionAnalyticsSource,
  bounds: { start: number; end: number },
  currentActiveMs: number,
  now: number,
): MobileAnalyticsComparison {
  const dayCount = countLocalDays(bounds.start, bounds.end);
  const previousEnd = bounds.start;
  const previousStart = shiftLocalDays(previousEnd, -Math.max(1, dayCount));
  const previous = buildSessionAnalytics(
    { start: previousStart, end: Math.max(previousStart, previousEnd - 1) },
    source,
    now,
  );
  const previousActiveMs = previous.totals.activeMs;
  const deltaMs = currentActiveMs - previousActiveMs;
  return {
    previousActiveMs,
    deltaMs,
    deltaRatio: previousActiveMs > 0 ? deltaMs / previousActiveMs : null,
  };
}

function buildHeatmapFallback(
  source: SessionAnalyticsSource,
  bounds: { start: number; end: number },
  now: number,
): MobileHeatmapDay[] {
  const today = startOfLocalDay(now);
  const windowStart = shiftLocalDays(today, -29);
  // 窗口必须盖到「今天最后一刻」：只写到 today 00:00 会把今天的专注全漏掉，
  // 热力条的最后一格永远是灰的。
  const windowEnd = shiftLocalDays(today, 1) - 1;
  const analytics = buildSessionAnalytics({ start: windowStart, end: windowEnd }, source, now);
  const activeByDate = new Map(analytics.daily.map((day) => [day.date, day.activeMs] as const));
  const dates = Array.from({ length: 30 }, (_, index) =>
    localDayKey(shiftLocalDays(windowStart, index)),
  );
  const maxActiveMs = dates.reduce((max, date) => Math.max(max, activeByDate.get(date) ?? 0), 0);
  return dates.map((date) => {
    const dayStart = parseLocalDate(date);
    const inRange = dayStart !== null && dayStart >= bounds.start && dayStart < bounds.end;
    // 热力是「最近 30 天的背景」，不是当前区间的影子：看今天时也要看到前 29 天的真实记录，
    // 否则整条只剩最后一格亮，等于没有信息。
    const activeMs = activeByDate.get(date) ?? 0;
    return {
      date,
      activeMs,
      level: heatmapLevel(activeMs, maxActiveMs),
      inRange,
    };
  });
}

function buildStreakFallback(
  heatmap: readonly MobileHeatmapDay[],
  bounds: { start: number; end: number },
  now: number,
): number {
  if (heatmap.length === 0) return 0;
  // 契约：从今天（或区间末尾）往前数，遇到 0 即停；不做「今天还没开始」的宽限。
  const endDay = Math.min(startOfLocalDay(now), bounds.end - 1);
  const endKey = localDayKey(endDay);
  const endIndex = heatmap.findIndex((day) => day.date === endKey);
  if (endIndex < 0) return 0;
  // 连续天数跟着热力条走：热力已经是 30 天背景，就不该再被当前区间切掉。
  // 看“今天”时只数到今天之前那段是 1 天，等于把历史连续性抹掉了。
  let streak = 0;
  for (let index = endIndex; index >= 0; index -= 1) {
    if (heatmap[index].activeMs <= 0) break;
    streak += 1;
  }
  return streak;
}

function heatmapLevel(activeMs: number, maxActiveMs: number): MobileHeatmapLevel {
  if (activeMs <= 0 || maxActiveMs <= 0) return 0;
  const ratio = activeMs / maxActiveMs;
  if (ratio < 0.25) return 1;
  if (ratio < 0.5) return 2;
  if (ratio < 0.75) return 3;
  return 4;
}

function countLocalDays(start: number, end: number): number {
  let cursor = startOfLocalDay(start);
  const limit = startOfLocalDay(end);
  let count = 0;
  while (cursor < limit && count < 400) {
    count += 1;
    cursor = shiftLocalDays(cursor, 1);
  }
  return Math.max(1, count);
}

function startOfLocalDay(timestamp: number): number {
  const value = new Date(timestamp);
  value.setHours(0, 0, 0, 0);
  return value.getTime();
}

function localDayKey(timestamp: number): string {
  const date = new Date(timestamp);
  return [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

function shiftLocalDays(timestamp: number, amount: number): number {
  const value = new Date(startOfLocalDay(timestamp));
  value.setDate(value.getDate() + amount);
  return value.getTime();
}

function parseLocalDate(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  date.setHours(0, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }
  return date.getTime();
}
