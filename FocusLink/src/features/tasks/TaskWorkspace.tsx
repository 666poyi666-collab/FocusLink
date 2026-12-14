import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  resolveTaskWorkspaceAppearance,
  type Project,
  type Task,
  type TaskRecurrenceDefinition,
  type TaskWorkspaceAppearance,
} from '@shared/types';
import { resolveThemeAppearance } from '@shared/theme';
import { TASK_PROJECT_COLOR_PALETTE } from '@shared/taskProjectPolicy';
import { useStore } from '../../app/store';
import {
  assembleWorkspaceTree,
  readTaskWorkspace,
  refreshTaskWorkspace,
} from './taskWorkspaceData';
import '../../styles/task-workbench.css';
import { createPortal } from 'react-dom';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { useWorkspaceColumns } from '../../ui/WorkspaceColumns';
import {
  moveVisibleTask,
  readTaskSort,
  sortTasks,
  TASK_SORT_OPTIONS,
  type TaskSort,
} from './taskSort';

const DAY_MS = 86_400_000;

/**
 * 骨架延后出现的时间窗。数据通常在一个 IPC 往返内到达（挂载时 store 里往往已经有值），
 * 立刻画 6 行骨架再在下一次 commit 里撤掉，就是用户说的「切过来先闪一下」。
 * 超过这个窗口还没数据才认为「确实要等」，骨架照旧出现，语义不变。
 */
const SKELETON_DELAY_MS = 140;

function getNowMidnight(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * 把非首帧必需的活（后台刷新）排到空闲期：冷启时启动债已经很重，
 * 挂载后立刻再排一次整页渲染只会把首屏推后，用户看到的就是「切过来先卡一下」。
 */
function deferToIdle(task: () => void): () => void {
  const idleWindow = window as Window & {
    requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
    cancelIdleCallback?: (handle: number) => void;
  };
  if (typeof idleWindow.requestIdleCallback === 'function') {
    const handle = idleWindow.requestIdleCallback(task, { timeout: 400 });
    return () => idleWindow.cancelIdleCallback?.(handle);
  }
  const timer = window.setTimeout(task, 0);
  return () => window.clearTimeout(timer);
}

/** 会话列表只喂「每个任务的累计专注时长」，内容没变就不写 state，省掉一次整页渲染。 */
function sameSessionRows(
  previous: readonly TaskWorkspaceSession[],
  next: readonly TaskWorkspaceSession[],
): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index += 1) {
    const a = previous[index];
    const b = next[index];
    if (
      a.id !== b.id ||
      a.defaultTaskId !== b.defaultTaskId ||
      a.activeElapsedMs !== b.activeElapsedMs
    )
      return false;
  }
  return true;
}

const ICONS: Record<string, string> = {
  inbox:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>',
  today:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
  upcoming:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>',
  all: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>',
  checkCircle:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9.5"></circle><path d="M8 12.5l2.8 2.8 5.4-5.6"></path></svg>',
  checkMark:
    '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 10.5 L8.2 14.2 L15.5 6.5" class="check-path" pathLength="100"></path></svg>',
  flag: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/></svg>',
  folder:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
  tag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>',
  clock:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
  trash:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
  close:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="8 5 19 12 8 19 8 5"/></svg>',
  star: '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
  briefcase:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/></svg>',
  book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
  code: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
  heart:
    '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>',
  zap: '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
  coffee:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M18 8h1a4 4 0 0 1 0 8h-1"/><path d="M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8z"/><line x1="6" y1="1" x2="6" y2="4"/><line x1="10" y1="1" x2="10" y2="4"/><line x1="14" y1="1" x2="14" y2="4"/></svg>',
  music:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
};

const ICON_PICK_LIST = [
  'folder',
  'briefcase',
  'book',
  'code',
  'heart',
  'zap',
  'coffee',
  'music',
  'star',
  'flag',
  'tag',
  'clock',
];

const EMOJI_PICK_LIST = [
  '💼',
  '📚',
  '💻',
  '🎯',
  '🎨',
  '🚀',
  '⭐',
  '🔥',
  '💡',
  '🏆',
  '🌿',
  '☕',
  '❤️',
  '✈️',
  '🛒',
  '🎵',
];

const COLOR_PALETTE = [
  '#2563EB',
  '#7C3AED',
  '#DB2777',
  '#EA580C',
  '#10B981',
  '#0891B2',
  '#6366F1',
  '#EC4899',
  '#F59E0B',
  '#14B8A6',
  '#4B5563',
  '#DC2626',
];

let audioCtx: AudioContext | null = null;
function getAudioCtx(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (!audioCtx) {
    const AudioCtxClass =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (AudioCtxClass) audioCtx = new AudioCtxClass();
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    void audioCtx.resume();
  }
  return audioCtx;
}

let audioWarmed = false;

// new AudioContext() 首次创建实测约 110ms 主线程长任务。若放在勾选那一刻，它会正好砸在
// 勾选动画的帧上，用户看到的就是「第一下打勾卡一下」。所以提前到空闲/首次指针悬停时预热，
// 之后每次勾选只需要 createOscillator。context 本身仍是全模块单例。
function warmUpAudio(): void {
  if (audioWarmed || typeof window === 'undefined') return;
  audioWarmed = true;
  getAudioCtx();
}

function playCheckChime(isDone: boolean, soundEnabled: boolean) {
  if (!soundEnabled) return;
  try {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sine';
    if (isDone) {
      osc.frequency.setValueAtTime(587.33, now); // D5
      osc.frequency.exponentialRampToValueAtTime(880, now + 0.08); // A5
      osc.frequency.exponentialRampToValueAtTime(1174.66, now + 0.18); // D6
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(0.2, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.36);
    } else {
      osc.frequency.setValueAtTime(783.99, now); // G5
      osc.frequency.exponentialRampToValueAtTime(440, now + 0.16); // A4
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(0.12, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.23);
    }
  } catch {}
}

const CONFETTI_SPARK_COUNT = 12;

type ConfettiPool = {
  layer: HTMLDivElement;
  sparks: HTMLDivElement[];
  animations: Animation[];
};

let confettiPool: ConfettiPool | null = null;

