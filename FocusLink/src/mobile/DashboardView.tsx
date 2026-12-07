import { memo, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { CalendarDays, Play, RefreshCw } from 'lucide-react';
import type { DayLedgerAnalytics } from '@shared/dayLedgerAnalytics';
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
  type MobileDashboardRecord,
  type MobileStatsRange,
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

const RING_RADIUS = 26;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

interface DashboardTimelineRow {
  key: string;
  time: string;
  title: string;
  duration: string;
  origin: MobileDashboardRecord['origin'];
  syncLabel: string;
  syncTone: string;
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
  referenceNow?: number;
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
  referenceNow = Date.now(),
  onStartFocus,
  onRequestSync,
  syncBusy = false,
  pendingUploadCount = 0,
}: DashboardViewProps) {
  const defaultBounds = useMemo(() => mobileStatsRange('7d', referenceNow), [referenceNow]);
  const [range, setRange] = useState<DashboardRangeChoice>('7d');
  const [customStart, setCustomStart] = useState(() => dayKey(defaultBounds.start));
  const [customEnd, setCustomEnd] = useState(() => dayKey(defaultBounds.end - 1));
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
  // 首屏的「近 7 天」和趋势条始终看滚动 7 天，不随上方范围切换。
  const weeklyAnalytics = useMemo(
    () =>
      buildMobileDashboardInRange(
        mergedRecords,
        mobileStatsRange('7d', referenceNow),
        referenceNow,
      ),
    [mergedRecords, referenceNow],
  );
  const todayBounds = useMemo(() => mobileStatsRange('today', referenceNow), [referenceNow]);
  const todayAnalytics = useMemo(
    () => buildMobileDashboardInRange(mergedRecords, todayBounds, referenceNow),
    [mergedRecords, referenceNow, todayBounds],
  );
  const selectedLedger = useMemo(
    () => selectMobileDashboardLedger(rangeAnalytics.dayLedgers, null),
    [rangeAnalytics.dayLedgers],
  );
  const analytics = rangeAnalytics;
  const dashboardFocus = analytics.totals.focusMs + analytics.totals.estimatedFocusMs;
  const dashboardPause = analytics.totals.pauseMs + analytics.totals.estimatedPauseMs;
  const todayFocusMs = todayAnalytics.totals.focusMs + todayAnalytics.totals.estimatedFocusMs;
  const todayGapMs = todayAnalytics.totals.gapMs;
  const rollingWeekFocusMs =
    weeklyAnalytics.totals.focusMs + weeklyAnalytics.totals.estimatedFocusMs;
  const [focusRate, pauseRate, gapRate] = largestRemainderPercentages([
    dashboardFocus,
    dashboardPause,
    analytics.totals.gapMs,
  ]);
  const taskAllocation = useMemo(
    () => buildDashboardTaskAllocation(analytics.tasks, dashboardFocus, 6),
    [analytics.tasks, dashboardFocus],
  );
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
  const timelineRows = useMemo<DashboardTimelineRow[]>(
    () =>
      mergedRecords
        .filter((record) => todayFocusBySession.has(record.entityId))
        .sort(
          (left, right) =>
            sessionSortKey(right.bundle.session) - sessionSortKey(left.bundle.session),
        )
        .map((record) => {
          const session = record.bundle.session;
          const startedAt = Math.max(todayBounds.start, session.startedAt);
          const endedAt = Math.min(todayBounds.end, sessionSortKey(session));
          const activeMs = todayFocusBySession.get(session.id) ?? 0;
          return {
            key: record.cacheKey,
            time: formatTimelineTime(startedAt, endedAt, activeMs),
            title: sessionTaskTitle(record),
            duration: formatDurationText(activeMs),
            origin: record.origin,
            syncLabel: mobileDashboardRecordSyncLabel(record),
            syncTone: mobileDashboardRecordSyncTone(record),
          };
        }),
    [mergedRecords, todayBounds, todayFocusBySession],
  );
  const weekRows = useMemo<DashboardWeekRow[]>(() => {
    const days = weeklyAnalytics.daily;
    const maxFocus = Math.max(1, ...days.map((day) => day.activeMs));
    return days.map(({ date, activeMs: focusMs }) => {
      const percent = focusMs > 0 ? Math.max(2, Math.round((focusMs / maxFocus) * 100)) : 0;
      return {
        key: date,
        label: formatWeekdayShort(date),
        duration: focusMs > 0 ? formatDurationText(focusMs, { seconds: true }) : '—',
        percent,
        isToday: date === todayKey,
        hasData: focusMs > 0,
      };
    });
  }, [todayKey, weeklyAnalytics.daily]);
  const visibleRecords = useMemo(
    () =>
      mergedRecords.filter((record) =>
        sessionOverlaps(record, { start: bounds.start, end: bounds.end }),
      ),
    [bounds.end, bounds.start, mergedRecords],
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
  // 只按最近 7 日真正有记录的天数取平均，避免没开机的日子把日均压低。
  const dailyAverageMs =
    weeklyAnalytics.activeDays > 0 ? rollingWeekFocusMs / weeklyAnalytics.activeDays : 0;
  const ringProgress =
    dailyAverageMs > 0 ? Math.min(1, Math.max(0, todayFocusMs / dailyAverageMs)) : 0;
  const ringPercent = Math.round(ringProgress * 100);
  const topTask = taskAllocation.items[0];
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

  const updateCustomStart = (value: string) => {
    setCustomStart(value);
    if (value && customEnd && value > customEnd) setCustomEnd(value);
  };

  const updateCustomEnd = (value: string) => {
    setCustomEnd(value);
    if (value && customStart && value < customStart) setCustomStart(value);
  };

  return (
    <section className="dashboard-view view-surface" aria-labelledby="mobile-dashboard-title">
      {/* 顶栏已经给出「统计」页面标题，这里只保留无障碍名称，避免同一标题重复两次。 */}
      <h2 id="mobile-dashboard-title" className="sr-only">
        时间账本
      </h2>

      {/* 范围条是整页唯一的 sticky 元素，首屏只保留一行横向 chip。 */}
      <div className="dashboard-range-bar">
        <p className="sr-only">{formatRangeCaption(bounds)}</p>
        <div className="dashboard-tabs" role="group" aria-label="统计范围">
          {RANGE_OPTIONS.map((option) => (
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
            onClick={() => setRange('custom')}
          >
            <CalendarDays aria-hidden="true" />
            <span>自定义</span>
          </button>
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
          {/* 首屏只留一个结论：今天专注多久，和 7 日日均的差距。 */}
          <section className="dashboard-hero-v3" aria-label="今日专注概览">
            <div className="dashboard-hero-main">
              <div className="dashboard-hero-copy">
                <p className="dashboard-hero-eyebrow">今日</p>
                <strong className="dashboard-hero-value">
                  {formatDurationText(todayFocusMs, { seconds: true })}
                </strong>
                {localLine && <p className="dashboard-local-line">{localLine}</p>}
              </div>
              <div
                className="dashboard-ring"
                role="img"
                aria-label={`今日专注为 7 日日均有记录日平均的 ${ringPercent}%`}
              >
                <svg className="dashboard-ring-svg" viewBox="0 0 64 64" aria-hidden="true">
                  <circle
                    className="dashboard-ring-track"
                    cx="32"
                    cy="32"
                    r={RING_RADIUS}
                    fill="none"
                    strokeWidth="5"
                  />
                  <circle
                    className="dashboard-ring-value"
                    cx="32"
                    cy="32"
                    r={RING_RADIUS}
                    fill="none"
                    strokeWidth="5"
                    strokeDasharray={RING_CIRCUMFERENCE}
                    strokeDashoffset={RING_CIRCUMFERENCE * (1 - ringProgress)}
                    transform="rotate(-90 32 32)"
                  />
                </svg>
                <span className="dashboard-ring-label">
                  <strong>{`${ringPercent}%`}</strong>
                  <small>日均</small>
                </span>
              </div>
            </div>
            <dl className="dashboard-hero-metrics">
              <div>
                <dt>次数</dt>
                <dd>{`${todaySessionCount} 次`}</dd>
              </div>
              <div>
                <dt>最长</dt>
                <dd>{formatDurationText(todayLongestMs, { seconds: true })}</dd>
              </div>
              <div>
                <dt>空档</dt>
                <dd>{formatDurationText(todayGapMs, { seconds: true })}</dd>
              </div>
            </dl>
          </section>

          {/* 竖向时间轴取代原来的 24 小时横轴和最近记录卡。 */}
          <section className="dashboard-today-timeline" aria-labelledby="dashboard-today-title">
            <AnalyticsHeading
              id="dashboard-today-title"
              kicker="今日时间轴"
              title="今天做了什么"
              detail={`今天 ${todaySessionCount} 段 · ${formatDurationText(todayFocusMs)}`}
            />
            {timelineRows.length > 0 ? (
              <>
                <ol className="dashboard-timeline-list">
                  {timelineRows.map((row) => (
                    <li className="dashboard-timeline-row" key={row.key}>
                      <time className="dashboard-timeline-time">{row.time}</time>
                      <span className="dashboard-timeline-marker" aria-hidden="true" />
                      <span className="dashboard-timeline-copy">
                        <strong>{row.title}</strong>
                        {row.origin === 'local' && (
                          <small className="dashboard-timeline-sync" data-sync={row.syncTone}>
                            {row.syncLabel}
                          </small>
                        )}
                      </span>
                      <span className="dashboard-timeline-duration">{row.duration}</span>
                    </li>
                  ))}
                </ol>
                <p className="dashboard-timeline-more">
                  {`共 ${timelineRows.length} 段 · 上下滑动`}
                </p>
              </>
            ) : (
              <InlineEmpty>今天还没有专注记录。</InlineEmpty>
            )}
          </section>

          {/* 7 天用 7 列竖向柱，空日只保留 2px 基线，不占整行高度。 */}
          <section className="dashboard-week" aria-labelledby="dashboard-week-title">
            <AnalyticsHeading
              id="dashboard-week-title"
              kicker="近 7 日趋势"
              title="每日专注"
              detail="最近 7 天"
            />
            <ol className="dashboard-week-list">
              {weekRows.map((row) => (
                <li
                  className={`dashboard-week-column ${row.isToday ? 'is-today' : ''} ${row.hasData ? 'has-data' : 'is-empty'}`}
                  key={row.key}
                >
                  <span className="dashboard-week-bar-track" aria-hidden="true">
                    <i className="dashboard-week-bar" style={{ height: `${row.percent}%` }} />
                  </span>
                  <span className="dashboard-week-day">{row.label}</span>
                  <span className="dashboard-week-duration">{row.duration}</span>
                </li>
              ))}
            </ol>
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
                {expanded ? '收起明细' : '任务投入 / 空档明细 / 时间构成'}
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
                <dd>{`专注 ${focusRate}% · 空档 ${gapRate}%`}</dd>
              </div>
            </dl>
            <div id="dashboard-fold-panel" className="dashboard-fold-panel" hidden={!expanded}>
              <section
                className="dashboard-subsection"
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
    </section>
  );
});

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

function sessionSortKey(session: MobileDashboardBundleRecord['bundle']['session']): number {
  return session.endedAt ?? session.startedAt + Math.max(1, session.wallElapsedMs);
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
