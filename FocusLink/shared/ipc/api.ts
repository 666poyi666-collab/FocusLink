import type { AutomationRecordChangeEvent } from '../automation/contract';
import type {
  AppSettings,
  FocusSegment,
  FocusSession,
  MiniWindowConfig,
  PauseEvent,
  Project,
  SettingsDomain,
  SyncQueueItem,
  Task,
  TaskSource,
  TaskCreateOptions,
  TaskUpdatePatch,
  TaskWorkspaceRefreshOptions,
  TickTickCliConfig,
  TimerSnapshot,
  TomatodoSubject,
} from '../types';
import type { DayLedgerAnalytics } from '../dayLedgerAnalytics';

/** A serializable success/error envelope used by the CLI diagnostics endpoints. */
export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: string };

export interface TaskWorkspaceRefreshData {
  /** local 仅保留旧渲染器类型兼容；工作台服务实际只返回滴答连接。 */
  provider: 'local' | 'focuslink-local' | 'dida-cli' | 'ticktick-oauth';
  projects: Project[];
  tasks: Task[];
  refreshedAt: number;
}

export interface TaskProjectDeleteResult {
  projectId: string;
  movedTaskCount: number;
  safety: 'moved_to_inbox';
}

export interface CliExecRecord {
  command: string;
  cwd: string;
  timeoutMs: number;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  status: 'success' | 'failed' | 'timeout' | 'not-found' | 'parse-failed';
  parseResult: 'success' | 'failed' | 'na';
  error?: string;
}

export interface CliDiagnoseStep {
  name: string;
  ok: boolean;
  summary: string;
  record?: CliExecRecord;
}

export interface CliDiagnoseResult {
  provider: 'dida';
  executable: string;
  executablePath: string;
  cwd: string;
  version: string;
  loggedIn: boolean | null;
  loginStatusText: string;
  steps: CliDiagnoseStep[];
  lastError: string | null;
  lastStdout: string;
  lastStderr: string;
  templates: TickTickCliConfig;
}

export interface CliDetectResult {
  found: boolean;
  executable: string;
  executablePath: string;
  candidates: { cmd: string; found: boolean };
  helpOutput?: string;
}

export interface CliProviderInfo {
  providerType: 'dida' | 'ticktick' | 'unknown';
  executable: string;
  executablePath: string;
  hasStaleTicktickTemplates: boolean;
  currentTemplates: TickTickCliConfig;
  didaDefaultTemplates: TickTickCliConfig;
}

export type HotkeyAction = keyof AppSettings['hotkeys'];

export interface HotkeyRegistrationResult {
  key: HotkeyAction;
  accelerator: string;
  success: boolean;
  error?: string;
}

export interface HotkeyRegistrationStatus {
  registered: Record<string, { action: HotkeyAction; accelerator: string }>;
  failed: HotkeyRegistrationResult[];
}

export interface SessionDetail {
  session: FocusSession;
  segments: FocusSegment[];
  pauses: PauseEvent[];
}

export interface SessionAnalyticsRange {
  start: number;
  end: number;
  /** Optional single-day window used for the detailed mixed timeline. */
  timelineStart?: number;
  timelineEnd?: number;
  /** 可选：只统计该分类（与结果 tasks[].key 同源）。null / 缺省 = 全部分类。 */
  taskKey?: string | null;
}

export interface SessionAnalyticsDaily {
  date: string;
  activeMs: number;
  pauseMs: number;
  wallMs: number;
  sessionCount: number;
}

export interface SessionAnalyticsTask {
  key: string;
  taskId: string | null;
  title: string;
  activeMs: number;
  segmentCount: number;
}

export interface SessionAnalyticsSubject {
  subject: TomatodoSubject;
  activeMs: number;
  segmentCount: number;
}

export interface SessionAnalyticsHourly {
  hour: number;
  activeMs: number;
  pauseMs: number;
}

export interface SessionAnalyticsTimelineItem {
  id: string;
  sessionId: string;
  kind: 'focus' | 'pause';
  title: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  taskId: string | null;
}

