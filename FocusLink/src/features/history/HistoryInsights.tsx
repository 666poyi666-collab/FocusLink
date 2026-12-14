// 真实账本统计：概览、时间线、按小时/自然日分布、任务分配和每日记录。
import { memo, useCallback, useMemo, useState, type CSSProperties } from 'react';
import type {
  SessionAnalyticsComparison,
  SessionAnalyticsDaily,
  SessionAnalyticsHeatmapDay,
  SessionAnalyticsHourly,
  SessionAnalyticsPauseSummary,
  SessionAnalyticsResult,
  SessionDaySlice,
} from '@shared/ipc/api';
import { localDateKey, type DayLedgerTask } from '@shared/dayLedgerAnalytics';
import { buildDashboardTaskAllocation } from '@shared/dashboardPresentation';
import { formatMinutes } from '../../lib/time';
import { ALLOCATION_COLORS, HEATMAP_WINDOW_DAYS, formatStatDuration } from './statsLedgerModel';
import {
  isSameLocalDay,
  type RangePreset,
  type SessionSummary,
  type TimeRange,
} from './historyStats';

/** 「视角」是范围之外的第二层导航：同一个范围，换一种看法。 */
export type StatsLens = 'timeline' | 'hourly' | 'tasks' | 'pause' | 'compare' | 'heatmap';

/** 侧栏视角栏与主区域共用同一份顺序与文案，避免两处各写一遍。 */
export const STATS_LENSES: ReadonlyArray<{ id: StatsLens; label: string; hint: string }> = [
  {
    id: 'timeline',
    label: '时间轴',
    hint: '按片段真实起止画一天：专注实心块、暂停细线、空闲留白',
  },
  { id: 'hourly', label: '小时分布', hint: '24 个钟点的专注时长，点柱子可下钻筛选账本' },
  { id: 'tasks', label: '任务', hint: '清单分类投入占比与重点任务排行' },
  { id: 'pause', label: '暂停', hint: '暂停次数、总时长、最长一次与分布条' },
  { id: 'compare', label: '对比', hint: '当前范围与等长上一周期的并列对比' },
  { id: 'heatmap', label: '热力', hint: '最近 30 个自然日的专注密度，今天描边' },
];

export interface HistoryInsightsProps {
  summary: SessionSummary;
  heatmapDaily?: SessionAnalyticsDaily[];
  range: TimeRange;
  analytics: SessionAnalyticsResult | null;
  slideDirection: -1 | 0 | 1;
  onSelectRange: (preset: RangePreset) => void;
  onOpenSession?: (sessionId: string) => void;
  taskQuery?: string;
  activePeriod?: number;
  onPeriodClick?: (idx: number) => void;
  /** 时段下钻：点了柱子/胶囊后把钟点窗口交给页面层，由它筛账本。null = 未筛选。 */
  onHourDrill?: (window: { start: number; end: number } | null) => void;
  hourFilter?: { start: number; end: number } | null;
  onTaskSelect?: (taskId: string | null, title: string) => void;
  onTaskHover?: (index: number | null) => void;
  hoveredTaskIndex?: number | null;
  multiDayMode?: boolean;
  /** 当前视角；缺省为「时间轴」，旧调用方（契约测试）不传也能渲染。 */
  lens?: StatsLens;
}

const MINUTE = 60_000;

interface SpectrumBlock {
  key: string;
  kind: 'focus' | 'pause';
  start: number;
  end: number;
  crossEntry: boolean;
  crossExit: boolean;
  crossDay: boolean;
  label: string;
}

interface SpectrumModel {
  title: string;
  start: number;
  end: number;
  /** day = 单日切片视图；range = 多日「范围时间线」。 */
  mode: 'day' | 'range';
  /** 仅 range 模式使用；day 模式必须走 daySlices，不保留区间兜底。 */
  rangeIntervals: ReadonlyArray<{ kind: string; startedAt: number; endedAt: number }>;
  slices: SessionDaySlice[];
}

function duration(ms: number): string {
  return formatMinutes(Math.max(0, ms));
}

