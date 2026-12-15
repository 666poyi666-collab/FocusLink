import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { Play, RefreshCw, X } from 'lucide-react';
import type { DayLedgerAnalytics } from '@shared/dayLedgerAnalytics';
import { includesFocusSessionInDailyLedger } from '@shared/sessionAnalytics';
import type { DeviceSyncSessionBundle } from '@shared/sync/deviceProtocol';
import type { SyncedTask } from '@shared/sync/taskSnapshotProtocol';
import {
  buildDashboardTaskAllocation,
  largestRemainderPercentages,
  type DashboardTaskAllocation,
} from '@shared/dashboardPresentation';
import {
  readPendingDeviceSyncBundles,
  type CachedBundle,
  type PendingDeviceSyncBundle,
} from './cache';
import {
  buildMobileDashboardInRange,
  mergeMobileDashboardRecords,
  mobileCustomStatsRange,
  mobileDashboardRecordSyncLabel,
  mobileDashboardRecordSyncTone,
  mobileStatsRange,
  selectMobileDashboardLedger,
  summarizeMobileDashboardRecords,
  type MobileDashboardBundleRecord,
  type MobileDashboardLensView,
  type MobileDashboardRecord,
  type MobileHeatmapDay,
  type MobileStatsRange,
} from './dashboardModel';
import { formatDurationText, SessionLedger } from './SessionLedger';
import './dashboard-v2.css';