/** 请求窗口内的暂停汇总；items 是裁剪后的副本，不是原始 PauseEvent。 */
export interface SessionAnalyticsPauseSummary {
  /** 起点落在请求窗口内的暂停段数量（跨窗口暂停只进 items 与 totalMs）。 */
  count: number;
  /** 与请求窗口有交集的暂停按裁剪后时长累加。 */
  totalMs: number;
  /** 与请求窗口有交集的暂停里最长的一次（已裁剪）。 */
  longestMs: number;
  /** count > 0 ? totalMs / count : 0。 */
  averageMs: number;
  items: Array<{ start: number; end: number; durationMs: number }>;
}

/** 与请求窗口等长的紧邻前一段（不包含当前窗口）。 */
export interface SessionAnalyticsComparison {
  previousActiveMs: number;
  deltaMs: number;
  /** 上一周期为 0 时为 null，避免除零造出一个假比例。 */
  deltaRatio: number | null;
}

/**
 * 最近 30 个自然日（含今天）的一格热力。
 *
 * 窗口外固定 activeMs=0 / inRange=false：热力只展示请求区间内的真实账本，
 * 不用范围外的数据凑色块。
 */
export interface SessionAnalyticsHeatmapDay {
  /** Local natural day, `YYYY-MM-DD`. */
  date: string;
  activeMs: number;
  /** 0=0, 1=<25%, 2=<50%, 3=<75%, 4=其余；按热力窗口内最大值四等分。 */
  level: 0 | 1 | 2 | 3 | 4;
  /** 是否落在请求区间内。 */
  inRange: boolean;
}

/**
 * One session's contribution to one local natural day inside the requested range.
 *
 * When the range covers a session, summing `activeMs` across its slices equals the
 * session's whole effective focus. `start`/`end` are the half-open intersection with
 * that day (and the range); `fullStart`/`fullEnd` keep the real session bounds for
 * "open the full session".
 */
export interface SessionDaySlice {
  sessionId: string;
  /** Local natural day key, `YYYY-MM-DD`. */
  date: string;
  /** Half-open intersection start on that day: `[start, end)`. */
  start: number;
  end: number;
  /** Effective focus inside the day intersection. */
  activeMs: number;
  /** Pause time inside the day intersection. */
  pauseMs: number;
  /** Whether the whole session starts before this day or ends after it. */
  crossDay: boolean;
  /** Real session start, even when this slice is clipped to the day. */
  fullStart: number;
  /** Real session end; `null` while the session is still running. */
  fullEnd: number | null;
  /** Day-clipped copies, never the original records. */
  segments: FocusSegment[];
  /** Day-clipped copies, never the original records. */
  pauses: PauseEvent[];
}

export interface SessionAnalyticsResult {
  range: SessionAnalyticsRange;
  daily: SessionAnalyticsDaily[];
  tasks: SessionAnalyticsTask[];
  subjects: SessionAnalyticsSubject[];
  hourly: SessionAnalyticsHourly[];
  sessions: FocusSession[];
  /** 每个会话在当前统计范围内裁剪后的有效专注，用于“最长一轮”等范围 KPI。 */
  sessionActive: Array<{ sessionId: string; activeMs: number }>;
  timeline: SessionAnalyticsTimelineItem[];
  /** Per-session natural-day slices clipped to the requested range. */
  daySlices: SessionDaySlice[];
  /** Shared, derived-only effective-day ledgers. Gap is never persisted. */
  dayLedgers: DayLedgerAnalytics[];
  totals: {
    activeMs: number;
    pauseMs: number;
    wallMs: number;
    sessionCount: number;
  };
  /** 暂停视角：窗口内次数、裁剪总时长与最长一次。 */
  pauseSummary: SessionAnalyticsPauseSummary;
  /** 环比：当前窗口对比等长的紧邻前一段。 */
  comparison: SessionAnalyticsComparison;
  /** 最近 30 个自然日（含今天）的热力。 */
  heatmap: SessionAnalyticsHeatmapDay[];
  /** 从今天（或区间末尾）往前连续有专注的自然日数。 */
  streak: number;
  stability: {
    activeDays: number;
    calendarDays: number;
    averageDailyActiveMs: number;
    standardDeviationMs: number;
    score: number;
  };
}

