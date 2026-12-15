import crypto from 'node:crypto';
import type { TaskSource, TimerSnapshot } from '@shared/types';
import {
  LIVE_FOCUS_COMMAND_PATH,
  LIVE_FOCUS_MAX_WAIT_MS,
  LIVE_FOCUS_PROTOCOL_VERSION,
  LIVE_FOCUS_SNAPSHOT_PATH,
  LIVE_FOCUS_WAIT_PATH,
  type LiveFocusAction,
  type LiveFocusAdoptSeed,
  type LiveFocusCommand,
  type LiveFocusCommandResponse,
  type LiveFocusSnapshot,
  type LiveFocusSnapshotResponse,
  type LiveFocusTaskContext,
  liveSegmentTask,
  liveSegmentTitle,
} from '@shared/sync/liveFocusProtocol';
import { normalizeDeviceSyncEndpoint } from '@shared/sync/deviceProtocol';
import { liveSegmentActiveElapsedMs } from '@shared/sync/liveFocusTime';
import { FINISHED_PRESENTATION_HOLD_MS } from '@shared/focus/bandMath';
import { predictTimerSnapshot } from '@shared/focus/timerPrediction';
import {
  liveSnapshotVersion,
  shouldAcceptLiveSnapshot,
  type LiveSnapshotVersion,
} from '@shared/sync/liveSnapshotPolicy';
import { logger } from '../logger.js';
import { deleteSession, getSession } from '../db/index.js';
import {
  getDeviceSyncRuntimeConnection,
  runDeviceSync,
  setDeviceSyncLiveTelemetry,
} from '../sync/deviceSyncService.js';
import type { SnapshotListener, TimerManager } from './manager.js';

const RECONNECT_DELAY_MS = 2_000;
const MAX_RECONNECT_DELAY_MS = 60_000;
const REQUEST_RETRY_DELAY_MS = 250;
const REQUEST_MAX_ATTEMPTS = 2;
const CONTROL_REQUEST_TIMEOUT_MS = 4_000;

type InteractiveTimerAction = 'start' | 'pause' | 'resume' | 'finish';

interface InteractiveTimerIntent {
  action: InteractiveTimerAction;
  task: LiveFocusTaskContext | null;
  taskId: string | null;
  taskSource: TaskSource | null;
  title: string | null;
  sessionId: string | null;
  segmentId: string | null;
  pauseId: string | null;
  resolve: (snapshot: TimerSnapshot) => void;
  reject: (error: unknown) => void;
  generation: number;
}

class LiveFocusHttpError extends Error {
  constructor(readonly status: number) {
    super(`实时同步服务返回 HTTP ${status}`);
    this.name = 'LiveFocusHttpError';
  }
}

export class FocusTimerController {
  private snapshot: TimerSnapshot;
  private liveRevision = 0;
  private clockOffsetMs = 0;
  private listeners = new Set<SnapshotListener>();
  private abortController: AbortController | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private generation = 0;
  private liveMode = false;
  private reconnectAttempt = 0;
  private acceptedLiveVersion: LiveSnapshotVersion | null = null;
  private liveConnectionKey: string | null = null;
  private pendingCommand: { key: string; promise: Promise<TimerSnapshot> } | null = null;
  private completionTimer: NodeJS.Timeout | null = null;
  /** Last snapshot the authority actually confirmed. Display predictions never replace it. */
  private confirmedSnapshot: TimerSnapshot | null = null;
  private interactiveQueue: InteractiveTimerIntent[] = [];
  private interactiveRunning = false;
  private interactiveDisplayOwned = false;
  private interactiveSendInProgress = false;
  /** 断网接管过的远端会话 id：重连时用它把远端残留的活动会话收口，避免幽灵计时器。 */
  private localizedSessionId: string | null = null;

  constructor(private readonly local: TimerManager) {
    this.snapshot = local.getSnapshot();
    local.onSnapshot((snapshot) => {
      if (this.liveMode) return;
      this.publish(snapshot);
      if (snapshot.state === 'idle' && getDeviceSyncRuntimeConnection()) {
        this.reloadConfiguration();
      }
    });
  }

  recover(): void {
    this.local.recover();
    this.reloadConfiguration();
  }

  reloadConfiguration(): void {
    // A confirmed remote running/paused session is the authoritative fact source. If the
    // connection is restarted (or briefly disappears), keep that lock instead of silently
    // exposing the idle local manager as a second timer.
    const preserveActiveLiveSession =
      this.liveMode && (this.snapshot.state === 'running' || this.snapshot.state === 'paused');
    this.generation += 1;
    this.stopLiveLoop();
    if (!preserveActiveLiveSession) this.liveMode = false;
    this.reconnectAttempt = 0;
    const connection = getDeviceSyncRuntimeConnection();
    const nextConnectionKey = connection
      ? `${normalizeDeviceSyncEndpoint(connection.endpoint)}\u0000${connection.accessToken}`
      : null;
    if (nextConnectionKey !== this.liveConnectionKey) {
      this.liveConnectionKey = nextConnectionKey;
      this.liveRevision = 0;
      this.acceptedLiveVersion = null;
    }
    if (!connection) {
      this.markLiveDisconnected();
      this.publish(preserveActiveLiveSession ? this.snapshot : this.local.getSnapshot());
      return;
    }
    // A local running/paused session is not a reason to stay private: refreshAndWait offers it
    // to the live authority with an adopt command so the phone sees the same active timer.
    void this.refreshAndWait(this.generation);
  }

  reconnect(): void {
    this.reloadConfiguration();
  }

