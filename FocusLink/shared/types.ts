// 共享类型定义 - 主进程和渲染进程共用
// 严格模式，禁止 any 泛滥

import { MINI_WINDOW_EXPANDED_SIZE } from './miniWindowLayout';
import { DEFAULT_IDLE_AUTO_PAUSE_SECONDS } from './focus/focusTimeLimits';

export type TimerState = 'idle' | 'running' | 'paused' | 'stopping' | 'finished';
/**
 * Interactive live command that is displayed optimistically while the authority
 * acknowledgement is still in flight. This is UI state, never a sync confirmation.
 */
export type TimerPendingAction = 'start' | 'pause' | 'resume' | 'finish';
export type TimerEvent = 'START' | 'PAUSE' | 'RESUME' | 'STOP' | 'RESET' | 'LINK_TASK' | 'SYNC';
/** local is the canonical FocusLink task store; ticktick is import/writeback compatibility only. */
export type TaskSource = 'local' | 'ticktick';
export type TomatodoSubject = '语文' | '数学' | '英语' | '物理' | '化学' | '生物' | '学习';

export type TaskRecurrenceFrequency = 'daily' | 'weekly' | 'monthly' | 'yearly';
export type TaskRecurrenceRollover = 'from_schedule' | 'from_completion';

/**
 * Canonical FocusLink recurrence rule. `count` follows RRULE semantics: it is the maximum
 * number of completed occurrences, while `completedCount` is durable runtime progress.
 */
export interface TaskRecurrenceDefinition {
  timezone: string;
  frequency: TaskRecurrenceFrequency;
  interval: number;
  /** ISO weekdays, Monday=1 through Sunday=7. Used by weekly rules. */
  byWeekday: number[];
  /** Calendar days 1..31. Used by monthly rules; invalid days are skipped. */
  byMonthDay: number[];
  endAt: number | null;
  count: number | null;
  /** Advance from the scheduled date or from the actual completion instant. */
  rollover: TaskRecurrenceRollover;
}

export interface TaskRecurrence extends TaskRecurrenceDefinition {
  /** Server-owned occurrence progress. Mutation callers cannot set this field. */
  completedCount: number;
}

/** 专注会话：一次完整的专注，可包含多个 Segment */
export interface FocusSession {
  id: string;
  title: string | null;
  status: SessionStatus;
  startedAt: number; // epoch ms
  endedAt: number | null;
  activeElapsedMs: number; // 真正专注时长（不含暂停）
  pauseElapsedMs: number; // 暂停总时长
  wallElapsedMs: number; // 自然总跨度
  defaultTaskId: string | null;
  defaultTaskSource: TaskSource | null;
  defaultTaskTitle: string | null; // 默认任务标题（冗余存储，避免运行时反查）
  note: string | null;
  createdAt: number;
  updatedAt: number;
  /** 列表查询附带的片段摘要，详情查询可以省略。 */
  segmentCount?: number;
  linkedSegmentCount?: number;
  ticktickLinkedSegmentCount?: number;
  /**
   * 番茄 Todo 手动学科分类。记录粒度是会话（一次专注 = 一条番茄记录），
   * 所以 v1.6.1 之后这两项挂在会话上；片段上的同名列只保留为旧数据来源。
   */
  tomatodoSubject?: TomatodoSubject | null;
  /** 番茄 Todo 自定义记录标题；为空表示记录名回落到学科名。 */
  tomatodoRecordName?: string | null;
}

export type SessionStatus = 'active' | 'finished' | 'aborted';