export interface SegmentDeleteResult {
  /** Whether a linked dida focus record was removed. */
  cloudDeleted: boolean;
  /** Kept for IPC compatibility. Single-segment deletion preserves session-level records. */
  tomatodoDeleted: number;
}

export interface RunPendingResult {
  processed: number;
  succeeded: number;
  failed: number;
}

export interface DeviceSyncConfigureInput {
  enabled: boolean;
  endpoint: string;
  autoSync: boolean;
  liveControlEnabled?: boolean;
  /** Omit to keep the existing token; null or an empty string clears it. */
  accessToken?: string | null;
}

export interface DeviceSyncStatus {
  signedIn: boolean;
  /** Stable public account id; never a bearer credential. */
  accountId: string | null;
  /** Human-facing single-owner label. */
  accountLabel: string | null;
  enabled: boolean;
  endpoint: string;
  autoSync: boolean;
  liveControlEnabled: boolean;
  liveConnected: boolean;
  liveRevision: number | null;
  liveState: 'idle' | 'running' | 'paused' | 'disconnected';
  configured: boolean;
  tokenConfigured: boolean;
  deviceId: string;
  cursor: string | null;
  running: boolean;
  lastSyncAt: number | null;
  lastError: string | null;
  unresolvedConflicts: number;
}

export interface DeviceSyncPairingOffer {
  protocolVersion: 1;
  endpoint: string;
  nonce: string;
  shortCode: string;
  expiresAt: number;
}

export interface DeviceSyncNumericPairingOffer {
  code: string;
  expiresAt: number;
  /** Present for the direct request/claim flow; kept out of normal UI. */
  requestToken?: string;
}

export type DeviceSyncPairingPollResult =
  | { status: 'pending'; expiresAt: number; retryAfterMs: number }
  | { status: 'authenticated'; result: DeviceSyncAccountLoginResult };

export interface DeviceSyncPairingApprovalResult {
  status: 'approved';
  displayName: string;
  expiresAt: number;
}

export interface DeviceSyncManagedDevice {
  deviceId: string;
  devicePublicId: string;
  displayName: string;
  platform: 'windows' | 'android' | 'web' | null;
  deviceKind: 'desktop' | 'phone' | 'tablet' | 'watch' | null;
  appVersion: string | null;
  expiresAt: number | null;
  revokedAt: number | null;
  lastSeenAt: number | null;
  stale: boolean;
  registeredAt: number | null;
}

export interface DeviceSyncRunResult {
  pushed: number;
  pulled: number;
  imported: number;
  duplicates: number;
  conflicts: number;
  rejected: number;
  cursor: string;
  unresolvedConflicts: number;
}

export interface DeviceSyncQuickSetupResult {
  status: DeviceSyncStatus;
  sync: DeviceSyncRunResult | null;
  syncError: string | null;
  connectedAndroidDevices: string[];
}

export interface DeviceSyncAccountLoginResult {
  status: DeviceSyncStatus;
  sync: DeviceSyncRunResult | null;
  syncError: string | null;
}

export interface ResyncSegmentResult {
  ok: boolean;
  queued?: boolean;
  error?: string;
}

export interface TomatodoSyncSegmentResult {
  segmentId: string;
  ok: boolean;
  skipped: boolean;
  synced: boolean;
  localWritten: boolean;
  cloudSynced: boolean;
  phoneSynced: boolean;
  syncState:
    | 'skipped'
    | 'local-pending'
    | 'cloud-pending'
    /** @deprecated use 'confirmation-pending'; kept for IPC consumers that still expect the old name */
    | 'phone-pending'
    | 'confirmation-pending'
    | 'cloud-synced'
    | 'failed';
  subject: TomatodoSubject;
  minutes: number;
  recordId?: number;
  error?: string;
}

export interface TomatodoSyncSessionResult {
  sessionId: string;
  ok: boolean;
  total: number;
  synced: number;
  skipped: number;
  failed: number;
  results: TomatodoSyncSegmentResult[];
  dbPath: string;
}