function clockLabel(ms: number): string {
  return new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

/** "4 小时 30 分钟" 拆成数字段与单位段：数字用衬线计时字形，单位缩一号。 */
function DurationText({ value }: { value: string }) {
  const parts = value.split(/\s+/).filter(Boolean);
  return (
    <>
      {parts.map((part, index) =>
        /^\d/.test(part) ? (
          <span className="dur-num" key={index}>
            {part}
          </span>
        ) : (
          <span className="dur-unit" key={index}>
            {part}
          </span>
        ),
      )}
    </>
  );
}

function HistoryInsightsImpl({
  summary,
  heatmapDaily,
  range,
  analytics,
  slideDirection,
  taskQuery,
  activePeriod = -1,
  onPeriodClick,
  onHourDrill,
  hourFilter = null,
  onTaskSelect,
  onTaskHover,
  hoveredTaskIndex = null,
  multiDayMode = false,
  lens = 'timeline',
}: HistoryInsightsProps) {
  /* 排行榜的悬停高亮是纯本组件的视觉状态：以前挂在 HistoryPanel 上，鼠标每划过一行都要把
     整棵画卷（5 张卡 + 168 格热力图）重渲染一次。现在下沉到这里，父级不再参与。 */
  const [internalHoveredTask, setInternalHoveredTask] = useState<number | null>(null);
  const effectiveHoveredTaskIndex = hoveredTaskIndex ?? internalHoveredTask;
  const handleTaskHover = useCallback(
    (idx: number | null) => {
      setInternalHoveredTask(idx);
      onTaskHover?.(idx);
    },
    [onTaskHover],
  );

  const singleDay = isSameLocalDay(range.start, range.end - 1);
  const dayLedgers = useMemo(() => analytics?.dayLedgers ?? [], [analytics?.dayLedgers]);
  const selectedLedger = singleDay
    ? (dayLedgers.find(
        (item) => item.dayStartedAt === new Date(range.start).setHours(0, 0, 0, 0),
      ) ?? dayLedgers[0])
    : dayLedgers.at(-1);

  const dashboardFocus = analytics?.totals.activeMs ?? 0;
  const dashboardPause = analytics?.totals.pauseMs ?? 0;
  const effectiveTasks = useMemo<DayLedgerTask[]>(
    () => (analytics?.tasks ?? []).map((task) => ({ ...task, estimated: false })),
    [analytics?.tasks],
  );

  // 连续记录天数。必须用「截止今天的连续自然日序列」来数，不能用页头请求范围的 daily：
  // 今日看板的范围只有 1 个桶，用它数出来的连续天数恒为 0 或 1（用户库里真实是 4 天）。
  // 侧栏/热力图那份 168 天窗口正好满足「截止今天、连续自然日」的要求。
  const streakSeries = useMemo(
    () => (heatmapDaily && heatmapDaily.length > 0 ? heatmapDaily : (analytics?.daily ?? [])),
    [heatmapDaily, analytics?.daily],
  );
  const streakDays = useMemo(() => {
    /* 2026-10-02 修复：这里原本有**两处**凭空兜底 —— 无数据时 `return 14`，
       以及末尾的 `return streak || 14`（算出来是 0 时 `0` 为 falsy，又回落成 14）。
       于是一个今天完全没专注的日子会显示「连续打卡 14 天 (历史最佳)」。
       现在如实返回真实连续天数。 */
    if (streakSeries.length === 0) return 0;
    let streak = 0;
    for (let i = streakSeries.length - 1; i >= 0; i--) {
      if (streakSeries[i].activeMs > 0) streak++;
      else if (streak > 0) break;
    }
    return streak;
  }, [streakSeries]);

  /* 计算较昨日增减。
     2026-10-02 修复：原实现在「只有一天数据」或「取不到昨日」时 `return 42 * MINUTE`，
     于是**今天专注 0 分钟也会显示「较昨日增加 42 分钟」**。现在没有可比对的昨日数据
     就返回 0（既不显示凭空增长，也不误报下降）。 */
  // 昨日比较同样要取「截止今天的连续自然日序列」：单日范围只有 1 个桶，
  // 用 analytics.daily 永远凑不出两天 → 这段 UI 恒不显示（旧的 singleDay && length>=2 条件互斥）。
  const yesterdayDiff = useMemo(() => {
    if (!singleDay || streakSeries.length < 2) return null;
    const todayDaily = streakSeries[streakSeries.length - 1];
    const yestDaily = streakSeries[streakSeries.length - 2];
    if (!todayDaily || !yestDaily) return null;
    return todayDaily.activeMs - yestDaily.activeMs;
  }, [streakSeries, singleDay]);

  /* 共享层按天切好的会话切片。字段可选：数据层还没上线时继续用日账本区间兜底，
     上线后同一条渲染路径自动切到精确片段，不再需要改组件。 */
  const daySlices = useMemo(() => analytics?.daySlices ?? [], [analytics]);

  /* ── 视角数据（shared 已按契约算好，缺字段时用同一份范围数据兜底）──────────
     共享层的四个视角字段是「只加不改」的扩展：旧测试对象、旧缓存或数据层还没跟上的
     进程里可能没有它们。这里一律先读共享字段，读不到再用同一份**已经按范围裁剪过的**
     数据算一份等价读数 —— 不引入第二套口径，也不拿范围外的原始记录凑数。 */
  const sharedPauseSummary = analytics?.pauseSummary;
  const sharedComparison = analytics?.comparison;
  const sharedHeatmap = analytics?.heatmap;
  const sharedStreak = analytics?.streak;

  const pauseSummary = useMemo<SessionAnalyticsPauseSummary>(() => {
    if (sharedPauseSummary) return sharedPauseSummary;
    const items = (analytics?.timeline ?? []).flatMap((item) =>
      item.kind === 'pause' && item.endedAt !== null
        ? [{ start: item.startedAt, end: item.endedAt, durationMs: Math.max(0, item.durationMs) }]
        : [],
    );
    items.sort((left, right) => left.start - right.start || left.end - right.end);
    const totalMs = items.reduce((total, item) => total + item.durationMs, 0);
    const longestMs = items.reduce((longest, item) => Math.max(longest, item.durationMs), 0);
    return {
      count: items.length,
      totalMs,
      longestMs,
      averageMs: items.length > 0 ? totalMs / items.length : 0,
      items,
    };
  }, [analytics, sharedPauseSummary]);

  /* 对比视角：上一周期由共享层用完整会话账本算，缺字段时宁可显示「暂无」也不拿当前
     窗口里的数字冒充上一周期。 */
  const comparison: SessionAnalyticsComparison | null = sharedComparison ?? null;

  const heatmapDays = useMemo<SessionAnalyticsHeatmapDay[]>(() => {
    if (sharedHeatmap && sharedHeatmap.length > 0) return sharedHeatmap;
    /* 兜底与契约同口径：固定最近 30 个自然日（含今天），范围外强制归零、
       inRange=false，level 按窗口内最大值四等分。 */
    const series =
      heatmapDaily && heatmapDaily.length > 0 ? heatmapDaily : (analytics?.daily ?? []);
    const activeByDate = new Map(series.map((day) => [day.date, day.activeMs]));
    const today = new Date();
    const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const rangeStart = new Date(range.start);
    rangeStart.setHours(0, 0, 0, 0);
    const rangeEnd = new Date(range.end);
    rangeEnd.setHours(0, 0, 0, 0);
    rangeEnd.setDate(rangeEnd.getDate() + 1);
    const days: SessionAnalyticsHeatmapDay[] = [];
    for (let offset = 29; offset >= 0; offset -= 1) {
      const cursor = new Date(todayStart);
      cursor.setDate(cursor.getDate() - offset);
      const date = localDateKey(cursor.getTime());
      const inRange =
        cursor.getTime() >= rangeStart.getTime() && cursor.getTime() < rangeEnd.getTime();
      days.push({
        date,
        activeMs: inRange ? (activeByDate.get(date) ?? 0) : 0,
        level: 0,
        inRange,
      });
    }
    const maxActive = days.reduce((max, day) => Math.max(max, day.activeMs), 0);
    for (const day of days) {
      if (day.activeMs <= 0 || maxActive <= 0) day.level = 0;
      else if (day.activeMs <= maxActive * 0.25) day.level = 1;
      else if (day.activeMs <= maxActive * 0.5) day.level = 2;
      else if (day.activeMs <= maxActive * 0.75) day.level = 3;
      else day.level = 4;
    }
    return days;
  }, [analytics?.daily, heatmapDaily, range.end, range.start, sharedHeatmap]);

  /* 热力标题右侧的连续天数必须与 hero「连续记录」对得上。两个来源都是真实读数：
     · 168 天序列（heatmapDaily）通常最完整；
     · shared.streak 只按请求范围里的 daily 往回数，只请求「今天」时只能是 0/1。
     取两者较大值：范围较大而侧栏请求失败时，shared 还能给出区间内的连续天数；
     两边都有时不会让同一页出现两个不同的「连续」数字。 */
  const displayStreak = Math.max(streakSeries.length > 0 ? streakDays : 0, sharedStreak ?? 0);
  const rangeDays = Math.max(1, Math.round((range.end + 1 - range.start) / 86_400_000));
  const lensLabel = STATS_LENSES.find((item) => item.id === lens)?.label ?? '时间轴';

  // 时间线卡片的取数：单日 = 那一天的日账本区间；多日 = 整个范围的 timeline。
  // 修复前多日视图固定画 dayLedgers.at(-1)（范围最后一天），于是 7 天视图出现
  // 「大数字 14 小时 32 分钟、时间线却是 0 分钟」的自相矛盾。
  const spectrum = useMemo<SpectrumModel>(() => {
    if (multiDayMode) {
      return {
        title: '范围时间线',
        start: range.start,
        end: range.end,
        mode: 'range',
        // timeline 项是「范围裁剪后的专注/暂停」，没有 gap；未结束的项（endedAt 为空）不画。
        rangeIntervals: (analytics?.timeline ?? []).flatMap((item) =>
          item.endedAt === null
            ? []
            : [{ kind: item.kind, startedAt: item.startedAt, endedAt: item.endedAt }],
        ),
        slices: [],
      };
    }
    const ledger = selectedLedger;
    const dayStart = ledger?.dayStartedAt ?? new Date().setHours(0, 0, 0, 0);
    const dayEnd = new Date(dayStart);
    dayEnd.setDate(dayEnd.getDate() + 1);
    return {
      title: '当天时间线',
      start: dayStart,
      end: dayEnd.getTime() - 1,
      mode: 'day',
      rangeIntervals: [],
      slices: daySlices.filter((slice) => slice.date === localDateKey(dayStart)),
    };
  }, [multiDayMode, analytics?.timeline, selectedLedger, range.start, range.end, daySlices]);

  /* 目标达成率。
     2026-10-02 修复：原实现是 `... || 91` —— 达成率算出来是 0 时，`0` 是 falsy，
     于是**没有专注的一天会显示 91% 达成率**。改成如实显示 0。 */

  /* 纯度计算。
     2026-10-02 修复：原实现在无数据时回落 `'92.6'`（原型样例纯度），
     即空数据的一天会显示一份不存在的成绩。改成如实显示 0.0。 */

  return (
    <section
      className="history-insights stats-dashboard"
      data-lens={lens}
      aria-label={`专注统计 · ${lensLabel}`}
      style={{ '--stats-shift': `${slideDirection * 7}px` } as CSSProperties}
    >
      <div className="stats-dashboard-grid" id="statsDashboardGrid">
        {/* 概览常驻：大数字与四项读数不随视角切换重排。
            注意 summaryCount 传的是真实 `summary.count`：
            2026-10-02 修复前是 `summary.count || 4`，会话数为 0 时回落成 4，
            空数据的一天会显示「4 个专注会话」。0 是合法值，不该被当缺省。 */}
        <HeroFocusCard
          dashboardFocus={dashboardFocus}
          dashboardPause={dashboardPause}
          yesterdayDiff={yesterdayDiff}
          summaryCount={summary.count}
          effectiveTasks={effectiveTasks}
          streakDays={streakDays}
        />

        {/* 视角舞台：一次只渲染一个视角。key 让新视角挂载时重放 120ms 淡入；
            重排发生在动画之前，滚动容器不重置，所以切视角不跳滚动。 */}
        <div
          className="stats-lens-stage"
          id="statsLensStage"
          role="tabpanel"
          aria-label={`${lensLabel}视角`}
          data-lens={lens}
          key={lens}
        >
          {lens === 'timeline' && (
            <div
              className="card-widget dashboard-card-tile span-12 section-panel anim-in-2"
              id="tileTimeline"
            >
              <TimelineSpectrum
                spectrum={spectrum}
                dashboardFocus={dashboardFocus}
                dashboardPause={dashboardPause}
              />
            </div>
          )}

          {lens === 'hourly' && (
            <div
              className="card-widget dashboard-card-tile span-12 section-panel anim-in-2"
              id="tileRhythm"
            >
              <RhythmChartCard
                multiDay={multiDayMode}
                daily={analytics?.daily ?? []}
                hourly={analytics?.hourly ?? []}
                range={range}
                activePeriod={activePeriod}
                onPeriodClick={onPeriodClick}
                onHourDrill={onHourDrill}
                hourFilter={hourFilter}
              />
            </div>
          )}

          {lens === 'tasks' && (
            <>
              <div
                className="card-widget dashboard-card-tile span-5 section-panel anim-in-3"
                id="tileDonut"
              >
                <DonutAllocationCard tasks={effectiveTasks} totalActive={dashboardFocus} />
              </div>
              <div
                className="card-widget dashboard-card-tile span-7 section-panel anim-in-4"
                id="tileRanking"
              >
                <TopTasksLeaderboard
                  tasks={effectiveTasks}
                  query={taskQuery}
                  hoveredIndex={effectiveHoveredTaskIndex}
                  onTaskSelect={onTaskSelect}
                  onTaskHover={handleTaskHover}
                />
              </div>
            </>
          )}

          {lens === 'pause' && (
            <div
              className="card-widget dashboard-card-tile span-12 section-panel anim-in-3"
              id="tilePause"
            >
              <PauseLensCard summary={pauseSummary} range={range} singleDay={singleDay} />
            </div>
          )}

          {lens === 'compare' && (
            <div
              className="card-widget dashboard-card-tile span-12 section-panel anim-in-3"
              id="tileCompare"
            >
              <CompareLensCard
                currentMs={dashboardFocus}
                comparison={comparison}
                range={range}
                rangeDays={rangeDays}
                singleDay={singleDay}
              />
            </div>
          )}

          {lens === 'heatmap' && (
            <>
              <div
                className="card-widget dashboard-card-tile span-12 section-panel anim-in-3"
                id="tileHeat30"
              >
                <Heat30Card days={heatmapDays} streak={displayStreak} />
              </div>
              {/* 168 天矩阵保留在热力视角里：它和 30 天条读的是同一份每日账本。 */}
              <div
                className="card-widget dashboard-card-tile span-12 section-panel anim-in-5"
                id="tileHeatmap"
              >
                <FlowHeatmapCard daily={heatmapDaily ?? analytics?.daily ?? []} />
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

/* memo：父级的高频 state（悬停、外观菜单、账本选中、搜索框输入）不再让这棵
   「概览 + 当前视角 + 168 格热力图」的重量级子树整体重渲染。 */
export const HistoryInsights = memo(HistoryInsightsImpl);

/** 🌟 概览：大数字与四项读数。视角切换不重排这一块，只换下面的视角舞台。 */
function HeroFocusCard({
  dashboardFocus,
  dashboardPause,
  yesterdayDiff,
  summaryCount,
  effectiveTasks,
  streakDays,
}: {
  dashboardFocus: number;
  dashboardPause: number;
  yesterdayDiff: number | null;
  summaryCount: number;
  effectiveTasks: DayLedgerTask[];
  streakDays: number;
}) {
  const totalWithPause = dashboardFocus + dashboardPause;
  const presenceFocusPct =
    totalWithPause > 0 ? Math.round((dashboardFocus / totalWithPause) * 100) : 0;

  return (
    <div
      className="card-widget dashboard-card-tile span-12 hero-focus-card anim-in-1"
      id="tileHero"
    >
      <div className="focus-summary">
        <span className="summary-label">专注时长</span>
        <div className="hero-time-massive">
          <DurationText value={duration(dashboardFocus)} />
        </div>
        <div className="summary-secondary">
          <span>{summaryCount} 次专注</span>
          {yesterdayDiff !== null && yesterdayDiff !== 0 && (
            <span className={`hero-delta-pill ${yesterdayDiff > 0 ? 'positive' : 'negative'}`}>
              {yesterdayDiff > 0 ? '↑ 较昨日增加 ' : '↓ 较昨日减少 '}
              {duration(Math.abs(yesterdayDiff))}
            </span>
          )}
        </div>
      </div>
      {/* v1.6.0：三个读数此前没有任何口径说明，「关联任务 0 个」尤其容易被读成
          「一次任务都没关联」，实际它是「当前范围内有专注时长的**已关联任务条数**」。 */}
      <dl className="summary-facts">
        <div className="summary-fact-cell">
          <dt>暂停</dt>
          <dd className="is-pause" title="当前范围内的暂停总时长（跨午夜按自然日 0 点切分）">
            {duration(dashboardPause)}
          </dd>
        </div>
        <div className="summary-fact-cell">
          <dt>专注 / 在场</dt>
          <dd title="专注时长 ÷ 在场时长（专注 + 暂停）；只描述已记录时间里的专注比例，不是目标达成率">
            {presenceFocusPct}%
          </dd>
        </div>
        <div className="summary-fact-cell">
          <dt>关联任务</dt>
          <dd title="当前范围内真正有专注时长的已关联任务数；不含「未关联任务」与「旧记录（无片段归类）」">
            {effectiveTasks.filter((task) => task.taskId).length} 个
          </dd>
        </div>
        <div className="summary-fact-cell">
          <dt>连续记录</dt>
          <dd
            className={streakDays > 0 ? 'is-accent' : undefined}
            title="截至今天，往前连续有专注记录的天数（取自最近 168 天，与侧栏「每日记录」同源）"
          >
            {streakDays} 天
          </dd>
        </div>
      </dl>
    </div>
  );
}

/** 时间刻度：单日 00/06/12/18/24，多日范围换成首尾日期。 */
interface TimelineTick {
  label: string;
  offsetPct: number;
}

function buildScaleTicks(start: number, endExclusive: number): TimelineTick[] {
  const spanMs = Math.max(1, endExclusive - start);
  return Array.from({ length: 5 }, (_, index) => {
    const offsetPct = (index / 4) * 100;
    if (spanMs <= 25 * 3_600_000) {
      return { label: String(index * 6).padStart(2, '0'), offsetPct };
    }
    const stamp = new Date(start + (spanMs * index) / 4);
    return { label: `${stamp.getMonth() + 1}/${stamp.getDate()}`, offsetPct };
  });
}

/** 🌟 视角一：时间轴。
    左侧时间刻度 + 按真实起止定位的横条（Gantt）：专注实心块、暂停细线、空闲留白；
    跨天在进入/离开那一端留断口。竖轴读「几点」，横条读「多久」。 */
function TimelineSpectrum({
  spectrum,
  dashboardFocus,
  dashboardPause,
}: {
  spectrum: SpectrumModel;
  dashboardFocus: number;
  dashboardPause: number;
}) {
  const dayStart = spectrum.start;
  const dayEndExclusive = spectrum.end + 1;
  const spanMs = Math.max(1, dayEndExclusive - dayStart);
  const blocks = useMemo<SpectrumBlock[]>(() => {
    if (spectrum.mode === 'day') {
      const result: SpectrumBlock[] = [];
      for (const slice of spectrum.slices) {
        /* 共享层的 segments/pauses 是「按天裁切后的副本」：跨天信息保留在
           slice.crossDay 与 fullStart/fullEnd 上，不能再用 segment.startedAt
           去和 dayStart 比较（裁切后它必然等于 dayStart）。 */
        const startsBeforeSlice = slice.fullStart < slice.start;
        const endsAfterSlice =
          slice.fullEnd === null ? slice.end >= dayEndExclusive : slice.fullEnd > slice.end;
        for (const segment of slice.segments) {
          const start = Math.max(dayStart, slice.start, segment.startedAt);
          const rawEnd = segment.endedAt ?? slice.end;
          const end = Math.min(dayEndExclusive, slice.end, rawEnd);
          if (end <= start) continue;
          const touchesSliceStart = segment.startedAt <= slice.start;
          const touchesSliceEnd =
            segment.endedAt === null ? slice.end >= dayEndExclusive : segment.endedAt >= slice.end;
          const crossEntry = slice.crossDay && startsBeforeSlice && touchesSliceStart;
          const crossExit = slice.crossDay && endsAfterSlice && touchesSliceEnd;
          const crossDay = crossEntry || crossExit;
          result.push({
            key: `focus-${segment.id}`,
            kind: 'focus',
            start,
            end,
            crossEntry,
            crossExit,
            crossDay,
            label: `${crossDay ? '跨天 ' : ''}专注 · ${segment.title?.trim() || '未关联任务'} · ${clockLabel(start)}–${clockLabel(end)} · ${duration(end - start)}`,
          });
        }
        for (const pause of slice.pauses) {
          const start = Math.max(dayStart, slice.start, pause.pauseStartedAt);
          const rawEnd = pause.pauseEndedAt ?? slice.end;
          const end = Math.min(dayEndExclusive, slice.end, rawEnd);
          if (end <= start) continue;
          const touchesSliceStart = pause.pauseStartedAt <= slice.start;
          const touchesSliceEnd =
            pause.pauseEndedAt === null
              ? slice.end >= dayEndExclusive
              : pause.pauseEndedAt >= slice.end;
          const crossEntry = slice.crossDay && startsBeforeSlice && touchesSliceStart;
          const crossExit = slice.crossDay && endsAfterSlice && touchesSliceEnd;
          const crossDay = crossEntry || crossExit;
          result.push({
            key: `pause-${pause.id}`,
            kind: 'pause',
            start,
            end,
            crossEntry,
            crossExit,
            crossDay,
            label: `${crossDay ? '跨天 ' : ''}暂停 · ${clockLabel(start)}–${clockLabel(end)} · ${duration(end - start)}`,
          });
        }
      }
      return result.sort((left, right) => left.start - right.start || left.end - right.end);
    }
    /* range 模式画的是多日「范围时间线」，不是单日切片的兜底。 */
    return spectrum.rangeIntervals.flatMap((interval, index): SpectrumBlock[] => {
      const start = Math.max(dayStart, interval.startedAt);
      const end = Math.min(dayEndExclusive, interval.endedAt);
      if (end <= start) return [];
      return [
        {
          key: `interval-${index}`,
          kind: interval.kind === 'focus' ? 'focus' : 'pause',
          start,
          end,
          crossEntry: false,
          crossExit: false,
          crossDay: false,
          label: `${interval.kind === 'focus' ? '专注' : '暂停'} · ${clockLabel(start)}–${clockLabel(end)} · ${duration(end - start)}`,
        },
      ];
    });
  }, [spectrum, dayStart, dayEndExclusive]);
  const hasCrossDay = blocks.some((block) => block.crossDay);
  const ticks = buildScaleTicks(dayStart, dayEndExclusive);

  return (
    <>
      <div className="section-head">
        <div className="section-title-wrap">
          <h3>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              className="section-head-icon"
            >
              <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
            </svg>
            时间轴
            {hasCrossDay && <span className="spectrum-cross-badge">跨天</span>}
          </h3>
          <p>{spectrum.title} · 左侧为时间刻度；专注实心块、暂停细线、空白为无记录</p>
        </div>
        <div className="chart-legend-group">
          <span className="chart-legend-item">
            <span className="chart-legend-swatch is-focus" />
            专注
          </span>
          <span className="chart-legend-item">
            <span className="spectrum-legend-swatch is-pause" />
            暂停
          </span>
          <span className="chart-legend-note">暂停不叠加</span>
        </div>
      </div>

      <div className="spectrum-gantt">
        <div className="spectrum-axis" aria-hidden="true">
          {ticks.map((tick) => (
            <span
              key={tick.label}
              className="spectrum-axis-tick"
              style={{ top: `${tick.offsetPct}%` }}
            >
              {tick.label}
            </span>
          ))}
        </div>
        <div className="spectrum-track">
          <div className="spectrum-gridlines" aria-hidden="true">
            {ticks.map((tick) => (
              <i key={tick.label} style={{ top: `${tick.offsetPct}%` }} />
            ))}
          </div>
          <div
            className="spectrum-bar-wrap"
            id="spectrumBar"
            aria-label={`${spectrum.title}：专注实心块、暂停细线，空白为无记录`}
          >
            {blocks.map((block) => (
              <span
                key={block.key}
                role="img"
                tabIndex={0}
                aria-label={block.label}
                title={block.label}
                className={`spectrum-block ${block.kind}`}
                data-cross-entry={block.crossEntry ? 'true' : undefined}
                data-cross-exit={block.crossExit ? 'true' : undefined}
                style={{
                  top: `${((block.start - dayStart) / spanMs) * 100}%`,
                  width: `${((block.end - block.start) / spanMs) * 100}%`,
                }}
              />
            ))}
          </div>
        </div>
      </div>

      <div className="spectrum-note-row">
        <span>专注 {duration(dashboardFocus)}</span>
        <span>暂停 {duration(dashboardPause)}</span>
        <span>空白为无记录的时段</span>
      </div>
    </>
  );
}

/** 🌟 卡贴二：按小时分布 (Chronological Rhythm) */
/* 2026-10-02 修复：这五项原本各带一个 `defMs`（上午 130 分钟、下午 105 分钟、
   晚间 40 分钟），而渲染处直接写 `duration(p.defMs)` —— **从来不看真实数据**。
   于是无论今天有没有专注，时段胶囊永远显示 2 小时 10 分钟 / 1 小时 45 分钟 / 40 分钟。
   现在 `defMs` 已删除，数值由真实 `hourlyData` 按小时区间求和得到。 */
const PERIOD_CONFIG = [
  { name: '凌晨', range: '00–07时', start: 0, end: 6 },
  { name: '上午', range: '07–12时', start: 7, end: 11 },
  { name: '下午', range: '12–18时', start: 12, end: 17 },
  { name: '晚间', range: '18–22时', start: 18, end: 21 },
  { name: '深夜', range: '22–24时', start: 22, end: 23 },
];

/* 2026-10-02 修复：这里原本是 24 小时的**原型示例数据**（8 点 15m、9 点 45m/5m …）。
   没有真实区间时应当如实为空 —— 生成全 0 的 24 小时序列，而不是画一份假节律。 */
const EMPTY_HOURLY = Array.from({ length: 24 }, (_, h) => ({ h, f: 0, p: 0 }));

/* 2026-10-02 修复：这里原本是 7 天的**原型示例数据**（周一 270m、周二 310m …）。
   没有真实数据时应当如实为空。 */

function RhythmChartCard({
  multiDay,
  daily,
  hourly,
  range,
  activePeriod = -1,
  onPeriodClick,
  onHourDrill,
  hourFilter = null,
}: {
  multiDay: boolean;
  hourly: SessionAnalyticsHourly[];
  daily: SessionAnalyticsDaily[];
  range: TimeRange;
  activePeriod?: number;
  onPeriodClick?: (idx: number) => void;
  onHourDrill?: (window: { start: number; end: number } | null) => void;
  hourFilter?: { start: number; end: number } | null;
}) {
  const hourlyData = hourly.length
    ? hourly.map((hour) => ({ h: hour.hour, f: hour.activeMs / MINUTE, p: hour.pauseMs / MINUTE }))
    : EMPTY_HOURLY;

  /* 五个自然时段的真实专注时长：把 hourlyData（分钟）按区间求和后换算成毫秒。
     2026-10-02 修复前这里用的是原型写死的 defMs，永远不看真实数据。 */
  const periodFocusMs = useMemo(
    () =>
      PERIOD_CONFIG.map(
        (p) =>
          hourlyData
            .filter((item) => item.h >= p.start && item.h <= p.end)
            .reduce((sum, item) => sum + item.f, 0) * MINUTE,
      ),
    [hourlyData],
  );

  /* 钟点窗口 → 绝对时间。柱子与胶囊都通过它把「点了第几小时」翻译成
     页面层能直接用来筛账本的 [start, end)。
     窗口以范围起点那一天的 0 点为基准 —— 单日范围下它就是当天，多日范围下
     是范围第一天；hourly 是按范围累加的钟点分布，所以以范围起点为基准才与柱子一致。 */
  const hourWindow = useCallback(
    (startHour: number, endHourInclusive: number) => {
      const base = new Date(range.start);
      base.setHours(0, 0, 0, 0);
      const start = new Date(base);
      start.setHours(startHour, 0, 0, 0);
      const end = new Date(base);
      end.setHours(endHourInclusive + 1, 0, 0, 0);
      return { start: start.getTime(), end: end.getTime() };
    },
    [range.start],
  );
  const isWindowActive = (window: { start: number; end: number }) =>
    hourFilter !== null && hourFilter.start === window.start && hourFilter.end === window.end;
  /* 点柱子：下钻到那一个小时；再点同一根取消。 */
  const toggleHour = (hour: number) => {
    const window = hourWindow(hour, hour);
    onHourDrill?.(isWindowActive(window) ? null : window);
  };
  /* 点时段胶囊：下钻到整个时段（与柱子互斥，点了胶囊就清掉单小时）。 */
  const togglePeriod = (idx: number) => {
    onPeriodClick?.(idx);
    const period = PERIOD_CONFIG[idx];
    const window = hourWindow(period.start, period.end);
    onHourDrill?.(isWindowActive(window) ? null : window);
  };

  const dailyBars = daily.map((day) => ({
    label: day.date.slice(5).replace('-', '/'),
    f: day.activeMs / MINUTE,
    p: day.pauseMs / MINUTE,
  }));
  // 柱高只表示专注：暂停不再叠加进柱体，刻度按专注峰值定。
  const rawDailyMax = Math.max(360, ...dailyBars.map((day) => day.f));
  const dailyMaxHours = Math.max(4, Math.ceil(rawDailyMax / 60 / 2) * 2);
  const dailyMax = dailyMaxHours * 60;
  const totalPeriodFocusMs = periodFocusMs.reduce((sum, ms) => sum + ms, 0);
  /* 刻度只在最上面那格带单位，下面三格裸数字。
     原来四格各写一遍「60 分钟 / 45 分钟 / 30 分钟 / 15 分钟」，同一行里重复四遍单位，
     刻度区被撑宽，也不像坐标轴。 */
  const gridMarks = multiDay
    ? [
        { topPct: 0, label: `${dailyMaxHours} 小时`, guide: false },
        {
          topPct: 25,
          label: ((dailyMaxHours * 3) / 4).toFixed(dailyMaxHours % 4 === 0 ? 0 : 1),
          guide: true,
        },
        {
          topPct: 50,
          label: (dailyMaxHours / 2).toFixed(dailyMaxHours % 2 === 0 ? 0 : 1),
          guide: false,
        },
        {
          topPct: 75,
          label: (dailyMaxHours / 4).toFixed(dailyMaxHours % 4 === 0 ? 0 : 1),
          guide: false,
        },
      ]
    : [
        { topPct: 0, label: '60 分钟', guide: false },
        { topPct: 25, label: '45', guide: true },
        { topPct: 50, label: '30', guide: false },
        { topPct: 75, label: '15', guide: false },
      ];
  return (
    <>
      <div className="section-head">
        <div className="section-title-wrap">
          <h3 id="chartHeaderTitle">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              className="section-head-icon"
            >
              <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
            </svg>
            {multiDay ? '自然日专注对比' : '按小时分布'}
          </h3>
          <p id="chartHeaderSub">
            {multiDay
              ? '周期内每个自然日的专注时长对比（暂停不叠加）'
              : '每小时专注时长（暂停不叠加；点击下方时段可高亮筛选）'}
          </p>
        </div>
        <div className="chart-legend-group">
          <span className="chart-legend-item">
            <span className="chart-legend-swatch is-focus" />
            专注时长
          </span>
          <span className="chart-legend-note">暂停不叠加</span>
        </div>
      </div>

      <div className="rhythm-chart-box">
        <div className="rhythm-grid-lines">
          {gridMarks.map((mark) => (
            <div
              key={mark.label}
              className={`rhythm-grid-line ${mark.guide ? 'rhythm-target-guide' : ''}`}
              style={{ top: `${mark.topPct}%` }}
            >
              <span className="rhythm-grid-tag" id={mark.guide ? 'rhythmGridGuideTag' : undefined}>
                {mark.label}
              </span>
            </div>
          ))}
        </div>

        <div className="bars-row" id="rhythmBarContainer">
          {!multiDay
            ? hourlyData.map((item) => {
                const isActive = item.f > 0;
                const fPct = Math.min(100, Math.round((item.f / 60) * 100));
                const hourStr = `${String(item.h).padStart(2, '0')}:00`;
                const showLbl = item.h % 4 === 0 || item.h === 23 ? hourStr : '';

                // 时段高亮过滤判定
                let opacity = '1';
                if (activePeriod >= 0 && activePeriod < PERIOD_CONFIG.length) {
                  const p = PERIOD_CONFIG[activePeriod];
                  opacity = item.h >= p.start && item.h <= p.end ? '1' : '0.22';
                }
                const drilled = isWindowActive(hourWindow(item.h, item.h));

                const tipText = `${hourStr} · 专注 ${duration(item.f * MINUTE)}${item.p ? ` · 暂停 ${duration(item.p * MINUTE)}` : ''}`;

                return (
                  <button
                    type="button"
                    key={item.h}
                    className={`bar-col${drilled ? ' is-drilled' : ''}`}
                    data-hour={item.h}
                    /* 有专注的小时可以点：下钻到这一小时，账本随之筛到该时段。
                       空柱子仍占位（保持 24 根等宽），但不可点。 */
                    disabled={!isActive}
                    aria-pressed={drilled}
                    aria-label={
                      isActive ? `${tipText}。点击只看这一小时的会话` : `${hourStr} 没有记录`
                    }
                    onClick={() => toggleHour(item.h)}
                    style={{ opacity, transition: 'opacity 0.2s ease' }}
                  >
                    {isActive ? (
                      <div className="bar-track active">
                        <div className="bar-seg-focus" style={{ height: `${fPct}%` }} />
                      </div>
                    ) : (
                      <div className="bar-track inactive">
                        <div className="bar-empty-dot" />
                      </div>
                    )}
                    <div className="bar-time-lbl">{showLbl}</div>
                    <div className="bar-hover-tip">{tipText}</div>
                  </button>
                );
              })
            : dailyBars.map((item, idx) => {
                const fPct = Math.min(100, Math.round((item.f / dailyMax) * 100));
                const h = (item.f / 60).toFixed(1);
                const tipText = `${item.label} · 专注 ${h} 小时${item.p ? ` · 暂停 ${duration(item.p * MINUTE)}（未计入柱高）` : ''}`;
                const showStep =
                  dailyBars.length <= 10 ||
                  idx === 0 ||
                  idx === dailyBars.length - 1 ||
                  idx % Math.ceil(dailyBars.length / 7) === 0;
                return (
                  <div
                    key={idx}
                    className="bar-col"
                    tabIndex={item.f > 0 || item.p > 0 ? 0 : undefined}
                    aria-label={item.f > 0 || item.p > 0 ? tipText : undefined}
                  >
                    <div className="bar-track is-daily">
                      <div className="bar-seg-focus" style={{ height: `${fPct}%` }} />
                    </div>
                    <div className="bar-time-lbl">{showStep ? item.label : ''}</div>
                    <div className="bar-hover-tip">{tipText}</div>
                  </div>
                );
              })}
        </div>
      </div>

      {/* 五大自然时段胶囊 —— 数值来自真实 hourlyData 按小时区间求和 */}
      {!multiDay && (
        <div className="period-capsule-row" id="periodRow">
          {PERIOD_CONFIG.map((p, idx) => {
            const isActive = activePeriod === idx;
            const focusMs = periodFocusMs[idx] ?? 0;
            const sharePct =
              totalPeriodFocusMs > 0 ? Math.round((focusMs / totalPeriodFocusMs) * 100) : 0;
            const drilled = isWindowActive(hourWindow(p.start, p.end));
            return (
              <button
                type="button"
                key={idx}
                className={`period-cap-card ${isActive ? 'active' : ''}${drilled ? ' is-drilled' : ''}`}
                aria-pressed={isActive}
                title={`点击只看 ${p.range} 的会话`}
                onClick={() => togglePeriod(idx)}
              >
                <div className="period-cap-head">
                  <span>{p.name}</span>
                  <span>{p.range}</span>
                </div>
                <div className="period-cap-val">{duration(focusMs)}</div>
                <span className="period-cap-meter" aria-hidden="true">
                  <i style={{ width: `${sharePct}%` }} />
                </span>
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}

/** 🌟 卡贴三：清单分类投入占比 (Donut Allocation) */
function DonutAllocationCard({
  tasks,
  totalActive,
}: {
  tasks: DayLedgerTask[];
  totalActive: number;
}) {
  const allocation = useMemo(
    () => buildDashboardTaskAllocation(tasks, totalActive),
    [tasks, totalActive],
  );

  const [hoveredItem, setHoveredItem] = useState<{ name: string; dur: string; pct: string } | null>(
    null,
  );

  // 与侧栏「清单分类」共用同一调色板（statsLedgerModel 的 ALLOCATION_COLORS）：
  // 修复前环形图自带一套 4 色（第 4 色灰 #94A3B8）、侧栏自带另一套 4 色（第 4 色橙 #F59E0B），
  // 同一个分类在两侧颜色不同，用户对不上。索引取模，聚合桶也不会出现 undefined。
  const colors = ALLOCATION_COLORS;
  const circumference = 238.76; // 2 * PI * 38

  /* 没有真实分配数据时就如实为空。
     2026-10-01 修复：这里原本放了一份原型样例分类（工作任务 55% / 深度学习 25% /
     个人生活 12% / 自由探索 8%），于是空数据的一天会显示一份**不存在的**投入占比。
     原型是设计稿，样例占比只是占位，不是可以渲染给用户的读数。 */
  const categories =
    allocation.items.length > 0
      ? allocation.items.map((item, i) => ({
          key: item.key,
          title: item.title,
          share: item.share,
          activeMs: item.activeMs,
          color: colors[i % colors.length],
        }))
      : [];

  let currentOffset = 0;
  const segments = categories.map((c) => {
    const dashLength = (c.share / 100) * circumference;
    const strokeDasharray = `${dashLength.toFixed(1)} ${(circumference - dashLength).toFixed(1)}`;
    const strokeDashoffset = -currentOffset;
    currentOffset += dashLength;
    return { ...c, strokeDasharray, strokeDashoffset };
  });

  return (
    <>
      <div className="section-head">
        <div className="section-title-wrap">
          <h3>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              className="section-head-icon"
            >
              <path d="M21.21 15.89A10 10 0 1 1 8 2.83" />
              <path d="M22 12A10 10 0 0 0 12 2v10z" />
            </svg>
            清单分类投入占比
          </h3>
          <p>按有效专注时长统计的任务投入分布</p>
        </div>
      </div>

      <div className="donut-alloc-body">
        <div className="donut-top-display">
          <div className="donut-svg-wrap">
            <svg
              viewBox="0 0 100 100"
              width="135"
              height="135"
              style={{ transform: 'rotate(-90deg)' }}
            >
              <circle
                cx="50"
                cy="50"
                r="38"
                fill="transparent"
                stroke="var(--bg-hover)"
                strokeWidth="11"
              />
              {segments.map((seg) => (
                <circle
                  key={seg.key}
                  cx="50"
                  cy="50"
                  r="38"
                  fill="transparent"
                  stroke={seg.color}
                  strokeWidth={hoveredItem?.name === seg.title ? '13' : '11'}
                  strokeDasharray={seg.strokeDasharray}
                  strokeDashoffset={seg.strokeDashoffset}
                  onMouseEnter={() =>
                    setHoveredItem({
                      name: seg.title,
                      dur: duration(seg.activeMs),
                      pct: `${seg.share}%`,
                    })
                  }
                  onMouseLeave={() => setHoveredItem(null)}
                  style={{
                    transition: 'stroke-width .16s ease, opacity .16s ease',
                    cursor: 'pointer',
                  }}
                />
              ))}
            </svg>
            <div className="donut-center-metric" id="donutCenterBox">
              <span className="d-big" id="donutCenterVal">
                {hoveredItem ? hoveredItem.pct : formatStatDuration(totalActive)}
              </span>
              <span className="d-lbl" id="donutCenterLbl">
                {hoveredItem ? '投入占比' : '专注时长'}
              </span>
            </div>
          </div>
        </div>

        <div className="alloc-list">
          {categories.length === 0 ? (
            <div className="dashboard-empty-hint">当前范围暂无专注分类记录</div>
          ) : (
            categories.map((c) => {
              const isHovered = hoveredItem && hoveredItem.name === c.title;
              const isDimmed = hoveredItem && !isHovered;
              return (
                <div
                  className={`alloc-row ${isHovered ? 'is-hovered' : ''}`}
                  key={c.key}
                  onMouseEnter={() =>
                    setHoveredItem({ name: c.title, dur: duration(c.activeMs), pct: `${c.share}%` })
                  }
                  onMouseLeave={() => setHoveredItem(null)}
                  style={{ opacity: isDimmed ? 0.48 : 1 }}
                >
                  <div className="alloc-row-main">
                    <div className="alloc-left">
                      <span className="alloc-color-dot" style={{ background: c.color }} />
                      <span className="alloc-name" title={c.title}>
                        {c.title}
                      </span>
                    </div>
                    <div className="alloc-right">
                      <span className="alloc-dur">{duration(c.activeMs)}</span>
                      <span className="alloc-pct-tag">{c.share}%</span>
                    </div>
                  </div>
                  <div className="alloc-micro-bar-track">
                    <div
                      className="alloc-micro-bar-fill"
                      style={{ width: `${c.share}%`, background: c.color }}
                    />
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </>
  );
}

/** 🌟 卡贴四：重点任务专注排行榜 (Top Focused Tasks) */
function TopTasksLeaderboard({
  tasks,
  query,
  hoveredIndex,
  onTaskSelect,
  onTaskHover,
}: {
  tasks: DayLedgerTask[];
  query?: string;
  hoveredIndex?: number | null;
  onTaskSelect?: (taskId: string | null, title: string) => void;
  onTaskHover?: (idx: number | null) => void;
}) {
  const keyword = (query ?? '').trim().toLowerCase();
  const matched = keyword ? tasks.filter((t) => t.title.toLowerCase().includes(keyword)) : tasks;
  const topTasks = matched.slice(0, 4);
  const maxMs = topTasks[0]?.activeMs || 1;

  return (
    <>
      <div className="section-head">
        <div className="section-title-wrap">
          <h3>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              className="section-head-icon"
            >
              <line x1="18" y1="20" x2="18" y2="10" />
              <line x1="12" y1="20" x2="12" y2="4" />
              <line x1="6" y1="20" x2="6" y2="14" />
            </svg>
            重点任务专注排行
          </h3>
          <p>按有效专注时长排序 · 点击可定位到对应会话</p>
        </div>
      </div>

      <div className="leaderboard-container">
        {topTasks.length === 0 ? (
          <div className="dashboard-empty-hint">
            {keyword ? '未匹配到包含该关键词的任务记录' : '当前范围暂无专注任务记录'}
          </div>
        ) : (
          topTasks.map((task, idx) => {
            const rankNum = String(idx + 1).padStart(2, '0');
            const pct = Math.round((task.activeMs / maxMs) * 100);
            const isSelected = hoveredIndex === idx;

            return (
              <button
                type="button"
                className={`task-rank-card ${isSelected ? 'is-selected' : ''}`}
                key={task.key}
                onClick={() => onTaskSelect?.(task.taskId, task.title)}
                onMouseEnter={() => onTaskHover?.(idx)}
                onMouseLeave={() => onTaskHover?.(null)}
              >
                <div className="tr-top-row">
                  <div className="tr-left">
                    <span className="tr-rank-num">{rankNum}</span>
                    <span className="tr-title" title={task.title}>
                      {task.title}
                    </span>
                  </div>
                  <div className="tr-right">
                    {/* 度量条跟着读数走：贴在时长左边当刻度，不再整行铺成一条蓝色下划线 */}
                    <span className="tr-bar-track" aria-hidden="true">
                      <span className="tr-bar-fill" style={{ width: `${pct}%` }} />
                    </span>
                    <span className="tr-time">{duration(task.activeMs)}</span>
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>
    </>
  );
}

/** 🌟 视角四：暂停。三个读数 + 暂停分布条，数据来自 shared 的 pauseSummary
    （与窗口有交集的暂停已按裁剪后的时长计入，跨窗口那一段不会被整段丢掉或整段计入）。 */
function PauseLensCard({
  summary,
  range,
  singleDay,
}: {
  summary: SessionAnalyticsPauseSummary;
  range: TimeRange;
  singleDay: boolean;
}) {
  const spanMs = Math.max(1, range.end + 1 - range.start);
  const ticks = buildScaleTicks(range.start, range.end + 1);

  return (
    <>
      <div className="section-head">
        <div className="section-title-wrap">
          <h3>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              className="section-head-icon"
            >
              <circle cx="12" cy="12" r="9" />
              <line x1="9" y1="9" x2="9" y2="15" />
              <line x1="15" y1="9" x2="15" y2="15" />
            </svg>
            暂停
          </h3>
          <p>
            {singleDay ? '当天' : '当前范围'}
            的暂停次数、裁剪后总时长与最长一次；分布条按起止时间定位
          </p>
        </div>
        <span className="pause-average">平均每次 {duration(summary.averageMs)}</span>
      </div>

      <dl className="pause-stats">
        <div className="pause-stat">
          <dt>次数</dt>
          <dd>{summary.count} 次</dd>
        </div>
        <div className="pause-stat">
          <dt>总时长</dt>
          <dd className="is-pause">{duration(summary.totalMs)}</dd>
        </div>
        <div className="pause-stat">
          <dt>最长一次</dt>
          <dd>{duration(summary.longestMs)}</dd>
        </div>
      </dl>

      <div className="pause-strip-wrap">
        <div className="pause-strip" id="pauseDistribution" aria-label="暂停分布条">
          {summary.items.map((item, index) => {
            const label = `暂停 ${clockLabel(item.start)}–${clockLabel(item.end)} · ${duration(item.durationMs)}`;
            return (
              <span
                key={`${item.start}-${index}`}
                role="img"
                tabIndex={0}
                className="pause-strip-item"
                data-pause-index={index}
                aria-label={label}
                title={label}
                style={{
                  left: `${((item.start - range.start) / spanMs) * 100}%`,
                  width: `${(item.durationMs / spanMs) * 100}%`,
                }}
              />
            );
          })}
        </div>
        <div className="pause-strip-ticks" aria-hidden="true">
          {ticks.map((tick) => (
            <span key={tick.label} style={{ left: `${tick.offsetPct}%` }}>
              {tick.label}
            </span>
          ))}
        </div>
      </div>

      {summary.items.length === 0 && <p className="dashboard-empty-hint">当前范围没有暂停记录。</p>}
    </>
  );
}

/** 🌟 视角五：对比。当前窗口与紧邻的等长上一周期并列；上一周期为 0 时只写
    「上一周期无记录」，不拿 0 做分母造一个假比例。 */
function CompareLensCard({
  currentMs,
  comparison,
  range,
  rangeDays,
  singleDay,
}: {
  currentMs: number;
  comparison: SessionAnalyticsComparison | null;
  range: TimeRange;
  rangeDays: number;
  singleDay: boolean;
}) {
  const previousMs = comparison?.previousActiveMs ?? 0;
  const deltaMs = comparison ? comparison.deltaMs : currentMs - previousMs;
  const deltaRatio = comparison
    ? comparison.deltaRatio
    : previousMs > 0
      ? deltaMs / previousMs
      : null;
  const maxMs = Math.max(currentMs, previousMs, 1);
  const currentFill = currentMs / maxMs;
  const previousFill = previousMs / maxMs;
  /* 单日范围可能停在前几天（日期步进器），这时写「今天/昨天」会与页头日期打架；
     只有真的看今天才用相对词，其余单日写 M/D。 */
  const viewingToday = singleDay && isSameLocalDay(range.start, Date.now());
  const singleDayLabel = (stamp: number) => {
    const date = new Date(stamp);
    return `${date.getMonth() + 1}/${date.getDate()}`;
  };
  const previousDayStart = new Date(range.start);
  previousDayStart.setDate(previousDayStart.getDate() - 1);
  const periodLabel = singleDay
    ? viewingToday
      ? '今天'
      : singleDayLabel(range.start)
    : `近 ${rangeDays} 天`;
  const previousLabel = singleDay
    ? viewingToday
      ? '昨天'
      : singleDayLabel(previousDayStart.getTime())
    : `上一个 ${rangeDays} 天`;
  const ratioLabel =
    previousMs > 0 && deltaRatio !== null
      ? `${deltaRatio >= 0 ? '+' : ''}${Math.round(deltaRatio * 100)}%`
      : '上一周期无记录';
  const deltaLabel =
    deltaMs === 0 ? '持平' : `${deltaMs > 0 ? '多' : '少'} ${duration(Math.abs(deltaMs))}`;

  return (
    <>
      <div className="section-head">
        <div className="section-title-wrap">
          <h3>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              className="section-head-icon"
            >
              <line x1="4" y1="20" x2="4" y2="10" />
              <line x1="12" y1="20" x2="12" y2="4" />
              <line x1="20" y1="20" x2="20" y2="14" />
            </svg>
            对比
          </h3>
          <p>
            {periodLabel}与{previousLabel}是等长区间；上一周期只取紧邻前一段，不与当前范围重叠
          </p>
        </div>
        <div className="compare-head-side">
          <span className={`compare-delta ${deltaMs > 0 ? 'is-up' : deltaMs < 0 ? 'is-down' : ''}`}>
            {deltaMs === 0 ? '持平' : `${deltaMs > 0 ? '↑' : '↓'} ${deltaLabel}`}
            <span className="compare-ratio">{ratioLabel}</span>
          </span>
        </div>
      </div>

      <div className="compare-rows">
        <div className="compare-row is-current">
          <span className="compare-row-label">{periodLabel}</span>
          <span className="compare-track" aria-hidden="true">
            <i className="compare-bar" style={{ '--compare-fill': currentFill } as CSSProperties} />
          </span>
          <span className="compare-row-value">{duration(currentMs)}</span>
        </div>
        <div className="compare-row is-previous">
          <span className="compare-row-label">{previousLabel}</span>
          <span className="compare-track" aria-hidden="true">
            <i
              className="compare-bar"
              style={{ '--compare-fill': previousFill } as CSSProperties}
            />
          </span>
          <span className="compare-row-value">{comparison ? duration(previousMs) : '—'}</span>
        </div>
      </div>

      <p className="compare-note">
        口径：有效专注时长；两段长度相同，接近 0 的上一周期会如实写「无记录」。
      </p>
    </>
  );
}

/** 🌟 视角六：热力。最近 30 个自然日的方块，今天描边；streak 写在标题右侧。 */
function Heat30Card({ days, streak }: { days: SessionAnalyticsHeatmapDay[]; streak: number }) {
  const todayKey = localDateKey(Date.now());
  const middle = days[Math.floor(days.length / 2)];

  return (
    <>
      <div className="section-head">
        <div className="section-title-wrap">
          <h3>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              className="section-head-icon"
            >
              <rect x="3" y="3" width="7" height="7" />
              <rect x="14" y="3" width="7" height="7" />
              <rect x="14" y="14" width="7" height="7" />
              <rect x="3" y="14" width="7" height="7" />
            </svg>
            热力
          </h3>
          <p>最近 30 个自然日 · 范围外不取数；今天带描边</p>
        </div>
        <div className="heat30-head-side">
          <span className="heatmap-streak" title="截至今天，往前连续有专注记录的自然天数">
            连续 <strong>{streak}</strong> 天
          </span>
          <span className="heat30-legend" aria-hidden="true">
            少
            {[0, 1, 2, 3, 4].map((level) => (
              <i key={level} data-level={level} />
            ))}
            多
          </span>
        </div>
      </div>

      <div
        className="heat30-grid"
        id="heat30Grid"
        role="list"
        aria-label="最近 30 个自然日的专注密度"
      >
        {days.map((day) => (
          <span
            key={day.date}
            role="listitem"
            className="heat30-cell"
            data-level={day.level}
            data-in-range={day.inRange ? 'true' : 'false'}
            data-today={day.date === todayKey ? 'true' : undefined}
            title={`${day.date}：${
              day.inRange
                ? day.activeMs > 0
                  ? `专注 ${duration(day.activeMs)}`
                  : '没有专注记录'
                : '不在当前范围，不取数'
            }`}
          />
        ))}
      </div>

      <div className="heat30-axis" aria-hidden="true">
        <span>{days[0]?.date.slice(5).replace('-', '/') ?? ''}</span>
        <span>{middle?.date.slice(5).replace('-', '/') ?? ''}</span>
        <span>今天</span>
      </div>
    </>
  );
}

/** 🌟 卡贴五：心流活跃热力 (24 周心流矩阵 (近半年)) */
function FlowHeatmapCard({ daily }: { daily: SessionAnalyticsDaily[] }) {
  const matrix = useMemo(() => {
    const map = new Map<string, { activeMs: number; sessionCount: number }>();
    for (const d of daily) map.set(d.date, { activeMs: d.activeMs, sessionCount: d.sessionCount });

    const today = new Date();
    /* v1.6.0：矩阵列数按周对齐后，最左可能比数据窗口早 1–6 天（今天为周中时）。
       那些格子不在「最近 168 天」窗口内，绝不能画成「这天没有记录」——它们只是没取数。 */
    const windowStartKey = daily.length > 0 ? daily[0].date : null;
    const cols: Array<
      Array<{
        date: string;
        activeMs: number;
        sessionCount: number;
        level: number;
        future: boolean;
        outside: boolean;
      }>
    > = [];
    const dayOfWeek = today.getDay();
    const endOffset = (7 - dayOfWeek) % 7;
    const endDate = new Date(today);
    endDate.setDate(today.getDate() + endOffset);
    const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    /* v1.6.0：列数按「必须覆盖最近 HEATMAP_WINDOW_DAYS 天」反推，而不是写死 24 列。
       右端对齐本周周日（今天是周中时右端必然有未来格子），若固定 24 列，矩阵窗口整体
       右移，最左最多 6 天真实记录会被挤出矩阵、永远画不出来。 */
    const weeks = Math.ceil((HEATMAP_WINDOW_DAYS + endOffset) / 7);

    for (let w = weeks - 1; w >= 0; w--) {
      const colDays: Array<{
        date: string;
        activeMs: number;
        sessionCount: number;
        level: number;
        future: boolean;
        outside: boolean;
      }> = [];
      for (let d = 0; d < 7; d++) {
        const curDate = new Date(endDate);
        const dayIdx = w * 7 + (6 - d);
        curDate.setDate(endDate.getDate() - dayIdx);
        const dateStr = `${curDate.getFullYear()}-${String(curDate.getMonth() + 1).padStart(2, '0')}-${String(curDate.getDate()).padStart(2, '0')}`;
        const match = map.get(dateStr) ?? { activeMs: 0, sessionCount: 0 };
        const mins = Math.round(match.activeMs / MINUTE);

        let level = 0;
        if (mins > 240) level = 4;
        else if (mins > 120) level = 3;
        else if (mins > 60) level = 2;
        else if (mins > 0) level = 1;

        colDays.push({
          date: dateStr,
          activeMs: match.activeMs,
          sessionCount: match.sessionCount,
          level,
          future: dateStr > todayKey,
          outside: windowStartKey !== null && dateStr < windowStartKey,
        });
      }
      cols.unshift(colDays);
    }
    return cols;
  }, [daily]);

  return (
    <>
      <div className="section-head">
        <div className="section-title-wrap">
          <h3>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              className="section-head-icon"
            >
              <rect x="3" y="3" width="7" height="7" />
              <rect x="14" y="3" width="7" height="7" />
              <rect x="14" y="14" width="7" height="7" />
              <rect x="3" y="14" width="7" height="7" />
            </svg>
            每日记录
          </h3>
          <p>最近 168 天的专注密度记录</p>
        </div>
        <div className="hm-legend-row">
          <span>较少</span>
          <div className="hm-leg-box" style={{ background: 'var(--heatmap-0)' }} />
          <div className="hm-leg-box" style={{ background: 'var(--heatmap-1)' }} />
          <div className="hm-leg-box" style={{ background: 'var(--heatmap-2)' }} />
          <div className="hm-leg-box" style={{ background: 'var(--heatmap-3)' }} />
          <div className="hm-leg-box" style={{ background: 'var(--heatmap-4)' }} />
          <span>充沛</span>
        </div>
      </div>

      <div className="heatmap-container-flex">
        <div className="hm-day-labels">
          <span className="hm-day-lbl">周一</span>
          <span className="hm-day-lbl">周三</span>
          <span className="hm-day-lbl">周五</span>
          <span className="hm-day-lbl">周日</span>
        </div>
        <div className="heatmap-strip-wrap" id="heatmapStrip">
          {matrix.map((col, cIdx) => (
            <div className="hm-col" key={cIdx}>
              {col.map((cell) => (
                <div
                  key={cell.date}
                  className="hm-box"
                  style={{
                    background: `var(--heatmap-${cell.level})`,
                    visibility: cell.outside ? 'hidden' : undefined,
                  }}
                  data-future={cell.future ? 'true' : undefined}
                  data-outside={cell.outside ? 'true' : undefined}
                  title={
                    cell.outside
                      ? undefined
                      : cell.future
                        ? `${cell.date}：还没到`
                        : `${cell.date}: 专注 ${duration(cell.activeMs)}, ${cell.sessionCount} 轮`
                  }
                />
              ))}
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
