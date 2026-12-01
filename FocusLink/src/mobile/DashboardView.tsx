import { memo, useEffect, useMemo, useState, type CSSProperties, type MouseEvent } from 'react';
import { CalendarDays, Play, X } from 'lucide-react';
import type { DayLedgerAnalytics, DayLedgerInterval } from '@shared/dayLedgerAnalytics';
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
  mobileDashboardWeekRange,
  mobileStatsRange,
  mobileTimelineIntervalAt,
  resolveMobileTimelineTasks,
  selectMobileDashboardLedger,
  summarizeMobileDashboardRecords,
  type MobileDashboardBundleRecord,
  type MobileDashboardRecord,
  type MobileDashboardSyncSummary,
  type MobileStatsRange,
  type MobileTimelineTaskDetail,
} from './dashboardModel';
import { formatDurationText, SessionLedger } from './SessionLedger';
import './dashboard-v2.css';

const RANGE_OPTIONS: ReadonlyArray<{ value: MobileStatsRange; label: string }> = [
  { value: 'today', label: '今天' },
  { value: 'yesterday', label: '昨天' },
  { value: '7d', label: '近 7 天' },
  { value: 'previous-7d', label: '上个 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: 'previous-30d', label: '上个 30 天' },
];

type DashboardRangeChoice = MobileStatsRange | 'custom';

const DAY_PERIODS = [
  { label: '深夜', startHour: 0, endHour: 7 },
  { label: '上午', startHour: 7, endHour: 12 },
  { label: '下午', startHour: 12, endHour: 18 },
  { label: '晚间', startHour: 18, endHour: 22 },
  { label: '深夜', startHour: 22, endHour: 24 },
] as const;

/** 今天时段轨道：每 6 小时一条竖线 + 五个整点标签。 */
const HOUR_RULES = [0, 6, 12, 18, 24] as const;
const HOUR_LABELS = ['00:00', '06:00', '12:00', '18:00', '24:00'] as const;
/** 24 小时时间轴的刻度是固定结构，放到模块级别避免每次渲染重新造数组。 */
const HOUR_TICKS = Array.from({ length: 25 }, (_, hour) => hour);
const LANE_KINDS = ['focus', 'pause', 'gap'] as const;

interface HourSlot {
  key: string;
  kind: 'focus' | 'pause';
  left: number;
  width: number;
  label: string;
  startLabel: string;
  durationLabel: string;
}

interface RecentSessionRow {
  key: string;
  startedAt: number;
  title: string;
  durationMs: number;
  origin: MobileDashboardRecord['origin'];
  syncLabel: string;
  syncTone: string;
}

interface DashboardViewProps {
  records: readonly CachedBundle[];
  ready: boolean;
  configured: boolean;
  lastSyncAt: number | null;
  cursor: string | null;
  tasks?: readonly SyncedTask[] | null;
  referenceNow?: number;
  /** 空态入口：切到专注页；由外壳注入，统计页自己不改导航。 */
  onStartFocus?: () => void;
}

export const DashboardView = memo(function DashboardView({
  records,
  ready,
  configured,
  lastSyncAt,
  cursor,
  tasks = null,
  referenceNow = Date.now(),
  onStartFocus,
}: DashboardViewProps) {
  const defaultBounds = useMemo(() => mobileStatsRange('7d', referenceNow), [referenceNow]);
  const [range, setRange] = useState<DashboardRangeChoice>('7d');
  const [customStart, setCustomStart] = useState(() => dayKey(defaultBounds.start));
  const [customEnd, setCustomEnd] = useState(() => dayKey(defaultBounds.end - 1));
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [pendingRecords, setPendingRecords] = useState<readonly PendingDeviceSyncBundle[]>([]);

  // 本机队列存在 IndexedDB 里，进页面时异步读一次；读失败只影响本机来源，不挡住云端统计。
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
  }, [records]);

  const mergedRecords = useMemo(
    () => mergeMobileDashboardRecords(records, pendingRecords),
    [pendingRecords, records],
  );
  const syncSummary = useMemo(
    () => summarizeMobileDashboardRecords(mergedRecords),
    [mergedRecords],
  );
  const customBounds = useMemo(
    () => mobileCustomStatsRange(customStart, customEnd),
    [customEnd, customStart],
  );
  const bounds = useMemo(
    () =>
      range === 'custom' ? (customBounds ?? defaultBounds) : mobileStatsRange(range, referenceNow),
    [customBounds, defaultBounds, range, referenceNow],
  );
  const rangeAnalytics = useMemo(
    () => buildMobileDashboardInRange(mergedRecords, bounds, referenceNow),
    [bounds, mergedRecords, referenceNow],
  );
  // 趋势固定看最近 7 天：无论当前范围是「今天」还是「近 30 天」，这条都是同一张周视图。
  const weeklyAnalytics = useMemo(
    () =>
      buildMobileDashboardInRange(
        mergedRecords,
        mobileStatsRange('7d', referenceNow),
        referenceNow,
      ),
    [mergedRecords, referenceNow],
  );
  // 本周 KPI 用自然周（周一到周日），和滚动 7 天趋势分开。
  const weekAnalytics = useMemo(
    () =>
      buildMobileDashboardInRange(
        mergedRecords,
        mobileDashboardWeekRange(referenceNow),
        referenceNow,
      ),
    [mergedRecords, referenceNow],
  );
  const todayAnalytics = useMemo(
    () =>
      buildMobileDashboardInRange(
        mergedRecords,
        mobileStatsRange('today', referenceNow),
        referenceNow,
      ),
    [mergedRecords, referenceNow],
  );
  const selectedLedger = useMemo(
    () => selectMobileDashboardLedger(rangeAnalytics.dayLedgers, selectedDate),
    [rangeAnalytics.dayLedgers, selectedDate],
  );
  const analytics = useMemo(
    () =>
      selectedDate && selectedLedger
        ? buildMobileDashboardInRange(
            mergedRecords,
            { start: selectedLedger.dayStartedAt, end: selectedLedger.dayEndedAt },
            referenceNow,
          )
        : rangeAnalytics,
    [mergedRecords, rangeAnalytics, referenceNow, selectedDate, selectedLedger],
  );
  const dashboardFocus = analytics.totals.focusMs + analytics.totals.estimatedFocusMs;
  const dashboardPause = analytics.totals.pauseMs + analytics.totals.estimatedPauseMs;
  const weekFocusMs = weekAnalytics.totals.focusMs + weekAnalytics.totals.estimatedFocusMs;
  const todayFocusMs = todayAnalytics.totals.focusMs + todayAnalytics.totals.estimatedFocusMs;
  const [focusRate, pauseRate, gapRate] = largestRemainderPercentages([
    dashboardFocus,
    dashboardPause,
    analytics.totals.gapMs,
  ]);
  // 手机统计页按「各任务投入」读：最多列 6 个具名任务，其余并成「其他已关联任务」。
  const taskAllocation = useMemo(
    () => buildDashboardTaskAllocation(analytics.tasks, dashboardFocus, 6),
    [analytics.tasks, dashboardFocus],
  );
  const hasFocusData = dashboardFocus > 0 || dashboardPause > 0 || analytics.activeDays > 0;
  const visibleStart = selectedDate && selectedLedger ? selectedLedger.dayStartedAt : bounds.start;
  const visibleEnd = selectedDate && selectedLedger ? selectedLedger.dayEndedAt : bounds.end;
  const visibleRecords = useMemo(
    () =>
      mergedRecords.filter((record) =>
        sessionOverlaps(record, { start: visibleStart, end: visibleEnd }),
      ),
    [mergedRecords, visibleEnd, visibleStart],
  );
  const finishedRecords = useMemo(
    () =>
      visibleRecords
        .filter((record) => record.bundle.session.status === 'finished')
        .sort(
          (left, right) =>
            sessionSortKey(right.bundle.session) - sessionSortKey(left.bundle.session),
        ),
    [visibleRecords],
  );
  const sessionCount = finishedRecords.length;
  // 连续专注天数：从今天（今天还没专注就从昨天）往回数，遇到没专注的日期停下。
  // 只数本机已有账本，不猜、不补，避免把没开应用的日子算成连续。
  const focusStreak = useMemo(() => {
    const focusedDays = new Set<string>();
    for (const record of mergedRecords) {
      const session = record.bundle.session;
      if (session.status !== 'finished') continue;
      if (Math.max(0, session.activeElapsedMs) <= 0) continue;
      focusedDays.add(dayKey(session.startedAt));
    }
    if (focusedDays.size === 0) return 0;
    let cursor = dayKey(referenceNow);
    if (!focusedDays.has(cursor)) cursor = shiftDayKey(cursor, -1);
    let streak = 0;
    while (focusedDays.has(cursor)) {
      streak += 1;
      cursor = shiftDayKey(cursor, -1);
    }
    return streak;
  }, [mergedRecords, referenceNow]);
  const recentSessions = useMemo<RecentSessionRow[]>(
    () =>
      finishedRecords.slice(0, 6).map((record) => ({
        key: record.cacheKey,
        startedAt: record.bundle.session.startedAt,
        title: sessionTitle(record),
        durationMs: Math.max(0, record.bundle.session.activeElapsedMs),
        origin: record.origin,
        syncLabel: mobileDashboardRecordSyncLabel(record),
        syncTone: mobileDashboardRecordSyncTone(record),
      })),
    [finishedRecords],
  );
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
  const scopeLabel =
    selectedDate && selectedLedger
      ? formatFullDate(selectedLedger.date)
      : formatRangeLabel(bounds.start, bounds.end, range);

  const todayHourSlots = useMemo(
    () => hourSlotsOf(todayAnalytics.dayLedgers.at(-1)),
    [todayAnalytics],
  );
  const todayKey = dayKey(referenceNow);
  const todaySessionCount = useMemo(
    () =>
      mergedRecords.filter(
        (record) =>
          record.bundle.session.status === 'finished' &&
          dayKey(record.bundle.session.startedAt) === todayKey,
      ).length,
    [mergedRecords, todayKey],
  );
  const includesToday =
    bounds.start <= todayAnalytics.range.start && bounds.end > todayAnalytics.range.start;
  const scopeDay = selectedDate && selectedLedger ? selectedLedger.date : null;
  const activityTitle = scopeDay
    ? `${formatMonthDay(scopeDay)}做了什么`
    : range === 'today'
      ? '今天做了什么'
      : '做了什么';
  const activityDetail =
    includesToday && !scopeDay && range !== 'today'
      ? `今天 ${todaySessionCount} 段 · ${formatDurationText(todayFocusMs)}`
      : `${sessionCount} 段 · ${formatDurationText(dashboardFocus)}`;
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
  const allEmpty = mergedRecords.length === 0;

  const selectRange = (nextRange: DashboardRangeChoice) => {
    setRange(nextRange);
    setSelectedDate(null);
  };

  const updateCustomStart = (value: string) => {
    setCustomStart(value);
    if (value && customEnd && value > customEnd) setCustomEnd(value);
    setSelectedDate(null);
  };

  const updateCustomEnd = (value: string) => {
    setCustomEnd(value);
    if (value && customStart && value < customStart) setCustomStart(value);
    setSelectedDate(null);
  };

  return (
    <section className="dashboard-view view-surface" aria-labelledby="mobile-dashboard-title">
      {/* 顶栏已经给出「统计」页面标题，这里只保留无障碍名称，避免同一标题重复两次。 */}
      <h2 id="mobile-dashboard-title" className="sr-only">
        时间账本
      </h2>

      {/* 日期范围在左、时间分段在右：范围文案整页只出现这一次。 */}
      <div className="dashboard-topbar">
        <p className="dashboard-scope-caption">{formatRangeCaption(bounds, selectedDate)}</p>
        <div className="dashboard-range-shell">
          <div className="dashboard-tabs" role="group" aria-label="统计范围">
            {RANGE_OPTIONS.map((option) => (
              <button
                type="button"
                key={option.value}
                className={range === option.value ? 'is-active' : ''}
                aria-pressed={range === option.value}
                onClick={() => selectRange(option.value)}
              >
                {option.label}
              </button>
            ))}
            <button
              type="button"
              className={`dashboard-custom-range-trigger ${range === 'custom' ? 'is-active' : ''}`}
              aria-pressed={range === 'custom'}
              onClick={() => selectRange('custom')}
            >
              <CalendarDays aria-hidden="true" />
              <span>自定义</span>
            </button>
          </div>
        </div>
      </div>
      {range === 'custom' && (
        <div className="dashboard-custom-range" role="group" aria-label="自定义统计日期">
          <label>
            <span>开始日期</span>
            <input
              type="date"
              value={customStart}
              max={dayKey(referenceNow)}
              aria-invalid={customBounds === null}
              onChange={(event) => updateCustomStart(event.target.value)}
            />
          </label>
          <i aria-hidden="true">至</i>
          <label>
            <span>结束日期</span>
            <input
              type="date"
              value={customEnd}
              min={customStart || undefined}
              max={dayKey(referenceNow)}
              aria-invalid={customBounds === null}
              onChange={(event) => updateCustomEnd(event.target.value)}
            />
          </label>
          {customBounds === null && <p role="alert">请选择有效的开始和结束日期。</p>}
        </div>
      )}

      {!ready ? (
        <DashboardSkeleton />
      ) : allEmpty ? (
        <DashboardEmptyState
          title="还没有任何专注记录"
          hint="点下面的「开始专注」，今天做了什么、每个任务花了多久都会记在这里。"
          onStartFocus={onStartFocus}
        />
      ) : !hasFocusData ? (
        <DashboardEmptyState
          title="这个时间范围里没有结束的专注"
          hint="换一个范围，或者现在开始一次专注。"
          onStartFocus={onStartFocus}
        />
      ) : (
        <>
          {/* 四个 KPI 是手机首屏的结论区：今日、本周、连续天数、今日次数。 */}
          <div className="dashboard-v2-kpis" role="group" aria-label="专注概览">
            <div className="dashboard-v2-kpi">
              <span>今日专注时长</span>
              <strong>{formatDurationText(todayFocusMs)}</strong>
            </div>
            <div className="dashboard-v2-kpi">
              <span>本周专注时长</span>
              <strong>{formatDurationText(weekFocusMs)}</strong>
            </div>
            <div className="dashboard-v2-kpi">
              <span>连续专注天数</span>
              <strong>{`${focusStreak} 天`}</strong>
            </div>
            <div className="dashboard-v2-kpi">
              <span>今日专注次数</span>
              <strong>{`${todaySessionCount} 次`}</strong>
            </div>
          </div>

          {syncSummary.local > 0 && <LocalSyncNotice summary={syncSummary} />}

          <section className="dashboard-band dashboard-trend" aria-labelledby="ledger-days-title">
            <AnalyticsHeading
              id="ledger-days-title"
              kicker="近 7 日趋势"
              title="每日专注"
              detail="最近 7 天"
            />
            {weekFocusMs > 0 ? (
              <DailyLedgerTrend
                ledgers={weeklyAnalytics.dayLedgers}
                selectedDate={selectedDate}
                referenceNow={referenceNow}
                onSelect={(date) => setSelectedDate((current) => (current === date ? null : date))}
              />
            ) : (
              <InlineEmpty>最近 7 天还没有专注记录。</InlineEmpty>
            )}
          </section>

          <section
            className="dashboard-band dashboard-hours"
            aria-labelledby="dashboard-hours-title"
          >
            <div className="dashboard-section-head">
              <AnalyticsHeading
                id="dashboard-hours-title"
                kicker="今日时间轴"
                title="今天的时段"
                detail="00:00 – 24:00"
              />
              {todayHourSlots.length > 0 && (
                <p className="dashboard-hours-legend">
                  <span>
                    <i className="is-focus" aria-hidden="true" />
                    专注
                  </span>
                  <span>
                    <i className="is-pause" aria-hidden="true" />
                    暂停
                  </span>
                </p>
              )}
            </div>
            {todayHourSlots.length > 0 ? (
              <>
                <div
                  className="dashboard-hour-map"
                  role="group"
                  aria-label={`今天的 24 小时时段：${todayHourSlots.map((slot) => `${slot.kind === 'pause' ? '暂停' : '专注'} ${slot.startLabel} 起 ${slot.durationLabel}`).join('；')}`}
                >
                  {HOUR_RULES.map((hour) => (
                    <i
                      key={hour}
                      className="dashboard-hour-rule"
                      style={{ left: `${(hour / 24) * 100}%` }}
                      aria-hidden="true"
                    />
                  ))}
                  {todayHourSlots.map((slot) => (
                    <i
                      key={slot.key}
                      className={`dashboard-hour-slot ${slot.kind === 'pause' ? 'is-pause' : 'is-focus'}`}
                      style={{ left: `${slot.left}%`, width: `${slot.width}%` }}
                      role="img"
                      aria-label={`${slot.startLabel} 起 ${slot.durationLabel}`}
                      title={`${slot.startLabel} 起 ${slot.durationLabel}`}
                    />
                  ))}
                </div>
                <div className="dashboard-hour-labels" aria-hidden="true">
                  {HOUR_LABELS.map((label) => (
                    <span key={label}>{label}</span>
                  ))}
                </div>
              </>
            ) : (
              <InlineEmpty>今天还没有专注时段。</InlineEmpty>
            )}
          </section>

          {/* 问题一：今天做了什么——按天列出已结束的会话（时间 + 名称 + 时长 + 同步状态）。 */}
          <section
            className="dashboard-band dashboard-recent"
            aria-labelledby="dashboard-recent-title"
          >
            <AnalyticsHeading
              id="dashboard-recent-title"
              kicker="最近记录"
              title={activityTitle}
              detail={activityDetail}
            />
            <RecentSessions sessions={recentSessions} referenceNow={referenceNow} />
            {sessionCount > recentSessions.length && (
              <p className="analytics-empty">
                {`还有 ${sessionCount - recentSessions.length} 段更早的专注，展开页尾「更多明细」可看全部账本。`}
              </p>
            )}
          </section>

          {/* 任务构成紧随最近记录，保持「今天做了什么 → 任务投入多久」的阅读顺序。 */}
          <section
            className="dashboard-band task-allocation-band"
            aria-labelledby="dashboard-task-allocation-title"
          >
            <AnalyticsHeading
              id="dashboard-task-allocation-title"
              kicker="任务构成"
              title="任务投入"
              detail="按投入从多到少 · 已关联 / 未关联 / 旧记录"
            />
            <MobileTaskAllocation allocation={taskAllocation} />
          </section>

          {/* 问题三：暂停与空档在哪——先给损耗数字，再逐段列出空档起止。 */}
          <section
            className="dashboard-band dashboard-pause-gap"
            aria-labelledby="dashboard-pause-gap-title"
          >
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

          {/* 三块结论已在折叠区之前；这里只留逐日时间轴与逐条账本。 */}
          <details id="dashboard-details" className="dashboard-more">
            <summary className="dashboard-more-summary">
              <span>更多明细</span>
              <span className="dashboard-more-hint">24 小时时间轴 / 逐条账本</span>
            </summary>
            <div className="dashboard-more-body">
              {selectedDate && selectedLedger && (
                <SelectedDaySummary ledger={selectedLedger} onClear={() => setSelectedDate(null)} />
              )}
              <DayLedgerTimeline
                key={selectedLedger?.date ?? 'no-ledger'}
                ledger={selectedLedger}
                records={mergedRecords}
                tasks={tasks}
              />
              <SessionLedger
                records={sessionLedgerRecords}
                ready={ready}
                configured={configured}
                lastSyncAt={lastSyncAt}
                cursor={cursor}
                showSummary={false}
                scopeLabel={scopeLabel}
              />
            </div>
          </details>
        </>
      )}
    </section>
  );
});