export interface TomatodoSubjectSetResult {
  ok: boolean;
  updatedCount: number;
  externalFoundCount: number;
  externalUpdatedCount: number;
  error?: string;
}

export type TomatodoSyncState =
  'not-written' | 'local-pending' | 'confirmation-pending' | 'expired-history' | 'cloud-synced';

export interface TomatodoSegmentStatus {
  segmentId: string;
  /** 兼容旧渲染层；现在只在番茄 Todo 云端已确认时为 true。 */
  synced: boolean;
  writtenLocally: boolean;
  cloudSynced: boolean;
  state: TomatodoSyncState;
  subject: TomatodoSubject;
  source: 'manual' | 'auto' | 'fallback';
  /** 最终会写入 PCRecord.name 的字符串：自定义标题优先，否则等于 subject。 */
  recordName: string;
  /** 用户自定义标题；null 表示未设置（记录名 == 学科名）。 */
  customRecordName: string | null;
}

/**
 * 番茄 Todo 同步状态：一次专注会话 = 一条番茄记录。
 * `segments` 是兼容旧渲染层的镜像视图，每个片段都指向同一条会话级记录。
 */
export interface TomatodoSyncStatus {
  enabled: boolean;
  dbPath: string;
  sessionId: string;
  subject: TomatodoSubject;
  source: 'manual' | 'auto' | 'fallback';
  /** 最终会写入 PCRecord.name 的字符串：自定义标题优先，否则等于 subject。 */
  recordName: string;
  /** 用户自定义标题；null 表示未设置（记录名 == 学科名）。 */
  customRecordName: string | null;
  /** 将写入番茄 Todo 的整数分钟（与界面显示的会话时长一致）。 */
  minutes: number;
  writtenLocally: boolean;
  cloudSynced: boolean;
  recordId?: number;
  state: TomatodoSyncState;
  segments: TomatodoSegmentStatus[];
}

export interface PendingTomatodoUploadResult {
  ok: boolean;
  total: number;
  uploaded: number;
  failed: number;
  expired: number;
  error?: string;
}

export interface TomatodoUploadQueueSummary {
  total: number;
  uploadable: number;
  expired: number;
}

export type TomatodoBridgeState =
  | 'connected'
  | 'stopped'
  | 'restart-required'
  | 'not-installed'
  | 'launch-failed'
  | 'launch-timeout';

export interface TomatodoBridgeStatus {
  state: TomatodoBridgeState;
  connected: boolean;
  running: boolean;
  installed: boolean;
  launched: boolean;
  executablePath?: string;
  error?: string;
}

export type FocusLinkNavigationTarget = 'timer' | 'history' | 'settings' | 'tasks' | 'mini';

export interface FocusLinkToast {
  message: string;
  type: 'success' | 'error' | 'info';
  id: string;
}

export interface MiniDockTransition {
  phase: 'prepare' | 'settled' | 'cancel';
  edge: 'left' | 'right' | 'top' | 'bottom' | null;
  placement:
    | 'left'
    | 'right'
    | 'top'
    | 'bottom'
    | 'top-left'
    | 'top-right'
    | 'bottom-left'
    | 'bottom-right'
    | null;
}

/** Main-process events accepted by the renderer-facing subscription API. */
export interface FocusLinkEventMap {
  tick: [snapshot: TimerSnapshot];
  'timer:state-changed': [snapshot: TimerSnapshot];
  'timer:command-pending': [pending: boolean];
  navigate: [target: FocusLinkNavigationTarget];
  'toast:show': [toast: FocusLinkToast];
  'hotkey:registered': [info: HotkeyRegistrationResult];
  'settings:changed': [settings: AppSettings];
  'tasks:changed': [workspace: TaskWorkspaceRefreshData];
  'settings:domain-changed': [domains: SettingsDomain[]];
  'mini:dock-transition': [transition: MiniDockTransition];
  /** 账本记录被人工、云端导入或 API 修改；打开中的历史与统计据此重取。 */
  'records:changed': [change: AutomationRecordChangeEvent];
}

/**
 * The complete, context-isolated API exposed by electron/preload.ts.
 *
 * Keep this contract in shared/ so renderer declarations never need to import
 * executable Electron code merely to learn the shape of window.focuslink.
 */
