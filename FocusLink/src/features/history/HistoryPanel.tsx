// 历史与统计工作台：以真实账本与可用宽度组织统计、筛选和会话详情。
// 可调整的三栏工作区、窄窗口账本入口、真实图表与任务关联。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '../../styles/stats-workbench.css';
import { SessionLedger } from './SessionLedger';
import { formatMinutes } from '../../lib/time';
import { useStore } from '../../app/store';
import {
  getDayRange,
  shiftLocalDay,
  summarizeAnalyticsRange,
  type RangePreset,
  type TimeRange,
} from './historyStats';
import type { FocusSession } from '@shared/types';
import { includesFocusSessionInDailyLedger } from '@shared/sessionAnalytics';
import type {
  SessionAnalyticsDaily,
  SessionAnalyticsResult,
  SessionAnalyticsTimelineItem,
} from '@shared/ipc/api';
import { HistoryInsights, STATS_LENSES, type StatsLens } from './HistoryInsights';
import { TaskPicker } from '../tasks/TaskPicker';
import type { Task } from '@shared/types';
import { useWorkspaceColumns } from '../../ui/WorkspaceColumns';
import {
  HEATMAP_WINDOW_DAYS,
  buildStatsSidebarCategories,
  formatStatDuration,
  summarizeRangeWindows,
  type StatsRangeWindows,
  type StatsSidebarCategory,
} from './statsLedgerModel';

type StatsPreset = RangePreset | 'heatmap';

/* 侧栏第一层（范围）的四个入口。视角是第二层，见 STATS_LENSES。 */
type StatsRangeViewId = 'today' | '7d' | '30d' | 'heatmap';

interface StatsRangeView {
  id: StatsRangeViewId;
  label: string;
  value: string;
  active: boolean;
  onSelect: () => void;
  title: string;
}

// Web Audio API 晶莹和弦音效合成器
function playWebAudioChime(kind: 'kpi' | 'click') {
  if (
    typeof document !== 'undefined' &&
    document.documentElement.getAttribute('data-sound') === 'off'
  ) {
    return;
  }
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    // 复用同一个 AudioContext：每次新建要 100ms 级主线程开销，连续点击会顶到帧。
    if (!chimeContext) chimeContext = new AudioCtx();
    const ctx = chimeContext;
    if (ctx.state === 'suspended') void ctx.resume();
    const now = ctx.currentTime;
    const freqs = kind === 'kpi' ? [523.25, 659.25, 783.99] : [587.33, 880];
    freqs.forEach((f, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f, now + i * 0.035);
      gain.gain.setValueAtTime(0.025, now + i * 0.035);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.035 + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.035);
      osc.stop(now + i * 0.035 + 0.24);
    });
  } catch {}
}

/** 点击音效共用一条音频上下文，首次使用时创建，之后只排 oscillator。 */
let chimeContext: AudioContext | null = null;

/* 只在取值真的变化时才写 <html> 属性：重复写同值是白做，还会让浏览器把整棵文档标记为
   样式失效。 */
function applyStatsAppearance(root: HTMLElement, attributes: Record<string, string>) {
  for (const [key, value] of Object.entries(attributes)) {
    if (root.getAttribute(key) !== value) root.setAttribute(key, value);
  }
}

/* HistoryInsights 的 onSelectRange 目前没有任何消费方：用模块级常量避免每次 render 换身份。 */
const NO_SELECT_RANGE = () => undefined;

/** 时段筛选 chip 的读数：跨小时窗口写成「09:00–12:00」，单小时写成「09:00–10:00」。 */
function formatHourWindow(window: { start: number; end: number }): string {
  const clock = (value: number) => {
    const date = new Date(value);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  };
  return `${clock(window.start)}–${clock(window.end)}`;
}

/**
 * 历史与统计的重取条件：计时状态变化，或任何一方改了账本记录。
 * AI 补录/修正不会改变计时状态，只听 timer:state-changed 会一直显示旧值。
 */
function onHistoryRefresh(reload: () => void): () => void {
  const offs = [
    window.focuslink?.on?.('timer:state-changed', () => reload()),
    window.focuslink?.on?.('records:changed', () => reload()),
  ].filter((off): off is () => void => typeof off === 'function');
  return () => {
    for (const off of offs) off();
  };
}