/** 专注片段：会话中的一个时间段，关联一个任务 */
export interface FocusSegment {
  id: string;
  sessionId: string;
  taskId: string | null;
  taskSource: TaskSource | null;
  title: string | null;
  startedAt: number;
  endedAt: number | null;
  activeElapsedMs: number;
  note: string | null;
  /** 已同步到滴答云端的专注记录 ID（用于删除时联动云端） */
  cloudFocusId: string | null;
  /** 番茄 Todo 分类（手动选择：语文/数学/英语/物理/化学/生物/学习），null 表示未设置 */
  tomatodoSubject: TomatodoSubject | null;
  /**
   * 番茄 Todo 记录的自定义标题，null / undefined 表示未设置（记录名回落到学科名）。
   * PC 端本机字段：刻意不进入 `shared/sync/deviceProtocol.ts` 的片段字段白名单，
   * 因此不会改变跨设备同步协议，旧版本对端也不受影响。
   */
  tomatodoRecordName?: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 暂停事件：暂停不属于任何 Segment，但记录间隔 */
export interface PauseEvent {
  id: string;
  sessionId: string;
  segmentId: string | null;
  pauseStartedAt: number;
  pauseEndedAt: number | null;
  durationMs: number;
  reason: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 任务缓存（FocusLink 自有任务 + 迁移兼容数据） */
/** 任务页行内创建时的可选字段。 */
export interface TaskCreateOptions {
  parentId?: string | null;
  dueDate?: number | null;
  priority?: number | null;
}

/** 任务详情面板可编辑的字段；未传入的字段保持原值。 */
export interface TaskUpdatePatch {
  title?: string;
  dueDate?: number | null;
  startDate?: number | null;
  priority?: number | null;
  tags?: string[] | null;
  content?: string | null;
  projectId?: string | null;
}

export interface TaskCache {
  id: string;
  source: TaskSource;
  externalId: string;
  projectId: string | null;
  parentId: string | null;
  title: string;
  status: string | null;
  priority: number | null;
  startDate?: number | null;
  dueDate: number | null;
  /** Canonical TaskRecurrence JSON for SQLite storage. */
  recurrence?: string | null;
  tags: string | null;
  content: string | null;
  rawJson: string | null;
  lastSyncedAt: number | null;
  /** 本地任务手动排序位；dida 任务仍以 raw_json 内的 sortOrder 为准。 */
  sortOrder?: number | null;
  createdAt: number;
  updatedAt: number;
}

/** FocusLink 自有任务清单；外部任务导入后也归入此模型。 */
export interface LocalTaskProject {
  id: string;
  name: string;
  color: string | null;
  icon?: string | null;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

/** 同步队列项 */
export interface SyncQueueItem {
  id: string;
  type: string;
  payload: string; // JSON
  status: SyncStatus;
  retryCount: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export type SyncStatus = 'pending' | 'synced' | 'failed' | 'skipped';

/** 计时器实时快照 - 渲染进程订阅 */
export interface TimerSnapshot {
  /** Authority confirmed completion, but its completed ledger is not in the local projection yet. */
  ledgerImportPending?: boolean;
  /** Display-only intent awaiting the authority ACK; omitted on confirmed snapshots. */
  pendingAction?: TimerPendingAction;
  state: TimerState;
  sessionId: string | null;
  currentSegmentId: string | null;
  currentTaskId: string | null;
  currentTaskTitle: string | null;
  currentTaskSource: TaskSource | null;
  /** 本次 Session 的默认任务 id（用于任务区高亮"本次默认"标识） */
  sessionDefaultTaskId: string | null;
  /** 本次 Session 的默认任务标题（用于 TimerPanel 显示） */
  sessionDefaultTaskTitle: string | null;
  activeElapsedMs: number;
  pauseElapsedMs: number;
  wallElapsedMs: number;
  /** 当前暂停开始时间，若正在暂停 */
  currentPauseStartedAt: number | null;
  segments: SegmentSummary[];
  /** 真实暂停事件列表（含当前进行中的暂停），用于前端构建混合时间线，不再靠间隙推导 */
  pauseEvents: PauseEventSummary[];
  lastTick: number;
}

export interface SegmentSummary {
  id: string;
  taskId: string | null;
  taskTitle: string | null;
  taskSource: TaskSource | null;
  title: string | null;
  startedAt: number;
  endedAt: number | null;
  activeElapsedMs: number;
}

/** 暂停事件摘要（暴露给前端，用于混合时间线显示） */
export interface PauseEventSummary {
  id: string;
  segmentId: string | null;
  pauseStartedAt: number;
  pauseEndedAt: number | null;
  durationMs: number;
  /** 是否为当前进行中的暂停 */
  isCurrent: boolean;
}

/** 任务统一模型 */
export interface Task {
  id: string;
  source: TaskSource;
  externalId: string;
  projectId: string | null;
  title: string;
  status: string | null;
  priority: number | null;
  startDate?: number | null;
  dueDate: number | null;
  recurrence?: TaskRecurrence | null;
  tags: string[];
  content: string | null;
  /** 父任务 ID（dida CLI 用 items[] 嵌套，归一化时填充） */
  parentId?: string | null;
  /** 子任务（dida CLI 的 items[] 归一化后填充） */
  children?: Task[];
  /** Provider 归一化后的完成状态；显式 status=0 时历史 completedTime 不得覆盖它。 */
  isCompleted?: boolean;
  /** 远端完成时间；恢复为未完成后必须为 null。 */
  completedAt?: number | null;
  /** 远端创建时间（若 Provider 提供）。 */
  createdAt?: number | null;
  /** 远端最后修改时间（若 Provider 提供）。 */
  updatedAt?: number | null;
  /** dida sortOrder 字段，用于稳定排序 */
  sortOrder?: number | null;
}

/** 任务工作台刷新参数。默认只读取活动任务，避免加载完整完成历史。 */
export interface TaskWorkspaceRefreshOptions {
  /** Read the durable local workspace without network, provider detection or publication. */
  localOnly?: boolean;
  projectId?: string;
  includeCompleted?: boolean;
  /** 已完成任务回溯天数；仅 includeCompleted=true 时生效。 */
  completedDays?: number;
  /** 跳过活动任务短缓存；仅用于用户明确触发的手动刷新。 */
  force?: boolean;
  /** Internal atomic local mutation path; do not merge the pre-mutation cloud register first. */
  skipCloudSnapshotMerge?: boolean;
}

export interface Project {
  id: string;
  source: TaskSource;
  externalId: string;
  name: string;
  color: string | null;
  icon?: string | null;
}

/** TickTick 适配器接口 */
export interface TaskProvider {
  name: string;
  isAuthenticated: boolean;
  auth(): Promise<void>;
  logout(): Promise<void>;
  listProjects(): Promise<Project[]>;
  listTasks(projectId?: string): Promise<Task[]>;
  getTask(taskId: string): Promise<Task | null>;
  updateTask(taskId: string, input: Partial<TaskUpdateInput>): Promise<void>;
  /** 稳定通道：在任务备注/描述中追加专注记录 */
  appendFocusRecordToTask?(taskId: string, record: FocusRecord): Promise<void>;
  /** 批量追加专注记录到任务备注/评论 */
  appendFocusRecordsToTask?(taskId: string, records: FocusRecord[]): Promise<void>;
  /** 完成任务，用于把 FocusLink 内的勾选同步到任务来源 */
  completeTask?(task: Task): Promise<void>;
  /** 统一设置任务完成状态。Provider 不支持恢复时必须抛出明确错误，不能静默成功。 */
  setTaskCompleted?(task: Task, completed: boolean): Promise<void>;
  /** 直接写入 Focus/Pomodoro 专注记录到云端 */
  createFocusRecord?(record: FocusRecord): Promise<string | null>;
  /** 删除已同步到云端的专注记录（按 segmentId 查找本地存储的 cloudFocusId） */
  deleteFocusRecord?(segmentId: string): Promise<boolean>;
}

export interface TaskUpdateInput {
  title?: string;
  content?: string;
  status?: string | number;
  completedTime?: string | null;
}

export interface FocusRecord {
  sessionId: string;
  segmentId?: string;
  taskId?: string | null;
  taskTitle: string | null;
  startedAt: number;
  endedAt: number | null;
  activeElapsedMs: number;
  pauseElapsedMs: number;
  wallElapsedMs: number;
  note?: string | null;
}

/** 任务页专属外观：与全局主题解耦，只作用于任务工作台。 */
export const TASK_WORKSPACE_PALETTES = ['linear', 'rose', 'contrast'] as const;
export const TASK_WORKSPACE_FONTS = ['sans', 'serif'] as const;
export const TASK_WORKSPACE_DENSITIES = ['compact', 'default', 'relaxed'] as const;

export type TaskWorkspacePalette = (typeof TASK_WORKSPACE_PALETTES)[number];
export type TaskWorkspaceFont = (typeof TASK_WORKSPACE_FONTS)[number];
export type TaskWorkspaceDensity = (typeof TASK_WORKSPACE_DENSITIES)[number];

export interface TaskWorkspaceAppearance {
  /** 任务页调色板：linear 纯净白/蓝、rose 高级粉、contrast 锐利黑白。 */
  palette: TaskWorkspacePalette;
  /** 任务页专属字体；与全局 fontProfile 八套界面字体互不影响。 */
  font: TaskWorkspaceFont;
  /** 任务页信息密度。 */
  density: TaskWorkspaceDensity;
}

export const DEFAULT_TASK_WORKSPACE_APPEARANCE: TaskWorkspaceAppearance = {
  palette: 'linear',
  font: 'sans',
  density: 'default',
};

/**
 * 任务页外观兼容归一：缺字段补默认，非法值回落默认；null / 非对象输入也安全。
 * 只归一任务页分支，不触碰任何全局主题字段。
 */
export function resolveTaskWorkspaceAppearance(value: unknown): TaskWorkspaceAppearance {
  const source =
    value && typeof value === 'object' ? (value as Partial<Record<string, unknown>>) : {};
  const palette = TASK_WORKSPACE_PALETTES.includes(source.palette as TaskWorkspacePalette)
    ? (source.palette as TaskWorkspacePalette)
    : DEFAULT_TASK_WORKSPACE_APPEARANCE.palette;
  const font = TASK_WORKSPACE_FONTS.includes(source.font as TaskWorkspaceFont)
    ? (source.font as TaskWorkspaceFont)
    : DEFAULT_TASK_WORKSPACE_APPEARANCE.font;
  const density = TASK_WORKSPACE_DENSITIES.includes(source.density as TaskWorkspaceDensity)
    ? (source.density as TaskWorkspaceDensity)
    : DEFAULT_TASK_WORKSPACE_APPEARANCE.density;
  return { palette, font, density };
}

/** 应用设置 */
export interface AppSettings {
  hotkeys: {
    toggleTimer: string;
    stopTimer: string;
    toggleWindow: string;
    linkTask: string;
    toggleMiniWindow: string;
  };
  /** 视觉主题家族；quiet 是默认的“安静的桌面时间仪器”。 */
  themeFamily: 'quiet' | 'dawn' | 'bloom';
  /** 主窗口外观；system 跟随系统颜色方案。 */
  theme: 'dark' | 'light' | 'system';
  accentColor: string;
  /** 全局强调色；贯穿导航、任务、统计、设置与专注状态，暂停仍固定为红色。 */
  focusColor: 'emerald' | 'cobalt' | 'violet' | 'amber' | 'graphite';
  /** 主计时数字的仪表样式。特色只作用于读数，不构成完整主题。 */
  timerStyle:
    'standard' | 'flip' | 'pixel' | 'thin' | 'segment' | 'counter' | 'analog' | 'vernier' | 'draft';
  /** 主界面排版气质：正文、楷体、宋体、马克笔、正线细黑与窄体展示字。 */
  fontProfile:
    'noto' | 'wenkai' | 'zhisong' | 'marker' | 'xihei' | 'smiley' | 'noto-serif' | 'kuaile';
  segmentBehavior: 'new-segment' | 'continue-segment';
  /**
   * 运行中系统空闲超过该秒数自动暂停（默认 10 分钟）。
   * 取值由 shared/focus/focusTimeLimits 统一收敛，避免设置页与计时器各写一份阈值。
   */
  idleAutoPauseSeconds: number;
  syncMode: 'focus-record' | 'comment' | 'local-only';
  experimentalFocusEnabled: boolean;
  minimizeToTray: boolean;
  autoStart: boolean;
  /** 启动后最小化到托盘（不显示主窗口） */
  startMinimizedToTray: boolean;
  /** 关闭主窗口时最小化到托盘（而非退出） */
  closeToTray: boolean;
  /** 启动时显示专注小窗 */
  showMiniOnStart: boolean;
  /** 滴答连接偏好。`local` 仅用于兼容旧设置，运行时按 CLI 优先自动解析。 */
  taskSource: 'local' | 'ticktick-cli' | 'ticktick-oauth';
  /** 滴答清单 CLI 配置 */
  ticktickCli: TickTickCliConfig;
  /** 专注小窗配置 */
  miniWindow: MiniWindowConfig;
  /** 主界面布局配置 */
  layout: LayoutConfig;
  /** 任务页专属外观；与全局 theme / fontProfile 解耦，重启后保持。 */
  taskWorkspaceAppearance: TaskWorkspaceAppearance;
  ticktick: {
    connected: boolean;
    clientId: string;
    /** region: ticktick (海外) | dida365 (国内) */
    region: 'ticktick' | 'dida365';
  };
  /** 番茄 Todo 本地同步配置 */
  tomatodo: TomatodoConfig;
  /** FocusLink 自有的跨设备账本同步；与滴答/番茄 To-do 投递完全独立。 */
  deviceSync: DeviceSyncSettings;
}

/** 设置变更域 - 用于按域分流处理副作用，避免主题保存触发快捷键重注册 */
export type SettingsDomain =
  | 'theme'
  | 'hotkeys'
  | 'miniWindow'
  | 'taskProvider'
  | 'layout'
  | 'general'
  | 'tomatodo'
  | 'deviceSync';

/** 主界面左右分栏布局配置 */
export interface LayoutConfig {
  /** 左侧计时区宽度（px），null 表示使用默认比例 */
  leftPaneWidth: number | null;
}

/** 专注小窗配置 - 主题、透明度、位置、尺寸、收起状态、自动显示行为 */
export interface MiniWindowConfig {
  /** 是否跟随主界面主题 */
  followMainTheme: boolean;
  /** 小窗主题：跟随系统 / 深色 / 浅色（强制） */
  themeMode: 'system' | 'dark' | 'light';
  /** 透明度 0.6-1.0 */
  opacity: number;
  /** 宽度 */
  width: number;
  /** 高度 */
  height: number;
  /** X 位置（null 表示使用默认） */
  x: number | null;
  /** Y 位置（null 表示使用默认） */
  y: number | null;
  /** 是否收起状态 */
  collapsed: boolean;
  /** 是否启用贴边自动收纳 */
  edgeAutoCollapse: boolean;
  /** 贴边后多少毫秒触发自动收纳（默认 260） */
  edgeCollapseDelayMs: number;
  /** 兼容旧设置；新交互使用点击或拖离边缘展开 */
  hoverToExpand: boolean;
  /** 专注开始后若小窗贴边则自动收纳（默认关） */
  autoCollapseOnFocusStart: boolean;
  /** 主窗口不在前台（切换应用、最小化或隐藏）时，自动显示小窗（默认开） */
  autoShowOnMainHide: boolean;
  /** 专注开始时，如果主窗口不在前台，自动显示小窗（默认开） */
  autoShowOnFocusStart: boolean;
  /** 专注结束后自动隐藏小窗（默认关） */
  autoHideOnFocusEnd: boolean;
}

/** 滴答清单 CLI Provider 配置 - 用户可自定义命令模板 */
export interface TickTickCliConfig {
  /** CLI 可执行文件路径（留空则自动探测） */
  executable: string;
  /** 列出任务命令模板，支持 {{projectId}} 占位 */
  listTasksCommand: string;
  /** 搜索任务命令模板，支持 {{query}} 占位 */
  searchTasksCommand: string;
  /** 任务详情命令模板，支持 {{taskId}} 占位 */
  getTaskCommand: string;
  /** 追加备注命令模板，支持 {{taskId}} {{content}} 占位 */
  appendNoteCommand: string;
  /** 列出项目命令模板 */
  listProjectsCommand: string;
  /** 命令超时（毫秒） */
  timeoutMs: number;
}

/** 番茄 Todo 本地同步配置 - 写入 tomatodo_db.json 的 PCRecord */
export interface TomatodoConfig {
  /** 是否启用番茄 Todo 同步 */
  enabled: boolean;
  /** tomatodo_db.json 路径，留空则运行时用 appData/tomatodo/tomatodo_db.json 探测 */
  dbPath: string;
  /** 无法识别学科时的默认分类（默认「学习」） */
  defaultSubject: TomatodoSubject;
  /**
   * 专注结束后是否自动写入番茄 Todo。
   *
   * 默认 false：2026-10-13 起，番茄记录的标题由用户逐场批准，所以自动写入必须显式打开才会发生。
   * 手动入口（界面上的「立即上传」/同步按钮、IPC `tomatodo:sync-session`）不受此开关影响。
   */
  autoSyncEnabled: boolean;
}

/**
 * Portable FocusLink ledger replication settings. The access token is deliberately absent and is
 * stored by the Electron credential layer (or by the web surface's explicit session storage).
 */
export interface DeviceSyncSettings {
  enabled: boolean;
  endpoint: string;
  autoSync: boolean;
  /** PC controls and mirrors the account-scoped live focus session. Explicit opt-in. */
  liveControlEnabled: boolean;
}

/** 默认设置 */
export const DEFAULT_SETTINGS: AppSettings = {
  hotkeys: {
    toggleTimer: 'CommandOrControl+Alt+Space',
    stopTimer: 'CommandOrControl+Alt+Enter',
    toggleWindow: 'CommandOrControl+Alt+F',
    linkTask: 'CommandOrControl+Alt+T',
    toggleMiniWindow: 'CommandOrControl+Alt+M',
  },
  themeFamily: 'quiet',
  theme: 'light',
  accentColor: 'indigo',
  focusColor: 'emerald',
  timerStyle: 'standard',
  fontProfile: 'wenkai',
  segmentBehavior: 'new-segment',
  idleAutoPauseSeconds: DEFAULT_IDLE_AUTO_PAUSE_SECONDS,
  syncMode: 'local-only',
  experimentalFocusEnabled: false,
  minimizeToTray: true,
  autoStart: false,
  startMinimizedToTray: false,
  closeToTray: true,
  showMiniOnStart: false,
  // FocusLink owns the task workspace. Third-party providers are opt-in import/sync adapters.
  taskSource: 'local',
  ticktickCli: {
    executable: '',
    listTasksCommand: 'dida task filter --json',
    searchTasksCommand: 'dida task filter --json',
    getTaskCommand: 'dida task get {{projectId}} {{taskId}} --json',
    appendNoteCommand:
      'dida task update {{taskId}} --id {{taskId}} --project {{projectId}} --content "{{content}}"',
    listProjectsCommand: 'dida project list --json',
    timeoutMs: 10000,
  },
  miniWindow: {
    followMainTheme: true,
    themeMode: 'system',
    opacity: 0.92,
    width: MINI_WINDOW_EXPANDED_SIZE.width,
    height: MINI_WINDOW_EXPANDED_SIZE.height,
    x: null,
    y: null,
    collapsed: false,
    edgeAutoCollapse: true,
    edgeCollapseDelayMs: 260,
    hoverToExpand: false,
    autoCollapseOnFocusStart: false,
    autoShowOnMainHide: true,
    autoShowOnFocusStart: true,
    autoHideOnFocusEnd: false,
  },
  layout: {
    leftPaneWidth: null,
  },
  taskWorkspaceAppearance: { ...DEFAULT_TASK_WORKSPACE_APPEARANCE },
  ticktick: {
    connected: false,
    clientId: '',
    region: 'dida365',
  },
  tomatodo: {
    enabled: false,
    dbPath: '',
    defaultSubject: '学习',
    // 关闭自动写入：番茄记录走「用户批准后同步」流程，见 TomatodoConfig.autoSyncEnabled
    autoSyncEnabled: false,
  },
  deviceSync: {
    enabled: false,
    // 8787 is commonly claimed by desktop utilities on Windows (for example Baidu Netdisk).
    // Keep the FocusLink loopback test service on its own port so a fresh install can connect.
    endpoint: 'http://127.0.0.1:18787',
    autoSync: true,
    liveControlEnabled: false,
  },
};

/** IPC 通道定义 - 类型安全 */
export interface TimerIPC {
  'timer:get-snapshot': () => Promise<TimerSnapshot>;
  'timer:toggle': () => Promise<TimerSnapshot>;
  'timer:pause': () => Promise<TimerSnapshot>;
  'timer:resume': () => Promise<TimerSnapshot>;
  'timer:stop': () => Promise<TimerSnapshot>;
  'timer:reset': () => Promise<TimerSnapshot>;
  /** 带任务原子启动：开始专注时同时写入 Session 默认任务 + 第一个 Segment 任务 */
  'timer:start-with-task': (args: {
    taskId: string;
    taskSource: TaskSource;
    taskTitle?: string;
  }) => Promise<TimerSnapshot>;
  'timer:link-task': (args: {
    segmentId: string;
    taskId: string;
    taskSource: TaskSource;
    taskTitle?: string;
  }) => Promise<void>;
  'timer:link-session-task': (args: {
    sessionId: string;
    taskId: string;
    taskSource: TaskSource;
    taskTitle?: string;
  }) => Promise<void>;
  'timer:clear-segment-task': (args: { segmentId: string }) => Promise<void>;
  'timer:clear-session-default-task': (args: { sessionId: string }) => Promise<void>;
  'timer:link-segments-batch': (args: {
    sessionId: string;
    taskId: string;
    taskSource: TaskSource;
    taskTitle?: string;
    onlyUnlinked: boolean;
  }) => Promise<number>;
  'timer:set-segment-title': (args: { segmentId: string; title: string }) => Promise<void>;
  'timer:merge-segments': (args: { segmentIds: string[] }) => Promise<void>;
}

export interface TaskIPC {
  'tasks:complete': (task: Task) => Promise<Task>;
  'tasks:set-completed': (task: Task, completed: boolean) => Promise<Task>;
  'tasks:delete-project': (projectId: string) => Promise<{
    projectId: string;
    movedTaskCount: number;
    safety: 'moved_to_inbox';
  }>;
  'tasks:refresh': (options?: TaskWorkspaceRefreshOptions) => Promise<
    | {
        ok: true;
        data: {
          /** local 仅保留旧渲染器类型兼容；工作台服务实际只返回滴答连接。 */
          provider: 'local' | 'dida-cli' | 'ticktick-oauth';
          projects: Project[];
          tasks: Task[];
          refreshedAt: number;
        };
      }
    | { ok: false; error: string }
  >;
  'ticktick:login': (
    clientId: string,
    clientSecret: string,
    region: 'ticktick' | 'dida365',
  ) => Promise<AppSettings>;
  'ticktick:logout': () => Promise<AppSettings>;
  'ticktick:list-projects': () => Promise<Project[]>;
  'ticktick:list-tasks': (projectId?: string) => Promise<Task[]>;
  'ticktick:status': () => Promise<{ connected: boolean; region: string }>;
}

export interface SessionIPC {
  'sessions:list': (limit?: number) => Promise<FocusSession[]>;
  'sessions:get': (
    id: string,
  ) => Promise<{ session: FocusSession; segments: FocusSegment[]; pauses: PauseEvent[] } | null>;
  'sessions:analytics': (
    range: import('./ipc/api').SessionAnalyticsRange,
  ) => Promise<import('./ipc/api').SessionAnalyticsResult>;
  'sessions:delete': (id: string) => Promise<TimerSnapshot>;
  'sessions:export': (id: string, format: 'json' | 'csv' | 'markdown') => Promise<string>;
}

export interface SettingsIPC {
  'settings:get': () => Promise<AppSettings>;
  'settings:set': (settings: Partial<AppSettings>) => Promise<AppSettings>;
  'settings:set-hotkey': (
    key: keyof AppSettings['hotkeys'],
    accelerator: string,
  ) => Promise<{
    settings: AppSettings;
    registration: {
      key: keyof AppSettings['hotkeys'];
      accelerator: string;
      success: boolean;
      error?: string;
    };
  }>;
}

export interface SyncIPC {
  'sync:enqueue-segment': (segmentId: string) => Promise<SyncQueueItem>;
  'sync:enqueue-session': (sessionId: string) => Promise<SyncQueueItem>;
  'sync:list': () => Promise<SyncQueueItem[]>;
  'sync:retry': (id: string) => Promise<void>;
  'sync:run-pending': () => Promise<{ processed: number; succeeded: number; failed: number }>;
  'sync:resync-segment': (segmentId: string) => Promise<{
    ok: boolean;
    queued?: boolean;
    error?: string;
  }>;
}

export interface TomatodoIPC {
  'tomatodo:sync-segment': (segmentId: string) => Promise<unknown>;
  'tomatodo:sync-session': (sessionId: string) => Promise<unknown>;
  'tomatodo:status': (sessionId: string) => Promise<unknown>;
  'tomatodo:set-subject': (segmentId: string, subject: string | null) => Promise<unknown>;
  'tomatodo:set-subjects': (segmentIds: string[], subject: string | null) => Promise<unknown>;
  'tomatodo:set-record-name': (segmentId: string, recordName: string | null) => Promise<unknown>;
  'tomatodo:upload-pending': () => Promise<{
    ok: boolean;
    total: number;
    uploaded: number;
    failed: number;
    error?: string;
  }>;
  'tomatodo:pending-count': () => Promise<number>;
  'tomatodo:bridge-status': () => Promise<unknown>;
  'tomatodo:bridge-ensure': () => Promise<unknown>;
}

export interface WindowIPC {
  'window:minimize-to-tray': () => void;
  'window:minimize': () => void;
  'window:toggle-maximize': () => void;
  'window:set-full-screen': (enabled: boolean) => Promise<boolean>;
  'window:close': () => void;
  'window:show': () => void;
  'window:quit': () => void;
}

/** 事件：主进程 -> 渲染进程 */
export interface MainEvents {
  'timer:state-changed': (snapshot: TimerSnapshot) => void;
  tick: (snapshot: TimerSnapshot) => void;
  'toast:show': (toast: {
    message: string;
    type: 'success' | 'error' | 'info';
    id: string;
  }) => void;
  'hotkey:registered': (info: { key: string; success: boolean; error?: string }) => void;
  'settings:changed': (settings: AppSettings) => void;
}