export interface FocusLinkAPI {
  timer: {
    getSnapshot(): Promise<TimerSnapshot>;
    toggle(): Promise<TimerSnapshot>;
    pause(): Promise<TimerSnapshot>;
    resume(): Promise<TimerSnapshot>;
    stop(): Promise<TimerSnapshot>;
    reset(): Promise<TimerSnapshot>;
    startWithTask(
      taskId: string,
      taskSource: TaskSource,
      taskTitle?: string,
    ): Promise<TimerSnapshot>;
    linkTask(
      segmentId: string,
      taskId: string,
      taskSource: TaskSource,
      taskTitle?: string,
    ): Promise<void>;
    linkSessionTask(
      sessionId: string,
      taskId: string,
      taskSource: TaskSource,
      taskTitle?: string,
    ): Promise<void>;
    clearSegmentTask(segmentId: string): Promise<void>;
    clearSessionDefaultTask(sessionId: string): Promise<void>;
    linkSegmentsBatch(
      sessionId: string,
      taskId: string,
      taskSource: TaskSource,
      taskTitle: string | null,
      onlyUnlinked: boolean,
    ): Promise<number>;
    setSegmentTitle(segmentId: string, title: string): Promise<void>;
    mergeSegments(segmentIds: string[]): Promise<void>;
  };
  tasks: {
    create(title: string, projectId?: string, options?: TaskCreateOptions): Promise<Task>;
    createProject(name: string, color?: string | null, icon?: string | null): Promise<Project>;
    updateProject(
      projectId: string,
      input: { name?: string; color?: string | null; icon?: string | null },
    ): Promise<Project>;
    deleteProject(projectId: string): Promise<TaskProjectDeleteResult>;
    moveTask(taskId: string, projectId?: string | null): Promise<Task>;
    update(taskId: string, patch: TaskUpdatePatch): Promise<Task>;
    remove(taskId: string): Promise<{ removed: number }>;
    setParent(taskId: string, parentId: string | null): Promise<Task>;
    reorder(orderedIds: string[]): Promise<void>;
    complete(task: Task): Promise<Task>;
    setCompleted(task: Task, completed: boolean): Promise<Task>;
    refresh(options?: TaskWorkspaceRefreshOptions): Promise<IpcResult<TaskWorkspaceRefreshData>>;
  };
  ticktick: {
    login(
      clientId: string,
      clientSecret: string,
      region: 'ticktick' | 'dida365',
    ): Promise<AppSettings>;
    logout(): Promise<AppSettings>;
    listProjects(): Promise<Project[]>;
    listTasks(projectId?: string): Promise<Task[]>;
    status(): Promise<{ connected: boolean; region: 'ticktick' | 'dida365' }>;
  };
  cli: {
    detect(): Promise<CliDetectResult>;
    listProjects(): Promise<IpcResult<Project[]>>;
    listTasks(projectId?: string): Promise<IpcResult<Task[]>>;
    searchTasks(query: string): Promise<IpcResult<Task[]>>;
    diagnose(): Promise<IpcResult<CliDiagnoseResult>>;
    testCommand(command: string, timeoutMs: number): Promise<IpcResult<CliExecRecord>>;
    applyDidaDefaults(): Promise<IpcResult<TickTickCliConfig>>;
    getCurrentProvider(): Promise<CliProviderInfo>;
  };
  sessions: {
    list(limit?: number): Promise<FocusSession[]>;
    get(id: string): Promise<SessionDetail | null>;
    analytics(range: SessionAnalyticsRange): Promise<SessionAnalyticsResult>;
    delete(id: string): Promise<TimerSnapshot>;
    export(id: string, format: 'json' | 'csv' | 'markdown'): Promise<string>;
  };
  segments: {
    delete(id: string): Promise<SegmentDeleteResult>;
  };
  settings: {
    get(): Promise<AppSettings>;
    set(settings: Partial<AppSettings>): Promise<AppSettings>;
    setHotkey(
      key: HotkeyAction,
      accelerator: string,
    ): Promise<{ settings: AppSettings; registration: HotkeyRegistrationResult }>;
  };
  hotkey: {
    test(accelerator: string): Promise<boolean>;
    resetDefaults(): Promise<AppSettings>;
    status(): Promise<HotkeyRegistrationStatus>;
  };
  mini: {
    show(): void;
    hide(): void;
    toggle(): void;
    /** Show the mini window if needed and reassert its native topmost Z-order without focusing it. */
    bringToFront(): Promise<boolean>;
    collapse(): void;
    expand(): void;
    reset(): void;
    getConfig(): Promise<MiniWindowConfig>;
    setOpacity(opacity: number): void;
  };
  sync: {
    enqueueSegment(segmentId: string): Promise<SyncQueueItem>;
    enqueueSession(sessionId: string): Promise<SyncQueueItem>;
    list(): Promise<SyncQueueItem[]>;
    retry(id: string): Promise<void>;
    runPending(): Promise<RunPendingResult>;
    runPendingNow(): Promise<RunPendingResult>;
    resyncSegment(segmentId: string): Promise<ResyncSegmentResult>;
  };
  /** FocusLink ledger replication. This is intentionally separate from dida `sync`. */
  deviceSync: {
    status(): Promise<DeviceSyncStatus>;
    login(): Promise<DeviceSyncAccountLoginResult>;
    createPairingCode(): Promise<DeviceSyncNumericPairingOffer>;
    pollPairingCode(): Promise<DeviceSyncPairingPollResult>;
    approvePairingCode(code: string): Promise<DeviceSyncPairingApprovalResult>;
    redeemPairingCode(code: string): Promise<DeviceSyncAccountLoginResult>;
    listDevices(): Promise<DeviceSyncManagedDevice[]>;
    revokeDevice(deviceId: string): Promise<{ deviceId: string; revokedAt: number }>;
    logout(): Promise<DeviceSyncStatus>;
    syncNow(): Promise<DeviceSyncRunResult>;
  };
  tomatodo: {
    syncSegment(segmentId: string): Promise<TomatodoSyncSegmentResult>;
    syncSession(sessionId: string): Promise<TomatodoSyncSessionResult>;
    status(sessionId: string): Promise<TomatodoSyncStatus>;
    setSubject(
      segmentId: string,
      subject: TomatodoSubject | null,
    ): Promise<TomatodoSubjectSetResult>;
    setSubjects(
      segmentIds: string[],
      subject: TomatodoSubject | null,
    ): Promise<TomatodoSubjectSetResult>;
    /** 保存自定义记录标题；传 null 表示清除，记录名回落到学科名。 */
    setRecordName(segmentId: string, recordName: string | null): Promise<TomatodoSubjectSetResult>;
    /** 会话级：一次专注 = 一条记录，学科写入该会话全部片段。 */
    setSessionSubject(
      sessionId: string,
      subject: TomatodoSubject | null,
    ): Promise<TomatodoSubjectSetResult>;
    /** 会话级自定义记录标题；传 null 表示清除，记录名回落到学科名。 */
    setSessionRecordName(
      sessionId: string,
      recordName: string | null,
    ): Promise<TomatodoSubjectSetResult>;
    /** 删除该会话对应的番茄记录（本机 marker 清理；番茄客户端没有远端删除接口）。 */
    deleteRecord(sessionId: string): Promise<{ ok: boolean; deletedCount: number }>;
    uploadPending(): Promise<PendingTomatodoUploadResult>;
    pendingCount(): Promise<number>;
    pendingSummary(): Promise<TomatodoUploadQueueSummary>;
    bridgeStatus(): Promise<TomatodoBridgeStatus>;
    ensureBridge(): Promise<TomatodoBridgeStatus>;
  };
  window: {
    minimizeToTray(): void;
    minimize(): void;
    toggleMaximize(): void;
    setFullScreen(enabled: boolean): Promise<boolean>;
    close(): void;
    show(): void;
    quit(): void;
  };
  on<Channel extends keyof FocusLinkEventMap>(
    channel: Channel,
    callback: (...args: FocusLinkEventMap[Channel]) => void,
  ): () => void;
}