export function HistoryPanel() {
  const columns = useWorkspaceColumns('focuslink.stats.columns', { left: 168, right: 300 });
  const [ledgerOpen, setLedgerOpen] = useState(false);
  // 状态变量
  const [curRange, setCurRange] = useState<StatsPreset>('today');
  /* 第二层导航：范围决定窗口，视角决定主区域画哪一个。两者正交，切范围不重置视角。 */
  const [lens, setLens] = useState<StatsLens>('timeline');
  const [dayCursor, setDayCursor] = useState<number>(() => Date.now());
  const [taskQuery, setTaskQuery] = useState('');
  const [projectFilter, setProjectFilter] = useState<string>('all');
  const [curSelectedSession, setCurSelectedSession] = useState<string | null>(null);
  const [activePeriod, setActivePeriod] = useState<number>(-1);

  // 外观设置
  const [palette, setPalette] = useState<'linear' | 'rose' | 'contrast'>('linear');
  const [themeMode, setThemeMode] = useState<'light' | 'dark'>(() =>
    document.documentElement.classList.contains('dark') ? 'dark' : 'light',
  );
  const [font, setFont] = useState<'sans' | 'serif'>('sans');
  /* 信息密度（v1.11.0）：紧凑档收窄看板行高与卡内边距；本页自持，卸载还原 html 属性 */
  const [density, setDensity] = useState<'compact' | 'default'>('default');
  const [soundEnabled, setSoundEnabled] = useState(false);

  /* 外观属性（data-pal/data-font/data-skin/data-sound）写在 <html> 上。
     stats-workbench.css 有一批 html[data-pal=...] 前缀选择器，改 <html> 属性会让整棵树
     重新匹配样式；这段原来只在 useEffect 里写，等于「首次提交绘制完 → 再写属性 → 整棵树
     重算一遍样式」。现在第一次 render 就同步写入（取值没变则不写），首次样式计算直接带上
     正确取值，effect 只负责「后续变更」与「卸载时还原」。 */
  const appearanceSynced = useRef(false);
  /* 卸载时要还原的「进页面之前的原始值」必须在写入之前抓，否则 cleanup 只会还原成自己写进去的值。 */
  const appearanceOriginal = useRef<Array<readonly [string, string | null]> | null>(null);
  if (!appearanceSynced.current) {
    appearanceSynced.current = true;
    const root = document.documentElement;
    const attributes = {
      'data-pal': palette,
      'data-font': font,
      'data-density': density,
      'data-skin': 'ceramic',
      'data-sound': soundEnabled ? 'on' : 'off',
    };
    appearanceOriginal.current = Object.keys(attributes).map(
      (key) => [key, root.getAttribute(key)] as const,
    );
    applyStatsAppearance(root, attributes);
  }

  useEffect(() => {
    const root = document.documentElement;
    applyStatsAppearance(root, {
      'data-pal': palette,
      'data-font': font,
      'data-density': density,
      'data-skin': 'ceramic',
      'data-sound': soundEnabled ? 'on' : 'off',
    });
    const original = appearanceOriginal.current ?? [];
    return () =>
      original.forEach(([key, value]) =>
        value === null ? root.removeAttribute(key) : root.setAttribute(key, value),
      );
  }, [palette, font, density, soundEnabled]);

  useEffect(() => {
    const root = document.documentElement;
    const update = () => setThemeMode(root.classList.contains('dark') ? 'dark' : 'light');
    const observer = new MutationObserver(update);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    update();
    return () => observer.disconnect();
  }, []);

  const applyTheme = async (theme: 'light' | 'dark') => {
    try {
      const saved = await window.focuslink.settings.set({ theme });
      useStore.getState().setSettings(saved);
    } catch {
      useStore.getState().addToast('主题保存失败，请重试', 'error');
    }
  };

  // 外观弹出菜单
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const appearanceBtnRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const addToast = useStore((state) => state.addToast);
  const showToast = useCallback((message: string) => addToast(message, 'info'), [addToast]);

  // 监听真实数据（若有）
  /* 关联任务后要重新拉取 analytics；令牌必须声明在下面的 effect 之前。 */
  const [analyticsReloadToken, setAnalyticsReloadToken] = useState(0);
  /* 账本条目被人工、AI 或云端导入改动时递增：详情与番茄控件要跟着重取，
     只重取统计会让展开的详情继续显示旧值。 */
  const [recordsRevision, setRecordsRevision] = useState(0);
  const [analyticsError, setAnalyticsError] = useState<string | null>(null);
  const [heatmapDaily, setHeatmapDaily] = useState<SessionAnalyticsDaily[]>([]);
  const [analytics, setAnalytics] = useState<SessionAnalyticsResult | null>(null);
  /* 范围/分类切换时**不能**把 analytics 置空（v1.12.2 交互迭代）。
     旧实现每次切换都先 `setAnalytics(null)`，整页画卷会塌成一行「正在读取统计…」，
     切一次范围白屏一次 —— 用户看到的是页面在闪，而不是数据在换。
     现在保留上一份读数继续显示，只用 analyticsPending 打一个「更新中」的轻标记，
     新数据回来时直接替换；只有首次进入（本来就没有数据）才显示骨架。 */
  const [analyticsPending, setAnalyticsPending] = useState(false);
  /* 时段下钻：点「按小时分布」的柱子或下方时段胶囊，账本只留落在该时段内的会话。
     原实现点了只把柱子调暗，账本与读数都不动 —— 用户以为筛选生效了，其实没有。 */
  const [hourFilter, setHourFilter] = useState<{ start: number; end: number } | null>(null);
  /* 选中某个清单分类时，整张画卷只画该分类：筛选**下推到主进程**（scopeAnalyticsSource），
     于是 daily/hourly/tasks/timeline/账本/热力都由同一份「只含该分类」的数据算出。
     此前是渲染层各卡片各自过滤，同一份时长在不同卡片上能得出不同结论。 */
  const activeTaskKey = projectFilter === 'all' ? null : projectFilter;
  const [scopedAnalytics, setScopedAnalytics] = useState<SessionAnalyticsResult | null>(null);
  const range = useMemo<TimeRange>(() => {
    if (curRange === 'today') return getDayRange(dayCursor);
    const end = Date.now();
    const days = curRange === '7d' ? 7 : curRange === '30d' ? 30 : HEATMAP_WINDOW_DAYS;
    return { start: getDayRange(shiftLocalDay(end, -(days - 1))).start, end: getDayRange(end).end };
  }, [curRange, dayCursor]);

  useEffect(() => {
    let cancelled = false;
    let requestId = 0;
    setAnalyticsError(null);
    setAnalyticsPending(true);
    const loadAnalytics = async () => {
      const id = ++requestId;
      try {
        if (window.focuslink?.sessions?.analytics) {
          const res = await window.focuslink.sessions.analytics({
            start: range.start,
            end: range.end,
            timelineStart: range.start,
            timelineEnd: range.end,
          });
          if (!cancelled && id === requestId) {
            setAnalytics(res);
            setAnalyticsPending(false);
          }
        } else if (!cancelled && id === requestId) {
          setAnalyticsPending(false);
        }
      } catch (err) {
        if (!cancelled && id === requestId) {
          setAnalyticsError(err instanceof Error ? err.message : '读取统计失败');
          setAnalyticsPending(false);
        }
      }
    };

    void loadAnalytics();

    const unsub = onHistoryRefresh(() => {
      void loadAnalytics();
    });

    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [range, analyticsReloadToken, recordsRevision]);

  /* 记录被改动（人工保存、AI 补录/修正、云端导入）后，统计与展开的详情都要重取。
     计时状态变化不推进这个令牌：每秒累计不是记录变更。 */
  useEffect(() => {
    const off = window.focuslink?.on?.('records:changed', () => {
      setRecordsRevision((value) => value + 1);
    });
    return () => off?.();
  }, []);

  /* 分类画卷：只在真的选了分类时才发第二个请求（全部分类时复用上面那份，避免多一次 IPC）。
     与主画卷一样不置空旧值 —— 切分类时页面保持有内容可看。 */
  useEffect(() => {
    if (!activeTaskKey) {
      setScopedAnalytics(null);
      setAnalyticsError(null);
      return;
    }
    let cancelled = false;
    let requestId = 0;
    setAnalyticsPending(true);
    const loadScoped = async () => {
      const id = ++requestId;
      try {
        if (!window.focuslink?.sessions?.analytics) {
          if (!cancelled && id === requestId) setAnalyticsPending(false);
          return;
        }
        const res = await window.focuslink.sessions.analytics({
          start: range.start,
          end: range.end,
          timelineStart: range.start,
          timelineEnd: range.end,
          taskKey: activeTaskKey,
        });
        if (!cancelled && id === requestId) {
          setScopedAnalytics(res);
          setAnalyticsPending(false);
        }
      } catch (err) {
        if (!cancelled && id === requestId) {
          setAnalyticsError(err instanceof Error ? err.message : '读取统计失败');
          setAnalyticsPending(false);
        }
      }
    };

    void loadScoped();
    const unsub = onHistoryRefresh(() => {
      void loadScoped();
    });
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [range, activeTaskKey, analyticsReloadToken]);

  /* 画卷统一读数：页头 / hero / 时间线 / 按小时分布 / 环形图 / 排行榜 / 热力 / 账本 / 导出
     全部读它。侧栏的「清单分类」列表与占比仍读未过滤的 analytics —— 否则筛完只剩一个分类，
     用户就没法切回去了。 */
  const viewAnalytics = activeTaskKey ? scopedAnalytics : analytics;

  /* ── 侧栏真实读数（v1.3.17 修复：此前是写死的原型样例值）──────────────────
     2026-10-01 事故：侧栏显示 今日看板 4.6h / 最近7天 32.2h / 最近30天 128.6h /
     每日记录 84天，以及 工作任务 55% / 深度学习 25% / 个人生活 12% ——
     这些**全部是统计页原型里的样例数字**，被 e67767f（v1.3.15「彻底剔除旧版残留」）
     连取数逻辑一起换掉了。用户看到的就是「数据来源有问题」。

     侧栏是「范围无关的总览列」：四项读数与清单分类都取自同一个**截止今天的连续 30 天**
     窗口，不随页头范围抖动（原型该列同样是范围无关的静态总览）。
     `summarizeRangeWindows` 要求 daily 是截止今天的连续自然日序列，所以这里必须
     用 start=今天-29天 / end=今天 请求，不能复用页头那份 analytics。 */
  /* 账本里给「未关联」的已结束会话补关联任务（v1.3.19）。
     此前 linkSessionTask 只在专注页、且只对**进行中**的会话可用；已结束的会话
     在任何界面都没有关联入口。主进程的 ensureNotLiveSession() 证明已结束会话
     本来就可以关联，所以这纯粹是 UI 缺口。 */
  const [linkTarget, setLinkTarget] = useState<{
    sessionId: string;
    label: string;
    segmentId?: string;
    taskId?: string | null;
  } | null>(null);
  const [sidebarWindows, setSidebarWindows] = useState<StatsRangeWindows | null>(null);
  /* 每个会话在当前范围内真正发生的专注时长（shared 层按片段精确裁切）。
     账本卡片与深潜区用它显示读数，避免跨午夜会话把昨天的时间算进今天。 */
  const clippedActiveBySession = useMemo(() => {
    const map: Record<string, number> = {};
    for (const item of viewAnalytics?.sessionActive ?? []) map[item.sessionId] = item.activeMs;
    return map;
  }, [viewAnalytics?.sessionActive]);

  const sidebarCategories = useMemo<StatsSidebarCategory[]>(
    () => buildStatsSidebarCategories(analytics?.tasks ?? [], analytics?.totals?.activeMs ?? 0, 3),
    [analytics?.tasks, analytics?.totals?.activeMs],
  );
  /* 侧栏的点击回调要引用下面才定义的 handleSwitchPreset，用 ref 避开定义顺序问题。 */
  const handleSwitchPresetRef = useRef<(mode: StatsPreset) => void>(() => {});

  useEffect(() => {
    let cancelled = false;
    let requestId = 0;
    const loadSidebar = async () => {
      const id = ++requestId;
      try {
        if (!window.focuslink?.sessions?.analytics) return;
        const now = new Date();
        const end = Date.now();
        const start =
          new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() -
          (HEATMAP_WINDOW_DAYS - 1) * 86_400_000;
        const res = await window.focuslink.sessions.analytics({
          start,
          end,
          timelineStart: start,
          timelineEnd: end,
          taskKey: activeTaskKey,
        });
        if (cancelled || id !== requestId) return;
        setSidebarWindows(summarizeRangeWindows(res.daily.slice(-30)));
        setHeatmapDaily(res.daily);
      } catch (err) {
        console.error('Failed to load sidebar analytics:', err);
      }
    };

    void loadSidebar();
    const unsub = onHistoryRefresh(() => {
      void loadSidebar();
    });
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [analyticsReloadToken, activeTaskKey]);

  const sidebarViews = useMemo<StatsRangeView[]>(
    () => [
      {
        id: 'today',
        label: '今日看板',
        value: formatStatDuration(sidebarWindows?.todayMs ?? 0),
        active: curRange === 'today',
        onSelect: () => handleSwitchPresetRef.current('today'),
        title: '只看今天的心流看板',
      },
      {
        id: '7d',
        label: '最近 7 天',
        value: formatStatDuration(sidebarWindows?.weekMs ?? 0),
        active: curRange === '7d',
        onSelect: () => handleSwitchPresetRef.current('7d'),
        title: '最近 7 天的累计有效专注',
      },
      {
        id: '30d',
        label: '最近 30 天',
        value: formatStatDuration(sidebarWindows?.monthMs ?? 0),
        active: curRange === '30d',
        onSelect: () => handleSwitchPresetRef.current('30d'),
        title: '最近 30 天的累计有效专注',
      },
      {
        id: 'heatmap',
        label: '每日记录',
        value: `${HEATMAP_WINDOW_DAYS}天`,
        active: curRange === 'heatmap',
        onSelect: () => handleSwitchPresetRef.current('heatmap'),
        title: `热力矩阵窗口：${HEATMAP_WINDOW_DAYS} 天（${HEATMAP_WINDOW_DAYS / 7} 周）`,
      },
    ],
    [sidebarWindows, curRange],
  );

  /* 账本行读画卷数据（分类已由主进程筛过），关键词只筛账本、不改画卷。
     原实现对**每个会话**都把全量 timeline filter 一遍，再对其中每个片段做一次
     tasks.find() —— 复杂度 O(会话 × 片段 × 分类)，且每轮都要重建数组。这里先按会话把
     timeline 分桶、把分类 key 映射成 taskId，单次遍历即可，结果与旧实现逐项等价。 */
  const filteredSessions = useMemo(() => {
    const query = taskQuery.trim().toLowerCase();
    const sessions = viewAnalytics?.sessions ?? [];
    /* 分类 key → taskId 只查一次（旧实现对每个片段各 find 一次）。 */
    let filterTaskId: string | null | undefined;
    const focusBySession = new Map<string, SessionAnalyticsTimelineItem[]>();
    for (const item of viewAnalytics?.timeline ?? []) {
      if (item.kind !== 'focus') continue;
      const bucket = focusBySession.get(item.sessionId);
      if (bucket) bucket.push(item);
      else focusBySession.set(item.sessionId, [item]);
    }
    if (projectFilter !== 'all') {
      filterTaskId =
        viewAnalytics?.tasks.find((task) => task.key === projectFilter)?.taskId ?? undefined;
    }
    return sessions.filter((session: FocusSession) => {
      if (
        curRange === 'today' &&
        !includesFocusSessionInDailyLedger(session, clippedActiveBySession[session.id])
      ) {
        return false;
      }
      const timeline = focusBySession.get(session.id);
      const matchesCategory =
        projectFilter === 'all' ||
        (timeline ?? []).some((item) =>
          item.taskId ? item.taskId === filterTaskId : `unlinked:${item.title}` === projectFilter,
        );
      const matchesQuery =
        !query ||
        [
          session.title,
          session.defaultTaskTitle,
          ...(timeline ?? []).map((item) => item.title),
        ].some((title) => title?.toLowerCase().includes(query));
      /* 时段下钻：会话的专注片段必须真的落在所选小时窗口内。
         用 timeline（已按范围裁剪的片段）判断，而不是会话起止 ——
         一段跨小时的会话只有一部分在窗口里，它仍然应该出现。 */
      const matchesHour =
        hourFilter === null ||
        (timeline ?? []).some(
          (item) =>
            item.endedAt !== null &&
            item.startedAt < hourFilter.end &&
            item.endedAt > hourFilter.start,
        );
      return matchesCategory && matchesQuery && matchesHour;
    });
  }, [viewAnalytics, curRange, clippedActiveBySession, projectFilter, taskQuery, hourFilter]);

  /* HistoryInsights 的 summary 以前是 render 里直接调用的：父级任何 state 变化（悬停、菜单、
     选中行）都会重建这个对象，让整棵 5 卡子树白重渲染一遍。 */
  const insightsSummary = useMemo(
    () =>
      summarizeAnalyticsRange(viewAnalytics?.daily ?? [], viewAnalytics?.totals?.sessionCount ?? 0),
    [viewAnalytics?.daily, viewAnalytics?.totals?.sessionCount],
  );

  // 快捷键 Ctrl+K 搜索聚焦
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // 鼠标移动高光跟随

  // Esc 关闭外观菜单，并把焦点还给触发它的「外观」按钮
  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setMenuOpen(false);
      appearanceBtnRef.current?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [menuOpen]);

  // 外观操作
  const openAppearanceAt = (x: number, y: number) => {
    setMenuPos({
      x: Math.min(Math.max(8, x), window.innerWidth - 225),
      y: Math.min(Math.max(8, y), window.innerHeight - 380),
    });
    setMenuOpen(true);
  };

  const handleOpenAppearanceModal = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (menuOpen) {
      setMenuOpen(false);
      return;
    }
    const btn = appearanceBtnRef.current;
    if (btn) {
      const rect = btn.getBoundingClientRect();
      openAppearanceAt(rect.right - 215, rect.bottom + 8);
    } else {
      openAppearanceAt(window.innerWidth - 225, 42);
    }
  };

  const handleRightClick = (e: React.MouseEvent) => {
    e.preventDefault();
    openAppearanceAt(e.clientX, e.clientY);
  };

  // 切换预设
  const handleSwitchPreset = (mode: StatsPreset) => {
    playWebAudioChime('click');
    setCurRange(mode);
    setProjectFilter('all');
    setCurSelectedSession(null);
    if (mode === 'heatmap') {
      /* 「每日记录」同时选到热力视角：以前是 scrollIntoView 找热力卡，但卡片不在
         当前视角里时 anchor 根本不存在，点了等于没反应。 */
      setLens('heatmap');
    }
  };
  handleSwitchPresetRef.current = handleSwitchPreset;

  // 切换清单分类
  const handleFilterProject = useCallback((catKey: string) => {
    playWebAudioChime('click');
    setProjectFilter(catKey);
    setCurSelectedSession(null);
  }, []);

  /* 切换视角只换主区域的一个区块，不重置范围、分类、时段下钻与账本选中。 */
  const handleSelectLens = useCallback((next: StatsLens) => {
    playWebAudioChime('click');
    setLens((current) => (current === next ? current : next));
  }, []);

  /* 侧栏「清单分类」点击：把真实分类名交给筛选。
     原实现写死 dev/ui/read 三个假键，与真实分类永远对不上。 */
  /** 账本里选中一个任务后，把已结束的会话关联到它。 */
  const handleLinkSessionTask = async (task: Task | null) => {
    const target = linkTarget;
    setLinkTarget(null);
    if (!task || !target) return;
    try {
      if (target.segmentId) {
        await window.focuslink.timer.linkTask(target.segmentId, task.id, task.source, task.title);
      } else {
        await window.focuslink.timer.linkSessionTask(
          target.sessionId,
          task.id,
          task.source,
          task.title,
        );
        // 已结束会话的默认任务不会自动修改片段；只补关联尚未关联的片段。
        await window.focuslink.timer.linkSegmentsBatch(
          target.sessionId,
          task.id,
          task.source,
          task.title,
          true,
        );
      }
      playWebAudioChime('click');
      showToast(`已关联「${target.label}」→ ${task.title}`);
      setAnalyticsReloadToken((token) => token + 1);
    } catch (err) {
      setAnalyticsReloadToken((token) => token + 1);
      showToast('关联失败：' + (err as Error).message);
    }
  };

  const handleSelectSidebarCategory = useCallback(
    (key: string) => {
      handleFilterProject(key);
    },
    [handleFilterProject],
  );

  // 前后日期导航
  const handleStepDate = (d: number) => {
    playWebAudioChime('click');
    setDayCursor((cur) => shiftLocalDay(cur, d));
  };

  const handleExportDataReport = () => {
    // 导出的是**当前画卷**（选了分类就是该分类的统计），文件名带上分类名以免两份文件同名。
    const blob = new Blob([JSON.stringify(viewAnalytics, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const scopeSuffix = activeCategoryLabel ? `-${activeCategoryLabel}` : '';
    link.download = `FocusLink-时间账本-${new Date(range.start).toLocaleDateString('sv-SE')}${scopeSuffix}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // 时段高亮
  const handlePeriodClick = useCallback((idx: number) => {
    playWebAudioChime('click');
    setActivePeriod((current) => (current === idx ? -1 : idx));
  }, []);

  /* 时段下钻（v1.12.2）：把「按小时分布」上的选择真正落到账本。
     activePeriod 只负责柱子高亮（纯视觉），hourFilter 才决定账本列出哪些会话。
     两者共用同一个 PERIOD 窗口，点一次同时生效，再点一次取消。 */
  const handleHourDrill = useCallback((window: { start: number; end: number } | null) => {
    playWebAudioChime('click');
    setHourFilter((current) =>
      current && window && current.start === window.start && current.end === window.end
        ? null
        : window,
    );
    setCurSelectedSession(null);
  }, []);

  /* 切范围/切分类时必须清掉时段下钻：旧窗口是上一个范围的钟点，
     留在新范围里会筛掉全部会话，而页面上看不出为什么。 */
  useEffect(() => {
    setHourFilter(null);
  }, [curRange, dayCursor, projectFilter]);

  // 任务选择联动
  const handleTaskSelect = useCallback(
    (taskId: string | null, title: string) => {
      const match = filteredSessions.find((session) =>
        (viewAnalytics?.timeline ?? []).some(
          (item) =>
            item.sessionId === session.id &&
            item.kind === 'focus' &&
            (taskId ? item.taskId === taskId : !item.taskId && item.title === title),
        ),
      );
      if (match) setCurSelectedSession(match.id);
    },
    [filteredSessions, viewAnalytics],
  );

  const dayDate = new Date(dayCursor);
  const dayDateStr = `${dayDate.getFullYear()}年${dayDate.getMonth() + 1}月${dayDate.getDate()}日`;

  const activeViewTitle =
    curRange === 'today'
      ? '今日统计'
      : curRange === '7d'
        ? '最近 7 天精力全景'
        : curRange === '30d'
          ? '最近 30 天心流沉淀'
          : '每日记录';

  /* 页头读数必须来自当前范围的真实 analytics。
     2026-10-01 修复：这里原本写死了 '2026年9月22日 - 9月28日 · 28 个专注会话 · 累计 32.2h'
     与 '2026年8月30日 - 9月28日 · 84 个会话 · 累计 128.6h'（原型样例值），
     以及今日的 '累计 4h 35m' —— 与数据库真实值无关。 */
  const formatDayLabel = (ms: number) => {
    const d = new Date(ms);
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  };
  // 页头「累计 X 小时 Y 分钟」与卡贴一大数字共用 formatMinutes（四舍五入到分钟），
  // 不再用向下取整的另一套实现 —— 同屏两个数字差 1 分钟就是这么来的。
  const rangeActiveLabel = formatMinutes(viewAnalytics?.totals?.activeMs ?? 0);
  // 「N 个专注会话」必须与「累计时长」同源：用范围内**真的有专注**的会话数（totals.sessionCount），
  // 而不是 analytics.sessions.length（含只与范围重叠、当天专注 0 分钟的跨午夜会话）。
  const rangeSessionCount = viewAnalytics?.totals?.sessionCount ?? 0;
  const activeViewStats =
    curRange === 'today'
      ? `${dayDateStr} · ${rangeSessionCount} 个专注会话 · 累计 ${rangeActiveLabel}`
      : `${formatDayLabel(range.start)} - ${formatDayLabel(range.end)} · ${rangeSessionCount} 个专注会话 · 累计 ${rangeActiveLabel}`;
  /* 分类筛选的可见状态：没有这个 chip，用户看不出画卷为什么只剩一部分数据。 */
  const activeCategoryLabel = activeTaskKey
    ? (sidebarCategories.find((category) => category.key === activeTaskKey)?.label ?? activeTaskKey)
    : null;

  /* 账本回调一律 useCallback：SessionLedger 是 memo 组件，每帧新建的箭头函数会让它白渲染。 */
  const handleLedgerLink = useCallback((session: FocusSession, segmentId?: string) => {
    setLinkTarget({
      sessionId: session.id,
      label: session.title || '专注会话',
      segmentId,
      taskId: session.defaultTaskId,
    });
  }, []);

  const handleLedgerDeleted = useCallback((sessionId: string) => {
    setCurSelectedSession((current) => (current === sessionId ? null : current));
    setAnalyticsReloadToken((token) => token + 1);
  }, []);

  const handleResetFilter = useCallback(() => setProjectFilter('all'), []);

  const ledgerFilterLabel = useMemo(
    () =>
      projectFilter === 'all'
        ? undefined
        : sidebarCategories.find((category) => category.key === projectFilter)?.label,
    [projectFilter, sidebarCategories],
  );

  const todayStart = getDayRange(Date.now()).start;
  const isViewingToday = curRange === 'today' && getDayRange(dayCursor).start === todayStart;

  return (
    <div
      className="stats-page app-window"
      data-pal={palette}
      data-lens={lens}
      data-theme={themeMode}
      data-font={font}
      data-skin="ceramic"
      data-sound={soundEnabled ? 'on' : 'off'}
      onContextMenu={handleRightClick}
      onClick={() => setMenuOpen(false)}
      data-ledger-open={ledgerOpen}
    >
      {/* 1. 42px 沉浸式标题栏 (对齐任务页外壳) */}
      <header className="app-titlebar">
        <div className="titlebar-left">
          <div className="app-brand">
            <div className="app-brand-badge" aria-hidden="true">
              FL
            </div>
            <span>时间看板</span>
          </div>
        </div>

        <div className="titlebar-center">
          <div className="cmd-search-box">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="11" cy="11" r="8" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
            <input
              ref={searchInputRef}
              type="text"
              id="globalSearchInput"
              placeholder="搜索会话或任务"
              value={taskQuery}
              onChange={(e) => setTaskQuery(e.target.value)}
            />
            <span className="kbd-hint">Ctrl K</span>
          </div>
        </div>

        <div className="titlebar-right">
          <div className="sync-badge">
            <i />
            <span>本地时间账本</span>
          </div>
          <button
            ref={appearanceBtnRef}
            className="btn-tool view-opt-btn"
            id="appearanceBtn"
            onClick={handleOpenAppearanceModal}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
            外观
          </button>
        </div>
      </header>

      {/* 2. 三栏工作区 (Workspace Body - 100% 模数) */}
      <div className="workspace-body" ref={columns.ref} style={columns.style}>
        {/* 左侧栏：第一层范围 + 第二层视角 + 清单分类 —— 读数全部来自真实数据 */}
        <StatsNav
          rangeViews={sidebarViews}
          lens={lens}
          onSelectLens={handleSelectLens}
          categories={sidebarCategories}
          activeCategory={projectFilter}
          onSelectCategory={handleSelectSidebarCategory}
          totalDurationLabel={formatStatDuration(analytics?.totals?.activeMs ?? 0)}
        />

        {/* 中间：统计画卷 (Stats Paper) */}
        {columns.divider('left', '调整统计导航栏宽度')}
        <main className="stats-paper">
          <div className="list-toolbar">
            <div className="list-title-group">
              <div className="list-title-row">
                <h2 id="activeViewTitle">{activeViewTitle}</h2>
                {activeCategoryLabel ? (
                  <button
                    type="button"
                    className="scope-chip"
                    id="activeCategoryChip"
                    title={`当前只统计「${activeCategoryLabel}」，点这里回到全部分类`}
                    onClick={() => setProjectFilter('all')}
                  >
                    分类：{activeCategoryLabel}
                    <span aria-hidden="true">✕</span>
                  </button>
                ) : null}
                {hourFilter ? (
                  <button
                    type="button"
                    className="scope-chip"
                    id="activeHourChip"
                    title="当前账本只列出该时段内的专注，点这里取消时段筛选"
                    onClick={() => setHourFilter(null)}
                  >
                    时段：{formatHourWindow(hourFilter)}
                    <span aria-hidden="true">✕</span>
                  </button>
                ) : null}
                {/* 范围/分类切换时保留旧读数继续显示，只用这一枚轻标记说明正在换数据。 */}
                {analyticsPending && viewAnalytics ? (
                  <span className="stats-pending-dot" role="status" aria-label="正在更新统计">
                    更新中
                  </span>
                ) : null}
              </div>
              <span className="list-stats-text" id="activeViewStats">
                {activeViewStats}
              </span>
            </div>

            <div className="list-toolbar-actions">
              <button
                type="button"
                className="btn-tool ledger-toggle"
                aria-expanded={ledgerOpen}
                onClick={() => setLedgerOpen((open) => !open)}
              >
                会话账本 · {filteredSessions.length}
              </button>
              <div className="date-stepper-group" role="group" aria-label="单日切换">
                <button
                  type="button"
                  disabled={curRange !== 'today'}
                  className="btn-tool"
                  onClick={() => handleStepDate(-1)}
                  title="前一天"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <polyline points="15 18 9 12 15 6" />
                  </svg>
                  前一天
                </button>
                {curRange === 'today' && !isViewingToday && (
                  <button
                    type="button"
                    className="btn-tool"
                    onClick={() => {
                      playWebAudioChime('click');
                      setDayCursor(Date.now());
                    }}
                    title="回到今天"
                  >
                    今天
                  </button>
                )}
                <button
                  type="button"
                  disabled={curRange !== 'today' || isViewingToday}
                  className="btn-tool"
                  onClick={() => handleStepDate(1)}
                  title="后一天"
                >
                  后一天
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                </button>
              </div>
              <button
                type="button"
                disabled={!viewAnalytics}
                className="btn-tool"
                onClick={handleExportDataReport}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3" />
                </svg>
                导出账本
              </button>
            </div>
          </div>

          <div className="stats-scroll-area">
            {analyticsError ? (
              <div role="alert" className="ledger-empty">
                读取统计失败：{analyticsError}{' '}
                <button
                  className="btn-tool"
                  type="button"
                  onClick={() => setAnalyticsReloadToken((token) => token + 1)}
                >
                  重试
                </button>
              </div>
            ) : (
              !viewAnalytics && (
                <div role="status" className="ledger-empty">
                  正在读取统计…
                </div>
              )
            )}
            <HistoryInsights
              heatmapDaily={heatmapDaily}
              summary={insightsSummary}
              range={range}
              analytics={viewAnalytics}
              slideDirection={0}
              onSelectRange={NO_SELECT_RANGE}
              taskQuery={taskQuery}
              activePeriod={activePeriod}
              onPeriodClick={handlePeriodClick}
              onHourDrill={handleHourDrill}
              hourFilter={hourFilter}
              onTaskSelect={handleTaskSelect}
              /* 「每日记录」(168 天) 也是多日范围：此前只认 7d/30d，于是这个预设把 168 天
                 按钟点累加成 24 根柱，多日视图的时间线也停在最后一天。 */
              multiDayMode={curRange === '7d' || curRange === '30d' || curRange === 'heatmap'}
              lens={lens}
            />
          </div>
        </main>

        {columns.divider('right', '调整会话账本宽度')}
        {ledgerOpen && (
          <button
            type="button"
            className="ledger-drawer-close"
            onClick={() => setLedgerOpen(false)}
            aria-label="关闭会话账本"
          >
            关闭账本
          </button>
        )}
        <SessionLedger
          sessions={filteredSessions}
          selectedId={curSelectedSession}
          onSelect={setCurSelectedSession}
          onLink={handleLedgerLink}
          onDeleted={handleLedgerDeleted}
          reloadToken={analyticsReloadToken}
          recordRevision={recordsRevision}
          notify={showToast}
          range={range}
          clippedActiveBySession={clippedActiveBySession}
          filterLabel={ledgerFilterLabel}
          onResetFilter={handleResetFilter}
        />
      </div>

      {/* 外观弹出菜单 (与任务页同源) */}
      <div
        className={`ctx-menu ${menuOpen ? 'active' : ''}`}
        id="appearanceMenu"
        style={menuPos ? { left: `${menuPos.x}px`, top: `${menuPos.y}px` } : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ctx-menu-title">色彩基调</div>
        <div
          className="ctx-menu-item"
          data-pal="linear"
          aria-checked={palette === 'linear'}
          onClick={() => {
            playWebAudioChime('click');
            setPalette('linear');
            setMenuOpen(false);
            showToast('色彩基调：纯净白');
          }}
        >
          <span className="ctx-label">
            <span className="ctx-swatch" data-pal="linear" aria-hidden="true" />
            纯净白
          </span>
        </div>
        <div
          className="ctx-menu-item"
          data-pal="rose"
          aria-checked={palette === 'rose'}
          onClick={() => {
            playWebAudioChime('click');
            setPalette('rose');
            setMenuOpen(false);
            showToast('色彩基调：典雅粉');
          }}
        >
          <span className="ctx-label">
            <span className="ctx-swatch" data-pal="rose" aria-hidden="true" />
            典雅粉
          </span>
        </div>
        <div
          className="ctx-menu-item"
          data-pal="contrast"
          aria-checked={palette === 'contrast'}
          onClick={() => {
            playWebAudioChime('click');
            setPalette('contrast');
            setMenuOpen(false);
            showToast('色彩基调：高对比');
          }}
        >
          <span className="ctx-label">
            <span className="ctx-swatch" data-pal="contrast" aria-hidden="true" />
            高对比
          </span>
        </div>

        <div className="ctx-divider" />
        <div className="ctx-menu-title">明暗主题</div>
        <div
          className="ctx-menu-item"
          data-theme="light"
          aria-checked={themeMode === 'light'}
          onClick={() => {
            playWebAudioChime('click');
            void applyTheme('light');
            setMenuOpen(false);
            showToast('主题：浅色模式');
          }}
        >
          <span className="ctx-label">
            <svg
              className="ctx-ico"
              viewBox="0 0 24 24"
              aria-hidden="true"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.6}
              strokeLinecap="round"
            >
              <circle cx="12" cy="12" r="4" />
              <path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4" />
            </svg>
            浅色模式
          </span>
        </div>
        <div
          className="ctx-menu-item"
          data-theme="dark"
          aria-checked={themeMode === 'dark'}
          onClick={() => {
            playWebAudioChime('click');
            void applyTheme('dark');
            setMenuOpen(false);
            showToast('主题：深色模式');
          }}
        >
          <span className="ctx-label">
            <svg
              className="ctx-ico"
              viewBox="0 0 24 24"
              aria-hidden="true"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.6}
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z" />
            </svg>
            深色模式
          </span>
        </div>

        <div className="ctx-divider" />
        <div className="ctx-menu-title">排版字形</div>
        <div
          className="ctx-menu-item"
          data-font="sans"
          aria-checked={font === 'sans'}
          onClick={() => {
            playWebAudioChime('click');
            setFont('sans');
            setMenuOpen(false);
            showToast('字体：无衬线体');
          }}
        >
          无衬线体
        </div>
        <div
          className="ctx-menu-item"
          data-font="serif"
          aria-checked={font === 'serif'}
          onClick={() => {
            playWebAudioChime('click');
            setFont('serif');
            setMenuOpen(false);
            showToast('字体：衬线体');
          }}
        >
          衬线体
        </div>

        <div className="ctx-divider" />
        <div className="ctx-menu-title">信息密度</div>
        <div
          className="ctx-menu-item"
          data-density="compact"
          aria-checked={density === 'compact'}
          onClick={() => {
            playWebAudioChime('click');
            setDensity('compact');
            setMenuOpen(false);
            showToast('信息密度：紧凑');
          }}
        >
          紧凑
        </div>
        <div
          className="ctx-menu-item"
          data-density="default"
          aria-checked={density === 'default'}
          onClick={() => {
            playWebAudioChime('click');
            setDensity('default');
            setMenuOpen(false);
            showToast('信息密度：标准');
          }}
        >
          标准
        </div>

        <div className="ctx-divider" />
        <div
          className="ctx-menu-item"
          id="soundMenuItem"
          onClick={() => {
            playWebAudioChime('click');
            setSoundEnabled((prev) => !prev);
            setMenuOpen(false);
            showToast(`音效：${!soundEnabled ? '开启' : '关闭'}`);
          }}
        >
          音效：{soundEnabled ? '开' : '关'}
        </div>
      </div>
      {/* v1.3.19：账本补关联任务的任务选择器（TaskPicker 以当前焦点元素为锚点自定位，
          自己 portal 到 document.body —— 不再在这里重复套一层 portal） */}
      {linkTarget && (
        <TaskPicker
          allowCompleted
          selectedTaskId={linkTarget.taskId}
          title={`关联任务 · ${linkTarget.label}`}
          onPick={(task) => {
            void handleLinkSessionTask(task);
          }}
        />
      )}
    </div>
  );
}

/* ── 统计侧栏（两层导航）────────────────────────────────────────────────
   第一层「统计视图 · 范围」沿用原来的 4 个入口；第二层「视角」是新增的 6 项。
   两层同处一个 nav-section：外层仍按「范围 / 清单分类」两段分组，侧栏在窄窗口
   横向滚动时不会把视角拆成第三条独立跑道。
   StatsSidebar.tsx 的单层结构（views + categories 一次渲染）表达不了两层，
   而本任务只允许改本文件，所以这里按同一套类名、同一份读数重新组织。 */
function StatsNav({
  rangeViews,
  lens,
  onSelectLens,
  categories,
  activeCategory,
  onSelectCategory,
  totalDurationLabel,
}: {
  rangeViews: StatsRangeView[];
  lens: StatsLens;
  onSelectLens: (lens: StatsLens) => void;
  categories: StatsSidebarCategory[];
  activeCategory: string;
  onSelectCategory: (key: string) => void;
  totalDurationLabel: string;
}) {
  return (
    <aside className="sidebar stats-sidebar" aria-label="统计导航">
      <div className="nav-section" data-nav-layer="range">
        <div className="nav-section-title">
          <span>统计视图</span>
          <span className="nav-section-aside">范围</span>
        </div>
        {rangeViews.map((view) => (
          <button
            key={view.id}
            type="button"
            className="side-item"
            aria-selected={view.active}
            aria-current={view.active ? 'true' : undefined}
            title={view.title}
            onClick={view.onSelect}
          >
            <span className="side-item-icon">
              <RangeIcon id={view.id} />
            </span>
            <span className="side-name">{view.label}</span>
            <span className="nav-num">{view.value}</span>
          </button>
        ))}

        <div className="nav-subsection" data-nav-layer="lens">
          <div className="nav-section-title nav-section-title-sub">
            <span>视角</span>
            <span className="nav-section-aside">{STATS_LENSES.length} 项</span>
          </div>
          <div className="lens-grid" role="tablist" aria-label="统计视角">
            {STATS_LENSES.map((item) => {
              const active = item.id === lens;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="lens-item"
                  title={item.hint}
                  onClick={() => onSelectLens(item.id)}
                >
                  <span className="lens-item-icon">
                    <LensIcon id={item.id} />
                  </span>
                  <span className="lens-item-name">{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="nav-section" data-nav-layer="category">
        <div className="nav-section-title">
          <span>清单分类</span>
        </div>
        <button
          type="button"
          className="side-item"
          aria-selected={activeCategory === 'all'}
          title="显示当前范围的全部会话"
          onClick={() => onSelectCategory('all')}
        >
          <span className="project-dot" style={{ background: 'var(--accent)' }} />
          <span className="side-name">全部分类</span>
          <span className="nav-num">{totalDurationLabel}</span>
        </button>
        {categories.map((category) =>
          category.clickable ? (
            <button
              key={category.key}
              type="button"
              className="side-item"
              aria-selected={activeCategory === category.key}
              title={`只看「${category.label}」的会话：${category.durationLabel}（占当前范围 ${category.percent}%）`}
              onClick={() => onSelectCategory(category.key)}
            >
              <span className="project-dot" style={{ background: category.color }} />
              <span className="side-name">{category.label}</span>
              <span className="nav-num">{category.durationLabel}</span>
            </button>
          ) : (
            /* 聚合桶不是一个任务，点了无法映射回 taskId，只作静态读数行。 */
            <div
              key={category.key}
              className="side-item side-item-static"
              aria-disabled="true"
              title={`${category.label}：${category.durationLabel}，占当前范围 ${category.percent}%（聚合分类，不能单独筛选）`}
            >
              <span className="project-dot" style={{ background: category.color }} />
              <span className="side-name">{category.label}</span>
              <span className="nav-num">{category.durationLabel}</span>
            </div>
          ),
        )}
      </div>

      <div className="sidebar-footer">
        <div className="sidebar-user-pill">
          <span className="sidebar-foot-dot" aria-hidden="true" />
          <span>按自然日裁切统计</span>
        </div>
      </div>
    </aside>
  );
}

/** 第一层范围图标：与 StatsSidebar 原型的日历/折线/柱状/四宫格一致。 */
function RangeIcon({ id }: { id: StatsRangeViewId }) {
  if (id === 'today') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
        <line x1="16" y1="2" x2="16" y2="6" />
        <line x1="8" y1="2" x2="8" y2="6" />
        <line x1="3" y1="10" x2="21" y2="10" />
      </svg>
    );
  }
  if (id === '7d') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
      </svg>
    );
  }
  if (id === '30d') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M12 20V10M18 20V4M6 20v-4" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <rect x="3" y="3" width="7" height="7" />
      <rect x="14" y="3" width="7" height="7" />
      <rect x="14" y="14" width="7" height="7" />
      <rect x="3" y="14" width="7" height="7" />
    </svg>
  );
}

/** 第二层视角图标：每条都是一条几何线，保持与范围层同一线宽。 */
function LensIcon({ id }: { id: StatsLens }) {
  switch (id) {
    case 'timeline':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <line x1="3" y1="6" x2="21" y2="6" />
          <line x1="3" y1="12" x2="14" y2="12" />
          <line x1="3" y1="18" x2="18" y2="18" />
        </svg>
      );
    case 'hourly':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <line x1="5" y1="20" x2="5" y2="9" />
          <line x1="12" y1="20" x2="12" y2="4" />
          <line x1="19" y1="20" x2="19" y2="13" />
        </svg>
      );
    case 'tasks':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="12" cy="12" r="8" />
          <path d="M12 4v8h8" />
        </svg>
      );
    case 'pause':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="12" cy="12" r="9" />
          <line x1="10" y1="9" x2="10" y2="15" />
          <line x1="14" y1="9" x2="14" y2="15" />
        </svg>
      );
    case 'compare':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <line x1="4" y1="20" x2="4" y2="11" />
          <line x1="12" y1="20" x2="12" y2="5" />
          <line x1="20" y1="20" x2="20" y2="14" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <rect x="3" y="3" width="7" height="7" />
          <rect x="14" y="3" width="7" height="7" />
          <rect x="14" y="14" width="7" height="7" />
          <rect x="3" y="14" width="7" height="7" />
        </svg>
      );
  }
}