const RANGE_OPTIONS: ReadonlyArray<{ value: MobileStatsRange; label: string }> = [
  { value: '7d', label: '近 7 天' },
  { value: 'previous-7d', label: '上个 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: 'previous-30d', label: '上个 30 天' },
  { value: 'yesterday', label: '昨天' },
  { value: 'today', label: '今天' },
];

// 左侧长范围可横滑；右侧「昨天 / 今天」固定，不参与滚动。
const SCROLL_RANGE_OPTIONS = RANGE_OPTIONS.filter(
  (option) => option.value !== 'today' && option.value !== 'yesterday',
);
const PINNED_RANGE_OPTIONS = RANGE_OPTIONS.filter(
  (option) => option.value === 'yesterday' || option.value === 'today',
);

type DashboardRangeChoice = MobileStatsRange | 'custom';

/**
 * 环比的对象必须和用户当前看的口径同名：看今天就是“比昨天”，看近 7 天就是“比上个 7 天”。
 * 写成“比上一周期”会让人自己去猜比的是哪一段。
 */
function comparisonPeriodLabel(range: DashboardRangeChoice): string {
  switch (range) {
    case 'today':
      return '昨天';
    case 'yesterday':
      return '前天';
    case '7d':
      return '上个 7 天';
    case 'previous-7d':
      return '上上个 7 天';
    case '30d':
      return '上个 30 天';
    case 'previous-30d':
      return '上上个 30 天';
    default:
      return '上一周期';
  }
}

export type CustomQuickRange = 'this-week' | 'last-week' | 'this-month' | 'last-month';

export interface CustomQuickRangeOption {
  value: CustomQuickRange;
  label: string;
  start: string;
  end: string;
}

const CUSTOM_QUICK_RANGE_DEFS: ReadonlyArray<{ value: CustomQuickRange; label: string }> = [
  { value: 'this-week', label: '本周' },
  { value: 'last-week', label: '上周' },
  { value: 'this-month', label: '本月' },
  { value: 'last-month', label: '上月' },
];

interface DashboardTimelineRow {
  key: string;
  date: string;
  time: string;
  title: string;
  duration: string;
  origin: MobileDashboardRecord['origin'];
  syncLabel: string;
  syncTone: string;
  crossDay: boolean;
  fullRange: string | null;
}

interface DashboardTimelineGroup {
  date: string;
  rows: DashboardTimelineRow[];
}

interface DashboardHourlyRow {
  hour: number;
  activeMs: number;
  percent: number;
}

interface DashboardWeekRow {
  key: string;
  label: string;
  duration: string;
  percent: number;
  isToday: boolean;
  hasData: boolean;
}

interface DashboardViewProps {
  records: readonly CachedBundle[];
  ready: boolean;
  configured: boolean;
  lastSyncAt: number | null;
  cursor: string | null;
  tasks?: readonly SyncedTask[] | null;
  /** In-progress live/offline session projected like the desktop's sessions.analytics. */
  activeFocus?: { bundle: DeviceSyncSessionBundle; origin: 'cloud' | 'local' } | null;
  referenceNow?: number;
  /** 仅用于首屏与测试：默认统计范围；运行时仍由范围条切换。 */
  initialRange?: DashboardRangeChoice;
  /** 仅用于首屏与测试：默认视角；不传时单日=时间轴、区间=趋势。 */
  initialLens?: MobileDashboardLensView;
  /** 空态入口：切到专注页；由外壳注入，统计页自己不改导航。 */
  onStartFocus?: () => void;
  /** 空态入口：手动拉一次云端账本。手机上的历史数据只能靠这次拉取补上。 */
  onRequestSync?: () => void;
  syncBusy?: boolean;
  pendingUploadCount?: number;
}

export const DashboardView = memo(function DashboardView({
  records,
  ready,
  configured,
  lastSyncAt,
  cursor,
  activeFocus = null,
  referenceNow = Date.now(),
  initialRange = 'today',
  initialLens,
  onStartFocus,
  onRequestSync,
  syncBusy = false,
  pendingUploadCount = 0,
}: DashboardViewProps) {
  const defaultBounds = useMemo(() => mobileStatsRange('7d', referenceNow), [referenceNow]);
  // 统计页默认看今天；近 7 天 / 30 天是左侧可横滑的次级范围。
  const [range, setRange] = useState<DashboardRangeChoice>(initialRange);
  // 视角切换只换中间区块：默认单日看时间轴、区间看趋势；每个视角各自记住滚动位置。
  const [lens, setLens] = useState<MobileDashboardLensView>(
    () =>
      initialLens ??
      (initialRange === 'today' || initialRange === 'yesterday' ? 'timeline' : 'trend'),
  );
  // SSR 只有 window 桩、没有 document；用 document 判定才能既不在服务端告警，
  // 又在浏览器里于绘制前恢复滚动位置与默认视角。
  const useLensLayoutEffect = typeof document === 'undefined' ? useEffect : useLayoutEffect;
  const [customStart, setCustomStart] = useState(() => dayKey(defaultBounds.start));
  const [customEnd, setCustomEnd] = useState(() => dayKey(defaultBounds.end - 1));
  const [customSheetOpen, setCustomSheetOpen] = useState(false);
  const [draftStart, setDraftStart] = useState(() => dayKey(defaultBounds.start));
  const [draftEnd, setDraftEnd] = useState(() => dayKey(defaultBounds.end - 1));
  const [expanded, setExpanded] = useState(false);
  const [pendingRecords, setPendingRecords] = useState<readonly PendingDeviceSyncBundle[]>([]);

  // 页面会预挂载并常驻。本机结束专注时，即使没有云端响应，也要重新读取队列。
  useEffect(() => {
    let cancelled = false;
    void readPendingDeviceSyncBundles()
      .then((rows) => {
        if (!cancelled) setPendingRecords(rows);
      })
      .catch(() => {
        if (!cancelled) setPendingRecords([]);
      });
    return () => {
      cancelled = true;
    };
  }, [pendingUploadCount, records]);

  const mergedRecords = useMemo(
    () =>
      mergeMobileDashboardRecords(
        records,
        pendingRecords,
        activeFocus
          ? {
              entityId: activeFocus.bundle.session.id,
              bundle: activeFocus.bundle,
              origin: activeFocus.origin,
            }
          : null,
      ),
    [activeFocus, pendingRecords, records],
  );
  const syncSummary = useMemo(
    () => summarizeMobileDashboardRecords(mergedRecords),
    [mergedRecords],
  );
  const customBounds = useMemo(
    () => mobileCustomStatsRange(customStart, customEnd),
    [customEnd, customStart],
  );
  const draftBounds = useMemo(
    () => mobileCustomStatsRange(draftStart, draftEnd),
    [draftEnd, draftStart],
  );
  const quickRanges = useMemo(() => buildCustomQuickRanges(referenceNow), [referenceNow]);
  const bounds = useMemo(
    () =>
      range === 'custom' ? (customBounds ?? defaultBounds) : mobileStatsRange(range, referenceNow),
    [customBounds, defaultBounds, range, referenceNow],
  );
  const rangeAnalytics = useMemo(
    () => buildMobileDashboardInRange(mergedRecords, bounds, referenceNow),
    [bounds, mergedRecords, referenceNow],
  );
  // 单日与区间是两套版式：今天/昨天看当天时间轴，其余范围看每日横向条。
  const isSingleDay = range === 'today' || range === 'yesterday';
  // 自定义范围也可能只选一天；视角默认值按真实跨度判断，不只看范围类型。
  const singleDayRange = isSingleDayBounds(bounds);
  const lensRangeKey = `${range}:${dayKey(bounds.start)}:${dayKey(bounds.end)}`;
  const lensBodyRef = useRef<HTMLDivElement | null>(null);
  const lensScrollTops = useRef<Partial<Record<MobileDashboardLensView, number>>>({});
  const lensRangeKeyRef = useRef(lensRangeKey);
  useLensLayoutEffect(() => {
    if (lensRangeKeyRef.current === lensRangeKey) return;
    lensRangeKeyRef.current = lensRangeKey;
    lensScrollTops.current = {};
    const body = lensBodyRef.current;
    if (body) body.scrollTop = 0;
    setLens(singleDayRange ? 'timeline' : 'trend');
  }, [lensRangeKey, singleDayRange]);
  const selectLens = (next: MobileDashboardLensView) => {
    if (next === lens) return;
    const body = lensBodyRef.current;
    if (body) lensScrollTops.current[lens] = body.scrollTop;
    setLens(next);
  };
  // 切视角后把各自记住的滚动位置放回去；容器不重建，因此页面本身不重排。
  // 用 layout effect 在绘制前恢复，避免先看到上一视角的滚动偏移再跳回。
  useLensLayoutEffect(() => {
    const body = lensBodyRef.current;
    if (!body) return;
    body.scrollTop = lensScrollTops.current[lens] ?? 0;
  }, [lens]);
  const lensOptions = [
    { value: 'timeline', label: '时间轴' },
    { value: 'hourly', label: '小时' },
    { value: 'tasks', label: '任务' },
    { value: 'pauses', label: '暂停' },
    { value: 'trend', label: singleDayRange ? '对比' : '趋势' },
  ] as const satisfies ReadonlyArray<{ value: MobileDashboardLensView; label: string }>;
  const activeLensLabel = lensOptions.find((option) => option.value === lens)?.label ?? '时间轴';
  // 首屏与时间轴跟随「所选那一天」：选了昨天就应当看到昨天的结论，
  // 而不是永远钉在今天。多日范围（近 7 天 / 自定义）仍以今天为结论。
  const todayBounds = useMemo(
    () => resolveFocusDayBounds(range, bounds, referenceNow),
    [bounds, range, referenceNow],
  );
  const todayAnalytics = useMemo(
    () => buildMobileDashboardInRange(mergedRecords, todayBounds, referenceNow),
    [mergedRecords, referenceNow, todayBounds],
  );
  const {
    label: activeDayLabel,
    word: activeDayWord,
    title: activeDayTitle,
  } = resolveFocusDayLabels(range);
  // 「更多」里的数字是范围口径，必须自己带范围词，否则会和首屏的「今日空档」同屏矛盾。
  const rangeLabel = RANGE_OPTIONS.find((option) => option.value === range)?.label ?? '自定义';
  const selectedLedger = useMemo(
    () => selectMobileDashboardLedger(rangeAnalytics.dayLedgers, null),
    [rangeAnalytics.dayLedgers],
  );
  const analytics = rangeAnalytics;
  const dashboardFocus = analytics.totals.focusMs + analytics.totals.estimatedFocusMs;
  const dashboardPause = analytics.totals.pauseMs + analytics.totals.estimatedPauseMs;
  const todayFocusMs = todayAnalytics.totals.focusMs + todayAnalytics.totals.estimatedFocusMs;
  const todayGapMs = todayAnalytics.totals.gapMs;
  const [focusRate, pauseRate, gapRate] = largestRemainderPercentages([
    dashboardFocus,
    dashboardPause,
    analytics.totals.gapMs,
  ]);
  const taskAllocation = useMemo(
    () => buildDashboardTaskAllocation(analytics.tasks, dashboardFocus, 6),
    [analytics.tasks, dashboardFocus],
  );
  const todayTaskAllocation = useMemo(
    () => buildDashboardTaskAllocation(todayAnalytics.tasks, todayFocusMs, 6),
    [todayAnalytics.tasks, todayFocusMs],
  );
  const activeTaskAllocation = isSingleDay ? todayTaskAllocation : taskAllocation;
  const heroFocusMs = isSingleDay ? todayFocusMs : dashboardFocus;
  const heroGapMs = isSingleDay ? todayGapMs : analytics.totals.gapMs;
  const heroValueText = formatDurationText(heroFocusMs, { seconds: true });
  // 392px 上大数字必须在 40–56px 内按字符宽度降级；中文按 1 个宽度、数字按 0.62 估算。
  const heroValueDensity = resolveHeroValueDensity(heroValueText);
  const heroLabel = isSingleDay ? activeDayLabel : rangeLabel;
  const hasFocusData = dashboardFocus > 0 || dashboardPause > 0 || analytics.activeDays > 0;

  const todayKey = dayKey(referenceNow);
  const todayFocusBySession = useMemo(
    () =>
      new Map(
        todayAnalytics.sessionActive
          .filter(({ activeMs }) => activeMs > 0)
          .map(({ sessionId, activeMs }) => [sessionId, activeMs]),
      ),
    [todayAnalytics.sessionActive],
  );
  const todaySessionCount = todayFocusBySession.size;
  const todayLongestMs = useMemo(
    () =>
      todayAnalytics.sessionActive.reduce(
        (longest, { activeMs }) => Math.max(longest, activeMs),
        0,
      ),
    [todayAnalytics.sessionActive],
  );
  const rangeSessionCount = useMemo(
    () => analytics.sessionActive.filter(({ activeMs }) => activeMs > 0).length,
    [analytics.sessionActive],
  );
  const rangeLongestMs = useMemo(
    () => analytics.sessionActive.reduce((longest, { activeMs }) => Math.max(longest, activeMs), 0),
    [analytics.sessionActive],
  );
  const heroSessionCount = isSingleDay ? todaySessionCount : rangeSessionCount;
  const heroLongestMs = isSingleDay ? todayLongestMs : rangeLongestMs;
  const timelineRows = useMemo<DashboardTimelineRow[]>(() => {
    const recordsBySession = new Map(
      mergedRecords.map((record) => [record.bundle.session.id, record] as const),
    );
    return analytics.daySlices
      .filter((slice) => slice.activeMs > 0)
      .sort((left, right) => left.start - right.start)
      .map((slice) => {
        const record = recordsBySession.get(slice.sessionId);
        const fallbackTitle =
          slice.segments.find((segment) => segment.title?.trim())?.title?.trim() ?? '未命名专注';
        const fullEnd = slice.fullEnd ?? referenceNow;
        return {
          key: `${slice.sessionId}:${slice.date}`,
          date: slice.date,
          time: formatTimelineTime(slice.start, slice.end, slice.activeMs),
          title: record ? sessionTaskTitle(record) : fallbackTitle,
          duration: formatDurationText(slice.activeMs),
          origin: record?.origin ?? 'cloud',
          syncLabel: record ? mobileDashboardRecordSyncLabel(record) : '已同步',
          syncTone: record ? mobileDashboardRecordSyncTone(record) : 'synced',
          crossDay: slice.crossDay,
          fullRange: slice.crossDay
            ? `${formatClock(slice.fullStart)}–${formatClock(fullEnd)}`
            : null,
        };
      });
  }, [analytics.daySlices, mergedRecords, referenceNow]);
  const timelineGroups = useMemo<DashboardTimelineGroup[]>(() => {
    const groups: DashboardTimelineGroup[] = [];
    for (const row of timelineRows) {
      const last = groups.at(-1);
      if (last?.date === row.date) last.rows.push(row);
      else groups.push({ date: row.date, rows: [row] });
    }
    return groups;
  }, [timelineRows]);
  const hourlyRows = useMemo<DashboardHourlyRow[]>(() => {
    const maxActive = Math.max(1, ...analytics.hourly.map((row) => row.activeMs));
    return analytics.hourly.map(({ hour, activeMs }) => ({
      hour,
      activeMs,
      percent: activeMs > 0 ? Math.max(2, Math.round((activeMs / maxActive) * 100)) : 0,
    }));
  }, [analytics.hourly]);
  const hourlyActiveMs = useMemo(
    () => analytics.hourly.reduce((total, row) => total + row.activeMs, 0),
    [analytics.hourly],
  );
  const peakHourlyRow = hourlyRows.reduce(
    (peak, row) => (row.activeMs > peak.activeMs ? row : peak),
    hourlyRows[0],
  );
  const currentHour = new Date(referenceNow).getHours();
  const currentHourVisible = referenceNow >= bounds.start && referenceNow < bounds.end;
  const pauseSummary = analytics.pauseSummary;
  const pauseWindowMs = Math.max(1, bounds.end - bounds.start);
  const pauseSegments = useMemo(
    () =>
      pauseSummary.items.map((item) => {
        const left = Math.max(
          0,
          Math.min(100, ((item.start - bounds.start) / pauseWindowMs) * 100),
        );
        const width = Math.max(0.6, (item.durationMs / pauseWindowMs) * 100);
        return { ...item, left, width };
      }),
    [bounds.start, pauseSummary.items, pauseWindowMs],
  );
  const comparison = analytics.comparison;
  const comparisonMaxMs = Math.max(heroFocusMs, comparison.previousActiveMs, 1);
  const comparisonCurrentPercent =
    heroFocusMs > 0 ? Math.max(2, Math.round((heroFocusMs / comparisonMaxMs) * 100)) : 0;
  const comparisonPreviousPercent =
    comparison.previousActiveMs > 0
      ? Math.max(2, Math.round((comparison.previousActiveMs / comparisonMaxMs) * 100))
      : 0;
  const comparisonTone =
    comparison.previousActiveMs === 0
      ? 'flat'
      : comparison.deltaMs > 0
        ? 'up'
        : comparison.deltaMs < 0
          ? 'down'
          : 'flat';
  const weekRows = useMemo<DashboardWeekRow[]>(() => {
    const days = analytics.daily;
    const maxFocus = Math.max(1, ...days.map((day) => day.activeMs));
    const weekdayLabels = days.length <= 7;
    return days.map(({ date, activeMs: focusMs }) => {
      const percent = focusMs > 0 ? Math.max(2, Math.round((focusMs / maxFocus) * 100)) : 0;
      return {
        key: date,
        label: weekdayLabels ? `周${formatWeekdayShort(date)}` : formatShortDate(date),
        duration: focusMs > 0 ? formatDurationText(focusMs, { seconds: true }) : '—',
        percent,
        isToday: date === todayKey,
        hasData: focusMs > 0,
      };
    });
  }, [analytics.daily, todayKey]);
  const visibleRecords = useMemo(() => {
    const dayFocus =
      rangeAnalytics.daily.length === 1
        ? new Map(
            rangeAnalytics.sessionActive.map(({ sessionId, activeMs }) => [sessionId, activeMs]),
          )
        : null;
    return mergedRecords.filter(
      (record) =>
        sessionOverlaps(record, bounds) &&
        (dayFocus === null ||
          includesFocusSessionInDailyLedger(record.bundle.session, dayFocus.get(record.entityId))),
    );
  }, [bounds, mergedRecords, rangeAnalytics.daily.length, rangeAnalytics.sessionActive]);
  // SessionLedger 是既有云端账本组件，只读 entityId/bundle/版本号；本机记录补 0 版本参与展示。
  const sessionLedgerRecords = useMemo<CachedBundle[]>(
    () =>
      visibleRecords.map((record) => ({
        entityId: record.entityId,
        revision: record.revision,
        changeSeq: record.changeSeq,
        sourceDeviceId: record.sourceDeviceId ?? 'local',
        bundle: record.bundle,
      })),
    [visibleRecords],
  );
  const pauseIntervalCount = useMemo(
    () =>
      analytics.dayLedgers.reduce(
        (total, ledger) => total + ledger.intervals.filter((item) => item.kind === 'pause').length,
        0,
      ),
    [analytics.dayLedgers],
  );
  const gapSegmentCount = useMemo(
    () => analytics.dayLedgers.reduce((total, ledger) => total + ledger.gaps.length, 0),
    [analytics.dayLedgers],
  );
  const topTask = activeTaskAllocation.items[0];
  const localStates = [
    syncSummary.pending > 0 ? `未同步 ${syncSummary.pending}` : null,
    syncSummary.uploading > 0 ? `上传中 ${syncSummary.uploading}` : null,
    syncSummary.retry > 0 ? `待重试 ${syncSummary.retry}` : null,
    syncSummary.conflict > 0 ? `同步冲突 ${syncSummary.conflict}` : null,
    syncSummary.rejected > 0 ? `同步失败 ${syncSummary.rejected}` : null,
  ].filter((item): item is string => item !== null);
  const localLine =
    syncSummary.local > 0
      ? `本机 ${syncSummary.local} 段 · ${localStates.length > 0 ? localStates.join(' · ') : '未同步'} · 只在本机`
      : null;
  const allEmpty = mergedRecords.length === 0;
  /* 范围空、但账本里有更早的记录时，必须把「最近一条在哪天」说出来（v1.12.2）。
     只写「这个时间范围内没有记录」会把用户推向「手机坏了」的结论，
     而真实原因是这台手机拿到的账本比电脑晚。 */
  const latestRecordAt = useMemo(() => {
    let latest = 0;
    for (const record of mergedRecords) {
      const session = record.bundle.session;
      const endedAt = session.endedAt ?? session.startedAt + Math.max(1, session.wallElapsedMs);
      if (endedAt > latest) latest = endedAt;
    }
    return latest > 0 ? latest : null;
  }, [mergedRecords]);
  /* 数据来源与新鲜度必须写在页面上（v1.12.2）。
     手机读的是「云端已确认账本 + 本机待上传队列」，电脑上读的是本机 SQLite。
     两边数字对不上时，用户需要知道**自己在看哪一份、截至什么时候** ——
     否则只会得出「手机不准」的结论，而真正的原因可能是电脑上刚做完的那段还没传上去。
     统计口径已经在 buildMobileDashboardInRange 里与桌面端统一到同一个内核，
     这里补上的是剩余那一半：把时间差说清楚。 */
  const freshnessLine = useMemo(() => {
    if (!configured) return '未连接云同步 · 只统计这台手机上的记录';
    if (lastSyncAt === null || lastSyncAt <= 0) return '云端账本尚未同步过';
    return `云端账本截至 ${formatClock(lastSyncAt)}`;
  }, [configured, lastSyncAt]);
  const hasUnsyncedLocal = syncSummary.local > 0;

  const openCustomSheet = () => {
    if (range === 'custom') {
      setDraftStart(customStart);
      setDraftEnd(customEnd);
    } else {
      // 从当前范围进入时先带入当前区间，避免用户每次从 7 天前重新选。
      setDraftStart(dayKey(bounds.start));
      setDraftEnd(dayKey(bounds.end - 1));
    }
    setCustomSheetOpen(true);
  };

  const updateDraftStart = (value: string) => {
    setDraftStart(value);
    if (value && draftEnd && value > draftEnd) setDraftEnd(value);
  };

  const updateDraftEnd = (value: string) => {
    setDraftEnd(value);
    if (value && draftStart && value < draftStart) setDraftStart(value);
  };

  const applyCustomRange = () => {
    if (draftBounds === null) return;
    setCustomStart(draftStart);
    setCustomEnd(draftEnd);
    setRange('custom');
    setCustomSheetOpen(false);
  };

  // 清除自定义范围 = 回到默认的今天，并把草稿收回到今天，避免下次打开还带着旧区间。
  const clearCustomRange = () => {
    const today = dayKey(referenceNow);
    setCustomStart(today);
    setCustomEnd(today);
    setDraftStart(today);
    setDraftEnd(today);
    setRange('today');
    setCustomSheetOpen(false);
  };

  return (
    <section className="dashboard-view view-surface" aria-labelledby="mobile-dashboard-title">
      {/* 顶栏已经给出「统计」页面标题，这里只保留无障碍名称，避免同一标题重复两次。 */}
      <h2 id="mobile-dashboard-title" className="sr-only">
        时间账本
      </h2>

      {/* 范围条是整页唯一的 sticky 元素：左侧长范围横滑，右侧「昨天 / 今天」固定。 */}
      <div className="dashboard-range-bar">
        <p className="sr-only">{formatRangeCaption(bounds)}</p>
        <div className="dashboard-range-row">
          <div className="dashboard-tabs" role="group" aria-label="统计范围">
            {SCROLL_RANGE_OPTIONS.map((option) => (
              <button
                type="button"
                key={option.value}
                className={range === option.value ? 'is-active' : ''}
                aria-pressed={range === option.value}
                onClick={() => setRange(option.value)}
              >
                {option.label}
              </button>
            ))}
            <button
              type="button"
              className={`dashboard-custom-range-trigger ${range === 'custom' ? 'is-active' : ''}`}
              aria-pressed={range === 'custom'}
              aria-haspopup="dialog"
              aria-expanded={customSheetOpen}
              onClick={openCustomSheet}
            >
              自定义
            </button>
          </div>
          <div className="dashboard-range-pinned" role="group" aria-label="单日范围">
            {PINNED_RANGE_OPTIONS.map((option) => (
              <button
                type="button"
                key={option.value}
                className={`dashboard-range-pinned-button ${range === option.value ? 'is-active' : ''}`}
                aria-pressed={range === option.value}
                onClick={() => setRange(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
        {/* 数据截至时间常驻在范围条下方：切范围不会让它消失，
            因为它描述的是整份账本的新鲜度而不是当前范围。 */}
        <p
          className={`dashboard-freshness${hasUnsyncedLocal ? ' has-local' : ''}`}
          role="status"
          aria-label={`数据来源：${freshnessLine}${localLine ? `；${localLine}` : ''}`}
        >
          {freshnessLine}
        </p>
      </div>

      {!ready ? (
        <DashboardSkeleton />
      ) : allEmpty ? (
        <DashboardEmptyState
          title="还没有任何专注记录"
          hint={
            configured
              ? '今天做了什么、每个任务花了多久都会记在这里。'
              : '还没连接云端账本。连上以后，电脑上的记录会自动出现在这里。'
          }
          onStartFocus={onStartFocus}
          onRequestSync={configured ? onRequestSync : undefined}
          syncBusy={syncBusy}
        />
      ) : !hasFocusData ? (
        <DashboardEmptyState
          title="这个时间范围里没有结束的专注"
          hint={
            latestRecordAt !== null
              ? `最近一条记录是 ${formatMonthDay(dayKey(latestRecordAt))}（${Math.max(0, Math.floor((referenceNow - latestRecordAt) / 86_400_000))} 天前）。换一个范围查看。`
              : '换一个范围，或者现在开始一次专注。'
          }
          onStartFocus={onStartFocus}
          onRequestSync={configured ? onRequestSync : undefined}
          syncBusy={syncBusy}
        />
      ) : (
        <>
          {/* 单日与区间共用同一张英雄卡：数字口径由 isSingleDay 决定。 */}
          <section className="dashboard-hero-v3" aria-label={`${heroLabel}专注概览`}>
            <div className="dashboard-hero-main">
              <div className="dashboard-hero-copy">
                <p className="dashboard-hero-eyebrow">{heroLabel}</p>
                <strong className="dashboard-hero-value" data-density={heroValueDensity}>
                  {heroValueText}
                </strong>
                {localLine && <p className="dashboard-local-line">{localLine}</p>}
              </div>
            </div>
            <dl className="dashboard-hero-metrics">
              <div>
                <dt>次数</dt>
                <dd>{`${heroSessionCount} 次`}</dd>
              </div>
              <div>
                <dt>最长</dt>
                <dd>{formatDurationText(heroLongestMs, { seconds: true })}</dd>
              </div>
              <div>
                <dt>空档</dt>
                <dd>{formatDurationText(heroGapMs, { seconds: true })}</dd>
              </div>
            </dl>
            <p className="dashboard-hero-comparison" data-tone={comparisonTone}>
              {comparison.previousActiveMs === 0 ? (
                <span>{comparisonPeriodLabel(range)}无记录</span>
              ) : (
                <>
                  <span>
                    {comparison.deltaMs === 0
                      ? `与${comparisonPeriodLabel(range)}持平`
                      : `比${comparisonPeriodLabel(range)} ${formatSignedDuration(comparison.deltaMs)}`}
                  </span>
                  {comparison.deltaRatio !== null && (
                    <small>{formatSignedRatio(comparison.deltaRatio)}</small>
                  )}
                </>
              )}
            </p>
          </section>

          {/* 30 天热力条常驻在概览下方：它是范围的背景，不随视角切换搬走。 */}
          <section className="dashboard-heatmap" aria-labelledby="dashboard-heatmap-title">
            <header className="dashboard-heatmap-head">
              <h3 id="dashboard-heatmap-title">近 30 天</h3>
              <span className="dashboard-heatmap-streak">
                {analytics.streak > 0 ? `连续 ${analytics.streak} 天` : '还没有连续记录'}
              </span>
            </header>
            <div className="dashboard-heatmap-row" aria-hidden="true">
              {analytics.heatmap.map((day: MobileHeatmapDay) => (
                <i
                  key={day.date}
                  className="dashboard-heatmap-cell"
                  data-level={day.level}
                  data-in-range={day.inRange ? 'true' : 'false'}
                />
              ))}
            </div>
            <ul className="sr-only" aria-label="近 30 天每日专注">
              {analytics.heatmap.map((day: MobileHeatmapDay) => (
                <li key={`heatmap-sr-${day.date}`}>
                  {`${formatFullDate(day.date)} ${day.activeMs > 0 ? formatDurationText(day.activeMs) : '无记录'}${day.inRange ? '' : '（范围外）'}`}
                </li>
              ))}
            </ul>
          </section>

          {/* 视角栏只控制中间区块：概览、热力、更多与账本都不参与切换。 */}
          <section className="dashboard-lens" aria-label="统计视角">
            <div className="dashboard-lens-bar" role="group" aria-label="统计视角">
              {lensOptions.map((option) => (
                <button
                  type="button"
                  key={option.value}
                  className={lens === option.value ? 'is-active' : ''}
                  aria-pressed={lens === option.value}
                  aria-controls="dashboard-lens-panel"
                  onClick={() => selectLens(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <div
              id="dashboard-lens-panel"
              className="dashboard-lens-panel"
              role="region"
              aria-label={`${activeLensLabel}视角`}
            >
              <div
                className="dashboard-lens-body"
                ref={lensBodyRef}
                data-lens={lens}
                onScroll={(event) => {
                  lensScrollTops.current[lens] = event.currentTarget.scrollTop;
                }}
              >
                <div className="dashboard-lens-fade" key={lens}>
                  {lens === 'timeline' && (
                    <section
                      className="dashboard-today-timeline"
                      aria-labelledby="dashboard-lens-title"
                    >
                      <AnalyticsHeading
                        id="dashboard-lens-title"
                        kicker={singleDayRange ? '单日时间轴' : '区间时间轴'}
                        title={
                          isSingleDay ? activeDayTitle : singleDayRange ? '当天做了什么' : '时间轴'
                        }
                        detail={`${singleDayRange && isSingleDay ? activeDayWord : rangeLabel} ${timelineRows.length} 段 · ${formatDurationText(heroFocusMs)}`}
                      />
                      {timelineRows.length > 0 ? (
                        <>
                          <ol className="dashboard-timeline-list">
                            {timelineGroups.flatMap((group) => [
                              !singleDayRange ? (
                                <li className="dashboard-timeline-day" key={`day-${group.date}`}>
                                  {formatFullDate(group.date)}
                                </li>
                              ) : null,
                              ...group.rows.map((row) => (
                                <li
                                  className="dashboard-timeline-row"
                                  data-crossday={row.crossDay ? 'true' : undefined}
                                  key={row.key}
                                >
                                  <time className="dashboard-timeline-time">{row.time}</time>
                                  <span className="dashboard-timeline-marker" aria-hidden="true" />
                                  <span className="dashboard-timeline-copy">
                                    <strong>{row.title}</strong>
                                    <span className="dashboard-timeline-meta">
                                      {row.origin === 'local' && (
                                        <small
                                          className="dashboard-timeline-sync"
                                          data-sync={row.syncTone}
                                        >
                                          {row.syncLabel}
                                        </small>
                                      )}
                                      {row.crossDay && (
                                        <small
                                          className="dashboard-timeline-crossday"
                                          aria-label={`跨天，完整时段 ${row.fullRange}`}
                                        >
                                          跨天
                                        </small>
                                      )}
                                    </span>
                                    {row.crossDay && row.fullRange && (
                                      <small className="dashboard-timeline-full">
                                        {`完整 ${row.fullRange}`}
                                      </small>
                                    )}
                                  </span>
                                  <span className="dashboard-timeline-duration">
                                    {row.duration}
                                  </span>
                                </li>
                              )),
                            ])}
                          </ol>
                          {timelineRows.length > 3 && (
                            <p className="dashboard-timeline-more">
                              {`共 ${timelineRows.length} 段 · 上下滑动`}
                            </p>
                          )}
                        </>
                      ) : (
                        <InlineEmpty>这个范围还没有专注记录。</InlineEmpty>
                      )}
                    </section>
                  )}

                  {lens === 'trend' && !singleDayRange && (
                    <section className="dashboard-week" aria-labelledby="dashboard-week-title">
                      <AnalyticsHeading
                        id="dashboard-week-title"
                        kicker="趋势"
                        title="每日专注"
                        detail={`${rangeLabel} · ${weekRows.length} 天`}
                      />
                      <ol className="dashboard-week-list">
                        {weekRows.map((row) => (
                          <li
                            className={`dashboard-week-row ${row.isToday ? 'is-today' : ''} ${row.hasData ? 'has-data' : 'is-empty'}`}
                            key={row.key}
                          >
                            <span className="dashboard-week-day">{row.label}</span>
                            <span className="dashboard-week-track" aria-hidden="true">
                              <i
                                className="dashboard-week-bar"
                                style={{ width: `${row.percent}%` }}
                              />
                            </span>
                            <span className="dashboard-week-duration">{row.duration}</span>
                          </li>
                        ))}
                      </ol>
                      {weekRows.length > 7 && (
                        <p className="dashboard-timeline-more">
                          {`共 ${weekRows.length} 天 · 上下滑动`}
                        </p>
                      )}
                    </section>
                  )}

                  {lens === 'tasks' && (
                    <section
                      className="dashboard-task-composition"
                      aria-labelledby="dashboard-task-allocation-title"
                    >
                      <AnalyticsHeading
                        id="dashboard-task-allocation-title"
                        kicker="任务构成"
                        title={
                          isSingleDay
                            ? `${activeDayWord}任务投入`
                            : singleDayRange
                              ? '当天任务投入'
                              : '任务投入'
                        }
                        detail="按投入从多到少 · 已关联 / 未关联 / 旧记录"
                      />
                      <MobileTaskAllocation allocation={activeTaskAllocation} />
                    </section>
                  )}

                  {lens === 'pauses' && (
                    <section className="dashboard-pauses" aria-labelledby="dashboard-pauses-title">
                      <AnalyticsHeading
                        id="dashboard-pauses-title"
                        kicker="暂停"
                        title="暂停分布"
                        detail={`${rangeLabel} · ${pauseSummary.count} 次`}
                      />
                      <dl className="dashboard-pause-metrics" aria-label="暂停读数">
                        <div>
                          <dt>次数</dt>
                          <dd>{`${pauseSummary.count} 次`}</dd>
                        </div>
                        <div>
                          <dt>总时长</dt>
                          <dd>{formatDurationText(pauseSummary.totalMs)}</dd>
                        </div>
                        <div>
                          <dt>最长一次</dt>
                          <dd>{formatDurationText(pauseSummary.longestMs)}</dd>
                        </div>
                      </dl>
                      {pauseSummary.items.length > 0 ? (
                        <>
                          <div
                            className="dashboard-pause-track"
                            role="img"
                            aria-label={`暂停分布：共 ${pauseSummary.count} 次，总时长 ${formatDurationText(pauseSummary.totalMs)}`}
                          >
                            {pauseSegments.map((item, index) => (
                              <i
                                key={`pause-segment-${index}`}
                                className="dashboard-pause-segment"
                                style={{ left: `${item.left}%`, width: `${item.width}%` }}
                                title={`${formatPauseWindow(item.start, item.end, singleDayRange)} ${formatDurationText(item.durationMs)}`}
                              />
                            ))}
                          </div>
                          <p className="dashboard-pause-caption">
                            {`平均每次 ${formatDurationText(pauseSummary.averageMs)}；横条按时间顺序标出每次暂停的位置。`}
                          </p>
                          <ol className="dashboard-pause-list">
                            {pauseSummary.items.map((item, index) => (
                              <li key={`pause-row-${index}`}>
                                <time>
                                  {formatPauseWindow(item.start, item.end, singleDayRange)}
                                </time>
                                <span>{formatDurationText(item.durationMs)}</span>
                              </li>
                            ))}
                          </ol>
                        </>
                      ) : (
                        <InlineEmpty>这个范围没有暂停记录。</InlineEmpty>
                      )}
                    </section>
                  )}

                  {lens === 'hourly' && (
                    <section className="dashboard-hourly" aria-labelledby="dashboard-hourly-title">
                      <AnalyticsHeading
                        id="dashboard-hourly-title"
                        kicker="小时"
                        title="小时分布"
                        detail={
                          currentHourVisible
                            ? `${rangeLabel} · 当前小时高亮`
                            : `${rangeLabel} · 24 小时`
                        }
                      />
                      <ol
                        className="dashboard-hourly-chart"
                        role="img"
                        aria-label={`24 小时专注分布，峰值 ${formatDurationText(peakHourlyRow.activeMs)}，在 ${peakHourlyRow.hour} 时`}
                      >
                        {hourlyRows.map((row) => (
                          <li
                            key={row.hour}
                            className={`dashboard-hourly-column ${
                              currentHourVisible && row.hour === currentHour ? 'is-current' : ''
                            }`}
                            aria-hidden="true"
                          >
                            <i
                              className="dashboard-hourly-bar"
                              style={{ height: `${row.percent}%` }}
                            />
                          </li>
                        ))}
                      </ol>
                      <div className="dashboard-hourly-axis" aria-hidden="true">
                        <span>0 时</span>
                        <span>6 时</span>
                        <span>12 时</span>
                        <span>18 时</span>
                        <span>24 时</span>
                      </div>
                      <p className="dashboard-hourly-caption">
                        {hourlyActiveMs > 0
                          ? `峰值 ${formatDurationText(peakHourlyRow.activeMs)} · ${peakHourlyRow.hour} 时`
                          : '这个范围没有按小时分布的专注。'}
                      </p>
                      <ul className="sr-only" aria-label="逐小时专注">
                        {hourlyRows
                          .filter((row) => row.activeMs > 0)
                          .map((row) => (
                            <li key={`hour-sr-${row.hour}`}>
                              {`${row.hour} 时 ${formatDurationText(row.activeMs)}`}
                            </li>
                          ))}
                      </ul>
                    </section>
                  )}

                  {lens === 'trend' && singleDayRange && (
                    <section
                      className="dashboard-compare"
                      aria-labelledby="dashboard-compare-title"
                    >
                      <AnalyticsHeading
                        id="dashboard-compare-title"
                        kicker="环比"
                        title="与上一周期对比"
                        detail={
                          comparison.previousActiveMs === 0
                            ? '上一周期无记录'
                            : `${formatSignedDuration(comparison.deltaMs)} · ${formatSignedRatio(comparison.deltaRatio ?? 0)}`
                        }
                      />
                      <p className="dashboard-compare-delta" data-tone={comparisonTone}>
                        {comparison.previousActiveMs === 0 ? (
                          <span>上一周期无记录</span>
                        ) : (
                          <>
                            <strong>{formatSignedDuration(comparison.deltaMs)}</strong>
                            <span>{formatSignedRatio(comparison.deltaRatio ?? 0)}</span>
                          </>
                        )}
                      </p>
                      <div className="dashboard-compare-rows">
                        <div className="dashboard-compare-row is-current">
                          <span className="dashboard-compare-label">本周期</span>
                          <span className="dashboard-compare-track" aria-hidden="true">
                            <i style={{ width: `${comparisonCurrentPercent}%` }} />
                          </span>
                          <strong>{formatDurationText(heroFocusMs)}</strong>
                        </div>
                        <div className="dashboard-compare-row">
                          <span className="dashboard-compare-label">上一周期</span>
                          <span className="dashboard-compare-track" aria-hidden="true">
                            <i style={{ width: `${comparisonPreviousPercent}%` }} />
                          </span>
                          <strong>{formatDurationText(comparison.previousActiveMs)}</strong>
                        </div>
                      </div>
                      <p className="dashboard-compare-caption">
                        上一周期是紧邻的等长区间；当前窗口还没结束时，对比会显得偏低。
                      </p>
                    </section>
                  )}
                </div>
              </div>
            </div>
          </section>

          {/* 「更多」默认收起，只露出三行摘要；展开后复用原来的任务/空档/时间构成。 */}
          <section className="dashboard-fold" aria-labelledby="dashboard-fold-title">
            <button
              type="button"
              className="dashboard-fold-toggle"
              aria-expanded={expanded}
              aria-controls="dashboard-fold-panel"
              onClick={() => setExpanded((value) => !value)}
            >
              <span id="dashboard-fold-title">更多</span>
              <span className="dashboard-fold-toggle-hint">
                {expanded ? '收起明细' : `${rangeLabel} · 暂停 / 空档 / 时间构成`}
              </span>
            </button>
            <dl className="dashboard-fold-summary">
              <div>
                <dt>任务投入</dt>
                <dd>{topTask ? `${topTask.title} ${topTask.share}%` : '暂无任务'}</dd>
              </div>
              <div>
                <dt>空档明细</dt>
                <dd>{`${gapSegmentCount} 段 · ${formatDurationText(analytics.totals.gapMs)}`}</dd>
              </div>
              <div>
                <dt>时间构成</dt>
                <dd>{`专注 ${focusRate}% · 暂停 ${pauseRate}% · 空档 ${gapRate}%`}</dd>
              </div>
            </dl>
            <div id="dashboard-fold-panel" className="dashboard-fold-panel" hidden={!expanded}>
              <section className="dashboard-subsection" aria-labelledby="dashboard-pause-gap-title">
                <AnalyticsHeading
                  id="dashboard-pause-gap-title"
                  kicker="时间去向"
                  title="暂停与空档"
                  detail="专注以外的时间去哪了"
                />
                <div className="dashboard-summary" aria-label="暂停与空档读数">
                  <div className="dashboard-summary-item">
                    <strong>{formatDurationText(dashboardPause)}</strong>
                    <span>暂停损耗</span>
                  </div>
                  <div className="dashboard-summary-item">
                    <strong>{`${pauseIntervalCount} 次`}</strong>
                    <span>暂停次数</span>
                  </div>
                  <div className="dashboard-summary-item">
                    <strong>{formatDurationText(analytics.totals.gapMs)}</strong>
                    <span>空档时长</span>
                  </div>
                </div>
                <p className="dashboard-ledger-caption">
                  {`本范围共 ${gapSegmentCount} 段空档：两轮专注之间既没计时也没暂停的时间；没开应用、睡觉的时间不算空档。`}
                </p>
              </section>
              <GapLedger ledger={selectedLedger} />
              <MobileTimeBudget
                focusRate={focusRate}
                pauseRate={pauseRate}
                gapRate={gapRate}
                estimated={analytics.estimated}
              />
            </div>
          </section>

          {/* 保留逐条账本作为最后的原始明细；它必须排在页面所有摘要文案之后。 */}
          <details className="dashboard-ledger-drawer">
            <summary className="dashboard-ledger-summary">
              <span>逐条账本</span>
              <span className="dashboard-ledger-summary-meta">
                {`${visibleRecords.length} 条`}
                <i aria-hidden="true">▾</i>
              </span>
            </summary>
            <SessionLedger
              records={sessionLedgerRecords}
              ready={ready}
              configured={configured}
              lastSyncAt={lastSyncAt}
              cursor={cursor}
              showSummary={false}
              scopeLabel={formatRangeLabel(bounds.start, bounds.end, range)}
            />
          </details>
        </>
      )}

      {customSheetOpen && (
        <CustomRangeSheet
          start={draftStart}
          end={draftEnd}
          maxDate={dayKey(referenceNow)}
          quickRanges={quickRanges}
          invalid={draftBounds === null}
          onStartChange={updateDraftStart}
          onEndChange={updateDraftEnd}
          onQuickRange={(start, end) => {
            setDraftStart(start);
            setDraftEnd(end);
          }}
          onApply={applyCustomRange}
          onClear={clearCustomRange}
          onClose={() => setCustomSheetOpen(false)}
        />
      )}
    </section>
  );
});

export interface CustomRangeSheetProps {
  start: string;
  end: string;
  maxDate: string;
  quickRanges: readonly CustomQuickRangeOption[];
  invalid: boolean;
  onStartChange: (value: string) => void;
  onEndChange: (value: string) => void;
  onQuickRange: (start: string, end: string) => void;
  onApply: () => void;
  onClear: () => void;
  onClose: () => void;
}

/**
 * 自定义范围只在底部 sheet 里编辑：快捷范围 + 起止日期 + 应用/清除。
 * 打开时自动聚焦第一个日期输入，Escape 或点遮罩关闭并把焦点还给触发按钮。
 */
export function CustomRangeSheet({
  start,
  end,
  maxDate,
  quickRanges,
  invalid,
  onStartChange,
  onEndChange,
  onQuickRange,
  onApply,
  onClear,
  onClose,
}: CustomRangeSheetProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.querySelector<HTMLInputElement>('input')?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      // 模态 sheet 内循环 Tab，避免键盘焦点落到背后的范围条或账本上。
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>('button, input, [tabindex]:not([tabindex="-1"])'),
      ).filter((element) => !element.hasAttribute('disabled'));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      previous?.focus();
    };
  }, []);

  const bounds = mobileCustomStatsRange(start, end);
  const summary = bounds ? formatRangeCaption(bounds) : '请选择有效的开始和结束日期。';
  const selectedQuick =
    quickRanges.find((item) => item.start === start && item.end === end)?.value ?? null;

  return (
    <>
      <button
        type="button"
        className="m-sheet-scrim dashboard-custom-scrim"
        aria-label="关闭自定义范围"
        onClick={onClose}
      />
      <div
        className="m-sheet dashboard-custom-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dashboard-custom-sheet-title"
        aria-describedby="dashboard-custom-summary"
        ref={dialogRef}
      >
        <header className="dashboard-custom-sheet-head">
          <div className="dashboard-custom-sheet-heading">
            <span className="dashboard-custom-sheet-kicker">统计范围</span>
            <h2 id="dashboard-custom-sheet-title">自定义日期</h2>
          </div>
          <button
            type="button"
            className="dashboard-custom-sheet-close"
            aria-label="关闭"
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </button>
        </header>
        <div className="dashboard-custom-sheet-body">
          <p className="dashboard-custom-sheet-label">快捷范围</p>
          <div className="dashboard-custom-quick" role="group" aria-label="快捷范围">
            {quickRanges.map((item) => (
              <button
                type="button"
                key={item.value}
                className={selectedQuick === item.value ? 'is-active' : ''}
                aria-pressed={selectedQuick === item.value}
                onClick={() => onQuickRange(item.start, item.end)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <div className="dashboard-custom-dates">
            <label>
              <span>开始日期</span>
              <input
                type="date"
                value={start}
                max={maxDate}
                aria-invalid={invalid}
                onChange={(event) => onStartChange(event.target.value)}
              />
            </label>
            <i aria-hidden="true">至</i>
            <label>
              <span>结束日期</span>
              <input
                type="date"
                value={end}
                min={start || undefined}
                max={maxDate}
                aria-invalid={invalid}
                onChange={(event) => onEndChange(event.target.value)}
              />
            </label>
          </div>
          <p
            id="dashboard-custom-summary"
            className={`dashboard-custom-summary${invalid ? ' is-invalid' : ''}`}
            role={invalid ? 'alert' : undefined}
          >
            {summary}
          </p>
        </div>
        <footer className="dashboard-custom-sheet-actions">
          <button type="button" className="m-button-secondary" onClick={onClear}>
            清除
          </button>
          <button type="button" className="m-button-primary" disabled={invalid} onClick={onApply}>
            应用
          </button>
        </footer>
      </div>
    </>
  );
}

function DashboardEmptyState({
  title,
  hint,
  onStartFocus,
  onRequestSync,
  syncBusy = false,
}: {
  title: string;
  hint: string;
  onStartFocus?: () => void;
  onRequestSync?: () => void;
  syncBusy?: boolean;
}) {
  return (
    <div className="dashboard-empty dashboard-v2-empty" role="status">
      <p className="dashboard-empty-title">{title}</p>
      <p className="dashboard-empty-hint">{hint}</p>
      {onRequestSync && (
        <button
          type="button"
          className="m-button-secondary dashboard-sync-now"
          onClick={onRequestSync}
          disabled={syncBusy}
        >
          <RefreshCw aria-hidden="true" />
          {syncBusy ? '正在同步…' : '立即同步'}
        </button>
      )}
      {onStartFocus && (
        <button type="button" className="m-button-primary" onClick={onStartFocus}>
          <Play aria-hidden="true" />
          开始专注
        </button>
      )}
    </div>
  );
}

function InlineEmpty({ children }: { children: ReactNode }) {
  return <p className="dashboard-v2-inline-empty">{children}</p>;
}

function AnalyticsHeading({
  id,
  kicker,
  title,
  detail,
}: {
  id: string;
  kicker?: string;
  title: string;
  detail: string;
}) {
  return (
    <header className="analytics-heading dashboard-v2-heading">
      <div className="dashboard-v2-heading-main">
        {kicker && <span className="dashboard-v2-kicker">{kicker}</span>}
        <h3 id={id}>{title}</h3>
      </div>
      <span className="dashboard-v2-heading-detail">{detail}</span>
    </header>
  );
}

function GapLedger({ ledger }: { ledger: DayLedgerAnalytics | undefined }) {
  return (
    <section className="dashboard-subsection mobile-gap-ledger" aria-labelledby="mobile-gap-title">
      <AnalyticsHeading
        id="mobile-gap-title"
        kicker="精确空档"
        title="精确空档"
        detail={ledger ? `${formatFullDate(ledger.date)} · ${ledger.gaps.length} 段` : '所选日期'}
      />
      {ledger && ledger.gaps.length > 0 ? (
        <ol>
          {ledger.gaps.map((gap) => (
            <li
              key={`${gap.startedAt}-${gap.endedAt}`}
              aria-label={`${formatClock(gap.startedAt)} 至 ${formatClock(gap.endedAt)}，空档 ${formatDurationText(gap.durationMs)}`}
            >
              <time>{formatClock(gap.startedAt)}</time>
              <i aria-hidden="true" />
              <time>{formatClock(gap.endedAt)}</time>
              <strong>{formatDurationText(gap.durationMs)}</strong>
            </li>
          ))}
        </ol>
      ) : (
        <p role="status">{gapEmptyMessage(ledger)}</p>
      )}
    </section>
  );
}

function MobileTaskAllocation({ allocation }: { allocation: DashboardTaskAllocation }) {
  if (allocation.items.length === 0) {
    return <InlineEmpty>这个范围还没有可归类的任务投入。</InlineEmpty>;
  }
  return (
    <div className="mobile-task-allocation">
      <div
        className="mobile-task-allocation-track"
        role="img"
        aria-label={`任务专注时间构成，${allocation.items.map((item) => `${item.title} ${item.share}%`).join('，')}`}
      >
        {allocation.items.map((item) => (
          <i
            key={item.key}
            className={`tone-${item.tone}`}
            style={{ width: `${item.width}%`, '--allocation-alpha': item.alpha } as CSSProperties}
          />
        ))}
      </div>
      <div className="mobile-task-allocation-list">
        {allocation.items.map((item) => (
          <div className={`mobile-task-allocation-row tone-${item.tone}`} key={item.key}>
            <i style={{ '--allocation-alpha': item.alpha } as CSSProperties} />
            <strong>{item.title}</strong>
            <span>{item.share}%</span>
            <small>{formatDurationText(item.activeMs)}</small>
          </div>
        ))}
      </div>
    </div>
  );
}

function MobileTimeBudget({
  focusRate,
  pauseRate,
  gapRate,
  estimated,
}: {
  focusRate: number;
  pauseRate: number;
  gapRate: number;
  estimated: boolean;
}) {
  return (
    <section
      className="dashboard-subsection dashboard-pause-cost"
      aria-label="专注、暂停与空档时间守恒"
    >
      <header className="analytics-heading dashboard-v2-heading">
        <div className="dashboard-v2-heading-main">
          <span className="dashboard-v2-kicker">时间构成</span>
          <h3>时间构成</h3>
        </div>
        <span className="dashboard-v2-heading-detail">专注 / 暂停 / 空档</span>
      </header>
      <div
        className="mobile-pause-cost-track"
        role="img"
        aria-label={`已分类时间${estimated ? '，含估算旧记录' : ''}：专注 ${focusRate}%，暂停 ${pauseRate}%，空档 ${gapRate}%`}
      >
        <i className="focus" style={{ width: `${focusRate}%` }} />
        <i className="pause" style={{ left: `${focusRate}%`, width: `${pauseRate}%` }} />
        <i className="gap" style={{ left: `${focusRate + pauseRate}%`, width: `${gapRate}%` }} />
      </div>
      <ul className="mobile-pause-cost-legend">
        <li className="is-focus">
          <span>专注</span>
          <strong>{focusRate}%</strong>
        </li>
        <li className="is-pause">
          <span>暂停</span>
          <strong>{pauseRate}%</strong>
        </li>
        <li>
          <span>空档</span>
          <strong>{gapRate}%</strong>
        </li>
      </ul>
    </section>
  );
}

function DashboardSkeleton() {
  return (
    <div className="dashboard-skeleton" role="status" aria-live="polite">
      <span className="sr-only">正在读取统计缓存</span>
      <i />
      <i />
      <i />
    </div>
  );
}

function gapEmptyMessage(ledger: DayLedgerAnalytics | undefined): string {
  if (!ledger) return '尚无共享日账本数据。';
  if (ledger.status === 'estimated-only') return '旧记录缺少精确边界，只显示估算时长。';
  if (ledger.status === 'not-started') {
    return ledger.isToday ? '今日尚未启动，不把全天计算为空档。' : '当日没有真实专注起点。';
  }
  return '观察区间内没有空档。';
}

function sessionOverlaps(
  record: MobileDashboardBundleRecord,
  bounds: { start: number; end: number },
): boolean {
  const { session } = record.bundle;
  const end = session.endedAt ?? session.startedAt + Math.max(1, session.wallElapsedMs);
  return session.startedAt < bounds.end && end > bounds.start;
}

function sessionTaskTitle(record: MobileDashboardBundleRecord): string {
  const { session, segments } = record.bundle;
  const hasLinkedTask = Boolean(
    session.defaultTaskId || segments.some((segment) => segment.taskId),
  );
  if (!hasLinkedTask) return '自由专注';
  const title =
    session.defaultTaskTitle ??
    segments.find((segment) => segment.title)?.title ??
    segments[0]?.title ??
    null;
  return title && title.trim().length > 0 ? title.trim() : '未命名专注';
}

/**
 * 大数字按字符宽度分三档：中文算 1、数字算 0.62。
 * 392px 内容宽 360px，三档字号分别为 56 / 48 / 40 上限，保证最长时长仍不溢出。
 */
export function resolveHeroValueDensity(text: string): 'short' | 'medium' | 'long' {
  const width = Array.from(text).reduce(
    (total, char) => total + (/[0-9]/.test(char) ? 0.62 : 1),
    0,
  );
  if (width > 7.15) return 'long';
  if (width > 6.0) return 'medium';
  return 'short';
}

export function resolveCustomQuickRange(
  value: CustomQuickRange,
  now: number,
): { start: string; end: string } {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const todayKey = dayKey(today.getTime());
  switch (value) {
    case 'this-week': {
      const monday = shiftLocalDate(today, -daysSinceMonday(today));
      return { start: dayKey(monday.getTime()), end: todayKey };
    }
    case 'last-week': {
      const thisMonday = shiftLocalDate(today, -daysSinceMonday(today));
      return {
        start: dayKey(shiftLocalDate(thisMonday, -7).getTime()),
        end: dayKey(shiftLocalDate(thisMonday, -1).getTime()),
      };
    }
    case 'this-month':
      return {
        start: dayKey(new Date(today.getFullYear(), today.getMonth(), 1).getTime()),
        end: todayKey,
      };
    case 'last-month':
      return {
        start: dayKey(new Date(today.getFullYear(), today.getMonth() - 1, 1).getTime()),
        end: dayKey(new Date(today.getFullYear(), today.getMonth(), 0).getTime()),
      };
  }
}

export function buildCustomQuickRanges(now: number): CustomQuickRangeOption[] {
  return CUSTOM_QUICK_RANGE_DEFS.map(({ value, label }) => ({
    value,
    label,
    ...resolveCustomQuickRange(value, now),
  }));
}

function daysSinceMonday(date: Date): number {
  const weekday = date.getDay();
  return weekday === 0 ? 6 : weekday - 1;
}

function shiftLocalDate(date: Date, amount: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + amount);
  return next;
}

/**
 * 首屏与时间轴跟随「所选那一天」：选了昨天就该看到昨天的结论，而不是永远钉在今天。
 * 多日范围（近 7 天 / 近 30 天 / 自定义）仍以今天为结论。
 */
export function resolveFocusDayBounds(
  range: DashboardRangeChoice,
  selectedBounds: ReturnType<typeof mobileStatsRange>,
  referenceNow: number,
): ReturnType<typeof mobileStatsRange> {
  return range === 'today' || range === 'yesterday'
    ? selectedBounds
    : mobileStatsRange('today', referenceNow);
}

export function resolveFocusDayLabels(range: DashboardRangeChoice): {
  label: string;
  word: string;
  title: string;
} {
  const isYesterday = range === 'yesterday';
  return {
    label: isYesterday ? '昨天' : '今日',
    word: isYesterday ? '昨天' : '今天',
    title: isYesterday ? '昨天做了什么' : '今天做了什么',
  };
}

export function isSingleDayBounds(bounds: { start: number; end: number }): boolean {
  return dayKey(bounds.start) === dayKey(bounds.end - 1);
}

function formatSignedDuration(deltaMs: number): string {
  if (deltaMs === 0) return '持平';
  const sign = deltaMs > 0 ? '+' : '−';
  return `${sign}${formatDurationText(Math.abs(deltaMs), { seconds: true })}`;
}

function formatSignedRatio(ratio: number): string {
  const percent = Math.round(Math.abs(ratio) * 100);
  if (percent === 0) return '0%';
  return `${ratio > 0 ? '+' : '−'}${percent}%`;
}

function formatPauseWindow(start: number, end: number, singleDay: boolean): string {
  const startDate = dayKey(start);
  const endDate = dayKey(end);
  if (startDate === endDate) {
    return singleDay
      ? `${formatClock(start)}–${formatClock(end)}`
      : `${formatMonthDay(startDate)} ${formatClock(start)}–${formatClock(end)}`;
  }
  return `${formatMonthDay(startDate)} ${formatClock(start)}–${formatMonthDay(endDate)} ${formatClock(end)}`;
}

function formatRangeLabel(start: number, end: number, range: DashboardRangeChoice): string {
  if (range === 'today' || range === 'yesterday') return formatFullDate(dayKey(start));
  return `${formatMonthDay(dayKey(start))} — ${formatMonthDay(dayKey(end - 1))}`;
}

function formatRangeCaption(bounds: { start: number; end: number }): string {
  const start = dayKey(bounds.start);
  const end = dayKey(bounds.end - 1);
  if (start === end) return formatFullDate(start);
  return `${formatMonthDay(start)} — ${formatMonthDay(end)}`;
}

function formatMonthDay(date: string): string {
  return `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`;
}

/** 30 天范围的每日条只用短日期，避免“7月15日”把 12px 标签挤到换行。 */
function formatShortDate(date: string): string {
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
}

function formatWeekdayShort(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return ['日', '一', '二', '三', '四', '五', '六'][new Date(year, month - 1, day).getDay()];
}

function dayKey(timestamp: number): string {
  const date = new Date(timestamp);
  return [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** 不足一分钟的段只写开始时间，避免 `18:49–18:49` 这种看不出差别的区间。 */
function formatTimelineTime(startedAt: number, endedAt: number, durationMs: number): string {
  const start = formatClock(startedAt);
  if (durationMs < 60_000) return start;
  return `${start}–${formatClock(endedAt)}`;
}

function formatFullDate(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'long',
    day: 'numeric',
    weekday: 'short',
  }).format(new Date(year, month - 1, day));
}