  onSnapshot(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getSnapshot(): TimerSnapshot {
    return this.liveMode ? this.snapshot : this.local.getSnapshot();
  }

  /**
   * Display predictions are for immediate control feedback only. Read-only
   * projections (session list/detail/statistics) must use the last authority ACK
   * so an unconfirmed start never becomes a historical fact on the desktop.
   */
  getConfirmedSnapshot(): TimerSnapshot {
    return this.liveMode ? (this.confirmedSnapshot ?? this.snapshot) : this.local.getSnapshot();
  }

  /**
   * UI/tray/hotkey entry points. They publish a display prediction synchronously and
   * still resolve only after the authority ACK, so the caller keeps its normal
   * success/error feedback without making the interface wait for the network.
   * Automation and MCP keep using toggle()/stop() and wait for the authority directly.
   */
  toggleFromUi(): Promise<TimerSnapshot> {
    if (!this.isLiveEnabled()) return Promise.resolve(this.local.toggle());
    const state = this.snapshot.state;
    if (state === 'idle' || state === 'finished') {
      return this.enqueueInteractive('start', null, null, null);
    }
    if (state === 'running') return this.enqueueInteractive('pause', null, null, null);
    if (state === 'paused') return this.enqueueInteractive('resume', null, null, null);
    return Promise.resolve(this.snapshot);
  }

  pauseFromUi(): Promise<TimerSnapshot> {
    if (!this.isLiveEnabled()) return Promise.resolve(this.local.pause());
    if (this.snapshot.state !== 'running') return Promise.resolve(this.snapshot);
    return this.enqueueInteractive('pause', null, null, null);
  }

  resumeFromUi(): Promise<TimerSnapshot> {
    if (!this.isLiveEnabled()) return Promise.resolve(this.local.resume());
    if (this.snapshot.state !== 'paused') return Promise.resolve(this.snapshot);
    return this.enqueueInteractive('resume', null, null, null);
  }

  stopFromUi(): Promise<TimerSnapshot> {
    if (!this.isLiveEnabled()) return Promise.resolve(this.local.stop());
    if (this.snapshot.state !== 'running' && this.snapshot.state !== 'paused') {
      return Promise.resolve(this.snapshot);
    }
    return this.enqueueInteractive('finish', null, null, null);
  }

  startWithTaskFromUi(
    taskId: string,
    taskSource: TaskSource,
    taskTitle?: string,
  ): Promise<TimerSnapshot> {
    if (!this.isLiveEnabled()) {
      return Promise.resolve(this.local.startWithTask(taskId, taskSource, taskTitle));
    }
    if (this.snapshot.state === 'running' || this.snapshot.state === 'paused') {
      return Promise.reject(new Error('当前已有进行中的专注'));
    }
    return this.enqueueInteractive(
      'start',
      { taskId, taskSource, taskTitle: taskTitle ?? null },
      taskId,
      taskSource,
      taskTitle ?? null,
    );
  }

  /** Same shape as the existing action callbacks, used by the UI command path. */
  private enqueueInteractive(
    action: InteractiveTimerAction,
    task: LiveFocusTaskContext | null,
    taskId: string | null,
    taskSource: TaskSource | null,
    title: string | null = null,
  ): Promise<TimerSnapshot> {
    if (this.interactiveQueue.some((intent) => intent.action === 'finish')) {
      return Promise.reject(new Error('正在确认结束，请稍候'));
    }
    const now = Date.now();
    if (!this.confirmedSnapshot) this.confirmedSnapshot = this.snapshot;
    const ids = {
      sessionId: action === 'start' ? crypto.randomUUID() : null,
      segmentId: crypto.randomUUID(),
      pauseId: crypto.randomUUID(),
    };
    return new Promise<TimerSnapshot>((resolve, reject) => {
      const intent: InteractiveTimerIntent = {
        action,
        task,
        taskId,
        taskSource,
        title,
        sessionId: ids.sessionId,
        segmentId: ids.segmentId,
        pauseId: ids.pauseId,
        resolve,
        reject,
        generation: this.generation,
      };
      this.interactiveQueue.push(intent);
      this.interactiveDisplayOwned = true;
      const predicted = this.predictInteractiveIntent(this.snapshot, intent, now);
      this.snapshot = predicted;
      this.publish(predicted);
      void this.drainInteractiveQueue();
    });
  }

  private async drainInteractiveQueue(): Promise<void> {
    if (this.interactiveRunning) return;
    this.interactiveRunning = true;
    try {
      while (this.interactiveQueue.length > 0) {
        const intent = this.interactiveQueue[0];
        if (this.pendingCommand) {
          await this.pendingCommand.promise.catch(() => undefined);
        }
        if (intent.generation !== this.generation || !this.isLiveEnabled()) {
          this.failInteractiveQueue(intent, new Error('实时同步连接已变更，操作未执行'));
          break;
        }
        try {
          this.interactiveSendInProgress = true;
          const result = await this.send(intent.action, intent.task, null, {
            forcedSessionId: intent.sessionId ?? undefined,
            interactive: true,
          });
          this.interactiveSendInProgress = false;
          this.interactiveQueue.shift();
          if (intent.action === 'finish') {
            // completeLiveSession already published the held finished display.
            intent.resolve(result);
            if (this.interactiveQueue.length > 0) {
              for (const queued of this.interactiveQueue.splice(0)) {
                queued.reject(new Error('专注已结束，后续操作未执行'));
              }
            }
            break;
          }
          this.refreshInteractiveDisplay();
          intent.resolve(this.snapshot);
        } catch (error) {
          this.interactiveSendInProgress = false;
          this.handleInteractiveFailure(intent, error);
          break;
        }
      }
    } finally {
      this.interactiveRunning = false;
      if (this.interactiveQueue.length === 0) this.interactiveDisplayOwned = false;
    }
  }

  private handleInteractiveFailure(intent: InteractiveTimerIntent, error: unknown): void {
    const pending = this.interactiveQueue.splice(0);
    this.interactiveDisplayOwned = false;
    const confirmed = this.confirmedSnapshot ?? this.snapshot;
    const isCurrent = (candidate: InteractiveTimerIntent) => candidate === intent;
    const others = pending.filter((candidate) => !isCurrent(candidate));
    const rejectOthers = (reason: unknown) => {
      for (const candidate of others) candidate.reject(reason);
    };
    // A transport failure may still fall back to the local ledger; a semantic
    // rejection must only roll back and keep the authority as the single truth.
    this.snapshot = confirmed;
    if (intent.action === 'start') {
      try {
        const next = this.fallbackToLocalStart(error, () =>
          intent.taskId && intent.taskSource
            ? this.local.startWithTask(intent.taskId, intent.taskSource, intent.title ?? undefined)
            : this.local.toggle(),
        );
        rejectOthers(new Error('已切换本机计时，后续操作未执行，请重试'));
        intent.resolve(next);
      } catch (fallbackError) {
        this.snapshot = confirmed;
        this.publish(confirmed);
        rejectOthers(fallbackError);
        intent.reject(fallbackError);
      }
      return;
    }
    try {
      const next = this.localizeLiveSession(error, intent.action, () =>
        intent.action === 'pause'
          ? this.local.pause()
          : intent.action === 'resume'
            ? this.local.resume()
            : this.local.stop(),
      );
      rejectOthers(new Error('已切换本机计时，后续操作未执行，请重试'));
      intent.resolve(next);
    } catch (fallbackError) {
      this.snapshot = confirmed;
      this.publish(confirmed);
      rejectOthers(fallbackError);
      intent.reject(fallbackError);
    }
  }

  private failInteractiveQueue(intent: InteractiveTimerIntent, error: unknown): void {
    const pending = this.interactiveQueue.splice(0);
    this.interactiveDisplayOwned = false;
    for (const candidate of pending) candidate.reject(error);
    if (!pending.includes(intent)) intent.reject(error);
    const confirmed = this.confirmedSnapshot;
    if (confirmed) {
      this.snapshot = confirmed;
      this.publish(confirmed);
    }
  }

  private refreshInteractiveDisplay(): void {
    const confirmed = this.confirmedSnapshot ?? this.snapshot;
    let display = confirmed;
    for (const intent of this.interactiveQueue) {
      display = this.predictInteractiveIntent(display, intent, Date.now());
    }
    this.snapshot = display;
    this.publish(display);
  }

  private predictInteractiveIntent(
    base: TimerSnapshot,
    intent: InteractiveTimerIntent,
    now: number,
  ): TimerSnapshot {
    return predictTimerSnapshot(base, intent.action, {
      now,
      sessionId: intent.sessionId ?? undefined,
      segmentId: intent.segmentId ?? undefined,
      pauseId: intent.pauseId ?? undefined,
      task:
        intent.action === 'start' && intent.taskId && intent.taskSource
          ? {
              taskId: intent.taskId,
              taskSource: intent.taskSource,
              taskTitle: intent.title,
            }
          : null,
      title: intent.title,
    });
  }

  async toggle(): Promise<TimerSnapshot> {
    if (!this.isLiveEnabled()) return this.local.toggle();
    if (this.snapshot.state === 'idle') {
      try {
        return await this.send('start');
      } catch (error) {
        return this.fallbackToLocalStart(error, () => this.local.toggle());
      }
    }
    if (this.snapshot.state === 'running') {
      return this.sendOrLocalize('pause', () => this.local.pause());
    }
    if (this.snapshot.state === 'paused') {
      return this.sendOrLocalize('resume', () => this.local.resume());
    }
    return this.snapshot;
  }

  async pause(): Promise<TimerSnapshot> {
    return this.sendOrLocalize('pause', () => this.local.pause());
  }

  async resume(): Promise<TimerSnapshot> {
    return this.sendOrLocalize('resume', () => this.local.resume());
  }

  async stop(): Promise<TimerSnapshot> {
    return this.sendOrLocalize('finish', () => this.local.stop());
  }

  /**
   * 中止当前会话。实时模式下发真正的 abort 命令；本机模式没有独立的中止出口，
   * 仍走 stop 收尾，由调用方把账本状态标为 aborted。
   */
  async abortActive(): Promise<TimerSnapshot> {
    return this.sendOrLocalize('abort', () => this.local.stop());
  }

  async reset(): Promise<TimerSnapshot> {
    if (
      this.isLiveEnabled() &&
      (this.snapshot.state === 'running' || this.snapshot.state === 'paused')
    ) {
      return this.sendOrLocalize('abort', () => this.local.stop());
    }
    return this.isLiveEnabled() ? this.snapshot : this.local.reset();
  }

  /**
   * 实时命令的本地兜底边界。只有"服务不可达"这一类失败才允许降级到本机账本；
   * 语义拒绝（revision 冲突、云端无活动会话、鉴权被拒）必须原样上抛，
   * 否则会把真正的状态冲突伪装成操作成功。
   */
  private async sendOrLocalize(
    action: Exclude<LiveFocusAction, 'adopt'>,
    localAction: () => TimerSnapshot,
  ): Promise<TimerSnapshot> {
    if (!this.isLiveEnabled()) return localAction();
    try {
      return await this.send(action);
    } catch (error) {
      return this.localizeLiveSession(error, action, localAction);
    }
  }

  /**
   * 实时权威失联时，把它最后一份快照接管成本机账本再执行用户动作。
   * 接管沿用远端 id，重连后是同 id upsert，不会产生重复账本行。
   */
  private localizeLiveSession(
    error: unknown,
    action: Exclude<LiveFocusAction, 'adopt'>,
    localAction: () => TimerSnapshot,
  ): TimerSnapshot {
    if (!canLocalizeActiveLiveSession(error)) throw error;
    const liveSessionId = this.snapshot.sessionId;
    // 账本接管是能力边界而不是必成动作：实现缺席或拒绝接管时保留原始错误，
    // 让调用方看到真正的失联原因，而不是被一个实现细节替换掉。
    let adopted = false;
    try {
      adopted =
        typeof this.local.adoptFromSnapshot === 'function' &&
        this.local.adoptFromSnapshot(this.snapshot);
    } catch (adoptError) {
      logger.warn('liveFocus', 'local fallback adopt threw', {
        action,
        error: adoptError instanceof Error ? adoptError.message : String(adoptError),
      });
    }
    if (!adopted) {
      logger.warn('liveFocus', 'local fallback unavailable: nothing adoptable', {
        action,
        liveState: this.snapshot.state,
      });
      throw error;
    }
    // 先掐掉长轮询与重连，再切事实源：否则一条迟到的远端快照会把刚接管的本机状态盖掉。
    this.generation += 1;
    this.stopLiveLoop();
    this.liveMode = false;
    this.pendingCommand = null;
    this.localizedSessionId = liveSessionId;
    this.markLiveDisconnected();
    logger.warn('liveFocus', 'live command unavailable; continuing on local ledger', {
      action,
      sessionId: liveSessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    const next = localAction();
    this.publish(this.local.getSnapshot());
    return next;
  }

  async startWithTask(
    taskId: string,
    taskSource: TaskSource,
    taskTitle?: string,
  ): Promise<TimerSnapshot> {
    if (!this.isLiveEnabled()) return this.local.startWithTask(taskId, taskSource, taskTitle);
    try {
      return await this.send('start', { taskId, taskSource, taskTitle: taskTitle ?? null });
    } catch (error) {
      return this.fallbackToLocalStart(error, () =>
        this.local.startWithTask(taskId, taskSource, taskTitle),
      );
    }
  }

  private fallbackToLocalStart(error: unknown, startLocal: () => TimerSnapshot): TimerSnapshot {
    if (
      this.snapshot.state !== 'idle' ||
      this.local.getSnapshot().state !== 'idle' ||
      !isLocalStartFallbackFailure(error)
    ) {
      logger.warn('liveFocus', 'start command failed; local fallback not permitted', {
        error: error instanceof Error ? error : String(error),
        liveState: this.snapshot.state,
        localState: this.local.getSnapshot().state,
      });
      throw error;
    }
    // Cancel the old long-poll before changing fact sources. Otherwise a late
    // response from a dying service could overwrite the newly started local timer.
    this.generation += 1;
    this.stopLiveLoop();
    this.liveMode = false;
    this.markLiveDisconnected();
    this.publish(this.local.getSnapshot());
    logger.warn('liveFocus', 'start command unavailable; falling back to local timer', {
      error: error instanceof Error ? error : String(error),
      reason:
        error instanceof LiveFocusHttpError && (error.status === 401 || error.status === 403)
          ? 'credential-rejected'
          : error instanceof LiveFocusHttpError && error.status === 429
            ? 'rate-limited'
            : 'transport-unavailable',
    });
    return startLocal();
  }

  /**
   * Segment relinks are allowed mid-session: a live segment is owned by the authority, so the
   * change travels as a link-task command instead of a local write. The session default task is
   * still start-only (see linkSessionTask).
   */
  linkSegmentTask(...args: Parameters<TimerManager['linkSegmentTask']>): void | Promise<void> {
    const [segmentId, taskId, taskSource, taskTitle] = args;
    if (this.isLiveSegment(segmentId)) {
      return this.relinkLiveSegment(segmentId, {
        taskId,
        taskSource,
        taskTitle: taskTitle ?? null,
      });
    }
    this.local.linkSegmentTask(...args);
  }
  clearSegmentTask(...args: Parameters<TimerManager['clearSegmentTask']>): void | Promise<void> {
    const [segmentId] = args;
    if (this.isLiveSegment(segmentId)) {
      return this.relinkLiveSegment(segmentId, null);
    }
    this.local.clearSegmentTask(...args);
  }

  /** Resolves to void so the IPC surface keeps its declared Promise<void> shape. */
  private async relinkLiveSegment(
    segmentId: string,
    task: LiveFocusTaskContext | null,
  ): Promise<void> {
    await this.send('link-task', task, segmentId);
  }
  linkSessionTask(...args: Parameters<TimerManager['linkSessionTask']>): void {
    this.ensureNotLiveSession(args[0]);
    this.local.linkSessionTask(...args);
  }
  clearSessionDefaultTask(...args: Parameters<TimerManager['clearSessionDefaultTask']>): void {
    this.ensureNotLiveSession(args[0]);
    this.local.clearSessionDefaultTask(...args);
  }
  linkSegmentsBatch(...args: Parameters<TimerManager['linkSegmentsBatch']>): number {
    this.ensureNotLiveSession(args[0]);
    return this.local.linkSegmentsBatch(...args);
  }
  setSegmentTitle(...args: Parameters<TimerManager['setSegmentTitle']>): void {
    this.ensureNotLiveSession(args[0]);
    this.local.setSegmentTitle(...args);
  }
  mergeSegments(...args: Parameters<TimerManager['mergeSegments']>): void {
    this.local.mergeSegments(...args);
  }
  resetIfSession(id: string): boolean {
    return this.local.resetIfSession(id);
  }
  resetIfFinished(): void {
    this.local.resetIfFinished();
  }
  setSegmentBehavior(value: 'new-segment' | 'continue-segment'): void {
    this.local.setSegmentBehavior(value);
  }

  dispose(): void {
    this.generation += 1;
    this.stopLiveLoop();
    this.local.dispose();
  }

  private isLiveEnabled(): boolean {
    return this.liveMode;
  }

  /** True when the segment belongs to the authoritative live snapshot rather than the local DB. */
  private isLiveSegment(segmentId: string): boolean {
    if (!this.isLiveEnabled()) return false;
    return this.snapshot.segments.some((segment) => segment.id === segmentId);
  }

  private ensureNotLiveSession(id: string): void {
    if (this.isLiveEnabled() && this.snapshot.sessionId === id) {
      throw new Error('多端实时会话需在开始前选择任务；进行中不能修改关联');
    }
  }

  private send(
    action: Exclude<LiveFocusAction, 'adopt'>,
    task: LiveFocusTaskContext | null = null,
    segmentId: string | null = null,
    options: { forcedSessionId?: string; interactive?: boolean } = {},
  ): Promise<TimerSnapshot> {
    if (this.interactiveDisplayOwned && !options.interactive && !this.interactiveSendInProgress) {
      return Promise.reject(new Error('用户操作正在确认，请稍后重试'));
    }
    // Mouse, tray and global shortcuts share one command boundary. Repeated toggles
    // while awaiting the same ACK must not send multiple commands at one revision.
    const key = JSON.stringify([this.generation, this.snapshot.sessionId, action, task, segmentId]);
    if (this.pendingCommand) {
      if (this.pendingCommand.key === key && action !== 'link-task') {
        return this.pendingCommand.promise;
      }
      return Promise.reject(new Error('上一次操作正在确认，请稍后重试'));
    }
    const promise = this.sendCommand(action, task, segmentId, options.forcedSessionId).finally(
      () => {
        if (this.pendingCommand?.promise === promise) this.pendingCommand = null;
      },
    );
    this.pendingCommand = { key, promise };
    return promise;
  }

  private async sendCommand(
    action: Exclude<LiveFocusAction, 'adopt'>,
    task: LiveFocusTaskContext | null = null,
    segmentId: string | null = null,
    forcedSessionId?: string,
  ): Promise<TimerSnapshot> {
    const connection = getDeviceSyncRuntimeConnection();
    if (!connection) throw new Error('PC 实时专注未启用或连接配置不完整');
    const current = this.snapshot;
    const sessionId =
      action === 'start' ? (forcedSessionId ?? crypto.randomUUID()) : current.sessionId;
    if (!sessionId) throw new Error('当前没有可控制的实时专注');
    const base = {
      commandId: crypto.randomUUID(),
      expectedRevision: this.liveRevision,
      sessionId,
    };
    let command: LiveFocusCommand;
    if (action === 'start') {
      command = { ...base, action, title: task?.taskTitle ?? null, task };
    } else if (action === 'link-task') {
      if (!segmentId) throw new Error('缺少要修改的专注片段');
      command = { ...base, action, segmentId, task };
    } else {
      command = { ...base, action };
    }
    const generation = this.generation;
    const response = await this.request(LIVE_FOCUS_COMMAND_PATH, connection, {
      method: 'POST',
      body: JSON.stringify({
        protocolVersion: LIVE_FOCUS_PROTOCOL_VERSION,
        deviceId: connection.deviceId,
        command,
      }),
    }).catch((error: unknown) => {
      // 等待限流响应期间，长轮询可能已切换会话，不能把旧操作应用到新快照。
      if (
        error instanceof LiveFocusHttpError &&
        error.status === 429 &&
        (generation !== this.generation ||
          !this.isCurrentConnection(connection) ||
          base.expectedRevision !== this.liveRevision ||
          current.sessionId !== this.snapshot.sessionId)
      ) {
        throw new Error('实时专注状态已更新，请核对后重试');
      }
      throw error;
    });
    const value = (await response.json()) as LiveFocusSnapshotResponse & {
      ack: { status: string; errorCode: string | null; completedEntityId: string | null };
    };
    if (!this.isCurrentConnection(connection)) {
      throw new Error('实时同步连接已变更，旧响应已丢弃');
    }
    if (value.ack.status !== 'applied' && value.ack.status !== 'duplicate') {
      this.accept(value);
      throw new Error(this.commandError(value.ack.errorCode));
    }
    if ((action === 'finish' || action === 'abort') && value.ack.completedEntityId) {
      this.completeLiveSession(value, current, value.ack.completedEntityId, connection);
    } else {
      this.accept(value);
    }
    return this.snapshot;
  }

  private async refreshAndWait(generation: number): Promise<void> {
    const connection = getDeviceSyncRuntimeConnection();
    if (!connection || generation !== this.generation) return;
    try {
      // Do not switch the local fact source until the first authoritative snapshot
      // has been fetched and accepted. A configured-but-stopped loopback service must
      // never block the ordinary desktop timer.
      const initialController = new AbortController();
      this.abortController = initialController;
      const initial = (await (
        await this.request(LIVE_FOCUS_SNAPSHOT_PATH, connection, {}, initialController.signal)
      ).json()) as LiveFocusSnapshotResponse;
      if (generation !== this.generation || !this.isCurrentConnection(connection)) return;
      this.abortController = null;
      // 断网接管过的会话：重连时如果远端还挂着活动态，用本机账本收口远端，避免幽灵计时器。
      const reconciled = await this.reconcileLocalizedSession(initial, connection);
      if (generation !== this.generation || !this.isCurrentConnection(connection)) return;
      // 本机先开始的会话在配对/联网后交接给云端，避免手机端一直看到 idle。
      const handoff = await this.handoffLocalSession(reconciled, connection);
      if (generation !== this.generation || !this.isCurrentConnection(connection)) return;
      if (handoff === 'blocked') {
        this.markLiveDisconnected();
        this.publish(this.local.getSnapshot());
        throw new Error('云端已有另一条进行中的专注，本机会话暂不接入实时同步');
      }
      // Do not advertise live mode until the initial response has passed `accept`. If protocol
      // validation fails, the desktop remains on the local fact source and can still start.
      if (handoff) {
        const localSessionId = this.local.getSnapshot().sessionId;
        this.liveMode = true;
        try {
          if (!this.accept(handoff)) {
            this.liveMode = false;
            return;
          }
          if (localSessionId) this.releaseLocalSession(localSessionId);
          logger.info('liveFocus', 'local session handed off to live authority', {
            sessionId: localSessionId,
            liveRevision: this.liveRevision,
          });
        } catch (error) {
          this.liveMode = false;
          throw error;
        }
      } else {
        if (!this.accept(reconciled)) return;
        this.liveMode = true;
      }
      this.reconnectAttempt = 0;
      while (generation === this.generation && getDeviceSyncRuntimeConnection()) {
        const controller = new AbortController();
        this.abortController = controller;
        const query = `${LIVE_FOCUS_WAIT_PATH}?afterRevision=${this.liveRevision}&waitMs=${LIVE_FOCUS_MAX_WAIT_MS}`;
        const next = (await (
          await this.request(query, connection, {}, controller.signal)
        ).json()) as LiveFocusSnapshotResponse;
        if (generation !== this.generation || !this.isCurrentConnection(connection)) return;
        const previous = this.snapshot;
        if (
          next.snapshot.state === 'idle' &&
          previous.sessionId &&
          (previous.state === 'running' || previous.state === 'paused')
        ) {
          this.completeLiveSession(next, previous, previous.sessionId, connection);
        } else {
          this.accept(next);
        }
      }
    } catch (error) {
      if (
        generation !== this.generation ||
        (error instanceof DOMException && error.name === 'AbortError')
      )
        return;
      this.abortController = null;
      const wasUsingLiveMode = this.liveMode;
      // Keep active remote sessions authoritative; idle sessions can safely fall back offline.
      const canFallBackToLocal =
        wasUsingLiveMode &&
        this.snapshot.state === 'idle' &&
        this.local.getSnapshot().state === 'idle';
      if (canFallBackToLocal) this.liveMode = false;
      if (!wasUsingLiveMode || canFallBackToLocal) {
        // Initial handshakes are optional for the desktop timer. Keep the local
        // controller usable and expose the disconnected state in Settings instead
        // of routing every start click into a dead endpoint.
        this.publish(this.local.getSnapshot());
      }
      const delay = this.nextReconnectDelay();
      logger.warn('liveFocus', 'live connection lost; retry scheduled', {
        error: error instanceof Error ? error.message : String(error),
        retryInMs: delay,
        liveMode: this.liveMode,
      });
      this.markLiveDisconnected();
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        void this.refreshAndWait(generation);
      }, delay);
      this.reconnectTimer.unref?.();
    }
  }

  private isCurrentConnection(connection: { endpoint: string; accessToken: string }): boolean {
    const current = getDeviceSyncRuntimeConnection();
    if (!current) return false;
    return (
      normalizeDeviceSyncEndpoint(current.endpoint) ===
        normalizeDeviceSyncEndpoint(connection.endpoint) &&
      current.accessToken === connection.accessToken
    );
  }

  private completeLiveSession(
    value: LiveFocusSnapshotResponse,
    previous: TimerSnapshot,
    sessionId: string,
    connection: { endpoint: string; accessToken: string },
  ): void {
    if (!this.accept(value, false)) return;
    // An interactive finish already showed the user the finished screen. Keep that
    // frozen display while the completed ledger imports instead of flashing an
    // empty idle frame and restoring it a moment later.
    const heldFinish =
      previous.pendingAction === 'finish' && previous.state === 'finished' ? previous : null;
    const generation = this.generation;
    const revision = value.snapshot.revision;
    if (heldFinish) {
      this.publish({
        ...heldFinish,
        state: 'finished',
        sessionId,
        pendingAction: undefined,
        ledgerImportPending: !getSession(sessionId),
      });
    } else {
      this.publish({
        ...this.toTimerSnapshot(value.snapshot, Date.now()),
        ledgerImportPending: !getSession(sessionId),
      });
    }
    // The authority has confirmed the end. Ledger import is background work and
    // cannot hold the control console, its command lock or the long-poll loop.
    void (async () => {
      try {
        await runDeviceSync();
      } catch {
        logger.warn('liveFocus', 'completion confirmed; ledger sync pending', { sessionId });
      }
      if (
        generation !== this.generation ||
        !this.isCurrentConnection(connection) ||
        this.liveRevision !== revision ||
        (heldFinish ? this.snapshot.state !== 'finished' : this.snapshot.state !== 'idle')
      )
        return;
      const imported = getSession(sessionId);
      if (!imported) return;
      if (imported.status !== 'finished') {
        if (!heldFinish) this.publish(this.toTimerSnapshot(value.snapshot, Date.now()));
        return;
      }
      this.publish({
        ...(heldFinish ?? previous),
        state: 'finished',
        sessionId,
        pendingAction: undefined,
        ledgerImportPending: false,
      });
      if (this.completionTimer) clearTimeout(this.completionTimer);
      this.completionTimer = setTimeout(() => {
        this.completionTimer = null;
        if (
          generation === this.generation &&
          this.liveRevision === revision &&
          this.snapshot.state === 'finished' &&
          this.snapshot.sessionId === sessionId
        ) {
          this.publish(this.toTimerSnapshot(value.snapshot, Date.now()));
        }
      }, FINISHED_PRESENTATION_HOLD_MS);
    })().catch((error) =>
      logger.warn('liveFocus', 'ledger import follow-up failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }

  /**
   * 把本机先开始、云端还没见过的会话交给实时权威。
   * - 云端已有同 id 活动会话：崩溃恢复，直接沿用。
   * - 云端 idle：用 adopt 上传完整时间线，之后由服务端外推时长。
   * - 云端已有别的活动会话：保留本机会话，等它收口后再试。
   */
  private async handoffLocalSession(
    response: LiveFocusSnapshotResponse,
    connection: { endpoint: string; accessToken: string; deviceId: string },
  ): Promise<LiveFocusSnapshotResponse | 'blocked' | null> {
    if (this.liveMode) return null;
    const localSnapshot = this.local.getSnapshot();
    if (localSnapshot.state !== 'running' && localSnapshot.state !== 'paused') return null;
    if (!localSnapshot.sessionId) return null;
    const remote = response.snapshot;
    if (remote.session) {
      if (remote.session.id === localSnapshot.sessionId) return response;
      return 'blocked';
    }
    const seed = this.buildAdoptSeed(localSnapshot);
    if (!seed) {
      logger.warn('liveFocus', 'local session cannot be handed off: inconsistent timeline', {
        sessionId: localSnapshot.sessionId,
      });
      // 本机仍有活动计时，绝不能退回远端 idle 快照：那会把真实计时藏起来，
      // 让用户以为已经结束，同时本机计时还在后台继续。
      return 'blocked';
    }
    const command: LiveFocusCommand = {
      commandId: crypto.randomUUID(),
      expectedRevision: response.snapshot.revision,
      sessionId: localSnapshot.sessionId,
      action: 'adopt',
      session: seed,
    };
    const acked = (await (
      await this.request(LIVE_FOCUS_COMMAND_PATH, connection, {
        method: 'POST',
        body: JSON.stringify({
          protocolVersion: LIVE_FOCUS_PROTOCOL_VERSION,
          deviceId: connection.deviceId,
          command,
        }),
      })
    ).json()) as LiveFocusCommandResponse;
    if (acked.ack.status !== 'applied' && acked.ack.status !== 'duplicate') {
      logger.warn('liveFocus', 'local session handoff rejected', {
        sessionId: localSnapshot.sessionId,
        code: acked.ack.errorCode,
      });
      throw new Error(this.commandError(acked.ack.errorCode));
    }
    if (acked.snapshot.state === 'idle' || acked.snapshot.session?.id !== localSnapshot.sessionId) {
      throw new Error('实时同步未确认本机会话，保留本机计时');
    }
    return acked;
  }

  /** 从本机快照构造 adopt 种子；时间线不自洽时返回 null，绝不猜一个账本。 */
  private buildAdoptSeed(snapshot: TimerSnapshot): LiveFocusAdoptSeed | null {
    if ((snapshot.state !== 'running' && snapshot.state !== 'paused') || !snapshot.sessionId) {
      return null;
    }
    const lastSegment = snapshot.segments.at(-1);
    if (!lastSegment) return null;
    const openPause = snapshot.pauseEvents.find((pause) => pause.pauseEndedAt === null);
    if (snapshot.state === 'running' && openPause) return null;
    if (snapshot.state === 'paused' && !openPause) return null;
    if (snapshot.state === 'running' && lastSegment.endedAt !== null) return null;
    if (snapshot.pauseEvents.some((pause) => !pause.segmentId)) return null;
    // 本机 pause 只写 pause_events，当前 segment 要等到 resume 才关闭；交接时必须
    // 用暂停起点把最后一段收口，否则服务端会把暂停时间也算成专注时间。
    const lastSegmentEndedAt =
      snapshot.state === 'paused'
        ? (lastSegment.endedAt ?? openPause?.pauseStartedAt ?? null)
        : lastSegment.endedAt;
    if (snapshot.state === 'paused') {
      if (openPause?.segmentId !== lastSegment.id) return null;
      if (lastSegmentEndedAt === null) return null;
      if (openPause && openPause.pauseStartedAt !== lastSegmentEndedAt) return null;
    }
    const session = getSession(snapshot.sessionId);
    const sessionTask =
      session?.defaultTaskId && session.defaultTaskSource
        ? {
            taskId: session.defaultTaskId,
            taskSource: session.defaultTaskSource,
            taskTitle: session.defaultTaskTitle ?? null,
          }
        : null;
    const segmentTask = (segment: TimerSnapshot['segments'][number]) =>
      segment.taskId && segment.taskSource
        ? {
            taskId: segment.taskId,
            taskSource: segment.taskSource,
            taskTitle: segment.taskTitle ?? segment.title ?? null,
          }
        : sessionTask
          ? undefined
          : null;
    const clientNow = Date.now();
    return {
      id: snapshot.sessionId,
      title: session?.title ?? snapshot.sessionDefaultTaskTitle ?? null,
      state: snapshot.state,
      startedAt: session?.startedAt ?? snapshot.segments[0].startedAt,
      clientNow,
      segments: snapshot.segments.map((segment) => ({
        id: segment.id,
        startedAt: segment.startedAt,
        endedAt: segment === lastSegment ? lastSegmentEndedAt : segment.endedAt,
        task: segmentTask(segment),
      })),
      pauses: snapshot.pauseEvents.map((pause) => ({
        id: pause.id,
        segmentId: pause.segmentId!,
        startedAt: pause.pauseStartedAt,
        endedAt: pause.pauseEndedAt,
      })),
      task: sessionTask,
    };
  }

  /** 交接成功后本机只保留历史，不再持有同一条活动账本。 */
  private releaseLocalSession(sessionId: string): void {
    try {
      deleteSession(sessionId);
    } catch (error) {
      logger.warn('liveFocus', 'handoff completed but local session row could not be removed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      this.local.reset();
    } catch (error) {
      logger.warn('liveFocus', 'handoff completed but local timer reset failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    this.localizedSessionId = null;
  }

  /**
   * 收口远端残留的活动会话。两类事实都要以本机已结束的账本为准：
   * 1. 断网接管过、内存里还留着 localizedSessionId 的会话；
   * 2. 本机同 id 会话已经结束，但远端还挂着——例如断网收口后应用重启，内存标记丢失。
   * 第二类绝不能被 accept 成运行中快照，否则 58 分钟的账会变成断线期间服务端空转的两小时。
   * 收口失败时抛出，让调用方留在本机事实源，而不是展示幽灵计时器。
   */
  private async reconcileLocalizedSession(
    response: LiveFocusSnapshotResponse,
    connection: { endpoint: string; accessToken: string; deviceId: string },
  ): Promise<LiveFocusSnapshotResponse> {
    const active = response.snapshot.session;
    if (!active || response.snapshot.state === 'idle') {
      this.localizedSessionId = null;
      return response;
    }
    const marked = this.localizedSessionId === active.id;
    if (this.localizedSessionId && !marked) this.localizedSessionId = null;
    const localSession = getSession(active.id);
    const locallyFinished =
      !!localSession &&
      (localSession.status === 'finished' ||
        localSession.status === 'aborted' ||
        localSession.endedAt !== null);
    if (!marked && !locallyFinished) return response;
    const sessionId = active.id;
    try {
      const command: LiveFocusCommand = {
        commandId: crypto.randomUUID(),
        expectedRevision: response.snapshot.revision,
        sessionId,
        action: 'abort',
      };
      const acked = (await (
        await this.request(LIVE_FOCUS_COMMAND_PATH, connection, {
          method: 'POST',
          body: JSON.stringify({
            protocolVersion: LIVE_FOCUS_PROTOCOL_VERSION,
            deviceId: connection.deviceId,
            command,
          }),
        })
      ).json()) as LiveFocusCommandResponse;
      if (acked.ack.status !== 'applied' && acked.ack.status !== 'duplicate') {
        logger.warn('liveFocus', 'stale remote session reconcile rejected', {
          sessionId,
          code: acked.ack.errorCode,
        });
        if (locallyFinished) throw new Error('stale remote session reconcile rejected');
        return response;
      }
      if (acked.snapshot.state !== 'idle' && acked.snapshot.session?.id === sessionId) {
        // abort 已 ack 却仍返回同一条活动会话：停止向用户展示它，等下一轮重试。
        logger.warn('liveFocus', 'remote session still active after reconcile ack', { sessionId });
        if (locallyFinished) throw new Error('remote session still active after reconcile');
      }
      this.localizedSessionId = null;
      logger.warn(
        'liveFocus',
        locallyFinished
          ? 'stale remote session closed after local finish'
          : 'stale remote session closed after offline finish',
        { sessionId },
      );
      return acked;
    } catch (error) {
      // 本地已结束的会话无法收口时保留标记并抛错：下一次重连再试，期间只展示本机账本。
      logger.warn('liveFocus', 'stale remote session reconcile deferred', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (locallyFinished) throw error;
      return response;
    }
  }

  private nextReconnectDelay(): number {
    const delay = Math.min(
      RECONNECT_DELAY_MS * 2 ** Math.min(this.reconnectAttempt, 5),
      MAX_RECONNECT_DELAY_MS,
    );
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 6);
    return delay;
  }

  private markLiveDisconnected(): void {
    setDeviceSyncLiveTelemetry({
      liveConnected: false,
      liveRevision: this.liveRevision > 0 ? this.liveRevision : null,
      liveState: 'disconnected',
    });
  }

  private accept(response: LiveFocusSnapshotResponse, publish = true): boolean {
    if (response.protocolVersion !== LIVE_FOCUS_PROTOCOL_VERSION)
      throw new Error('实时协议版本不兼容');
    const incomingVersion = liveSnapshotVersion(response);
    if (!shouldAcceptLiveSnapshot(this.acceptedLiveVersion, incomingVersion)) {
      logger.warn('liveFocus', 'ignored stale or inconsistent live snapshot', {
        currentRevision: this.acceptedLiveVersion?.revision ?? null,
        incomingRevision: incomingVersion.revision,
      });
      return false;
    }
    this.acceptedLiveVersion = incomingVersion;
    const observedAt = Date.now();
    this.clockOffsetMs = observedAt - response.serverTime;
    this.liveRevision = response.snapshot.revision;
    const confirmed = this.toTimerSnapshot(response.snapshot, observedAt);
    this.confirmedSnapshot = confirmed;
    // Interactive commands own the display until their queue settles; an ACK or a
    // long-poll update must land in the confirmed baseline without flickering the UI.
    if (publish && !this.interactiveDisplayOwned) this.publish(confirmed);
    setDeviceSyncLiveTelemetry({
      liveConnected: true,
      liveRevision: this.liveRevision,
      liveState: response.snapshot.state,
    });
    return true;
  }

  private toTimerSnapshot(snapshot: LiveFocusSnapshot, observedAt: number): TimerSnapshot {
    const session = snapshot.session;
    if (!session) return idleSnapshot(observedAt);
    const local = (timestamp: number | null) =>
      timestamp === null ? null : timestamp + this.clockOffsetMs;
    const closedPauseMs = session.pauses.reduce(
      (sum, pause) => sum + (pause.endedAt === null ? 0 : pause.endedAt - pause.startedAt),
      0,
    );
    const sessionTask = session.task ?? null;
    const lastSegment = session.segments.at(-1) ?? null;
    const currentTask = lastSegment ? liveSegmentTask(lastSegment, sessionTask) : sessionTask;
    return {
      state: session.state,
      sessionId: session.id,
      currentSegmentId: session.state === 'running' ? (lastSegment?.id ?? null) : null,
      currentTaskId: currentTask?.taskId ?? null,
      currentTaskTitle: lastSegment
        ? liveSegmentTitle(lastSegment, sessionTask, session.title)
        : (sessionTask?.taskTitle ?? session.title),
      currentTaskSource: currentTask?.taskSource ?? null,
      sessionDefaultTaskId: session.task?.taskId ?? null,
      sessionDefaultTaskTitle: session.task?.taskTitle ?? null,
      activeElapsedMs: session.activeElapsedMs,
      pauseElapsedMs: closedPauseMs,
      wallElapsedMs: session.wallElapsedMs,
      currentPauseStartedAt: local(session.currentPauseStartedAt),
      segments: session.segments.map((segment) => {
        const task = liveSegmentTask(segment, sessionTask);
        return {
          id: segment.id,
          taskId: task?.taskId ?? null,
          taskTitle: task?.taskTitle ?? null,
          taskSource: task?.taskSource ?? null,
          title: liveSegmentTitle(segment, sessionTask, session.title),
          startedAt: local(segment.startedAt)!,
          endedAt: local(segment.endedAt),
          activeElapsedMs: liveSegmentActiveElapsedMs(
            segment,
            session.pauses,
            observedAt - this.clockOffsetMs,
          ),
        };
      }),
      pauseEvents: session.pauses.map((pause) => ({
        id: pause.id,
        segmentId: pause.segmentId,
        pauseStartedAt: local(pause.startedAt)!,
        pauseEndedAt: local(pause.endedAt),
        durationMs: pause.endedAt === null ? 0 : pause.endedAt - pause.startedAt,
        isCurrent: pause.endedAt === null,
      })),
      lastTick: observedAt,
    };
  }

  private publish(snapshot: TimerSnapshot): void {
    this.snapshot = snapshot;
    this.listeners.forEach((listener) => listener(snapshot));
    this.restartTick(snapshot.state === 'running');
  }

  private restartTick(running: boolean): void {
    if (!running) {
      if (this.tickTimer) clearInterval(this.tickTimer);
      this.tickTimer = null;
      return;
    }
    if (!this.tickTimer) {
      this.tickTimer = setInterval(
        () => this.listeners.forEach((listener) => listener(this.snapshot)),
        1_000,
      );
    }
  }

  private stopLiveLoop(): void {
    if (this.completionTimer) clearTimeout(this.completionTimer);
    this.completionTimer = null;
    this.abortController?.abort();
    this.abortController = null;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.restartTick(false);
  }

  private async request(
    path: string,
    connection: { endpoint: string; accessToken: string },
    init: { method?: string; body?: string } = {},
    signal?: AbortSignal,
  ): Promise<Response> {
    const endpoint = normalizeDeviceSyncEndpoint(connection.endpoint);
    const url = `${endpoint}${path}`;
    const requestInit: RequestInit = {
      method: init.method ?? 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${connection.accessToken}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body,
      signal: AbortSignal.any([
        ...(signal ? [signal] : []),
        AbortSignal.timeout(
          path.startsWith(LIVE_FOCUS_WAIT_PATH)
            ? LIVE_FOCUS_MAX_WAIT_MS + 5_000
            : CONTROL_REQUEST_TIMEOUT_MS,
        ),
      ]),
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    };
    let response: Response | null = null;
    for (let attempt = 1; attempt <= REQUEST_MAX_ATTEMPTS; attempt += 1) {
      try {
        response = await fetch(url, requestInit);
        break;
      } catch (error) {
        if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
          throw error;
        }
        if (requestInit.signal?.aborted) {
          throw new Error('实时同步请求超时，操作尚未确认；请检查连接后重试');
        }
        if (attempt < REQUEST_MAX_ATTEMPTS) {
          await waitForRetry(signal);
          continue;
        }
        const reason = error instanceof Error ? error.message : String(error);
        const suffix = reason && reason !== 'fetch failed' ? `：${reason}` : '';
        throw new Error(`无法连接实时同步服务（${url}）${suffix}，请检查服务是否启动、地址或网络`);
      }
    }
    if (!response) throw new Error(`实时同步请求未返回响应（${url}）`);
    if (!response.ok) throw new LiveFocusHttpError(response.status);
    return response;
  }

  private commandError(code: string | null): string {
    if (code === 'revision_conflict')
      return '本次操作未执行：云端 revision 已变化，请确认当前状态后重试';
    if (code === 'active_session_exists') return '本次操作未执行：云端已有进行中的专注';
    if (code === 'no_active_session') return '本次操作未执行：云端当前没有活动专注';
    if (code === 'segment_not_found') return '本次操作未执行：要修改的专注片段已不存在';
    if (code === 'session_mismatch') return '本次操作未执行：云端活动专注已更换';
    return `实时专注命令未确认${code ? `（${code}）` : ''}`;
  }
}

function waitForRetry(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('The operation was aborted.', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, REQUEST_RETRY_DELAY_MS);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function isTransportFailure(error: unknown): boolean {
  if (error instanceof TypeError && /fetch failed|network error|连接被拒绝/i.test(error.message)) {
    return true;
  }
  return (
    error instanceof Error &&
    /fetch failed|network error|无法连接实时同步服务|连接被拒绝/i.test(error.message)
  );
}

function isLocalStartFallbackFailure(error: unknown): boolean {
  return (
    isTransportFailure(error) ||
    (error instanceof LiveFocusHttpError && [401, 403, 429].includes(error.status))
  );
}

/**
 * 能不能把一条进行中的实时会话降级到本机账本。
 * - 传输层失败 / 控制请求超时：服务不可达或结果未知，本地接管是唯一可行路径。
 * - 401/403：凭据被拒，实时通道对本机不可用，用户在断网态也必须能结束专注。
 * - 429：实时服务限流时沿用断线接管，不重复投递命令，也不伪造远端确认。
 * - 其它（HTTP 4xx 语义拒绝、ack conflict/rejected）保持上抛，让冲突可见。
 */
function canLocalizeActiveLiveSession(error: unknown): boolean {
  if (isLocalStartFallbackFailure(error)) return true;
  return error instanceof Error && /实时同步请求超时/.test(error.message);
}

function idleSnapshot(now: number): TimerSnapshot {
  return {
    state: 'idle',
    sessionId: null,
    currentSegmentId: null,
    currentTaskId: null,
    currentTaskTitle: null,
    currentTaskSource: null,
    sessionDefaultTaskId: null,
    sessionDefaultTaskTitle: null,
    activeElapsedMs: 0,
    pauseElapsedMs: 0,
    wallElapsedMs: 0,
    currentPauseStartedAt: null,
    segments: [],
    pauseEvents: [],
    lastTick: now,
  };
}