function DashboardEmptyState({
  title,
  hint,
  onStartFocus,
}: {
  title: string;
  hint: string;
  onStartFocus: (() => void) | undefined;
}) {
  return (
    <div className="dashboard-empty dashboard-v2-empty" role="status">
      <p className="dashboard-v2-empty-title">{title}</p>
      <p className="dashboard-v2-empty-hint">{hint}</p>
      {onStartFocus && (
        <button type="button" className="m-button-primary" onClick={onStartFocus}>
          <Play aria-hidden="true" />
          <span>开始专注</span>
        </button>
      )}
    </div>
  );
}

/** 一行紧凑占位，避免没有数据的板块留出一整块空白。 */
function InlineEmpty({ children }: { children: string }) {
  return <p className="dashboard-v2-inline-empty">{children}</p>;
}

function LocalSyncNotice({ summary }: { summary: MobileDashboardSyncSummary }) {
  return (
    <div className="dashboard-v2-sync" role="status" aria-label="本机记录同步状态">
      <strong>{`本机 ${summary.local} 段`}</strong>
      {summary.pending > 0 && <span data-sync="pending">{`未同步 ${summary.pending}`}</span>}
      {summary.uploading > 0 && <span data-sync="uploading">{`上传中 ${summary.uploading}`}</span>}
      {summary.retry > 0 && <span data-sync="retry">{`待重试 ${summary.retry}`}</span>}
      {summary.conflict > 0 && <span data-sync="conflict">{`同步冲突 ${summary.conflict}`}</span>}
      {summary.rejected > 0 && <span data-sync="rejected">{`同步失败 ${summary.rejected}`}</span>}
      <small>这些记录已计入统计，但它们只在本机，没有同步到云端。</small>
    </div>
  );
}