function readConfettiColors(): string[] {
  const colorStr =
    window.getComputedStyle(document.documentElement).getPropertyValue('--confetti-colors') || '';
  const cleaned = colorStr.replace(/["']/g, '').trim();
  return cleaned ? cleaned.split(',') : ['#2563EB', '#3B82F6', '#60A5FA', '#93C5FD'];
}

// 粒子节点池：只在首次勾选时向 body 挂一个 contain:strict 的固定层和 12 个常驻粒子，
// 之后每次勾选只改内联样式并重启动画，不再 append/remove。
// 原来每次勾选都要往 body 插 12 个 position:fixed 节点、380ms 后再 removeChild：
// 实测 removeChild 自耗 111ms，勾选批次主线程多出 0.8s。
function getConfettiPool(): ConfettiPool | null {
  if (typeof document === 'undefined') return null;
  if (confettiPool && confettiPool.layer.isConnected) return confettiPool;
  const layer = document.createElement('div');
  layer.className = 'confetti-layer';
  const sparks: HTMLDivElement[] = [];
  for (let i = 0; i < CONFETTI_SPARK_COUNT; i += 1) {
    const spark = document.createElement('div');
    spark.className = 'confetti-spark';
    layer.appendChild(spark);
    sparks.push(spark);
  }
  document.body.appendChild(layer);
  confettiPool = { layer, sparks, animations: [] };
  return confettiPool;
}

function fireConfettiSparks(x: number, y: number): void {
  if (typeof document === 'undefined') return;
  const pool = getConfettiPool();
  if (!pool) return;
  for (const animation of pool.animations) animation.cancel();
  pool.animations.length = 0;
  const colors = readConfettiColors();
  const count = pool.sparks.length;
  for (let i = 0; i < count; i += 1) {
    const p = pool.sparks[i];
    const size = 3.5 + Math.random() * 3.5;
    const angle = (i / count) * 2 * Math.PI + (Math.random() - 0.5) * 0.4;
    const dist = 24 + Math.random() * 26;
    const tx = Math.cos(angle) * dist;
    const ty = Math.sin(angle) * dist;
    p.style.left = `${x}px`;
    p.style.top = `${y}px`;
    p.style.width = `${size}px`;
    p.style.height = `${size}px`;
    p.style.backgroundColor = colors[i % colors.length];
    pool.animations.push(
      p.animate(
        [
          { transform: 'translate(0, 0) scale(1)', opacity: 1 },
          { transform: `translate(${tx}px, ${ty}px) scale(0)`, opacity: 0 },
        ],
        {
          duration: 360,
          easing: 'cubic-bezier(0, .7, .1, 1)',
          fill: 'forwards',
        },
      ),
    );
  }
}

function renderProjectBadge(p?: Project | null) {
  if (!p) return <span className="project-color-dot" style={{ backgroundColor: '#71717A' }} />;
  const col = p.color || 'var(--accent)';
  const icon = p.icon;

  if (!icon || icon === 'dot') {
    return <span className="project-color-dot" style={{ backgroundColor: col }} />;
  }
  if (ICONS[icon]) {
    return (
      <span
        className="proj-badge-icon svg"
        style={{ color: col }}
        title={p.name}
        dangerouslySetInnerHTML={{ __html: ICONS[icon] }}
      />
    );
  }
  return (
    <span className="proj-badge-icon emoji" title={p.name}>
      {icon}
    </span>
  );
}

function formatDateMeta(t: Task) {
  if (!t || (!t.dueDate && !t.startDate)) return null;
  const nowMidnight = getNowMidnight();
  if (t.startDate && t.dueDate && t.startDate !== t.dueDate) {
    const sD = new Date(t.startDate);
    const eD = new Date(t.dueDate);
    const diffDays = Math.max(1, Math.round((t.dueDate - t.startDate) / DAY_MS) + 1);
    const str = `${sD.getMonth() + 1}/${sD.getDate()} - ${eD.getMonth() + 1}/${eD.getDate()} (${diffDays}天)`;
    return { text: str, cls: 'is-range' };
  }
  if (t.startDate && !t.dueDate) {
    const d = new Date(t.startDate);
    return { text: `安排在 ${d.getMonth() + 1}/${d.getDate()}`, cls: 'is-scheduled' };
  }
  if (t.dueDate) {
    if (t.dueDate < nowMidnight) {
      const d = new Date(t.dueDate);
      return { text: `逾期 ${d.getMonth() + 1}/${d.getDate()}`, cls: 'is-late' };
    }
    if (t.dueDate >= nowMidnight && t.dueDate < nowMidnight + DAY_MS) {
      return { text: '今天截止', cls: 'is-today' };
    }
    const d = new Date(t.dueDate);
    return { text: `${d.getMonth() + 1}月${d.getDate()}日`, cls: '' };
  }
  return null;
}

function formatDuration(ms?: number | null): string {
  if (!ms || ms <= 0) return '';
  const totalMin = Math.round(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h > 0) return `${h}小时${m > 0 ? `${m}分` : ''}`;
  return `${m}分`;
}

interface CustomSmartView {
  id: string;
  name: string;
  rule: 'prio' | 'upcoming' | 'has_due' | 'has_tag' | 'focused';
  color: string;
}

interface SchedulerDraft {
  mode: 'single' | 'range';
  viewYear: number;
  viewMonth: number;
  draftSingleDate: number | null;
  draftStartDate: number | null;
  draftEndDate: number | null;
  draftSem: 'due' | 'scheduled';
  draftRepeat: 'none' | 'daily' | 'workday' | 'weekly' | 'monthly' | 'custom_3';
}

type TaskWorkspaceSession = { id: string; defaultTaskId?: string | null; activeElapsedMs?: number };

type PendingDeleteRequest =
  { kind: 'task'; id: string; title: string } | { kind: 'project'; id: string; name: string };

/**
 * 切换页面时任务页整体卸载。把上一次成功加载的快照留在模块作用域：
 * 重新挂载先用它同步渲染，再后台刷新，避免先闪一帧「0 待办 / 未选择任何任务」。
 * 只保存 renderer 已经拿到的数据，不新增缓存层，也不改变 IPC 时序。
 */
interface TaskWorkspaceSnapshot {
  tasks: Task[];
  projects: Project[];
  sessions: TaskWorkspaceSession[];
  selectedTaskId: string | null;
}
let taskWorkspaceSnapshot: TaskWorkspaceSnapshot | null = null;

export function TaskWorkspace() {
  const setSnapshot = useStore((state) => state.setSnapshot);
  const addToast = useStore((state) => state.addToast);
  const settings = useStore((state) => state.settings);
  const sharedTasks = useStore((state) => state.ticktickTasks);
  const sharedProjects = useStore((state) => state.ticktickProjects);
  const sharedLoaded = useStore((state) => state.taskWorkspaceLoaded);
  const backgroundRefreshing = useStore((state) => state.taskWorkspaceRefreshing);
  const backgroundError = useStore((state) => state.taskWorkspaceRefreshError);
  const [tasks, setTasks] = useState<Task[]>(() =>
    useStore.getState().taskWorkspaceLoaded
      ? assembleWorkspaceTree(useStore.getState().ticktickTasks)
      : (taskWorkspaceSnapshot?.tasks ?? []),
  );
  const [projects, setProjects] = useState<Project[]>(() =>
    useStore.getState().taskWorkspaceLoaded
      ? useStore.getState().ticktickProjects
      : (taskWorkspaceSnapshot?.projects ?? []),
  );
  const [sessions, setSessions] = useState<TaskWorkspaceSession[]>(
    () => taskWorkspaceSnapshot?.sessions ?? [],
  );
  const [viewId, setViewId] = useState<string>('all');
  const [projectId, setProjectId] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(() => {
    if (taskWorkspaceSnapshot) return taskWorkspaceSnapshot.selectedTaskId;
    if (!useStore.getState().taskWorkspaceLoaded) return null;
    // 暖首访：数据已经在 store 里，这里同步选中默认任务（与 refresh 里的兜底表达式一致），
    // 否则详情栏要先画一帧空态，等后台刷新回来才被真内容顶掉。
    const assembled = assembleWorkspaceTree(useStore.getState().ticktickTasks);
    return assembled.find((task) => !task.isCompleted)?.id ?? assembled[0]?.id ?? null;
  });
  const [tasksLoaded, setTasksLoaded] = useState(
    () => useStore.getState().taskWorkspaceLoaded || Boolean(taskWorkspaceSnapshot),
  );
  // 见 SKELETON_DELAY_MS：骨架只在超出等待窗口后才上屏。
  const [skeletonDue, setSkeletonDue] = useState(false);
  useEffect(() => {
    if (tasksLoaded) {
      setSkeletonDue(false);
      return;
    }
    const timer = window.setTimeout(() => setSkeletonDue(true), SKELETON_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [tasksLoaded]);
  const [completedCollapsed, setCompletedCollapsed] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [quickInput, setQuickInput] = useState('');
  // 勾选弹跳 / 恢复闪烁：动画类只由这两个 state 挂上，animationend 时摘掉。
  const [springPopTaskId, setSpringPopTaskId] = useState<string | null>(null);
  const [springPopSubtaskId, setSpringPopSubtaskId] = useState<string | null>(null);
  const [restoredTaskId, setRestoredTaskId] = useState<string | null>(null);
  const [customSmartViews, setCustomSmartViews] = useState<CustomSmartView[]>(() => {
    try {
      const saved = localStorage.getItem('focuslink_custom_smart_views');
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });

  // 任务页外观来自设置：与全局主题解耦，重启后保持。
  const columns = useWorkspaceColumns('focuslink.task.columns', { left: 200, right: 340 });
  const [taskSort, setTaskSort] = useState<TaskSort>(() =>
    readTaskSort('focuslink.task.sort', 'manual'),
  );
  const [subtaskSort, setSubtaskSort] = useState<TaskSort>(() =>
    readTaskSort('focuslink.subtask.sort', 'name'),
  );
  const [reorderingSubtasks, setReorderingSubtasks] = useState(false);
  const [reorderingTasks, setReorderingTasks] = useState(false);
  const draggedTask = useRef<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; after: boolean } | null>(null);
  const [projectDialog, setProjectDialog] = useState<{ id: string | null } | null>(null);
  // 原生 confirm()/alert() 在打包后的 Electron 里会阻塞整个 renderer（实测点击删除即冻结），
  // 删除确认统一走应用内 ConfirmDialog；这里只保存待确认的删除请求。
  const [pendingDelete, setPendingDelete] = useState<PendingDeleteRequest | null>(null);
  const [projectName, setProjectName] = useState('');
  const [projectError, setProjectError] = useState<string | null>(null);
  const [projectPending, setProjectPending] = useState(false);
  const [quickPending, setQuickPending] = useState(false);
  const projectOpener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!projectDialog) return;
    const opener = projectOpener.current;
    return () => opener?.focus();
  }, [projectDialog]);
  useEffect(() => {
    try {
      localStorage.setItem('focuslink.task.sort', taskSort);
      localStorage.setItem('focuslink.subtask.sort', subtaskSort);
    } catch {
      /* storage unavailable */
    }
  }, [taskSort, subtaskSort]);
  const taskAppearance = resolveTaskWorkspaceAppearance(settings?.taskWorkspaceAppearance);
  const updateTaskAppearance = useCallback(
    async (patch: Partial<TaskWorkspaceAppearance>) => {
      const next = { ...taskAppearance, ...patch };
      const current = useStore.getState().settings;
      if (current) {
        useStore.getState().setSettings({ ...current, taskWorkspaceAppearance: next });
      }
      try {
        const saved = await window.focuslink.settings.set({ taskWorkspaceAppearance: next });
        useStore.getState().setSettings(saved);
      } catch {
        addToast('任务界面外观保存失败，请重试', 'error');
      }
    },
    [taskAppearance, addToast],
  );

  const [sound, setSound] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('focuslink_task_sound');
      if (saved !== null) return saved === 'true';
    } catch {}
    return false;
  });

  const [themeMode, setThemeMode] = useState<'light' | 'dark'>(() => {
    if (typeof document !== 'undefined') {
      return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
    }
    return 'light';
  });

  useEffect(() => {
    const root = document.documentElement;
    const update = () => setThemeMode(root.classList.contains('dark') ? 'dark' : 'light');
    const observer = new MutationObserver(update);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    update();
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    localStorage.setItem('focuslink_task_sound', String(sound));
  }, [sound]);

  // 首次空闲（或首次指针悬停/键盘操作）就预热 AudioContext，避免首次勾选砸出 110ms 长任务。
  useEffect(() => {
    if (!sound) return undefined;
    const warm = () => warmUpAudio();
    const idleWindow = window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const idleId =
      typeof idleWindow.requestIdleCallback === 'function'
        ? idleWindow.requestIdleCallback(warm, { timeout: 2500 })
        : window.setTimeout(warm, 1200);
    window.addEventListener('pointerover', warm, { capture: true, once: true });
    window.addEventListener('pointerdown', warm, { capture: true, once: true });
    window.addEventListener('keydown', warm, { capture: true, once: true });
    return () => {
      if (typeof idleWindow.requestIdleCallback === 'function' && idleWindow.cancelIdleCallback) {
        idleWindow.cancelIdleCallback(idleId);
      } else {
        window.clearTimeout(idleId);
      }
      window.removeEventListener('pointerover', warm, { capture: true });
      window.removeEventListener('pointerdown', warm, { capture: true });
      window.removeEventListener('keydown', warm, { capture: true });
    };
  }, [sound]);

  // Inline editing state
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [editingTitleVal, setEditingTitleVal] = useState('');
  const [editingSubtaskKey, setEditingSubtaskKey] = useState<string | null>(null);
  const [editingSubtaskVal, setEditingSubtaskVal] = useState('');
  const [newSubtaskTitle, setNewSubtaskTitle] = useState('');

  // Popover state
  const [popover, setPopover] = useState<{
    type: 'priority' | 'project' | 'tag' | 'date' | 'iconPicker' | null;
    taskId?: string;
    projectId?: string;
    rect?: DOMRect;
  }>({ type: null });

  // Context menus
  const [taskContextMenu, setTaskContextMenu] = useState<{
    open: boolean;
    taskId: string | null;
    x: number;
    y: number;
  }>({ open: false, taskId: null, x: 0, y: 0 });

  const [projContextMenu, setProjContextMenu] = useState<{
    open: boolean;
    projectId: string | null;
    x: number;
    y: number;
  }>({ open: false, projectId: null, x: 0, y: 0 });

  // 任务页空白处右键 → 外观自定义菜单（复用 ctx-menu 组件与同一套外观/行为）
  const [appearanceMenu, setAppearanceMenu] = useState<{
    open: boolean;
    x: number;
    y: number;
  }>({ open: false, x: 0, y: 0 });
  const appearanceMenuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!appearanceMenu.open) return;
    const dismiss = (event: PointerEvent) => {
      if (!appearanceMenuRef.current?.contains(event.target as Node)) {
        setAppearanceMenu({ open: false, x: 0, y: 0 });
      }
    };
    window.addEventListener('pointerdown', dismiss, true);
    return () => window.removeEventListener('pointerdown', dismiss, true);
  }, [appearanceMenu.open]);

  // Smart view modal
  const [smartModalOpen, setSmartModalOpen] = useState(false);
  const [smartModalName, setSmartModalName] = useState('');
  const [smartModalRule, setSmartModalRule] = useState<CustomSmartView['rule']>('prio');

  // Scheduler Draft state
  const [scheduler, setScheduler] = useState<SchedulerDraft>({
    mode: 'single',
    viewYear: 2026,
    viewMonth: 8,
    draftSingleDate: null,
    draftStartDate: null,
    draftEndDate: null,
    draftSem: 'due',
    draftRepeat: 'none',
  });

  // Custom icon input state
  const [customIconInput, setCustomIconInput] = useState('');
  const [nativeColorInput, setNativeColorInput] = useState('#2563EB');

  // Load Data
  const refresh = useCallback(
    async (force = false) => {
      if (!window.focuslink?.tasks) {
        // 没有 IPC 时也必须退出骨架态，否则加载指示会永久停留。
        setTasksLoaded(true);
        return;
      }
      setRefreshing(true);
      setLoadError(null);
      try {
        // 手动刷新（force）才强制重读本地库；普通挂载走 store 已有的同一份数据。
        // 同一次挂载里再排一次整页渲染对首帧没有收益，只有成本。
        const data = await readTaskWorkspace(force);
        {
          const assembled = assembleWorkspaceTree(data.tasks);
          setTasks((previous) => (previous === assembled ? previous : assembled));
          setProjects((previous) => (previous === data.projects ? previous : data.projects));
          setTasksLoaded(true);
          setSelectedTaskId((current) =>
            current && assembled.some((task) => task.id === current)
              ? current
              : (assembled.find((t) => !t.isCompleted)?.id ?? assembled[0]?.id ?? null),
          );
        }
        void window.focuslink.sessions
          ?.list(100)
          .then((rows) =>
            setSessions((previous) => (sameSessionRows(previous, rows) ? previous : rows)),
          )
          .catch(() => undefined);
        if (force) await refreshTaskWorkspace(true);
        else void refreshTaskWorkspace().catch(() => undefined);
      } catch (e) {
        console.error('Failed to load tasks', e);
        setLoadError('任务读取失败，原有列表已保留。请重试。');
        addToast(
          `任务读取失败，原有列表已保留：${e instanceof Error ? e.message : String(e)}`,
          'error',
        );
      } finally {
        // 无论成功或失败都结束骨架态，避免加载指示无限停留。
        setTasksLoaded(true);
        setRefreshing(false);
      }
    },
    [addToast],
  );

  useEffect(() => {
    if (!sharedLoaded) return;
    const assembled = assembleWorkspaceTree(sharedTasks);
    setTasks((previous) => (previous === assembled ? previous : assembled));
    setProjects((previous) => (previous === sharedProjects ? previous : sharedProjects));
    setTasksLoaded(true);
  }, [sharedTasks, sharedProjects, sharedLoaded]);

  // 挂载时是否已经有数据：决定这次刷新能不能让位给首帧。
  const loadedAtMountRef = useRef(useStore.getState().taskWorkspaceLoaded);
  useEffect(() => {
    // 冷启首次进入没有数据，必须立刻按 IPC 时间线取数，否则骨架要多留一帧；
    // 已有数据（暖首访/二次进入）时把刷新推到空闲期，避免第二次整页渲染和首帧抢同一帧。
    if (!loadedAtMountRef.current) {
      void refresh();
      return;
    }
    return deferToIdle(() => void refresh());
  }, [refresh]);

  // 每次快照变化都写回模块缓存，供下一次挂载同步复用。
  useEffect(() => {
    taskWorkspaceSnapshot = { tasks, projects, sessions, selectedTaskId };
  }, [tasks, projects, sessions, selectedTaskId]);

  // Global click outside to dismiss popovers
  useEffect(() => {
    const handleGlobalClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (
        !target.closest('.date-popover') &&
        !target.closest('.popover-menu') &&
        !target.closest('.tag-popover') &&
        !target.closest('.iconpop') &&
        !target.closest('.ctx-menu') &&
        !target.closest('.prop-action-pill') &&
        !target.closest('.prop-add-tag-btn') &&
        !target.closest('.meta-pill.date') &&
        !target.closest('.task-project-main') &&
        !target.closest('.side-item')
      ) {
        setPopover({ type: null });
        setTaskContextMenu({ open: false, taskId: null, x: 0, y: 0 });
        setProjContextMenu({ open: false, projectId: null, x: 0, y: 0 });
      }
    };
    window.addEventListener('click', handleGlobalClick);
    return () => window.removeEventListener('click', handleGlobalClick);
  }, []);

  // 全局 Esc 关闭所有浮层（键盘可达）
  useEffect(() => {
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setPopover({ type: null });
      setTaskContextMenu({ open: false, taskId: null, x: 0, y: 0 });
      setProjContextMenu({ open: false, projectId: null, x: 0, y: 0 });
      setAppearanceMenu({ open: false, x: 0, y: 0 });
      if (!projectPending) setProjectDialog(null);
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [projectPending]);

  // 浮层视口硬夹取（按真实渲染尺寸二次校正）。
  // 两个坑：
  //   1. .app-stage 带 backdrop-filter，会成为 position:fixed 的包含块 —— 浮层的
  //      left/top 坐标原点不是视口原点，直接用 window.innerWidth 夹取会整体偏一个舞台宽度。
  //      这里用「布局矩形 - 行内 left/top」反推包含块原点，两套坐标换算清楚再夹。
  //   2. popZoomIn 动画期间 getBoundingClientRect() 是缩放后的矩形；offsetWidth/Height
  //      才是布局尺寸。先按中心缩放反推一次，动画结束后（180ms）再精确校正一次。
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const el = document.querySelector<HTMLElement>(
      '.date-popover.active, .popover-menu.active, .tag-popover.active, .iconpop.active, .appearance-menu.active',
    );
    if (!el) return;
    const clamp = () => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (!w || !h) return;
      const M = 8;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const inlineLeft = Number.parseFloat(el.style.left) || 0;
      const inlineTop = Number.parseFloat(el.style.top) || 0;
      const r = el.getBoundingClientRect();
      const layoutLeft = r.left + (r.width - w) / 2;
      const layoutTop = r.top + (r.height - h) / 2;
      const originX = layoutLeft - inlineLeft;
      const originY = layoutTop - inlineTop;
      let leftVp = layoutLeft;
      let topVp = layoutTop;
      // 水平：右侧越界向左对齐，左侧越界向右对齐
      if (leftVp + w > vw - M) leftVp = vw - w - M;
      if (leftVp < M) leftVp = M;
      // 垂直：下方不足向上翻转；上下都放不下则夹进视口
      if (topVp + h > vh - M) {
        const trigger = popover.rect;
        const above = trigger ? trigger.top - h - 5 : Number.NaN;
        topVp = Number.isFinite(above) && above >= M ? above : Math.max(M, vh - h - M);
      }
      el.style.left = `${Math.round(leftVp - originX)}px`;
      el.style.top = `${Math.round(topVp - originY)}px`;
    };
    clamp();
    const timer = window.setTimeout(clamp, 180);
    return () => window.clearTimeout(timer);
  });

  // 任务页主题跟随全局 settings.theme（右键外观菜单写的就是它）。
  // 否则从设置页切换全局主题后，任务页会停留在旧主题上，两边不一致。
  useEffect(() => {
    if (!settings) return;
    const prefersDark =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;
    setThemeMode(resolveThemeAppearance(settings.theme, prefersDark));
  }, [settings]);

  // 打开外观菜单后自动聚焦首项
  useEffect(() => {
    if (!appearanceMenu.open) return;
    const first = appearanceMenuRef.current?.querySelector<HTMLElement>('.ctx-menu-item');
    first?.focus();
  }, [appearanceMenu.open]);

  // Compute Task Focus Times
  const taskFocusMap = useMemo(() => {
    const map = new Map<string, { totalMs: number; sessions: number[] }>();
    sessions.forEach((s) => {
      if (!s.defaultTaskId || !s.activeElapsedMs) return;
      const cur = map.get(s.defaultTaskId) || { totalMs: 0, sessions: [] };
      cur.totalMs += s.activeElapsedMs;
      const min = Math.max(1, Math.round(s.activeElapsedMs / 60000));
      cur.sessions.push(min);
      map.set(s.defaultTaskId, cur);
    });
    return map;
  }, [sessions]);

  // Current selected task
  const currentTask = useMemo(() => {
    if (!selectedTaskId) return null;
    return tasks.find((t) => t.id === selectedTaskId) || null;
  }, [tasks, selectedTaskId]);
  const sortedSubtasks = useMemo(
    () => sortTasks(currentTask?.children || [], subtaskSort),
    [currentTask, subtaskSort],
  );
  const reorderSubtasks = async (sourceId: string, targetId: string) => {
    if (!currentTask || reorderingSubtasks || subtaskSort !== 'manual') return;
    const children = [...sortedSubtasks];
    const from = children.findIndex((task) => task.id === sourceId);
    const to = children.findIndex((task) => task.id === targetId);
    if (from < 0 || to < 0 || from === to) return;
    const [moved] = children.splice(from, 1);
    children.splice(to, 0, moved);
    const next = children.map((task, index) => ({ ...task, sortOrder: index + 1 }));
    const parentId = currentTask.id;
    setReorderingSubtasks(true);
    setTasks((previous) =>
      previous.map((task) => (task.id === parentId ? { ...task, children: next } : task)),
    );
    try {
      await window.focuslink.tasks.reorder(next.map((task) => task.id));
    } catch {
      addToast('子任务顺序保存失败，已重新读取', 'error');
      await refresh(true);
    } finally {
      setReorderingSubtasks(false);
    }
  };

  // Smart Views Definition
  const nowMidnight = useMemo(() => getNowMidnight(), []);

  const smartViews = useMemo(
    () => [
      {
        id: 'today',
        name: '今天',
        icon: ICONS.today,
        color: '#3B82F6',
        filter: (t: Task) =>
          !t.isCompleted && t.dueDate != null && t.dueDate <= nowMidnight + DAY_MS,
      },
      {
        id: 'next7',
        name: '最近 7 天',
        icon: ICONS.upcoming,
        color: '#F59E0B',
        filter: (t: Task) =>
          !t.isCompleted &&
          t.dueDate != null &&
          t.dueDate >= nowMidnight &&
          t.dueDate < nowMidnight + 7 * DAY_MS,
      },
      {
        id: 'all',
        name: '全部任务',
        icon: ICONS.all,
        color: '#6366F1',
        filter: () => true,
      },
      {
        id: 'done',
        name: '已完成',
        icon: ICONS.checkCircle,
        color: '#10B981',
        filter: (t: Task) => !!t.isCompleted,
      },
      {
        id: 'p1',
        name: '高优先级 (P1)',
        icon: ICONS.flag,
        color: '#EF4444',
        filter: (t: Task) => !t.isCompleted && t.priority === 3,
      },
    ],
    [nowMidnight],
  );

  // Filtered Task List
  const { uncompletedTasks, completedTasks, activeTitle, activeIcon } = useMemo(() => {
    let filterFn = (_t: Task) => true;
    let title = '全部任务';
    let iconNode: React.ReactNode = (
      <span
        className="side-item-icon-wrap"
        style={{ color: '#6366F1' }}
        dangerouslySetInnerHTML={{ __html: ICONS.all }}
      />
    );

    if (projectId) {
      const p = projects.find((x) => x.id === projectId);
      title = p ? p.name : '项目';
      iconNode = p ? renderProjectBadge(p) : null;
      filterFn = (t) => t.projectId === projectId;
    } else {
      const sv = smartViews.find((x) => x.id === viewId);
      if (sv) {
        title = sv.name;
        iconNode = (
          <span
            className="side-item-icon-wrap"
            style={{ color: sv.color }}
            dangerouslySetInnerHTML={{ __html: sv.icon }}
          />
        );
        filterFn = sv.filter;
      } else {
        const csv = customSmartViews.find((x) => x.id === viewId);
        if (csv) {
          title = csv.name;
          iconNode = (
            <span
              className="side-item-icon-wrap"
              style={{ color: csv.color }}
              dangerouslySetInnerHTML={{ __html: ICONS.star }}
            />
          );
          if (csv.rule === 'prio') filterFn = (t) => !t.isCompleted && t.priority === 3;
          else if (csv.rule === 'upcoming')
            filterFn = (t) =>
              !t.isCompleted && t.dueDate != null && t.dueDate < nowMidnight + 3 * DAY_MS;
          else if (csv.rule === 'has_due') filterFn = (t) => !t.isCompleted && t.dueDate != null;
          else if (csv.rule === 'has_tag')
            filterFn = (t) => !t.isCompleted && t.tags && t.tags.length > 0;
          else if (csv.rule === 'focused')
            filterFn = (t) => !t.isCompleted && (taskFocusMap.get(t.id)?.totalMs || 0) > 0;
        }
      }
    }

    const uncompleted: Task[] = [];
    const completed: Task[] = [];

    const query = searchQuery.trim().toLowerCase();

    tasks.forEach((t) => {
      if (query) {
        const matchTitle = t.title.toLowerCase().includes(query);
        const matchTag = t.tags && t.tags.some((tag) => tag.toLowerCase().includes(query));
        const matchContent = t.content && t.content.toLowerCase().includes(query);
        if (!matchTitle && !matchTag && !matchContent) return;
      }
      if (filterFn(t)) {
        if (t.isCompleted) completed.push(t);
        else uncompleted.push(t);
      }
    });

    return {
      uncompletedTasks: sortTasks(uncompleted, taskSort),
      completedTasks: sortTasks(completed, taskSort),
      activeTitle: title,
      activeIcon: iconNode,
    };
  }, [
    projectId,
    viewId,
    projects,
    smartViews,
    customSmartViews,
    tasks,
    searchQuery,
    nowMidnight,
    taskFocusMap,
    taskSort,
  ]);

  // Mutations
  /* 正在提交的任务 id（v1.12.2 交互迭代）。
     原实现每个变更都是「乐观改本地 → await IPC」，但没有任何在途保护：
     连点两下勾选会发出两次互相矛盾的请求，第二次回来时本地已经是第三种状态；
     失败时也只有勾选走 `refresh(true)` 全量重取，标题/子任务/删除失败**完全不回滚** ——
     用户看到的是「我明明改了，怎么又变回去了」或者「删掉了但它还在」。
     现在：① 每个变更登记在途 id，在途期间同一 id 的重复操作直接忽略；
           ② 每个变更失败时按快照精确回滚，不再靠全量刷新。 */
  const pendingTaskIds = useRef<Set<string>>(new Set());
  const [, forcePendingRender] = useState(0);
  const beginTaskOp = useCallback((taskId: string): boolean => {
    if (pendingTaskIds.current.has(taskId)) return false;
    pendingTaskIds.current.add(taskId);
    forcePendingRender((value) => value + 1);
    return true;
  }, []);
  const endTaskOp = useCallback((taskId: string) => {
    pendingTaskIds.current.delete(taskId);
    forcePendingRender((value) => value + 1);
  }, []);
  const isTaskPending = useCallback((taskId: string) => pendingTaskIds.current.has(taskId), []);

  const handleToggleTaskDone = async (task: Task, event?: React.MouseEvent) => {
    if (event) {
      event.stopPropagation();
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      if (!task.isCompleted) {
        fireConfettiSparks(cx, cy);
      }
    }
    // 在途保护：同一条任务的上一次勾选还没回来时，忽略这次点击。
    if (!beginTaskOp(task.id)) return;
    const nextDone = !task.isCompleted;
    playCheckChime(nextDone, sound);

    // 勾选弹跳 / 恢复闪烁：只挂类，摘类交给 onAnimationEnd（不用固定 setTimeout）。
    if (nextDone) setSpringPopTaskId(task.id);
    else setRestoredTaskId(task.id);

    // Optimistic UI update
    setTasks((prev) => prev.map((t) => (t.id === task.id ? { ...t, isCompleted: nextDone } : t)));

    try {
      await window.focuslink.tasks.setCompleted(task, nextDone);
    } catch (e) {
      console.error('Failed to set completed', e);
      // 精确回滚到这次操作之前的值。旧实现走 refresh(true) 整表重取：
      // 一来一回之间列表会整体闪一次，用户分不清是失败还是刷新。
      setTasks((prev) =>
        prev.map((t) => (t.id === task.id ? { ...t, isCompleted: task.isCompleted } : t)),
      );
      addToast('操作失败，已还原', 'error');
    } finally {
      endTaskOp(task.id);
    }
  };

  const handleCommitTaskTitle = async (taskId: string, newTitle: string) => {
    const trimmed = newTitle.trim();
    setEditingTaskId(null);
    if (!trimmed) return;
    const previous = tasks.find((task) => task.id === taskId)?.title;
    if (previous === undefined || previous === trimmed) return;
    if (!beginTaskOp(taskId)) return;
    setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, title: trimmed } : t)));
    try {
      await window.focuslink.tasks.update(taskId, { title: trimmed });
    } catch (e) {
      console.error('Failed to update title', e);
      // 旧实现失败后只打日志：界面上标题仍是改后的，但实际没存上。
      setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, title: previous } : t)));
      addToast('标题保存失败，已还原', 'error');
    } finally {
      endTaskOp(taskId);
    }
  };

  const handleQuickAdd = async (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !quickPending) {
      const val = quickInput.trim();
      if (!val) return;
      setQuickPending(true);
      playCheckChime(true, sound);
      try {
        const created = await window.focuslink.tasks.create(val, projectId ?? undefined, {
          priority: 0,
        });
        setTasks((prev) => [created, ...prev.filter((task) => task.id !== created.id)]);
        setSelectedTaskId(created.id);
        setQuickInput('');
        setSearchQuery('');
        if (!projectId) setViewId('all');
      } catch (err) {
        console.error('Failed to create task', err);
        addToast('新任务创建失败，请重试', 'error');
      } finally {
        setQuickPending(false);
      }
    }
  };

  const handleDeleteTask = (taskId: string) => {
    const t = tasks.find((x) => x.id === taskId);
    if (!t) return;
    setPendingDelete({ kind: 'task', id: taskId, title: t.title });
  };

  const performDeleteTask = async (taskId: string) => {
    if (!beginTaskOp(taskId)) return;
    /* 删除前先留一份完整快照：失败时要放回**原来的位置**，不是简单 push 回末尾。
       旧实现失败后只打日志，任务从列表里消失了但库里还在 —— 用户以为删掉了。 */
    const snapshot = tasks;
    const removed = tasks.find((task) => task.id === taskId);
    const previousSelected = selectedTaskId;
    setTasks((prev) => prev.filter((x) => x.id !== taskId));
    if (selectedTaskId === taskId) {
      setSelectedTaskId(tasks.length > 1 ? tasks.filter((x) => x.id !== taskId)[0].id : null);
    }
    try {
      await window.focuslink.tasks.remove(taskId);
      addToast('任务已删除', 'info');
    } catch (e) {
      console.error('Failed to remove task', e);
      setTasks(snapshot);
      setSelectedTaskId(previousSelected);
      addToast(`删除「${removed?.title ?? '任务'}」失败，已还原`, 'error');
    } finally {
      endTaskOp(taskId);
    }
  };

  const handleStartFocus = async (task: Task) => {
    if (!window.focuslink?.timer) return;
    playCheckChime(true, sound);
    try {
      const snap = await window.focuslink.timer.startWithTask(task.id, task.source, task.title);
      if (snap) setSnapshot(snap as any);
      addToast(`已开启「${task.title}」25 分钟专注`, 'success');
    } catch (e) {
      console.error('Failed to start focus', e);
      // 旧实现失败后只打日志：用户点了「开始专注」没有任何反应，也不知道为什么。
      addToast('开启专注失败，请重试', 'error');
    }
  };

  // Subtask mutations
  const handleToggleSubtask = async (subtask: Task, parentTask: Task) => {
    // 在途保护：父任务在途时忽略，避免父任务与子任务同时改同一棵树。
    if (!beginTaskOp(subtask.id)) return;
    const nextDone = !subtask.isCompleted;
    playCheckChime(nextDone, sound);
    if (nextDone) setSpringPopSubtaskId(subtask.id);
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== parentTask.id) return t;
        const nextChildren = (t.children || []).map((c) =>
          c.id === subtask.id ? { ...c, isCompleted: nextDone } : c,
        );
        return { ...t, children: nextChildren };
      }),
    );
    try {
      await window.focuslink.tasks.setCompleted(subtask, nextDone);
    } catch (e) {
      console.error('Failed to toggle subtask', e);
      // 旧实现失败后只打日志：子任务勾选状态停在改后的值，与库里不一致。
      setTasks((prev) =>
        prev.map((t) => {
          if (t.id !== parentTask.id) return t;
          return {
            ...t,
            children: (t.children || []).map((c) =>
              c.id === subtask.id ? { ...c, isCompleted: subtask.isCompleted } : c,
            ),
          };
        }),
      );
      addToast('操作失败，已还原', 'error');
    } finally {
      endTaskOp(subtask.id);
    }
  };

  const handleAddSubtask = async (parentTask: Task) => {
    const val = newSubtaskTitle.trim();
    if (!val) return;
    setNewSubtaskTitle('');
    playCheckChime(true, sound);
    try {
      const created = await window.focuslink.tasks.create(val, parentTask.projectId ?? undefined, {
        parentId: parentTask.id,
      });
      setTasks((prev) =>
        prev.map((t) =>
          t.id === parentTask.id
            ? {
                ...t,
                children: [
                  ...(t.children || []).filter((child) => child.id !== created.id),
                  created,
                ],
              }
            : t,
        ),
      );
    } catch (e) {
      console.error('Failed to add subtask', e);
      // 输入框已经清空，失败时把标题还回去，用户不用重打一遍。
      setNewSubtaskTitle(val);
      addToast('子任务创建失败，请重试', 'error');
    }
  };

  const handleDeleteSubtask = async (subtaskId: string, parentTaskId: string) => {
    if (!beginTaskOp(subtaskId)) return;
    const snapshot = tasks;
    const removed = tasks
      .find((task) => task.id === parentTaskId)
      ?.children?.find((child) => child.id === subtaskId);
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== parentTaskId) return t;
        return { ...t, children: (t.children || []).filter((c) => c.id !== subtaskId) };
      }),
    );
    try {
      await window.focuslink.tasks.remove(subtaskId);
    } catch (e) {
      console.error('Failed to delete subtask', e);
      // 旧实现失败后只打日志：子任务从树上消失了，实际还在库里。
      setTasks(snapshot);
      addToast(`删除子任务「${removed?.title ?? ''}」失败，已还原`, 'error');
    } finally {
      endTaskOp(subtaskId);
    }
  };

  const handleCommitSubtaskTitle = async (
    subtaskId: string,
    parentTaskId: string,
    newTitle: string,
  ) => {
    const trimmed = newTitle.trim();
    setEditingSubtaskKey(null);
    if (!trimmed) return;
    const previous = tasks
      .find((task) => task.id === parentTaskId)
      ?.children?.find((child) => child.id === subtaskId)?.title;
    if (previous === undefined || previous === trimmed) return;
    if (!beginTaskOp(subtaskId)) return;
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== parentTaskId) return t;
        return {
          ...t,
          children: (t.children || []).map((c) =>
            c.id === subtaskId ? { ...c, title: trimmed } : c,
          ),
        };
      }),
    );
    try {
      await window.focuslink.tasks.update(subtaskId, { title: trimmed });
    } catch (e) {
      console.error('Failed to update subtask title', e);
      setTasks((prev) =>
        prev.map((t) => {
          if (t.id !== parentTaskId) return t;
          return {
            ...t,
            children: (t.children || []).map((c) =>
              c.id === subtaskId ? { ...c, title: previous } : c,
            ),
          };
        }),
      );
      addToast('子任务标题保存失败，已还原', 'error');
    } finally {
      endTaskOp(subtaskId);
    }
  };

  // 外观自定义菜单：主题走全局 settings.theme（持久化），调色板/字体/密度走
  // taskWorkspaceAppearance（持久化），音效沿用既有的 localStorage 通道。
  const applyAppearanceTheme = useCallback(
    async (next: 'light' | 'dark') => {
      setThemeMode(next);
      try {
        const saved = await window.focuslink.settings.set({ theme: next });
        useStore.getState().setSettings(saved);
      } catch {
        addToast('主题保存失败，请重试', 'error');
      }
    },
    [addToast],
  );

  const openAppearanceMenu = useCallback((x: number, y: number) => {
    // 与任务行/清单右键菜单互斥：打开外观菜单时先收起其它浮层。
    setPopover({ type: null });
    setTaskContextMenu({ open: false, taskId: null, x: 0, y: 0 });
    setProjContextMenu({ open: false, projectId: null, x: 0, y: 0 });
    const M = 8;
    const mw = 320;
    const mh = 280;
    const left = Math.max(M, Math.min(x, window.innerWidth - mw - M));
    const top = Math.max(M, Math.min(y, window.innerHeight - mh - M));
    setAppearanceMenu({ open: true, x: Math.round(left), y: Math.round(top) });
  }, []);

  const handleWorkspaceContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    // 任务行 / 清单 / 任意可交互控件仍走各自的右键行为，两者不冲突。
    if (
      target.closest(
        '.task-entry, [data-proj-id], [data-view-id], input, textarea, select, button, a, .ctx-menu, .iconpop, .date-popover, .popover-menu, .tag-popover, .prop-action-pill, .meta-pill, .subtask-item, .quick-create-bar, .btn-tool, .btn-add-section, .detail-heading, .completed-divider-bar',
      )
    ) {
      return;
    }
    e.preventDefault();
    openAppearanceMenu(e.clientX, e.clientY);
  };

  const handleAppearanceMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const menu = appearanceMenuRef.current;
    if (!menu) return;
    const items = Array.from(menu.querySelectorAll<HTMLElement>('.ctx-menu-item'));
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[(idx + 1 + items.length) % items.length].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length].focus();
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const active = document.activeElement as HTMLElement | null;
      if (active && active.classList.contains('ctx-menu-item')) active.click();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setAppearanceMenu({ open: false, x: 0, y: 0 });
    }
  };

  // Popover positioning helper
  // 硬夹取：下方空间不足向上翻转；上下都放不下则夹进视口；右侧越界左对齐、左侧越界右对齐。
  const getPopoverStyle = (rect?: DOMRect, width = 240, height = 300): React.CSSProperties => {
    if (!rect) return { display: 'none' };
    const M = 8;
    let top = rect.bottom + 5;
    let left = rect.left;
    if (typeof window !== 'undefined') {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (top + height > vh - M) {
        const above = rect.top - height - 5;
        top = above >= M ? above : Math.max(M, Math.min(top, vh - height - M));
      }
      if (left + width > vw - M) left = vw - width - M;
      if (left < M) left = M;
    }
    return {
      position: 'fixed',
      top: `${Math.round(top)}px`,
      left: `${Math.round(left)}px`,
      zIndex: 1200,
      display: 'flex',
    };
  };

  // Open Scheduler Board
  const openSchedulerForTask = (taskId: string, rect?: DOMRect) => {
    const t = tasks.find((x) => x.id === taskId);
    if (!t) return;
    const baseTime = t.dueDate || t.startDate || nowMidnight;
    const d = new Date(baseTime);

    let repeatVal: SchedulerDraft['draftRepeat'] = 'none';
    if (t.recurrence) {
      if (t.recurrence.frequency === 'daily' && t.recurrence.interval === 1) repeatVal = 'daily';
      else if (t.recurrence.frequency === 'weekly' && t.recurrence.byWeekday?.length === 5)
        repeatVal = 'workday';
      else if (t.recurrence.frequency === 'weekly') repeatVal = 'weekly';
      else if (t.recurrence.frequency === 'monthly') repeatVal = 'monthly';
      else if (t.recurrence.frequency === 'daily' && t.recurrence.interval === 3)
        repeatVal = 'custom_3';
    }

    setScheduler({
      mode: t.startDate && t.dueDate && t.startDate !== t.dueDate ? 'range' : 'single',
      viewYear: d.getFullYear(),
      viewMonth: d.getMonth(),
      draftSingleDate: t.dueDate || nowMidnight,
      draftStartDate: t.startDate || nowMidnight,
      draftEndDate: t.dueDate || nowMidnight + 2 * DAY_MS,
      draftSem: t.startDate && !t.dueDate ? 'scheduled' : 'due',
      draftRepeat: repeatVal,
    });
    setPopover({ type: 'date', taskId, rect });
  };

  // Save Scheduler Board
  const handleSaveScheduler = async () => {
    if (!popover.taskId) return;
    const taskId = popover.taskId;
    const t = tasks.find((x) => x.id === taskId);
    if (!t) return;
    /* 乐观更新前留快照：失败时要还原到用户改之前的样子。 */
    const previousDueDate = t.dueDate ?? null;
    const previousStartDate = t.startDate ?? null;
    const previousRecurrence = t.recurrence ?? null;

    let nextDueDate: number | null = null;
    let nextStartDate: number | null = null;

    if (scheduler.mode === 'single') {
      nextDueDate = scheduler.draftSingleDate;
      nextStartDate = scheduler.draftSem === 'scheduled' ? scheduler.draftSingleDate : null;
    } else {
      nextStartDate = scheduler.draftStartDate;
      nextDueDate = scheduler.draftEndDate || scheduler.draftStartDate;
    }

    let recurrenceDef: TaskRecurrenceDefinition | null = null;
    if (scheduler.draftRepeat !== 'none') {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
      if (scheduler.draftRepeat === 'daily') {
        recurrenceDef = {
          timezone: tz,
          frequency: 'daily',
          interval: 1,
          byWeekday: [],
          byMonthDay: [],
          endAt: null,
          count: null,
          rollover: 'from_schedule',
        };
      } else if (scheduler.draftRepeat === 'workday') {
        recurrenceDef = {
          timezone: tz,
          frequency: 'weekly',
          interval: 1,
          byWeekday: [1, 2, 3, 4, 5],
          byMonthDay: [],
          endAt: null,
          count: null,
          rollover: 'from_schedule',
        };
      } else if (scheduler.draftRepeat === 'weekly') {
        const day = new Date(nextDueDate || nowMidnight).getDay() || 7;
        recurrenceDef = {
          timezone: tz,
          frequency: 'weekly',
          interval: 1,
          byWeekday: [day],
          byMonthDay: [],
          endAt: null,
          count: null,
          rollover: 'from_schedule',
        };
      } else if (scheduler.draftRepeat === 'monthly') {
        const mDay = new Date(nextDueDate || nowMidnight).getDate();
        recurrenceDef = {
          timezone: tz,
          frequency: 'monthly',
          interval: 1,
          byWeekday: [],
          byMonthDay: [mDay],
          endAt: null,
          count: null,
          rollover: 'from_schedule',
        };
      } else if (scheduler.draftRepeat === 'custom_3') {
        recurrenceDef = {
          timezone: tz,
          frequency: 'daily',
          interval: 3,
          byWeekday: [],
          byMonthDay: [],
          endAt: null,
          count: null,
          rollover: 'from_schedule',
        };
      }
    }

    setTasks((prev) =>
      prev.map((item) =>
        item.id === taskId
          ? {
              ...item,
              dueDate: nextDueDate,
              startDate: nextStartDate,
              recurrence: recurrenceDef ? { ...recurrenceDef, completedCount: 0 } : null,
            }
          : item,
      ),
    );

    setPopover({ type: null });

    try {
      await window.focuslink.tasks.update(taskId, {
        dueDate: nextDueDate,
        startDate: nextStartDate,
      });
      addToast('日期与计划已更新', 'success');
    } catch (e) {
      console.error('Failed to update date', e);
      // 详情面板的日期/优先级/清单变更旧实现全部「失败只打日志」：
      // 面板上改动留着，库里没落上，用户下次打开还是旧值。
      setTasks((prev) =>
        prev.map((item) =>
          item.id === taskId
            ? {
                ...item,
                dueDate: previousDueDate,
                startDate: previousStartDate,
                recurrence: previousRecurrence,
              }
            : item,
        ),
      );
      addToast('日期保存失败，已还原', 'error');
    }
  };

  const handleClearScheduler = async () => {
    if (!popover.taskId) return;
    const taskId = popover.taskId;
    const previous = tasks.find((item) => item.id === taskId);
    setTasks((prev) =>
      prev.map((item) =>
        item.id === taskId ? { ...item, dueDate: null, startDate: null, recurrence: null } : item,
      ),
    );
    setPopover({ type: null });
    try {
      await window.focuslink.tasks.update(taskId, { dueDate: null, startDate: null });
      addToast('日期已清除', 'info');
    } catch (e) {
      console.error('Failed to clear date', e);
      setTasks((prev) =>
        prev.map((item) =>
          item.id === taskId
            ? {
                ...item,
                dueDate: previous?.dueDate ?? null,
                startDate: previous?.startDate ?? null,
                recurrence: previous?.recurrence ?? null,
              }
            : item,
        ),
      );
      addToast('清除日期失败，已还原', 'error');
    }
  };

  // Priority Selection
  const handleSelectPriority = async (prio: number) => {
    if (!popover.taskId) return;
    const taskId = popover.taskId;
    const previous = tasks.find((item) => item.id === taskId)?.priority;
    setTasks((prev) =>
      prev.map((item) => (item.id === taskId ? { ...item, priority: prio } : item)),
    );
    setPopover({ type: null });
    try {
      await window.focuslink.tasks.update(taskId, { priority: prio });
    } catch (e) {
      console.error('Failed to update priority', e);
      setTasks((prev) =>
        prev.map((item) =>
          item.id === taskId ? { ...item, priority: previous ?? item.priority } : item,
        ),
      );
      addToast('优先级保存失败，已还原', 'error');
    }
  };

  // Project Selection
  const moveTaskToProject = async (task: Task, projectId: string | null) => {
    const previous = task.projectId ?? null;
    setTasks((prev) => prev.map((item) => (item.id === task.id ? { ...item, projectId } : item)));
    try {
      await window.focuslink.tasks.moveTask(task.id, projectId);
    } catch (e) {
      console.error('Failed to move task project', e);
      setTasks((prev) =>
        prev.map((item) => (item.id === task.id ? { ...item, projectId: previous } : item)),
      );
      addToast('移动清单失败，已还原', 'error');
    }
  };

  const handleSelectProject = async (projId: string | null) => {
    if (currentTask) void moveTaskToProject(currentTask, projId);
    if (!popover.taskId) return;
    const taskId = popover.taskId;
    const previous = tasks.find((item) => item.id === taskId)?.projectId ?? null;
    setTasks((prev) =>
      prev.map((item) => (item.id === taskId ? { ...item, projectId: projId } : item)),
    );
    setPopover({ type: null });
    try {
      await window.focuslink.tasks.moveTask(taskId, projId);
    } catch (e) {
      console.error('Failed to move task project', e);
      setTasks((prev) =>
        prev.map((item) => (item.id === taskId ? { ...item, projectId: previous } : item)),
      );
      addToast('移动清单失败，已还原', 'error');
    }
  };

  // Project Creation
  const openProjectDialog = (project?: Project) => {
    projectOpener.current = document.activeElement as HTMLElement | null;
    setProjectName(project?.name ?? '');
    setProjectError(null);
    setProjectDialog({ id: project?.id ?? null });
  };
  const handleCreateProject = () => openProjectDialog();
  const submitProject = async (event: React.FormEvent) => {
    event.preventDefault();
    const name = projectName.trim();
    if (!projectDialog || projectPending) return;
    if (!name) {
      setProjectError('请输入清单名称');
      return;
    }
    setProjectPending(true);
    setProjectError(null);
    try {
      if (projectDialog.id) {
        await window.focuslink.tasks.updateProject(projectDialog.id, { name });
        setProjects((previous) =>
          previous.map((project) =>
            project.id === projectDialog.id ? { ...project, name } : project,
          ),
        );
      } else {
        const created = await window.focuslink.tasks.createProject(
          name,
          COLOR_PALETTE[projects.length % COLOR_PALETTE.length],
          'folder',
        );
        setProjects((previous) => [
          ...previous.filter((project) => project.id !== created.id),
          created,
        ]);
        setProjectId(created.id);
        setViewId('all');
      }
      setProjectDialog(null);
      projectOpener.current?.focus();
    } catch (e) {
      console.error('Failed to create project', e);
      setProjectError('清单保存失败，请重试；输入的名称已保留');
    } finally {
      setProjectPending(false);
    }
  };

  const performDeleteProject = (project: Project) => {
    setProjects((prev) => prev.filter((item) => item.id !== project.id));
    if (projectId === project.id) setProjectId(null);
    void window.focuslink.tasks.deleteProject(project.id);
  };

  const reorderRootTasks = async (sourceId: string, targetId: string, after: boolean) => {
    if (reorderingTasks) return;
    const source = tasks.find((task) => task.id === sourceId);
    const visible = source?.isCompleted ? completedTasks : uncompletedTasks;
    const next = moveVisibleTask(
      tasks,
      visible.map((task) => task.id),
      sourceId,
      targetId,
      after,
    );
    if (!next) return;
    setReorderingTasks(true);
    setTaskSort('manual');
    setTasks(next);
    try {
      await window.focuslink.tasks.reorder(next.map((task) => task.id));
    } catch {
      addToast('任务顺序保存失败，已重新读取', 'error');
      await refresh(true);
    } finally {
      setReorderingTasks(false);
    }
  };

  // Project Icon & Color Update
  const handleUpdateProjectIcon = async (projId: string, iconKey: string) => {
    const previous = projects.find((p) => p.id === projId)?.icon;
    setProjects((prev) => prev.map((p) => (p.id === projId ? { ...p, icon: iconKey } : p)));
    setPopover({ type: null });
    try {
      await window.focuslink.tasks.updateProject(projId, { icon: iconKey });
      addToast('清单图标已更新', 'success');
    } catch (e) {
      console.error('Failed to update project icon', e);
      setProjects((prev) => prev.map((p) => (p.id === projId ? { ...p, icon: previous } : p)));
      addToast('清单图标保存失败，已还原', 'error');
    }
  };

  const handleUpdateProjectColor = async (projId: string, colorHex: string) => {
    const previous = projects.find((p) => p.id === projId)?.color ?? null;
    setProjects((prev) => prev.map((p) => (p.id === projId ? { ...p, color: colorHex } : p)));
    try {
      await window.focuslink.tasks.updateProject(projId, { color: colorHex });
    } catch (e) {
      console.error('Failed to update project color', e);
      setProjects((prev) => prev.map((p) => (p.id === projId ? { ...p, color: previous } : p)));
      addToast('清单颜色保存失败，已还原', 'error');
    }
  };

  // Custom Smart View Creation
  const handleCreateCustomSmartView = () => {
    const name = smartModalName.trim();
    if (!name) return;
    const newView: CustomSmartView = {
      id: `cv_${Date.now()}`,
      name,
      rule: smartModalRule,
      color: '#3B82F6',
    };
    const nextList = [...customSmartViews, newView];
    setCustomSmartViews(nextList);
    localStorage.setItem('focuslink_custom_smart_views', JSON.stringify(nextList));
    setSmartModalOpen(false);
    setSmartModalName('');
    setViewId(newView.id);
    setProjectId(null);
    addToast(`视图「${name}」已创建`, 'success');
  };

  // Priority mapping for UI
  const prioMap: Record<number, { text: string; icon: string; cls: string }> = {
    3: { text: '高优先级 (P1)', icon: '🔴', cls: 'p1' },
    2: { text: '中优先级 (P2)', icon: '🟠', cls: 'p2' },
    1: { text: '低优先级 (P3)', icon: '🔵', cls: 'p3' },
    0: { text: '无优先级', icon: '⚪', cls: 'p0' },
  };

  // 首次加载（或缓存未命中）时用骨架行占位，绝不先渲染「没有任务」的空态。
  const pendingList = (
    <div className="task-loading-list" role="status" aria-live="polite">
      <span className="visually-hidden">正在载入任务…</span>
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} className="task-loading-row" aria-hidden="true">
          <span className="task-loading-circle" />
          <span className="task-loading-bar" style={{ width: `${54 - index * 6}%` }} />
        </div>
      ))}
    </div>
  );

  return (
    <div
      className="task-workspace-root app-window"
      data-pal={taskAppearance.palette}
      data-task-font={taskAppearance.font}
      data-density={taskAppearance.density}
      data-theme={themeMode}
    >
      {/* 标题栏 */}
      <header className="app-titlebar">
        <div className="titlebar-left">
          <div className="app-brand">
            <div className="app-brand-badge">F</div>
            <span>FocusLink</span>
          </div>
        </div>

        <div className="titlebar-center">
          <div className="cmd-search-box">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="11" cy="11" r="8" />
              <path d="m21 21-4.3-4.3" />
            </svg>
            <input
              type="text"
              placeholder="快速查找任务、清单或标签..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            <span className="kbd-hint">Ctrl K</span>
          </div>
        </div>

        <div className="titlebar-right">
          <div
            className="sync-badge"
            style={{ cursor: 'pointer' }}
            onClick={() => refresh(true)}
            title={backgroundError ?? '点击立即刷新任务'}
          >
            <i style={{ backgroundColor: refreshing ? '#3B82F6' : '#10B981' }} />
            <span>
              {refreshing || backgroundRefreshing
                ? '本地任务 · 正在更新'
                : backgroundError
                  ? '本地任务 · 更新失败'
                  : '本地任务'}
            </span>
          </div>
        </div>
      </header>

      {/* 工作区三栏主体 */}
      <div
        className="workspace-body"
        ref={columns.ref}
        style={columns.style}
        onContextMenu={handleWorkspaceContextMenu}
      >
        {/* 1. 左侧栏 (Sidebar) */}
        <aside className="sidebar">
          <div className="nav-section">
            <div className="nav-section-title">
              <span>智能视图</span>
              <button
                className="btn-add-section"
                title="新建自定义智能视图"
                onClick={() => setSmartModalOpen(true)}
              >
                <span dangerouslySetInnerHTML={{ __html: ICONS.plus }} />
              </button>
            </div>
            <div className="nav-section">
              {smartViews.map((sv) => {
                const count =
                  sv.id === 'done'
                    ? tasks.filter((t) => t.isCompleted).length
                    : tasks.filter((t) => !t.isCompleted && (sv.id === 'all' || sv.filter(t)))
                        .length;
                const isActive = viewId === sv.id && !projectId;
                return (
                  <button
                    key={sv.id}
                    className="side-item"
                    aria-selected={isActive}
                    onClick={() => {
                      setViewId(sv.id);
                      setProjectId(null);
                    }}
                  >
                    <span
                      className="side-item-icon-wrap"
                      style={{ color: sv.color }}
                      dangerouslySetInnerHTML={{ __html: sv.icon }}
                    />
                    <span className="nav-name">{sv.name}</span>
                    <span className="nav-num">{tasksLoaded ? count : '—'}</span>
                  </button>
                );
              })}

              {/* 自定义智能视图 */}
              {customSmartViews.map((csv) => {
                const count = tasks.filter((t) => {
                  if (t.isCompleted) return false;
                  if (csv.rule === 'prio') return t.priority === 3;
                  if (csv.rule === 'upcoming')
                    return t.dueDate != null && t.dueDate < nowMidnight + 3 * DAY_MS;
                  if (csv.rule === 'has_due') return t.dueDate != null;
                  if (csv.rule === 'has_tag') return t.tags && t.tags.length > 0;
                  if (csv.rule === 'focused') return (taskFocusMap.get(t.id)?.totalMs || 0) > 0;
                  return true;
                }).length;
                const isActive = viewId === csv.id && !projectId;
                return (
                  <button
                    key={csv.id}
                    className="side-item"
                    aria-selected={isActive}
                    onClick={() => {
                      setViewId(csv.id);
                      setProjectId(null);
                    }}
                  >
                    <span
                      className="side-item-icon-wrap"
                      style={{ color: csv.color }}
                      dangerouslySetInnerHTML={{ __html: ICONS.star }}
                    />
                    <span className="nav-name">{csv.name}</span>
                    <span className="nav-num">{tasksLoaded ? count : '—'}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="nav-section">
            <div className="nav-section-title">
              <span>清单分类</span>
              <button
                className="btn-add-section"
                title="新建项目清单"
                onClick={handleCreateProject}
              >
                <span dangerouslySetInnerHTML={{ __html: ICONS.plus }} />
              </button>
            </div>
            <div className="nav-section">
              {projects.map((p) => {
                const count = tasks.filter((t) => !t.isCompleted && t.projectId === p.id).length;
                const isActive = projectId === p.id;
                return (
                  <button
                    key={p.id}
                    className="side-item"
                    aria-selected={isActive}
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const droppedTaskId = e.dataTransfer.getData('application/x-focuslink-task');
                      const droppedTask = tasks.find((t) => t.id === droppedTaskId);
                      if (droppedTask) void moveTaskToProject(droppedTask, p.id);
                    }}
                    onClick={() => {
                      setProjectId(p.id);
                      setViewId('');
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setProjContextMenu({
                        open: true,
                        projectId: p.id,
                        x: Math.min(e.clientX, window.innerWidth - 180),
                        y: Math.min(e.clientY, window.innerHeight - 150),
                      });
                    }}
                  >
                    {renderProjectBadge(p)}
                    <span className="nav-name">{p.name}</span>
                    <span className="nav-num">{tasksLoaded ? count : '—'}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="sidebar-footer">
            <div className="sidebar-user-pill">
              <div className="user-avatar-mini">FL</div>
              <span>FocusLink 任务空间</span>
            </div>
            <div
              style={{
                fontSize: '11px',
                color: '#10B981',
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
              }}
            >
              <span
                style={{
                  display: 'inline-block',
                  width: '5px',
                  height: '5px',
                  borderRadius: '50%',
                  background: '#10B981',
                }}
              />
              已就绪
            </div>
          </div>
        </aside>

        {columns.divider('left', '调整任务清单栏宽度')}
        {/* 2. 中间：任务列表 (Task Paper) */}
        <main className="task-paper">
          <div className="list-toolbar">
            <div className="list-title-group">
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                {activeIcon}
                <h2>{activeTitle}</h2>
              </div>
              <span className="list-stats-text">
                {!tasksLoaded
                  ? '正在载入任务…'
                  : viewId === 'done'
                    ? `共 ${completedTasks.length} 项已完成任务`
                    : `${uncompletedTasks.length} 待办 · ${completedTasks.length} 已完成`}
              </span>
            </div>
            <div className="list-toolbar-actions">
              <select
                className="workspace-sort"
                aria-label="任务排序"
                value={taskSort}
                onChange={(event) => setTaskSort(event.target.value as TaskSort)}
              >
                {TASK_SORT_OPTIONS.map(([mode, label]) => (
                  <option key={mode} value={mode}>
                    {label}
                  </option>
                ))}
              </select>
              <button
                className="btn-tool"
                disabled={refreshing || backgroundRefreshing}
                onClick={() => refresh(true)}
              >
                <span dangerouslySetInnerHTML={{ __html: ICONS.clock }} />
                <span>刷新</span>
              </button>
            </div>
          </div>

          <div className="tasks-scroll-area">
            {loadError && (
              <div className="state-block tone-error" role="alert">
                {loadError}
              </div>
            )}
            {/* 未完成任务区域 (黄金分割 1/2 沉底) */}
            <div className="uncompleted-group">
              {!tasksLoaded ? (
                skeletonDue ? (
                  pendingList
                ) : null
              ) : loadError && tasks.length === 0 ? null : viewId === 'done' ? (
                completedTasks.length === 0 ? (
                  <div
                    style={{
                      padding: '40px 20px',
                      textAlign: 'center',
                      color: 'var(--text-tertiary)',
                      fontSize: '13px',
                    }}
                  >
                    暂无已完成任务
                  </div>
                ) : (
                  completedTasks.map((t) => renderTaskEntry(t))
                )
              ) : uncompletedTasks.length === 0 ? (
                <div
                  style={{
                    padding: '40px 20px',
                    textAlign: 'center',
                    color: 'var(--text-tertiary)',
                    fontSize: '13px',
                  }}
                >
                  当前视图没有待办任务
                </div>
              ) : (
                uncompletedTasks.map((t) => renderTaskEntry(t))
              )}
            </div>

            {/* 已完成任务折叠区块 (仅在非 "已完成" 视图展示) */}
            {viewId !== 'done' && completedTasks.length > 0 && (
              <div className="completed-section-wrapper">
                <div
                  className={`completed-divider-bar ${completedCollapsed ? 'collapsed' : ''}`}
                  onClick={() => setCompletedCollapsed(!completedCollapsed)}
                >
                  <svg viewBox="0 0 12 12">
                    <path
                      d="M2.5 4.5L6 8L9.5 4.5"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                    />
                  </svg>
                  <span>已完成 {completedTasks.length}</span>
                </div>
                {!completedCollapsed && (
                  <div className="completed-tasks-list">
                    {completedTasks.map((t) => renderTaskEntry(t))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 快速创建栏 */}
          <div className="quick-create-bar">
            <span dangerouslySetInnerHTML={{ __html: ICONS.plus }} />
            <input
              type="text"
              placeholder="添加任务…"
              disabled={quickPending}
              value={quickInput}
              onChange={(e) => setQuickInput(e.target.value)}
              onKeyDown={handleQuickAdd}
            />
            <span className="kbd-hint">Enter</span>
          </div>
        </main>

        {columns.divider('right', '调整任务详情栏宽度')}
        {/* 3. 右侧：详情面板 (Detail Pane) */}
        <aside className="detail-pane">
          {!currentTask ? (
            <div
              style={{ padding: '40px 20px', textAlign: 'center', color: 'var(--text-tertiary)' }}
            >
              {tasksLoaded ? '未选择任何任务' : '正在载入任务…'}
            </div>
          ) : (
            <>
              <div className="detail-top-nav">
                <span className={`status-pill ${currentTask.isCompleted ? 'done' : ''}`}>
                  {currentTask.isCompleted ? '● 已完成' : '● 待办'}
                </span>
                <button
                  className="btn-close-detail"
                  title="关闭详情"
                  onClick={() => setSelectedTaskId(null)}
                >
                  <span dangerouslySetInnerHTML={{ __html: ICONS.close }} />
                </button>
              </div>

              {/* 详情标题 */}
              <textarea
                className={`detail-heading ${currentTask.isCompleted ? 'is-done' : ''}`}
                rows={1}
                value={currentTask.title}
                onChange={(e) => {
                  const val = e.target.value;
                  setTasks((prev) =>
                    prev.map((t) => (t.id === currentTask.id ? { ...t, title: val } : t)),
                  );
                }}
                onBlur={(e) => {
                  void window.focuslink.tasks.update(currentTask.id, {
                    title: e.target.value.trim(),
                  });
                }}
              />

              {/* 属性规格面板 (彻底杜绝误触：仅点击右侧胶囊呼出弹窗) */}
              <div className="linear-props-table">
                {/* 1. 所属清单 */}
                <div className="prop-table-row">
                  <div className="prop-label">
                    <span dangerouslySetInnerHTML={{ __html: ICONS.folder }} /> 所属清单
                  </div>
                  <button
                    className="prop-action-pill"
                    onClick={(e) => {
                      e.stopPropagation();
                      setPopover({
                        type: 'project',
                        taskId: currentTask.id,
                        rect: (e.currentTarget as HTMLElement).getBoundingClientRect(),
                      });
                    }}
                    title="点击选择所属清单"
                  >
                    {renderProjectBadge(projects.find((p) => p.id === currentTask.projectId))}
                    <span style={{ marginLeft: '5px' }}>
                      {projects.find((p) => p.id === currentTask.projectId)?.name || '收件箱'}
                    </span>
                    <svg className="chevron-down" viewBox="0 0 12 12">
                      <path
                        d="M2.5 4.5L6 8L9.5 4.5"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                      />
                    </svg>
                  </button>
                </div>

                {/* 2. 截止时间 */}
                <div className="prop-table-row">
                  <div className="prop-label">
                    <span dangerouslySetInnerHTML={{ __html: ICONS.upcoming }} /> 截止时间
                  </div>
                  <button
                    className={`prop-action-pill ${
                      formatDateMeta(currentTask)?.cls === 'is-late'
                        ? 'late'
                        : formatDateMeta(currentTask)?.cls === 'is-today'
                          ? 'today'
                          : formatDateMeta(currentTask)?.cls === 'is-range'
                            ? 'range'
                            : ''
                    }`}
                    onClick={(e) => {
                      e.stopPropagation();
                      openSchedulerForTask(
                        currentTask.id,
                        (e.currentTarget as HTMLElement).getBoundingClientRect(),
                      );
                    }}
                    title="点击打开小日历看板设置单日、时间段与重复"
                  >
                    <span>{formatDateMeta(currentTask)?.text || '安排日期...'}</span>
                    {currentTask.recurrence && <span title="周期刷新"> 🔁</span>}
                    <svg className="chevron-down" viewBox="0 0 12 12">
                      <path
                        d="M2.5 4.5L6 8L9.5 4.5"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                      />
                    </svg>
                  </button>
                </div>

                {/* 3. 优先级 */}
                <div className="prop-table-row">
                  <div className="prop-label">
                    <span dangerouslySetInnerHTML={{ __html: ICONS.flag }} /> 优 先 级
                  </div>
                  <button
                    className={`prop-action-pill ${prioMap[currentTask.priority || 0]?.cls || 'p0'}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setPopover({
                        type: 'priority',
                        taskId: currentTask.id,
                        rect: (e.currentTarget as HTMLElement).getBoundingClientRect(),
                      });
                    }}
                    title="点击选择优先级"
                  >
                    <span>
                      {prioMap[currentTask.priority || 0]?.icon}{' '}
                      {prioMap[currentTask.priority || 0]?.text}
                    </span>
                    <svg className="chevron-down" viewBox="0 0 12 12">
                      <path
                        d="M2.5 4.5L6 8L9.5 4.5"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                      />
                    </svg>
                  </button>
                </div>

                {/* 4. 标签 */}
                <div className="prop-table-row">
                  <div className="prop-label">
                    <span dangerouslySetInnerHTML={{ __html: ICONS.tag }} /> 标 签
                  </div>
                  <div className="prop-tags-cell">
                    {currentTask.tags &&
                      currentTask.tags.map((tag) => (
                        <span key={tag} className="prop-tag-chip">
                          #{tag}
                        </span>
                      ))}
                    <button
                      className="prop-add-tag-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        setPopover({
                          type: 'tag',
                          taskId: currentTask.id,
                          rect: (e.currentTarget as HTMLElement).getBoundingClientRect(),
                        });
                      }}
                      title="管理标签"
                    >
                      + 标签
                    </button>
                  </div>
                </div>
              </div>

              {/* 子任务清单 */}
              <div className="subtasks-block">
                <div className="subtasks-header-row">
                  <span>子任务清单</span>
                  <select
                    className="workspace-sort"
                    aria-label="子任务排序"
                    value={subtaskSort}
                    onChange={(event) => setSubtaskSort(event.target.value as TaskSort)}
                  >
                    {TASK_SORT_OPTIONS.map(([mode, label]) => (
                      <option key={mode} value={mode}>
                        {label}
                      </option>
                    ))}
                  </select>
                  {(currentTask.children || []).length > 0 ? (
                    <span style={{ color: 'var(--text-secondary)', fontSize: '11.5px' }}>
                      {(currentTask.children || []).filter((c) => c.isCompleted).length} /{' '}
                      {(currentTask.children || []).length} 已完成
                    </span>
                  ) : (
                    <span style={{ fontSize: '11px', color: 'var(--text-tertiary)' }}>
                      未拆分子项
                    </span>
                  )}
                </div>

                {(currentTask.children || []).length > 0 && (
                  <div className="sub-progress-bar">
                    <div
                      className="sub-progress-fill"
                      style={{
                        width: `${Math.round(
                          ((currentTask.children || []).filter((c) => c.isCompleted).length /
                            (currentTask.children || []).length) *
                            100,
                        )}%`,
                      }}
                    />
                  </div>
                )}

                <div className="subtask-items-flow">
                  {sortedSubtasks.map((sub, subIndex) => {
                    const isEditing = editingSubtaskKey === sub.id;
                    return (
                      <div
                        key={sub.id}
                        className="subtask-item"
                        data-subtask-id={sub.id}
                        onDragOver={(event) => {
                          if (subtaskSort === 'manual' && !reorderingSubtasks)
                            event.preventDefault();
                        }}
                        onDrop={(event) => {
                          event.preventDefault();
                          void reorderSubtasks(
                            event.dataTransfer.getData('application/focuslink-subtask'),
                            sub.id,
                          );
                        }}
                      >
                        {subtaskSort === 'manual' && (
                          <div className="subtask-order-controls">
                            <button
                              type="button"
                              draggable={!reorderingSubtasks}
                              aria-label={`拖动排序：${sub.title}`}
                              title="拖动排序"
                              onDragStart={(event) => {
                                event.dataTransfer.setData('application/focuslink-subtask', sub.id);
                                event.dataTransfer.effectAllowed = 'move';
                              }}
                            >
                              ⋮⋮
                            </button>
                            <button
                              type="button"
                              aria-label={`上移：${sub.title}`}
                              disabled={subIndex === 0 || reorderingSubtasks}
                              onClick={() =>
                                void reorderSubtasks(sub.id, sortedSubtasks[subIndex - 1].id)
                              }
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              aria-label={`下移：${sub.title}`}
                              disabled={
                                subIndex === sortedSubtasks.length - 1 || reorderingSubtasks
                              }
                              onClick={() =>
                                void reorderSubtasks(sub.id, sortedSubtasks[subIndex + 1].id)
                              }
                            >
                              ↓
                            </button>
                          </div>
                        )}
                        <button
                          className={`subtask-check ${springPopSubtaskId === sub.id ? 'spring-pop' : ''}`}
                          role="checkbox"
                          aria-checked={sub.isCompleted}
                          onClick={() => handleToggleSubtask(sub, currentTask)}
                          onAnimationEnd={(e) => {
                            if (e.animationName === 'checkPopPulse') {
                              setSpringPopSubtaskId((cur) => (cur === sub.id ? null : cur));
                            }
                          }}
                        >
                          <span dangerouslySetInnerHTML={{ __html: ICONS.checkMark }} />
                        </button>

                        {isEditing ? (
                          <input
                            type="text"
                            className="inline-sub-edit"
                            autoFocus
                            value={editingSubtaskVal}
                            onChange={(e) => setEditingSubtaskVal(e.target.value)}
                            onBlur={() =>
                              handleCommitSubtaskTitle(sub.id, currentTask.id, editingSubtaskVal)
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter')
                                handleCommitSubtaskTitle(sub.id, currentTask.id, editingSubtaskVal);
                              else if (e.key === 'Escape') setEditingSubtaskKey(null);
                            }}
                          />
                        ) : (
                          <span
                            className={`subtask-text ${sub.isCompleted ? 'is-done' : ''}`}
                            onClick={() => {
                              setEditingSubtaskKey(sub.id);
                              setEditingSubtaskVal(sub.title);
                            }}
                            title="单击直接就地修改"
                          >
                            {sub.title}
                          </span>
                        )}

                        <button
                          className="btn-del-subtask"
                          title="删除子任务"
                          onClick={() => handleDeleteSubtask(sub.id, currentTask.id)}
                        >
                          <span dangerouslySetInnerHTML={{ __html: ICONS.trash }} />
                        </button>
                      </div>
                    );
                  })}
                </div>

                <div className="subtask-fast-add-row">
                  <span dangerouslySetInnerHTML={{ __html: ICONS.plus }} />
                  <input
                    type="text"
                    className="subtask-fast-input"
                    placeholder="添加子任务，按 Enter 连续创建..."
                    value={newSubtaskTitle}
                    onChange={(e) => setNewSubtaskTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleAddSubtask(currentTask);
                    }}
                  />
                </div>
              </div>

              {/* 横向专注时序看板 (用户硬性要求：改为横向图) */}
              <div className="focus-horizontal-card">
                <div className="f-card-header">
                  <div className="f-card-label">
                    <span dangerouslySetInnerHTML={{ __html: ICONS.clock }} />
                    <span>累计专注</span>
                  </div>
                  <div className="f-card-metric">
                    <span className="f-total-time">
                      {formatDuration(taskFocusMap.get(currentTask.id)?.totalMs) || '0分'}
                    </span>
                    <span className="f-session-tag">
                      {(taskFocusMap.get(currentTask.id)?.sessions.length || 0) > 0
                        ? `${taskFocusMap.get(currentTask.id)?.sessions.length} 次专注 · 均 ${Math.round(
                            (taskFocusMap.get(currentTask.id)?.totalMs || 0) /
                              60000 /
                              (taskFocusMap.get(currentTask.id)?.sessions.length || 1),
                          )}分`
                        : '暂无记录'}
                    </span>
                  </div>
                </div>

                {(taskFocusMap.get(currentTask.id)?.sessions.length || 0) > 0 ? (
                  <>
                    <div className="f-horiz-track" title="横向专注分段历程">
                      {taskFocusMap.get(currentTask.id)?.sessions.map((m, idx, arr) => (
                        <div
                          key={idx}
                          className={`f-segment ${idx === arr.length - 1 ? 'latest' : ''}`}
                          style={{ flex: m }}
                          title={`第 ${idx + 1} 次专注: ${m} 分钟`}
                        >
                          <span className="f-seg-label">{m}m</span>
                        </div>
                      ))}
                    </div>

                    <div className="f-nodes-flow">
                      {taskFocusMap.get(currentTask.id)?.sessions.map((m, idx, arr) => (
                        <React.Fragment key={idx}>
                          <div className={`f-node-chip ${idx === arr.length - 1 ? 'latest' : ''}`}>
                            <span className="f-node-idx">#{idx + 1}</span>
                            <span className="f-node-time">{m}m</span>
                          </div>
                          {idx < arr.length - 1 && <span className="f-node-arrow">→</span>}
                        </React.Fragment>
                      ))}
                    </div>
                  </>
                ) : (
                  <div
                    className="f-horiz-track empty"
                    style={{
                      justifyContent: 'center',
                      alignItems: 'center',
                      background: 'var(--bg-hover)',
                    }}
                  >
                    <span style={{ fontSize: '11px', color: 'var(--text-tertiary)' }}>
                      开始专注后，在这里查看时间记录
                    </span>
                  </div>
                )}
              </div>

              {/* 任务描述/备忘 */}
              <div style={{ padding: '0 16px', marginTop: '12px' }}>
                <textarea
                  style={{
                    width: '100%',
                    minHeight: '70px',
                    padding: '8px 10px',
                    borderRadius: 'var(--r-sm)',
                    background: 'var(--bg-card)',
                    border: '1px solid var(--border-subtle)',
                    fontSize: '12.5px',
                    color: 'var(--text-primary)',
                    resize: 'vertical',
                  }}
                  placeholder="添加任务备忘、链接或关键记录..."
                  value={currentTask.content || ''}
                  onChange={(e) => {
                    const val = e.target.value;
                    setTasks((prev) =>
                      prev.map((t) => (t.id === currentTask.id ? { ...t, content: val } : t)),
                    );
                  }}
                  onBlur={(e) => {
                    void window.focuslink.tasks.update(currentTask.id, { content: e.target.value });
                  }}
                />
              </div>

              {/* 详情底部操作 Dock */}
              <div className="detail-dock-bar">
                <button
                  className="btn-action-focus"
                  title="开始专注"
                  onClick={() => handleStartFocus(currentTask)}
                >
                  <span dangerouslySetInnerHTML={{ __html: ICONS.play }} />
                  <span className="dock-label">开始专注</span>
                </button>
                <button
                  className="btn-action-done"
                  title={currentTask.isCompleted ? '重新开启' : '完成任务'}
                  onClick={(e) => handleToggleTaskDone(currentTask, e)}
                >
                  <span dangerouslySetInnerHTML={{ __html: ICONS.checkCircle }} />
                  <span className="dock-label">
                    {currentTask.isCompleted ? '重新开启' : '完成任务'}
                  </span>
                </button>
                <button
                  className="btn-action-del"
                  title="删除任务"
                  onClick={() => handleDeleteTask(currentTask.id)}
                >
                  <span dangerouslySetInnerHTML={{ __html: ICONS.trash }} />
                </button>
              </div>
            </>
          )}
        </aside>
      </div>

      {/* ═════════════════════════════════════════════════════════════════════
         弹层系统 (Popovers)
         ═════════════════════════════════════════════════════════════════════ */}

      {/* 1. 优先级面板 */}
      {popover.type === 'priority' && (
        <div
          className="popover-menu active"
          style={getPopoverStyle(popover.rect, 190, 160)}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="popover-item" onClick={() => handleSelectPriority(3)}>
            <span style={{ color: '#EF4444' }}>🔴</span> <span>高优先级 (P1)</span>
          </div>
          <div className="popover-item" onClick={() => handleSelectPriority(2)}>
            <span style={{ color: '#F59E0B' }}>🟠</span> <span>中优先级 (P2)</span>
          </div>
          <div className="popover-item" onClick={() => handleSelectPriority(1)}>
            <span style={{ color: '#3B82F6' }}>🔵</span> <span>低优先级 (P3)</span>
          </div>
          <div className="popover-item" onClick={() => handleSelectPriority(0)}>
            <span style={{ color: '#71717A' }}>⚪</span> <span>无优先级</span>
          </div>
        </div>
      )}

      {/* 2. 所属清单面板 */}
      {popover.type === 'project' && (
        <div
          className="popover-menu active"
          style={getPopoverStyle(popover.rect, 210, 220)}
          onClick={(e) => e.stopPropagation()}
        >
          {projects.map((p) => {
            const isCur = currentTask?.projectId === p.id;
            return (
              <div
                key={p.id}
                className={`popover-item ${isCur ? 'selected' : ''}`}
                onClick={() => handleSelectProject(p.id)}
              >
                {renderProjectBadge(p)}
                <span style={{ flex: 1, marginLeft: '6px' }}>{p.name}</span>
                {isCur && <span style={{ color: 'var(--accent)', fontSize: '12px' }}>✓</span>}
              </div>
            );
          })}
          <div style={{ height: '1px', background: 'var(--border-subtle)', margin: '4px 0' }} />
          <div
            className="popover-item"
            style={{ color: 'var(--accent)' }}
            onClick={() => {
              setPopover({ type: null });
              void handleCreateProject();
            }}
          >
            <span dangerouslySetInnerHTML={{ __html: ICONS.plus }} />
            <span>新建项目清单...</span>
          </div>
        </div>
      )}

      {/* 3. 标签面板 */}
      {popover.type === 'tag' && currentTask && (
        <div
          className="tag-popover active"
          style={getPopoverStyle(popover.rect, 230, 210)}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="tag-active-chips">
            {(currentTask.tags || []).length > 0 ? (
              currentTask.tags.map((t, idx) => (
                <span key={t} className="prop-tag-chip">
                  #{t}
                  <button
                    style={{ marginLeft: '4px', color: 'var(--text-tertiary)' }}
                    onClick={async () => {
                      const next = (currentTask.tags || []).filter((_, i) => i !== idx);
                      setTasks((prev) =>
                        prev.map((item) =>
                          item.id === currentTask.id ? { ...item, tags: next } : item,
                        ),
                      );
                      await window.focuslink.tasks.update(currentTask.id, { tags: next });
                    }}
                  >
                    &times;
                  </button>
                </span>
              ))
            ) : (
              <span style={{ fontSize: '11px', color: 'var(--text-tertiary)' }}>
                暂未添加任何标签
              </span>
            )}
          </div>

          <div className="tag-input-row">
            <input
              type="text"
              placeholder="输入新标签名，回车添加..."
              onKeyDown={async (e) => {
                if (e.key === 'Enter') {
                  const val = (e.currentTarget.value || '').trim().replace(/^#/, '');
                  if (val) {
                    const next = [...(currentTask.tags || [])];
                    if (!next.includes(val)) next.push(val);
                    setTasks((prev) =>
                      prev.map((item) =>
                        item.id === currentTask.id ? { ...item, tags: next } : item,
                      ),
                    );
                    e.currentTarget.value = '';
                    await window.focuslink.tasks.update(currentTask.id, { tags: next });
                  }
                }
              }}
            />
          </div>

          <div style={{ fontSize: '11px', color: 'var(--text-tertiary)' }}>推荐标签：</div>
          <div className="tag-suggestions-list">
            {['重要', '复盘', '紧急', '灵感', '工作', '学习', '健康'].map((tag) => (
              <span
                key={tag}
                className="tag-sug-item"
                onClick={async () => {
                  const next = [...(currentTask.tags || [])];
                  if (!next.includes(tag)) next.push(tag);
                  setTasks((prev) =>
                    prev.map((item) =>
                      item.id === currentTask.id ? { ...item, tags: next } : item,
                    ),
                  );
                  await window.focuslink.tasks.update(currentTask.id, { tags: next });
                }}
              >
                #{tag}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* 4. 全能小日历日程看板 (Scheduler Board) */}
      {popover.type === 'date' && (
        <div
          className="date-popover active"
          style={getPopoverStyle(popover.rect, 330, 420)}
          onClick={(e) => e.stopPropagation()}
        >
          {/* 单日 vs 时间段 切换 */}
          <div className="date-mode-tabs">
            <button
              className={`tab-btn ${scheduler.mode === 'single' ? 'active' : ''}`}
              onClick={() => setScheduler((s) => ({ ...s, mode: 'single' }))}
            >
              📅 单个日期
            </button>
            <button
              className={`tab-btn ${scheduler.mode === 'range' ? 'active' : ''}`}
              onClick={() =>
                setScheduler((s) => ({
                  ...s,
                  mode: 'range',
                  draftStartDate: s.draftStartDate || s.draftSingleDate || nowMidnight,
                  draftEndDate:
                    s.draftEndDate ||
                    (s.draftStartDate || s.draftSingleDate || nowMidnight) + 2 * DAY_MS,
                }))
              }
            >
              ↔️ 起止时间段
            </button>
          </div>

          {/* 快捷方式 */}
          <div className="date-shortcuts-row">
            {scheduler.mode === 'single' ? (
              <>
                <button
                  className="shortcut-chip"
                  onClick={() => {
                    const d = new Date(nowMidnight);
                    setScheduler((s) => ({
                      ...s,
                      draftSingleDate: nowMidnight,
                      viewYear: d.getFullYear(),
                      viewMonth: d.getMonth(),
                    }));
                  }}
                >
                  今天
                </button>
                <button
                  className="shortcut-chip"
                  onClick={() => {
                    const t = nowMidnight + DAY_MS;
                    const d = new Date(t);
                    setScheduler((s) => ({
                      ...s,
                      draftSingleDate: t,
                      viewYear: d.getFullYear(),
                      viewMonth: d.getMonth(),
                    }));
                  }}
                >
                  明天
                </button>
                <button
                  className="shortcut-chip"
                  onClick={() => {
                    const d = new Date(nowMidnight);
                    const day = d.getDay();
                    const diff = day === 0 ? 0 : 6 - day;
                    const t = nowMidnight + diff * DAY_MS;
                    setScheduler((s) => ({
                      ...s,
                      draftSingleDate: t,
                      viewYear: new Date(t).getFullYear(),
                      viewMonth: new Date(t).getMonth(),
                    }));
                  }}
                >
                  本周末
                </button>
                <button
                  className="shortcut-chip"
                  onClick={() => {
                    const d = new Date(nowMidnight);
                    const day = d.getDay();
                    const diff = day === 0 ? 1 : 8 - day;
                    const t = nowMidnight + diff * DAY_MS;
                    setScheduler((s) => ({
                      ...s,
                      draftSingleDate: t,
                      viewYear: new Date(t).getFullYear(),
                      viewMonth: new Date(t).getMonth(),
                    }));
                  }}
                >
                  下周一
                </button>
              </>
            ) : (
              <>
                <button
                  className="shortcut-chip"
                  onClick={() =>
                    setScheduler((s) => ({
                      ...s,
                      draftStartDate: nowMidnight,
                      draftEndDate: nowMidnight + 2 * DAY_MS,
                    }))
                  }
                >
                  未来 3 天
                </button>
                <button
                  className="shortcut-chip"
                  onClick={() =>
                    setScheduler((s) => ({
                      ...s,
                      draftStartDate: nowMidnight,
                      draftEndDate: nowMidnight + 6 * DAY_MS,
                    }))
                  }
                >
                  未来 7 天
                </button>
                <button
                  className="shortcut-chip"
                  onClick={() => {
                    const d = new Date(nowMidnight);
                    const day = d.getDay();
                    const diff = day === 0 ? 0 : 6 - day;
                    setScheduler((s) => ({
                      ...s,
                      draftStartDate: nowMidnight,
                      draftEndDate: nowMidnight + diff * DAY_MS,
                    }));
                  }}
                >
                  本周剩余
                </button>
                <button
                  className="shortcut-chip"
                  onClick={() => {
                    const end = new Date(scheduler.viewYear, scheduler.viewMonth + 1, 0).getTime();
                    setScheduler((s) => ({ ...s, draftStartDate: nowMidnight, draftEndDate: end }));
                  }}
                >
                  本月剩余
                </button>
              </>
            )}
          </div>

          {/* 月份导航与日历网格 */}
          <div className="calendar-widget">
            <div className="cal-month-nav">
              <span className="cal-month-title">
                {scheduler.viewYear}年{scheduler.viewMonth + 1}月
              </span>
              <div style={{ display: 'flex', gap: '4px' }}>
                <button
                  className="cal-nav-btn"
                  onClick={() =>
                    setScheduler((s) => {
                      let m = s.viewMonth - 1;
                      let y = s.viewYear;
                      if (m < 0) {
                        m = 11;
                        y--;
                      }
                      return { ...s, viewMonth: m, viewYear: y };
                    })
                  }
                >
                  <svg viewBox="0 0 12 12">
                    <path d="M7.5 2.5L4 6L7.5 9.5" stroke="currentColor" strokeWidth="1.5" />
                  </svg>
                </button>
                <button
                  className="cal-nav-btn"
                  onClick={() =>
                    setScheduler((s) => {
                      let m = s.viewMonth + 1;
                      let y = s.viewYear;
                      if (m > 11) {
                        m = 0;
                        y++;
                      }
                      return { ...s, viewMonth: m, viewYear: y };
                    })
                  }
                >
                  <svg viewBox="0 0 12 12">
                    <path d="M4.5 2.5L8 6L4.5 9.5" stroke="currentColor" strokeWidth="1.5" />
                  </svg>
                </button>
              </div>
            </div>

            <div className="cal-weekdays">
              <span>日</span>
              <span>一</span>
              <span>二</span>
              <span>三</span>
              <span>四</span>
              <span>五</span>
              <span>六</span>
            </div>

            {/* 日历单元格 */}
            <div className="cal-days-grid">
              {(() => {
                const firstDay = new Date(scheduler.viewYear, scheduler.viewMonth, 1).getDay();
                const daysInMonth = new Date(
                  scheduler.viewYear,
                  scheduler.viewMonth + 1,
                  0,
                ).getDate();
                const prevMonthDays = new Date(
                  scheduler.viewYear,
                  scheduler.viewMonth,
                  0,
                ).getDate();
                const cells = [];

                // 上月占位
                for (let i = firstDay - 1; i >= 0; i--) {
                  cells.push(
                    <span key={`prev_${i}`} className="cal-day other-month">
                      {prevMonthDays - i}
                    </span>,
                  );
                }

                // 本月天数
                for (let day = 1; day <= daysInMonth; day++) {
                  const curTime = new Date(scheduler.viewYear, scheduler.viewMonth, day).getTime();
                  const isToday = curTime === nowMidnight;
                  const isSingleSelected =
                    scheduler.mode === 'single' && scheduler.draftSingleDate === curTime;
                  const isRangeStart =
                    scheduler.mode === 'range' && scheduler.draftStartDate === curTime;
                  const isRangeEnd =
                    scheduler.mode === 'range' && scheduler.draftEndDate === curTime;
                  const isInRange =
                    scheduler.mode === 'range' &&
                    scheduler.draftStartDate &&
                    scheduler.draftEndDate &&
                    curTime > scheduler.draftStartDate &&
                    curTime < scheduler.draftEndDate;

                  const cls = ['cal-day'];
                  if (isToday) cls.push('today');
                  if (isSingleSelected) cls.push('selected');
                  if (isRangeStart) cls.push('range-start');
                  if (isRangeEnd) cls.push('range-end');
                  if (isInRange) cls.push('in-range');

                  cells.push(
                    <span
                      key={day}
                      className={cls.join(' ')}
                      onClick={() => {
                        if (scheduler.mode === 'single') {
                          setScheduler((s) => ({ ...s, draftSingleDate: curTime }));
                        } else {
                          setScheduler((s) => {
                            if (!s.draftStartDate || (s.draftStartDate && s.draftEndDate)) {
                              return { ...s, draftStartDate: curTime, draftEndDate: null };
                            } else {
                              if (curTime >= s.draftStartDate) {
                                return { ...s, draftEndDate: curTime };
                              } else {
                                return {
                                  ...s,
                                  draftStartDate: curTime,
                                  draftEndDate: s.draftStartDate,
                                };
                              }
                            }
                          });
                        }
                      }}
                    >
                      {day}
                    </span>,
                  );
                }

                // 下月占位
                const totalCells = firstDay + daysInMonth;
                const trailing = (7 - (totalCells % 7)) % 7;
                for (let j = 1; j <= trailing; j++) {
                  cells.push(
                    <span key={`next_${j}`} className="cal-day other-month">
                      {j}
                    </span>,
                  );
                }
                return cells;
              })()}
            </div>
          </div>

          {/* 语义选项 (单日模式) */}
          {scheduler.mode === 'single' && (
            <div className="cal-semantics-row">
              <span className="cal-sem-label">语义选项</span>
              <div className="cal-sem-pills">
                <button
                  className={`sem-btn ${scheduler.draftSem === 'due' ? 'active' : ''}`}
                  onClick={() => setScheduler((s) => ({ ...s, draftSem: 'due' }))}
                >
                  截止到该日
                </button>
                <button
                  className={`sem-btn ${scheduler.draftSem === 'scheduled' ? 'active' : ''}`}
                  onClick={() => setScheduler((s) => ({ ...s, draftSem: 'scheduled' }))}
                >
                  安排在该日
                </button>
              </div>
            </div>
          )}

          {/* 时间段摘要 (起止模式) */}
          {scheduler.mode === 'range' && (
            <div className="cal-range-summary-box">
              {scheduler.draftStartDate && scheduler.draftEndDate ? (
                <>
                  已选区间：
                  <strong>
                    {new Date(scheduler.draftStartDate).getMonth() + 1}月
                    {new Date(scheduler.draftStartDate).getDate()}日
                  </strong>{' '}
                  至{' '}
                  <strong>
                    {new Date(scheduler.draftEndDate).getMonth() + 1}月
                    {new Date(scheduler.draftEndDate).getDate()}日
                  </strong>{' '}
                  (
                  <span>
                    {Math.max(
                      1,
                      Math.round((scheduler.draftEndDate - scheduler.draftStartDate) / DAY_MS) + 1,
                    )}
                  </span>{' '}
                  天)
                </>
              ) : scheduler.draftStartDate ? (
                <>
                  已选开始：
                  <strong>
                    {new Date(scheduler.draftStartDate).getMonth() + 1}月
                    {new Date(scheduler.draftStartDate).getDate()}日
                  </strong>{' '}
                  (点击结束日)
                </>
              ) : (
                '点击日历选择起止日期'
              )}
            </div>
          )}

          {/* 重复与周期刷新 */}
          <div className="cal-repeat-row">
            <div className="cal-repeat-header">
              <span>重复与周期刷新</span>
              <span style={{ fontSize: '11px' }}>
                {
                  {
                    none: '不重复',
                    daily: '每天刷新',
                    workday: '工作日刷新',
                    weekly: '每周刷新',
                    monthly: '每月刷新',
                    custom_3: '每 3 天刷新',
                  }[scheduler.draftRepeat]
                }
              </span>
            </div>
            <select
              className="cal-repeat-select"
              value={scheduler.draftRepeat}
              onChange={(e) =>
                setScheduler((s) => ({
                  ...s,
                  draftRepeat: e.target.value as SchedulerDraft['draftRepeat'],
                }))
              }
            >
              <option value="none">不重复</option>
              <option value="daily">每天刷新 (每日重新提醒)</option>
              <option value="workday">工作日刷新 (周一至周五循环)</option>
              <option value="weekly">每周刷新 (每周同日提醒)</option>
              <option value="monthly">每月刷新 (每月同日提醒)</option>
              <option value="custom_3">每 3 天刷新一次</option>
            </select>
          </div>

          {/* 底部保存与清除 */}
          <div className="cal-actions-footer">
            <button className="btn-cal-clear" onClick={handleClearScheduler}>
              清除日期
            </button>
            <button className="btn-cal-cancel" onClick={() => setPopover({ type: null })}>
              取消
            </button>
            <button className="btn-cal-save" onClick={handleSaveScheduler}>
              确定并保存
            </button>
          </div>
        </div>
      )}

      {/* 5. 任务行右键菜单 */}
      {taskContextMenu.open && taskContextMenu.taskId && (
        <div
          className="ctx-menu active"
          style={{ top: `${taskContextMenu.y}px`, left: `${taskContextMenu.x}px` }}
          onClick={(e) => e.stopPropagation()}
        >
          <div
            className="ctx-menu-item"
            onClick={() => {
              const t = tasks.find((x) => x.id === taskContextMenu.taskId);
              setTaskContextMenu({ open: false, taskId: null, x: 0, y: 0 });
              if (t) void handleStartFocus(t);
            }}
          >
            <div className="item-left">
              <span dangerouslySetInnerHTML={{ __html: ICONS.play }} />
              <span>开始专注</span>
            </div>
          </div>

          <div
            className="ctx-menu-item"
            onClick={() => {
              const t = tasks.find((x) => x.id === taskContextMenu.taskId);
              setTaskContextMenu({ open: false, taskId: null, x: 0, y: 0 });
              if (t) void handleToggleTaskDone(t);
            }}
          >
            <div className="item-left">
              <span dangerouslySetInnerHTML={{ __html: ICONS.checkCircle }} />
              <span>
                {tasks.find((x) => x.id === taskContextMenu.taskId)?.isCompleted
                  ? '恢复为未完成'
                  : '标记为已完成'}
              </span>
            </div>
          </div>

          <div
            className="ctx-menu-item"
            onClick={() => {
              const id = taskContextMenu.taskId;
              setTaskContextMenu({ open: false, taskId: null, x: 0, y: 0 });
              if (id) {
                const t = tasks.find((x) => x.id === id);
                if (t) {
                  setEditingTaskId(id);
                  setEditingTitleVal(t.title);
                }
              }
            }}
          >
            <div className="item-left">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M12 20h9M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
              </svg>
              <span>重命名任务</span>
            </div>
          </div>

          <div className="ctx-menu-divider" />

          <div
            className="ctx-menu-item"
            onClick={() => {
              const id = taskContextMenu.taskId;
              setTaskContextMenu({ open: false, taskId: null, x: 0, y: 0 });
              if (id) {
                const row = document.querySelector(`[data-task-id="${id}"]`);
                if (row) openSchedulerForTask(id, row.getBoundingClientRect());
              }
            }}
          >
            <div className="item-left">
              <span dangerouslySetInnerHTML={{ __html: ICONS.upcoming }} />
              <span>设置日期与看板</span>
            </div>
          </div>

          <div
            className="ctx-menu-item"
            onClick={() => {
              const id = taskContextMenu.taskId;
              setTaskContextMenu({ open: false, taskId: null, x: 0, y: 0 });
              if (id) {
                const row = document.querySelector(`[data-task-id="${id}"]`);
                if (row) {
                  setPopover({
                    type: 'priority',
                    taskId: id,
                    rect: row.getBoundingClientRect(),
                  });
                }
              }
            }}
          >
            <div className="item-left">
              <span dangerouslySetInnerHTML={{ __html: ICONS.flag }} />
              <span>设置优先级</span>
            </div>
          </div>

          <div className="ctx-menu-divider" />

          <div
            className="ctx-menu-item danger"
            onClick={() => {
              const id = taskContextMenu.taskId;
              setTaskContextMenu({ open: false, taskId: null, x: 0, y: 0 });
              if (id) void handleDeleteTask(id);
            }}
          >
            <div className="item-left">
              <span dangerouslySetInnerHTML={{ __html: ICONS.trash }} />
              <span>删除此任务</span>
            </div>
          </div>
        </div>
      )}

      {/* 6. 清单分类右键菜单 */}
      {projContextMenu.open && projContextMenu.projectId && (
        <div
          className="ctx-menu active"
          style={{ top: `${projContextMenu.y}px`, left: `${projContextMenu.x}px` }}
          onClick={(e) => e.stopPropagation()}
        >
          <div
            className="ctx-menu-item"
            onClick={() => {
              const pId = projContextMenu.projectId;
              setProjContextMenu({ open: false, projectId: null, x: 0, y: 0 });
              if (pId) {
                const projEl = document.querySelector(`[data-proj-id="${pId}"]`) || document.body;
                setPopover({
                  type: 'iconPicker',
                  projectId: pId,
                  rect: (projEl as HTMLElement).getBoundingClientRect(),
                });
              }
            }}
          >
            <div className="item-left">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="10" />
                <path d="m4.93 4.93 4.24 4.24" />
              </svg>
              <span>更换图标与颜色</span>
            </div>
          </div>

          <div
            className="ctx-menu-item"
            onClick={() => {
              const pId = projContextMenu.projectId;
              if (!pId) return;
              const p = projects.find((x) => x.id === pId);
              setProjContextMenu({ open: false, projectId: null, x: 0, y: 0 });
              if (p) openProjectDialog(p);
            }}
          >
            <div className="item-left">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M12 20h9M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
              </svg>
              <span>重命名清单</span>
            </div>
          </div>

          <div className="ctx-menu-divider" />

          <div
            className="ctx-menu-item danger"
            onClick={() => {
              const pId = projContextMenu.projectId;
              if (!pId) return;
              const p = projects.find((x) => x.id === pId);
              setProjContextMenu({ open: false, projectId: null, x: 0, y: 0 });
              if (p) setPendingDelete({ kind: 'project', id: pId, name: p.name });
            }}
          >
            <div className="item-left">
              <span dangerouslySetInnerHTML={{ __html: ICONS.trash }} />
              <span>删除清单</span>
            </div>
          </div>
        </div>
      )}

      {/* 7. 清单图标选择弹层 (支持精选矢量、Emoji矩阵、自定义输入与自由取色) */}
      {popover.type === 'iconPicker' && popover.projectId && (
        <div
          className="iconpop active"
          style={getPopoverStyle(popover.rect, 300, 480)}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="pop-title">精选矢量图标</div>
          <div className="grid-icons">
            {ICON_PICK_LIST.map((k) => {
              const isAct = projects.find((p) => p.id === popover.projectId)?.icon === k;
              return (
                <button
                  key={k}
                  className={`grid-icon-btn ${isAct ? 'active' : ''}`}
                  title={k}
                  onClick={() => handleUpdateProjectIcon(popover.projectId!, k)}
                  dangerouslySetInnerHTML={{ __html: ICONS[k] }}
                />
              );
            })}
            <button
              className={`grid-icon-btn ${projects.find((p) => p.id === popover.projectId)?.icon === 'dot' ? 'active' : ''}`}
              title="极简色点"
              onClick={() => handleUpdateProjectIcon(popover.projectId!, 'dot')}
            >
              <span
                className="project-color-dot"
                style={{
                  backgroundColor:
                    projects.find((p) => p.id === popover.projectId)?.color || 'currentColor',
                }}
              />
            </button>
          </div>

          <div className="pop-title" style={{ marginTop: '10px' }}>
            常用 Emoji 矩阵
          </div>
          <div className="grid-emojis">
            {EMOJI_PICK_LIST.map((em) => (
              <button
                key={em}
                className="grid-emoji-btn"
                onClick={() => handleUpdateProjectIcon(popover.projectId!, em)}
              >
                {em}
              </button>
            ))}
          </div>

          <div className="pop-title" style={{ marginTop: '10px' }}>
            自定义 Emoji / 字符
          </div>
          <div className="custom-icon-row">
            <input
              type="text"
              placeholder="输入任意 Emoji (如 🚀) 或字符..."
              maxLength={4}
              value={customIconInput}
              onChange={(e) => setCustomIconInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && customIconInput.trim()) {
                  void handleUpdateProjectIcon(popover.projectId!, customIconInput.trim());
                  setCustomIconInput('');
                }
              }}
            />
            <button
              className="btn-apply-custom-icon"
              onClick={() => {
                if (customIconInput.trim()) {
                  void handleUpdateProjectIcon(popover.projectId!, customIconInput.trim());
                  setCustomIconInput('');
                }
              }}
            >
              设定图标
            </button>
          </div>

          <div
            className="pop-title"
            style={{
              marginTop: '10px',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
            }}
          >
            <span>清单专属色调</span>
            <label
              style={{
                fontSize: '11px',
                color: 'var(--text-tertiary)',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '3px',
              }}
            >
              自定义取色:{' '}
              <input
                type="color"
                value={nativeColorInput}
                onChange={(e) => {
                  setNativeColorInput(e.target.value);
                  void handleUpdateProjectColor(popover.projectId!, e.target.value);
                }}
                style={{
                  width: '20px',
                  height: '18px',
                  border: 'none',
                  cursor: 'pointer',
                  background: 'none',
                  padding: 0,
                  verticalAlign: 'middle',
                }}
              />
            </label>
          </div>

          <div className="grid-colors">
            {TASK_PROJECT_COLOR_PALETTE.map((c) => (
              <button
                key={c}
                className="grid-color-btn"
                style={{ background: c }}
                onClick={() => handleUpdateProjectColor(popover.projectId!, c)}
              />
            ))}
          </div>
        </div>
      )}

      {/* 8. 自定义智能视图模态框 */}
      {smartModalOpen && (
        <div className="modal-overlay open" onClick={() => setSmartModalOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3>新建自定义智能视图</h3>
            <div className="modal-field">
              <label>视图名称</label>
              <input
                type="text"
                placeholder="例如：关键事项、待复盘..."
                value={smartModalName}
                onChange={(e) => setSmartModalName(e.target.value)}
              />
            </div>
            <div className="modal-field">
              <label>过滤规则</label>
              <select
                value={smartModalRule}
                onChange={(e) => setSmartModalRule(e.target.value as CustomSmartView['rule'])}
              >
                <option value="prio">仅高优先级 (P1)</option>
                <option value="upcoming">最近 3 天截止</option>
                <option value="has_due">已安排具体日期</option>
                <option value="has_tag">带有任意标签</option>
                <option value="focused">已有专注时间记录</option>
              </select>
            </div>
            <div className="modal-actions">
              <button className="btn-modal cancel" onClick={() => setSmartModalOpen(false)}>
                取消
              </button>
              <button className="btn-modal primary" onClick={handleCreateCustomSmartView}>
                立即创建
              </button>
            </div>
          </div>
        </div>
      )}

      {projectDialog &&
        createPortal(
          <div
            className="task-workspace-root project-dialog-overlay"
            data-theme={themeMode}
            data-pal={taskAppearance.palette}
            data-task-font={taskAppearance.font}
            onPointerDown={(event) => {
              if (event.target === event.currentTarget && !projectPending) {
                setProjectDialog(null);
                projectOpener.current?.focus();
              }
            }}
          >
            <form
              className="project-dialog-panel"
              role="dialog"
              aria-modal="true"
              aria-labelledby="project-dialog-title"
              onSubmit={submitProject}
              onKeyDown={(event) => {
                if (event.key !== 'Tab') return;
                const items = Array.from(
                  event.currentTarget.querySelectorAll<HTMLElement>(
                    'input:not(:disabled), button:not(:disabled)',
                  ),
                );
                const first = items[0],
                  last = items.at(-1);
                if (event.shiftKey && document.activeElement === first) {
                  event.preventDefault();
                  last?.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                  event.preventDefault();
                  first?.focus();
                }
              }}
            >
              <h3 id="project-dialog-title">{projectDialog.id ? '重命名清单' : '新建清单'}</h3>
              <label htmlFor="project-dialog-name">清单名称</label>
              <input
                id="project-dialog-name"
                autoFocus
                maxLength={120}
                value={projectName}
                disabled={projectPending}
                onChange={(event) => {
                  setProjectName(event.target.value);
                  setProjectError(null);
                }}
                aria-describedby={projectError ? 'project-dialog-error' : undefined}
              />
              {projectError && (
                <p id="project-dialog-error" role="alert">
                  {projectError}
                </p>
              )}
              <div className="project-dialog-actions">
                <button
                  type="button"
                  className="btn-tool"
                  disabled={projectPending}
                  onClick={() => {
                    setProjectDialog(null);
                    projectOpener.current?.focus();
                  }}
                >
                  取消
                </button>
                <button type="submit" className="btn-tool" disabled={projectPending}>
                  {projectPending ? '保存中…' : projectDialog.id ? '保存' : '创建'}
                </button>
              </div>
            </form>
          </div>,
          document.body,
        )}
      {appearanceMenu.open && (
        <div
          className="ctx-menu appearance-menu active"
          role="menu"
          aria-label="外观设置"
          ref={appearanceMenuRef}
          style={{ top: appearanceMenu.y, left: appearanceMenu.x }}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={handleAppearanceMenuKeyDown}
        >
          <div className="appearance-menu-heading">
            <strong>外观</strong>
            <button
              type="button"
              aria-label="关闭外观菜单"
              onClick={() => setAppearanceMenu({ open: false, x: 0, y: 0 })}
            >
              ×
            </button>
          </div>
          <div className="appearance-control-row">
            <span>主题</span>
            <div role="group" aria-label="主题">
              <button
                type="button"
                className="ctx-menu-item"
                role="menuitemradio"
                tabIndex={0}
                data-app-theme="light"
                aria-checked={themeMode === 'light'}
                onClick={() => void applyAppearanceTheme('light')}
              >
                浅色
              </button>
              <button
                type="button"
                className="ctx-menu-item"
                role="menuitemradio"
                tabIndex={0}
                data-app-theme="dark"
                aria-checked={themeMode === 'dark'}
                onClick={() => void applyAppearanceTheme('dark')}
              >
                深色
              </button>
            </div>
          </div>
          <div className="appearance-control-row">
            <span>色彩</span>
            <div role="group" aria-label="色彩">
              <button
                type="button"
                className="ctx-menu-item"
                role="menuitemradio"
                tabIndex={0}
                data-app-pal="linear"
                aria-checked={taskAppearance.palette === 'linear'}
                onClick={() => void updateTaskAppearance({ palette: 'linear' })}
              >
                素白
              </button>
              <button
                type="button"
                className="ctx-menu-item"
                role="menuitemradio"
                tabIndex={0}
                data-app-pal="rose"
                aria-checked={taskAppearance.palette === 'rose'}
                onClick={() => void updateTaskAppearance({ palette: 'rose' })}
              >
                浅粉
              </button>
              <button
                type="button"
                className="ctx-menu-item"
                role="menuitemradio"
                tabIndex={0}
                data-app-pal="contrast"
                aria-checked={taskAppearance.palette === 'contrast'}
                onClick={() => void updateTaskAppearance({ palette: 'contrast' })}
              >
                高对比
              </button>
            </div>
          </div>
          <div className="appearance-control-row">
            <span>字体</span>
            <div role="group" aria-label="字体">
              <button
                type="button"
                className="ctx-menu-item"
                role="menuitemradio"
                tabIndex={0}
                data-app-font="sans"
                aria-checked={taskAppearance.font === 'sans'}
                onClick={() => void updateTaskAppearance({ font: 'sans' })}
              >
                无衬线
              </button>
              <button
                type="button"
                className="ctx-menu-item"
                role="menuitemradio"
                tabIndex={0}
                data-app-font="serif"
                aria-checked={taskAppearance.font === 'serif'}
                onClick={() => void updateTaskAppearance({ font: 'serif' })}
              >
                衬线
              </button>
            </div>
          </div>
          <div className="appearance-control-row">
            <span>间距</span>
            <div role="group" aria-label="间距">
              <button
                type="button"
                className="ctx-menu-item"
                role="menuitemradio"
                tabIndex={0}
                data-app-density="compact"
                aria-checked={taskAppearance.density === 'compact'}
                onClick={() => void updateTaskAppearance({ density: 'compact' })}
              >
                紧凑
              </button>
              <button
                type="button"
                className="ctx-menu-item"
                role="menuitemradio"
                tabIndex={0}
                data-app-density="default"
                aria-checked={taskAppearance.density === 'default'}
                onClick={() => void updateTaskAppearance({ density: 'default' })}
              >
                标准
              </button>
              <button
                type="button"
                className="ctx-menu-item"
                role="menuitemradio"
                tabIndex={0}
                data-app-density="relaxed"
                aria-checked={taskAppearance.density === 'relaxed'}
                onClick={() => void updateTaskAppearance({ density: 'relaxed' })}
              >
                宽松
              </button>
            </div>
          </div>
          <div className="appearance-control-row">
            <span>音效</span>
            <div role="group" aria-label="音效">
              <button
                type="button"
                className="ctx-menu-item"
                role="menuitemradio"
                tabIndex={0}
                data-app-sound="on"
                aria-checked={sound}
                onClick={() => setSound(true)}
              >
                开启
              </button>
              <button
                type="button"
                className="ctx-menu-item"
                role="menuitemradio"
                tabIndex={0}
                data-app-sound="off"
                aria-checked={!sound}
                onClick={() => setSound(false)}
              >
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 删除确认：应用内弹窗，绝不能退回原生 confirm()（会阻塞 renderer） */}
      <ConfirmDialog
        open={pendingDelete !== null}
        danger
        title={pendingDelete?.kind === 'project' ? '删除清单' : '删除任务'}
        description={
          pendingDelete?.kind === 'project'
            ? `「${pendingDelete.name}」将被删除，其中的关联任务会移到收件箱。此操作不可撤销。`
            : pendingDelete?.kind === 'task'
              ? `「${pendingDelete.title}」将从本地任务库删除。此操作不可撤销。`
              : undefined
        }
        confirmLabel="删除"
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          const request = pendingDelete;
          setPendingDelete(null);
          if (!request) return;
          if (request.kind === 'task') {
            void performDeleteTask(request.id);
            return;
          }
          const project = projects.find((item) => item.id === request.id);
          if (project) performDeleteProject(project);
        }}
      />
    </div>
  );

  // Helper to render task row
  function renderTaskEntry(t: Task) {
    const isSelected = selectedTaskId === t.id;
    const isEditing = editingTaskId === t.id;
    const dateMeta = formatDateMeta(t);
    const focusDuration = taskFocusMap.get(t.id)?.totalMs || 0;
    const focusStr = formatDuration(focusDuration);
    // 任务所属清单标签：当前视图已经按该清单筛选时不重复显示。
    const rowProject = t.projectId
      ? (projects.find((project) => project.id === t.projectId) ?? null)
      : null;
    const showRowProject = Boolean(rowProject) && projectId !== rowProject?.id;

    return (
      <div
        key={t.id}
        className={`task-entry ${t.isCompleted ? 'is-done' : ''} ${restoredTaskId === t.id ? 'just-restored' : ''}${isTaskPending(t.id) ? ' is-syncing' : ''}`}
        data-task-id={t.id}
        data-drop-position={
          dropTarget?.id === t.id ? (dropTarget.after ? 'after' : 'before') : undefined
        }
        draggable={!isEditing && !reorderingTasks}
        onDragStart={(event) => {
          const target = event.target as HTMLElement;
          if (target.closest('input, textarea, button') && !target.closest('.task-drag-handle')) {
            event.preventDefault();
            return;
          }
          draggedTask.current = t.id;
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('application/focuslink-task', t.id);
          event.dataTransfer.setData('taskId', t.id);
        }}
        onDragOver={(event) => {
          if (!draggedTask.current || draggedTask.current === t.id || reorderingTasks) return;
          const source = tasks.find((task) => task.id === draggedTask.current);
          if (
            !source ||
            Boolean(source.isCompleted) !== Boolean(t.isCompleted) ||
            (source.parentId ?? null) !== (t.parentId ?? null)
          )
            return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          const rect = event.currentTarget.getBoundingClientRect();
          setDropTarget({ id: t.id, after: event.clientY > rect.top + rect.height / 2 });
        }}
        onDragEnd={() => {
          draggedTask.current = null;
          setDropTarget(null);
        }}
        onDrop={(event) => {
          event.preventDefault();
          const source =
            event.dataTransfer.getData('application/focuslink-task') || draggedTask.current;
          const rect = event.currentTarget.getBoundingClientRect();
          if (source)
            void reorderRootTasks(source, t.id, event.clientY > rect.top + rect.height / 2);
          draggedTask.current = null;
          setDropTarget(null);
        }}
        aria-selected={isSelected}
        onAnimationEnd={(e) => {
          if (e.animationName === 'restoreFlash') {
            setRestoredTaskId((cur) => (cur === t.id ? null : cur));
          }
        }}
        onClick={() => {
          setSelectedTaskId(t.id);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setSelectedTaskId(t.id);
          setTaskContextMenu({
            open: true,
            taskId: t.id,
            x: Math.min(e.clientX, window.innerWidth - 185),
            y: Math.min(e.clientY, window.innerHeight - 200),
          });
        }}
      >
        <button
          type="button"
          className="task-drag-handle"
          title="拖动排序；Alt+方向键移动"
          aria-label={`拖动排序：${t.title}`}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
            const visible = t.isCompleted ? completedTasks : uncompletedTasks;
            const index = visible.findIndex((task) => task.id === t.id);
            const target = visible[index + (event.key === 'ArrowUp' ? -1 : 1)];
            if (target) {
              event.preventDefault();
              void reorderRootTasks(t.id, target.id, event.key === 'ArrowDown');
            }
          }}
        >
          ⋮⋮
        </button>
        {/* 打勾圆圈 */}
        <button
          className={`task-check-circle ${springPopTaskId === t.id ? 'spring-pop' : ''}`}
          role="checkbox"
          aria-checked={t.isCompleted}
          /* 在途期间禁用：请求还没回来时再点只会发出互相矛盾的第二次请求。 */
          aria-busy={isTaskPending(t.id)}
          disabled={isTaskPending(t.id)}
          title={t.isCompleted ? '恢复为未完成' : '标记为已完成'}
          onClick={(e) => handleToggleTaskDone(t, e)}
          onAnimationEnd={(e) => {
            if (e.animationName === 'checkPopPulse') {
              setSpringPopTaskId((cur) => (cur === t.id ? null : cur));
            }
          }}
        >
          <span dangerouslySetInnerHTML={{ __html: ICONS.checkMark }} />
        </button>

        {/* 标题与就地编辑 */}
        <div className="entry-title-wrap">
          {isEditing ? (
            <input
              type="text"
              className="inline-task-edit"
              autoFocus
              value={editingTitleVal}
              onChange={(e) => setEditingTitleVal(e.target.value)}
              onBlur={() => handleCommitTaskTitle(t.id, editingTitleVal)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleCommitTaskTitle(t.id, editingTitleVal);
                else if (e.key === 'Escape') setEditingTaskId(null);
              }}
              onClick={(e) => e.stopPropagation()}
            />
          ) : (
            <span
              className="entry-title"
              onClick={(e) => {
                e.stopPropagation();
                setSelectedTaskId(t.id);
                setEditingTaskId(t.id);
                setEditingTitleVal(t.title);
              }}
              title="单击直接就地修改名称"
            >
              {t.title}
              <span className="strike-laser" />
            </span>
          )}
          {showRowProject && rowProject && (
            <span
              className="meta-pill project"
              data-project-id={rowProject.id}
              title={`所在清单：${rowProject.name}`}
            >
              <span
                className="project-color-dot"
                style={{ background: rowProject.color ?? 'var(--p-color, #71717a)' }}
              />
              {rowProject.name}
            </span>
          )}
        </div>

        {/* 尾部元数据 */}
        <div className="entry-meta-tail">
          {focusDuration > 0 && (
            <span className="meta-pill focus">
              <span dangerouslySetInnerHTML={{ __html: ICONS.clock }} />
              {focusStr}
            </span>
          )}
          {dateMeta && (
            <span
              className={`meta-pill date ${dateMeta.cls}`}
              onClick={(e) => {
                e.stopPropagation();
                openSchedulerForTask(
                  t.id,
                  (e.currentTarget as HTMLElement).getBoundingClientRect(),
                );
              }}
            >
              {dateMeta.text}
              {t.recurrence && ' 🔁'}
            </span>
          )}
        </div>

        {/* v1.10.8：行尾「开始专注」快捷胶囊 —— hover/键盘焦点渐显（140ms，规范 §7）。
            此前这入口只在右键菜单与详情 dock；胶囊默认 opacity 0 且不接指针，
            只在行悬停/含焦点时浮现。已完成行不渲染。 */}
        {!t.isCompleted && !isEditing && (
          <button
            type="button"
            className="row-focus-chip"
            title="开始专注"
            aria-label={'开始专注：' + t.title}
            onClick={(e) => {
              e.stopPropagation();
              void handleStartFocus(t);
            }}
          >
            <span dangerouslySetInnerHTML={{ __html: ICONS.play }} />
            开始专注
          </button>
        )}
      </div>
    );
  }
}