function AnalyticsHeading({
  id,
  title,
  detail,
  kicker,
}: {
  id: string;
  title: string;
  detail: string;
  kicker?: string;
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

function DailyLedgerTrend({
  ledgers,
  selectedDate,
  referenceNow,
  onSelect,
}: {
  ledgers: readonly DayLedgerAnalytics[];
  selectedDate: string | null;
  referenceNow: number;
  onSelect: (date: string) => void;
}) {
  const todayKey = dayKey(referenceNow);
  const max = Math.max(
    1,
    ...ledgers.map((ledger) => ledger.totals.focusMs + ledger.totals.estimatedFocusMs),
  );
  return (
    <div className="daily-ledger-trend" role="group" aria-label="每日专注时长">
      {ledgers.map((ledger) => {
        const focus = ledger.totals.focusMs + ledger.totals.estimatedFocusMs;
        const pause = ledger.totals.pauseMs + ledger.totals.estimatedPauseMs;
        const scale = focus > 0 ? Math.max(8, Math.round((focus / max) * 100)) : 0;
        const selected = selectedDate === ledger.date;
        const tone = [
          focus > 0 ? 'has-focus' : 'is-empty',
          focus > 0 && focus === max ? 'is-max' : '',
          ledger.date === todayKey ? 'is-today' : '',
          selected ? 'is-selected' : '',
        ]
          .filter(Boolean)
          .join(' ');
        return (
          <button
            type="button"
            key={ledger.date}
            className={tone}
            aria-pressed={selected}
            aria-label={`${formatFullDate(ledger.date)}，专注 ${formatDurationText(focus)}，暂停 ${formatDurationText(pause)}，空档 ${formatDurationText(ledger.totals.gapMs)}${ledger.estimated ? '，含估算' : ''}`}
            onClick={() => onSelect(ledger.date)}
          >
            <span className="daily-ledger-bar" aria-hidden="true">
              <i className="focus" style={focus > 0 ? { height: `${scale}%` } : undefined} />
            </span>
            <small>{formatWeekday(ledger.date)}</small>
          </button>
        );
      })}
    </div>
  );
}

function hourSlotsOf(ledger: DayLedgerAnalytics | undefined): HourSlot[] {
  if (!ledger) return [];
  const span = Math.max(1, ledger.dayEndedAt - ledger.dayStartedAt);
  const slots: HourSlot[] = [];
  for (const interval of ledger.intervals) {
    if (interval.kind === 'gap') continue;
    slots.push({
      key: `${interval.kind}-${interval.startedAt}-${interval.endedAt}`,
      kind: interval.kind,
      left: ((interval.startedAt - ledger.dayStartedAt) / span) * 100,
      width: Math.max(0.3, (interval.durationMs / span) * 100),
      label: `${formatClock(interval.startedAt)}–${formatClock(interval.endedAt)}`,
      startLabel: formatClock(interval.startedAt),
      durationLabel: formatDurationText(interval.durationMs, { seconds: true }),
    });
  }
  return slots;
}

function RecentSessions({
  sessions,
  referenceNow,
}: {
  sessions: readonly RecentSessionRow[];
  referenceNow: number;
}) {
  const groups = useMemo(() => {
    const result: Array<{ label: string; rows: RecentSessionRow[] }> = [];
    for (const session of sessions) {
      const label = sessionDayLabel(session.startedAt, referenceNow);
      const current = result.at(-1);
      if (current && current.label === label) {
        current.rows.push(session);
      } else {
        result.push({ label, rows: [session] });
      }
    }
    return result;
  }, [referenceNow, sessions]);
  if (sessions.length === 0) {
    return <InlineEmpty>这个范围还没有已结束的专注。</InlineEmpty>;
  }
  return (
    <div className="dashboard-recent-list">
      {groups.map((group) => (
        <div className="dashboard-recent-day" key={group.label}>
          <p className="dashboard-group-label">{group.label}</p>
          {group.rows.map((session) => (
            <div className="dashboard-recent-row" key={session.key}>
              <time
                className="dashboard-recent-time"
                dateTime={new Date(session.startedAt).toISOString()}
              >
                {formatClock(session.startedAt)}
              </time>
              <strong className="dashboard-recent-title">{session.title}</strong>
              <span
                className="dashboard-v2-sync-badge"
                data-sync={session.syncTone}
                data-origin={session.origin}
              >
                {session.syncLabel}
              </span>
              <span className="dashboard-recent-duration">
                {formatDurationText(session.durationMs, { seconds: true })}
              </span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function DayLedgerTimeline({
  ledger,
  records,
  tasks,
}: {
  ledger: DayLedgerAnalytics | undefined;
  records: readonly MobileDashboardBundleRecord[];
  tasks: readonly SyncedTask[] | null;
}) {
  const [selectedIntervalKey, setSelectedIntervalKey] = useState<string | null>(null);
  const intervalEntries = useMemo(
    () =>
      (ledger?.intervals ?? []).map((interval) => {
        const details = resolveMobileTimelineTasks(interval, records, tasks);
        return {
          interval,
          details,
          key: timelineIntervalKey(interval),
          label: `${intervalLabel(interval)}；${details
            .map((detail) => `${detail.title}（${timelineTaskStateLabel(detail.state)}）`)
            .join('、')}`,
        };
      }),
    [ledger, records, tasks],
  );
  const laneEntries = useMemo(
    () =>
      LANE_KINDS.map((kind) => {
        const entries = intervalEntries.filter((entry) => entry.interval.kind === kind);
        const totalMs = entries.reduce((total, entry) => total + entry.interval.durationMs, 0);
        return { kind, entries, totalMs };
      }),
    [intervalEntries],
  );
  const span = ledger ? Math.max(1, ledger.dayEndedAt - ledger.dayStartedAt) : 1;
  const observation =
    ledger?.observationStartedAt === null || ledger?.observationStartedAt === undefined
      ? '尚未形成观察区间'
      : `${formatClock(ledger.observationStartedAt)}–${formatClock(ledger.observationEndedAt)}`;
  const timelineLabel = ledger
    ? `${ledger.date} 全天时间轴，00:00 至 24:00 完整统计；${ledger.intervals.map(intervalLabel).join('；') || observation}`
    : '尚无共享日账本数据';
  const nowPosition = ledger?.isToday
    ? Math.min(100, Math.max(0, ((ledger.observationEndedAt - ledger.dayStartedAt) / span) * 100))
    : null;
  return (
    <section className="dashboard-band mobile-ledger-band" aria-labelledby="mobile-ledger-title">
      <AnalyticsHeading id="mobile-ledger-title" title="24 小时时间轴" detail={observation} />
      {ledger ? (
        <div className="mobile-day-ledger" aria-label={timelineLabel}>
          <div className="mobile-day-map-scroll" tabIndex={0} aria-label="横向查看 24 小时">
            <div className="mobile-day-map">
              <div className="mobile-day-periods" aria-hidden="true">
                {DAY_PERIODS.map((period, index) => (
                  <span
                    key={`${period.label}-${index}`}
                    style={{
                      left: `${(period.startHour / 24) * 100}%`,
                      width: `${((period.endHour - period.startHour) / 24) * 100}%`,
                    }}
                  >
                    {period.label}
                  </span>
                ))}
              </div>
              <div className="mobile-day-map-axis" aria-hidden="true">
                {HOUR_TICKS.map((hour) => (
                  <span
                    key={hour}
                    className={hour % 6 === 0 ? 'major' : hour % 2 === 0 ? 'labelled' : ''}
                    style={{ left: `${(hour / 24) * 100}%` }}
                  >
                    {hour % 2 === 0 ? String(hour).padStart(2, '0') : ''}
                  </span>
                ))}
              </div>
              <div className="mobile-day-map-grid" aria-hidden="true">
                {HOUR_TICKS.slice(0, 24).map((hour) => (
                  <i key={hour} className={hour < 7 || hour >= 22 ? 'night' : 'day'} />
                ))}
              </div>
              {laneEntries.map(({ kind, entries, totalMs }) => (
                <div className={`mobile-day-lane ${kind}`} key={kind}>
                  <span className="mobile-day-lane-label">
                    <strong>
                      {kind === 'focus' ? '专注' : kind === 'pause' ? '暂停' : '空档'}
                    </strong>
                    <small>{formatLaneDuration(totalMs)}</small>
                  </span>
                  {/* 车道条带是下方「时间段明细入口」按钮列表的指针快捷方式；对辅助技术隐藏，
                      避免暴露一个没有名称、无法聚焦却可点击的区域。 */}
                  <div
                    className="mobile-day-lane-track"
                    aria-hidden="true"
                    onClick={(event) =>
                      selectTimelineIntervalAt(
                        event,
                        entries,
                        ledger.dayStartedAt,
                        span,
                        setSelectedIntervalKey,
                      )
                    }
                  >
                    {entries.map(({ interval, key, label }) => {
                      const width = (interval.durationMs / span) * 100;
                      return (
                        <span
                          key={key}
                          className={`ledger-interval ${interval.kind} ${selectedIntervalKey === key ? 'is-selected' : ''}`}
                          title={label}
                          aria-hidden="true"
                          style={{
                            left: `${((interval.startedAt - ledger.dayStartedAt) / span) * 100}%`,
                            width: `${Math.max(0.22, width)}%`,
                          }}
                        >
                          {width >= 5 && <small>{formatClock(interval.startedAt)}</small>}
                        </span>
                      );
                    })}
                  </div>
                </div>
              ))}
              {nowPosition !== null && (
                <div className="mobile-day-now-layer" aria-hidden="true">
                  <i className="mobile-day-now" style={{ left: `${nowPosition}%` }}>
                    <span>{formatClock(ledger.observationEndedAt)}</span>
                  </i>
                </div>
              )}
            </div>
          </div>
          {intervalEntries.length > 0 && (
            <div className="mobile-timeline-interval-list" role="group" aria-label="时间段明细入口">
              {intervalEntries.map(({ interval, key, label, details }) => (
                <button
                  type="button"
                  key={key}
                  className={`timeline-interval-choice ${interval.kind}`}
                  aria-label={label}
                  aria-pressed={selectedIntervalKey === key}
                  onClick={() => setSelectedIntervalKey(key)}
                >
                  <i aria-hidden="true" />
                  <span>
                    {formatClock(interval.startedAt)}–{formatClock(interval.endedAt)}
                  </span>
                  <small>{details.map(formatTimelineTaskDetail).join('；')}</small>
                </button>
              ))}
            </div>
          )}
          {selectedIntervalKey &&
            (() => {
              const selected = intervalEntries.find((entry) => entry.key === selectedIntervalKey);
              if (!selected) return null;
              return (
                <TimelineIntervalDetail
                  interval={selected.interval}
                  details={selected.details}
                  onClose={() => setSelectedIntervalKey(null)}
                />
              );
            })()}
          <div className="chart-legend mobile-ledger-legend" aria-hidden="true">
            <span className="legend-focus">专注</span>
            <span className="legend-pause">暂停</span>
            <span className="legend-gap">空档</span>
            <span className="legend-sleep">夜间时段</span>
          </div>
        </div>
      ) : (
        <InlineEmpty>尚无共享日账本数据。</InlineEmpty>
      )}
      <p className="dashboard-ledger-caption">
        每格 1 小时；专注、暂停、空档共用 00:00–24:00 比例，夜间底色不计入空档。
      </p>
    </section>
  );
}

function formatTimelineTaskDetail(detail: MobileTimelineTaskDetail): string {
  return `${detail.title}，${timelineTaskStateLabel(detail.state)}`;
}

function timelineIntervalKey(interval: DayLedgerInterval): string {
  return `${interval.kind}-${interval.startedAt}-${interval.endedAt}`;
}

function selectTimelineIntervalAt(
  event: MouseEvent<HTMLDivElement>,
  entries: ReadonlyArray<{ interval: DayLedgerInterval; key: string }>,
  dayStartedAt: number,
  span: number,
  select: (key: string) => void,
): void {
  const bounds = event.currentTarget.getBoundingClientRect();
  if (bounds.width <= 0) return;
  const ratio = Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width));
  const timestamp = dayStartedAt + ratio * span;
  const selectedInterval = mobileTimelineIntervalAt(
    entries.map((entry) => entry.interval),
    timestamp,
  );
  const selected = entries.find((entry) => entry.interval === selectedInterval);
  if (selected) select(selected.key);
}

function timelineTaskStateLabel(state: MobileTimelineTaskDetail['state']): string {
  switch (state) {
    case 'completed':
      return '任务已完成';
    case 'pending':
      return '任务待办';
    case 'missing':
      return '任务已不在当前清单';
    case 'unknown':
      return '任务状态待同步';
    case 'unlinked':
      return '未关联任务';
    case 'not-applicable':
      return '不适用';
  }
}

function TimelineIntervalDetail({
  interval,
  details,
  onClose,
}: {
  interval: DayLedgerInterval;
  details: readonly MobileTimelineTaskDetail[];
  onClose: () => void;
}) {
  const kind = interval.kind === 'focus' ? '专注' : interval.kind === 'pause' ? '暂停' : '空档';
  return (
    <aside className={`mobile-timeline-detail ${interval.kind}`} aria-label="时间段详情">
      <div className="mobile-timeline-detail-heading">
        <div>
          <span>{kind}时间段</span>
          <strong>
            {formatClockWithDate(interval.startedAt)}–{formatClockWithDate(interval.endedAt)}
          </strong>
        </div>
        <button type="button" className="icon-button" aria-label="关闭时间段详情" onClick={onClose}>
          <X aria-hidden="true" />
        </button>
      </div>
      <p className="mobile-timeline-detail-duration">
        持续 {formatDurationText(interval.durationMs)}
      </p>
      {details.length > 0 && (
        <ul className="mobile-timeline-task-details">
          {details.map((detail) => (
            <li key={detail.key}>
              <span>{detail.title}</span>
              <strong className={`task-state-${detail.state}`}>
                {timelineTaskStateLabel(detail.state)}
              </strong>
            </li>
          ))}
        </ul>
      )}
      <p className="mobile-timeline-detail-note">
        任务状态来自最近任务同步；专注记录结束不代表任务自动完成。
      </p>
    </aside>
  );
}

function SelectedDaySummary({
  ledger,
  onClear,
}: {
  ledger: DayLedgerAnalytics;
  onClear: () => void;
}) {
  const focus = ledger.totals.focusMs + ledger.totals.estimatedFocusMs;
  const pause = ledger.totals.pauseMs + ledger.totals.estimatedPauseMs;
  return (
    <div className="selected-day-summary" role="status" aria-live="polite">
      <div>
        <span>已选日期</span>
        <strong>{formatFullDate(ledger.date)}</strong>
      </div>
      <dl>
        <div>
          <dt>专注</dt>
          <dd>{formatDurationText(focus)}</dd>
        </div>
        <div>
          <dt>暂停</dt>
          <dd>{formatDurationText(pause)}</dd>
        </div>
        <div>
          <dt>空档</dt>
          <dd>{formatDurationText(ledger.totals.gapMs)}</dd>
        </div>
      </dl>
      <button type="button" className="selected-day-clear" onClick={onClear}>
        <X aria-hidden="true" />
        <span>返回范围</span>
      </button>
    </div>
  );
}

function formatLaneDuration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = minutes / 60;
  return `${hours >= 10 || Number.isInteger(hours) ? hours.toFixed(0) : hours.toFixed(1)}h`;
}

function GapLedger({ ledger }: { ledger: DayLedgerAnalytics | undefined }) {
  return (
    <section className="dashboard-band mobile-gap-ledger" aria-labelledby="mobile-gap-title">
      <AnalyticsHeading
        id="mobile-gap-title"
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
    <section className="dashboard-pause-cost" aria-label="专注、暂停与空档时间守恒">
      <header className="analytics-heading">
        <h3>时间构成</h3>
        <span>专注 / 暂停 / 空档</span>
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

function intervalLabel(interval: DayLedgerInterval): string {
  const kind = interval.kind === 'focus' ? '专注' : interval.kind === 'pause' ? '暂停' : '空档';
  return `${kind} ${formatClock(interval.startedAt)}–${formatClock(interval.endedAt)}，${formatDurationText(interval.durationMs)}`;
}

function sessionOverlaps(
  record: MobileDashboardBundleRecord,
  bounds: { start: number; end: number },
): boolean {
  const { session } = record.bundle;
  const end = session.endedAt ?? session.startedAt + Math.max(1, session.wallElapsedMs);
  return session.startedAt < bounds.end && end > bounds.start;
}

function sessionSortKey(session: MobileDashboardBundleRecord['bundle']['session']): number {
  return session.endedAt ?? session.startedAt + Math.max(1, session.wallElapsedMs);
}

function sessionTitle(record: MobileDashboardBundleRecord): string {
  const { session, segments } = record.bundle;
  const title =
    session.defaultTaskTitle ??
    segments.find((segment) => segment.title)?.title ??
    segments[0]?.title ??
    null;
  return title && title.trim().length > 0 ? title.trim() : '未命名专注';
}

function sessionDayLabel(timestamp: number, now: number): string {
  const today = new Date(now);
  const target = new Date(timestamp);
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const startOfTarget = new Date(
    target.getFullYear(),
    target.getMonth(),
    target.getDate(),
  ).getTime();
  const diffDays = Math.round((startOfToday - startOfTarget) / 86_400_000);
  if (diffDays === 0) return '今天';
  if (diffDays === 1) return '昨天';
  return formatMonthDay(dayKey(timestamp));
}

function formatRangeLabel(start: number, end: number, range: DashboardRangeChoice): string {
  if (range === 'today' || range === 'yesterday') return formatFullDate(dayKey(start));
  return `${formatMonthDay(dayKey(start))} — ${formatMonthDay(dayKey(end - 1))}`;
}

function formatRangeCaption(
  bounds: { start: number; end: number },
  selectedDate: string | null,
): string {
  if (selectedDate) return `${formatFullDate(selectedDate)} · 单日`;
  const start = dayKey(bounds.start);
  const end = dayKey(bounds.end - 1);
  if (start === end) return formatFullDate(start);
  return `${formatMonthDay(start)} — ${formatMonthDay(end)}`;
}

function formatMonthDay(date: string): string {
  return `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`;
}

function formatWeekday(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return new Intl.DateTimeFormat('zh-CN', { weekday: 'short' }).format(
    new Date(year, month - 1, day),
  );
}

function dayKey(timestamp: number): string {
  const date = new Date(timestamp);
  return [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

/** 在本地时区把 YYYY-MM-DD 平移若干天；不碰 UTC，避免跨时区日期漂移。 */
function shiftDayKey(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const shifted = new Date(year, month - 1, day + days, 12, 0, 0, 0);
  return dayKey(shifted.getTime());
}

function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function formatClockWithDate(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getMonth() + 1}/${date.getDate()} ${formatClock(timestamp)}`;
}

function formatFullDate(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'long',
    day: 'numeric',
    weekday: 'short',
  }).format(new Date(year, month - 1, day));
}
