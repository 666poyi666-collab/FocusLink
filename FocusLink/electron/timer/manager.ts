// TimerManager - 计时器核心管理器
// 实现 Session + Segment + Pause Event 三时间账本
//
// 关键不变量：
//   activeElapsedMs = 真正专注时间（不含暂停）
//   pauseElapsedMs  = 暂停总时间
//   wallElapsedMs   = now - session.startedAt （自然总跨度）
//   running 时 activeElapsed 持续增加；paused 时不再增加
//
// 持久化策略：
//   - 状态转换立即写库（session/segment/pause）
//   - 每 1s tick 更新内存快照并推送给渲染进程
//   - 每 5s 持久化 activeElapsedMs 快照到 segment + app_meta(lastTick)
//   - 崩溃恢复时：若存在 active session，按 lastTick 与当前时间重算
import crypto from 'node:crypto';
import { logger } from '../logger.js';
import {
  getActiveSession,
  insertSession,
  updateSession,
  getSession,
  insertSegment,
  updateSegment,
  listSegments,
  getSegment,
  insertPause,
  updatePause,
  getOpenPause,
  listPauses,
  deleteSegment,
  reassignPausesToSegment,
  getMeta,
  setMeta,
  getDb,
} from '../db/index.js';
import { noteRecordMutated } from '../automation/recordVersioning.js';
import { transition, getToggleEvent } from './stateMachine.js';
import { FINISHED_PRESENTATION_HOLD_MS } from '@shared/focus/bandMath';
import {
  DEFAULT_IDLE_AUTO_PAUSE_SECONDS,
  FocusSegmentTooLongError,
  IDLE_CHECK_INTERVAL_MS,
  IDLE_PAUSE_REASON,
  normalizeIdleAutoPauseSeconds,
} from '@shared/focus/focusTimeLimits';
import type {
  TimerState,
  TimerSnapshot,
  FocusSession,
  FocusSegment,
  PauseEvent,
  PauseEventSummary,
  SegmentSummary,
  TaskSource,
} from '@shared/types';

const TICK_INTERVAL_MS = 1000;
const PERSIST_INTERVAL_MS = 5000;
const META_LAST_TICK = 'timer.lastTick';
const META_LAST_STATE = 'timer.lastState';
const META_LAST_SEGMENT = 'timer.lastSegmentId';

export type SnapshotListener = (snapshot: TimerSnapshot) => void;

export interface TimerManagerOptions {
  /** 空闲自动暂停阈值（秒）；缺省用共享常量 10 分钟。 */
  idleAutoPauseSeconds?: number;
  /**
   * 读取系统空闲秒数。Electron 主进程注入 powerMonitor.getSystemIdleTime；
   * 纯 Node 测试不注入时返回 0，让空闲保护永远不误触。
   */
  getIdleSeconds?: () => number;
}

export class TimerManager {
  private state: TimerState = 'idle';
  private session: FocusSession | null = null;
  private currentSegment: FocusSegment | null = null;
  private currentPause: PauseEvent | null = null;
  /** 当前 segment 自上次持久化以来已累计的活跃毫秒（增量） */
  private activeElapsedMs = 0;
  /** 当前 segment 开始时的累计 activeElapsedMs 基准。
   *  segment 的独立时长 = this.activeElapsedMs - this.currentSegmentActiveBaseMs。
   *  这样 resume 创建新 segment 时，新 segment 从 0 开始计时，
   *  而不是错误地继承整个 session 的累计值。 */
  private currentSegmentActiveBaseMs = 0;
  private pauseElapsedMs = 0;
  /** 上一次 tick 的时间戳，用于增量计算 */
  private lastTick = 0;
  private tickTimer: NodeJS.Timeout | null = null;
  private persistTimer: NodeJS.Timeout | null = null;
  private idleCheckTimer: NodeJS.Timeout | null = null;
  private resetTimeout: NodeJS.Timeout | null = null;
  private listeners = new Set<SnapshotListener>();
  private idleAutoPauseSeconds = DEFAULT_IDLE_AUTO_PAUSE_SECONDS;
  private readonly getIdleSeconds: () => number;

  constructor(options: TimerManagerOptions = {}) {
    this.idleAutoPauseSeconds = normalizeIdleAutoPauseSeconds(options.idleAutoPauseSeconds);
    this.getIdleSeconds = options.getIdleSeconds ?? (() => 0);
  }

  /** 设置页改阈值后立即生效；运行中的下一次检查就用新值。 */
  setIdleAutoPauseSeconds(value: number): void {
    this.idleAutoPauseSeconds = normalizeIdleAutoPauseSeconds(value);
  }

  getIdleAutoPauseSeconds(): number {
    return this.idleAutoPauseSeconds;
  }

  setSegmentBehavior(_b: 'new-segment' | 'continue-segment'): void {
    // ????????? resume ???? segment????????????
  }

  onSnapshot(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    const snap = this.getSnapshot();
    this.listeners.forEach((l) => l(snap));
  }

  // ============ 启动 / 恢复 ============

  /** 程序启动时调用，从 DB 恢复状态 */
  recover(): void {
    const active = getActiveSession();
    if (!active) {
      logger.info('timer', 'no active session to recover');
      return;
    }
    this.session = active;
    const segments = listSegments(active.id);
    const lastSegment = segments[segments.length - 1] ?? null;

    const openPause = getOpenPause(active.id);
    const lastTickStr = getMeta(META_LAST_TICK);
    const lastState = getMeta(META_LAST_STATE) ?? 'running';
    const lastTick = lastTickStr ? Number(lastTickStr) : 0;

    if (openPause) {
      // 恢复为暂停状态
      this.currentPause = openPause;
      this.currentSegment = lastSegment;
      this.activeElapsedMs = active.activeElapsedMs;
      // 反推当前 segment 基准：累计 active - 当前 segment 已结算的独立时长
      this.currentSegmentActiveBaseMs = Math.max(
        0,
        this.activeElapsedMs - (lastSegment?.activeElapsedMs ?? 0),
      );
      this.pauseElapsedMs = active.pauseElapsedMs;
      this.state = 'paused';
      logger.info('timer', 'recovered as paused', { sessionId: active.id });
    } else if (lastState === 'running' && lastSegment && lastTick > 0) {
      // 重启前在 running：根据 lastTick 重算
      this.currentSegment = lastSegment;
      this.activeElapsedMs = active.activeElapsedMs;
      // 反推当前 segment 基准：累计 active - 当前 segment 已结算的独立时长
      this.currentSegmentActiveBaseMs = Math.max(
        0,
        this.activeElapsedMs - (lastSegment?.activeElapsedMs ?? 0),
      );
      this.pauseElapsedMs = active.pauseElapsedMs;
      const now = Date.now();
      const delta = Math.max(0, now - lastTick);
      const thresholdMs = this.idleAutoPauseSeconds * 1000;
      if (delta > thresholdMs) {
        // 睡眠/关机或进程被杀后重启：断档超过空闲阈值就不是专注。
        // 只补记阈值以内的部分（用户离开前的最后一段仍算专注），剩余时间转成空闲暂停，
        // 绝不能让 "now - lastTick" 整段进入 activeElapsedMs。
        const idleStartedAt = lastTick + thresholdMs;
        this.activeElapsedMs += thresholdMs;
        this.lastTick = now;
        this.state = 'paused';
        let segmentPersisted = true;
        try {
          this.closeSegment(idleStartedAt);
        } catch (error) {
          segmentPersisted = false;
          logger.error('timer', 'recovery segment write rejected by duration guard', {
            sessionId: active.id,
            segmentId: lastSegment.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (this.session && this.currentSegment) {
          const pause: PauseEvent = {
            id: crypto.randomUUID(),
            sessionId: this.session.id,
            segmentId: this.currentSegment.id,
            pauseStartedAt: idleStartedAt,
            pauseEndedAt: null,
            durationMs: 0,
            reason: IDLE_PAUSE_REASON,
            createdAt: now,
            updatedAt: now,
          };
          insertPause(pause);
          this.currentPause = pause;
        }
        if (segmentPersisted) {
          try {
            this.persistSnapshot();
          } catch (error) {
            logger.error('timer', 'recovery snapshot write failed', {
              sessionId: active.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        logger.warn('timer', 'recovered after idle gap; capped focus and paused', {
          sessionId: active.id,
          gapMs: delta,
          countedMs: thresholdMs,
          idleStartedAt,
          thresholdSeconds: this.idleAutoPauseSeconds,
        });
      } else {
        this.activeElapsedMs += delta;
        this.lastTick = now;
        this.state = 'running';
        logger.info('timer', 'recovered as running, recalculated', {
          sessionId: active.id,
          deltaMs: delta,
        });
        this.startTick();
      }
    } else {
      // 未知状态，保守处理为 finished
      logger.warn('timer', 'unclear recovery state, finishing session', { sessionId: active.id });
      const now = Date.now();
      const recoveredEnd = Math.max(active.startedAt, lastTick > 0 ? lastTick : now);
      if (lastSegment && lastSegment.endedAt == null) {
        lastSegment.endedAt = Math.max(lastSegment.startedAt, recoveredEnd);
        lastSegment.updatedAt = now;
        updateSegment(lastSegment);
      }
      active.status = 'finished';
      active.endedAt = recoveredEnd;
      active.wallElapsedMs = Math.max(active.wallElapsedMs, recoveredEnd - active.startedAt);
      active.updatedAt = now;
      updateSession(active);
      this.session = null;
      this.currentSegment = null;
      this.currentPause = null;
      this.activeElapsedMs = 0;
      this.pauseElapsedMs = 0;
      this.lastTick = 0;
      this.state = 'idle';
      this.clearMeta();
      this.emit();
      return;
    }
    this.emit();
  }

  /**
   * 断网接管实时会话：实时权威不可达时，把它最后一份快照落成本机真实账本行，
   * 让计时器在本机继续可暂停/继续/结束，而不是把用户锁死在"操作尚未确认"上。
   *
   * 不变量：sessionId / segmentId / pauseId 全部沿用远端 id。远端恢复后同一份会话
   * 再同步下来是同 id 的 upsert，不会产生重复账本行；重复调用同样幂等。
   *
   * @returns 是否接管成功。本机已有别的活动会话时拒绝接管，绝不覆盖本机账本。
   */
  adoptFromSnapshot(snapshot: TimerSnapshot): boolean {
    if (!snapshot.sessionId) return false;
    if (snapshot.state !== 'running' && snapshot.state !== 'paused') return false;
    const sessionId = snapshot.sessionId;
    const active = getActiveSession();
    if (active && active.id !== sessionId) {
      logger.warn('timer', 'adopt rejected: another local session is active', {
        localSessionId: active.id,
        remoteSessionId: sessionId,
      });
      return false;
    }
    if (!active) {
      const now = Date.now();
      const prior = getSession(sessionId);
      // 已经在本机收口过的会话绝不能被一份过期的远端快照复活：那会把 58 分钟的账
      // 改写成断线期间服务端继续空转的两小时，用户看到的是凭空多出来的专注。
      // 远端残留应由控制器按本机结束时间收口（abort），而不是在这里重开账本。
      if (
        prior &&
        (prior.status === 'finished' || prior.status === 'aborted' || prior.endedAt !== null)
      ) {
        logger.warn('timer', 'adopt rejected: local session already closed', {
          localSessionId: prior.id,
          localStatus: prior.status,
          remoteActiveElapsedMs: snapshot.activeElapsedMs,
        });
        return false;
      }
      const startedAt =
        snapshot.segments[0]?.startedAt ?? now - Math.max(0, snapshot.wallElapsedMs);
      const base: FocusSession = prior ?? {
        id: sessionId,
        title: null,
        status: 'active',
        startedAt,
        endedAt: null,
        activeElapsedMs: 0,
        pauseElapsedMs: 0,
        wallElapsedMs: 0,
        defaultTaskId: null,
        defaultTaskSource: null,
        defaultTaskTitle: null,
        note: null,
        createdAt: startedAt,
        updatedAt: now,
      };
      // 断线期间服务端快照不再更新，界面却一直按 lastTick 外推显示。接管时若直接抄
      // snapshot.activeElapsedMs，结束兜底就会把"最后一份快照的时间"当成总时长，
      // 50+ 分钟的专注只剩二十几分钟。这里按与 shared/focus/selectors 完全相同的口径
      // 补齐 now - lastTick 的增量，并封顶到本机真实跨度（扣除暂停），保证落账值不
      // 超过用户实际经历的时间。
      const liveDelta = snapshot.state === 'running' ? Math.max(0, now - snapshot.lastTick) : 0;
      const openPauseMs =
        snapshot.state === 'paused' && snapshot.currentPauseStartedAt
          ? Math.max(0, now - snapshot.currentPauseStartedAt)
          : 0;
      const wallNow = Math.max(0, now - startedAt);
      const activeCap = Math.max(
        Math.max(0, wallNow - Math.max(0, snapshot.pauseElapsedMs) - openPauseMs),
        Math.max(0, snapshot.activeElapsedMs),
      );
      const activeNow = Math.min(Math.max(0, snapshot.activeElapsedMs) + liveDelta, activeCap);
      const activeDelta = Math.max(0, activeNow - Math.max(0, snapshot.activeElapsedMs));

      base.status = 'active';
      base.endedAt = null;
      base.activeElapsedMs = activeNow;
      base.pauseElapsedMs = Math.max(0, snapshot.pauseElapsedMs);
      base.wallElapsedMs = Math.max(base.wallElapsedMs, wallNow);
      base.defaultTaskId = snapshot.sessionDefaultTaskId;
      base.defaultTaskSource =
        snapshot.segments.find((segment) => segment.taskId === snapshot.sessionDefaultTaskId)
          ?.taskSource ?? null;
      base.defaultTaskTitle = snapshot.sessionDefaultTaskTitle;
      base.title = base.title ?? snapshot.sessionDefaultTaskTitle;
      base.updatedAt = now;
      if (prior) updateSession(base);
      else insertSession(base);

      const knownSegments = new Set(listSegments(sessionId).map((segment) => segment.id));
      for (const segment of snapshot.segments) {
        if (knownSegments.has(segment.id)) continue;
        const isOpenSegment = segment.endedAt === null;
        insertSegment({
          id: segment.id,
          sessionId,
          taskId: segment.taskId,
          taskSource: segment.taskSource,
          title: segment.title ?? segment.taskTitle,
          startedAt: segment.startedAt,
          endedAt: segment.endedAt,
          activeElapsedMs: Math.max(0, segment.activeElapsedMs) + (isOpenSegment ? activeDelta : 0),
          note: null,
          cloudFocusId: null,
          tomatodoSubject: null,
          createdAt: segment.startedAt,
          updatedAt: now,
        });
      }

      const knownPauses = new Set(listPauses(sessionId).map((pause) => pause.id));
      for (const pause of snapshot.pauseEvents) {
        if (knownPauses.has(pause.id)) continue;
        insertPause({
          id: pause.id,
          sessionId,
          segmentId: pause.segmentId,
          pauseStartedAt: pause.pauseStartedAt,
          pauseEndedAt: pause.pauseEndedAt,
          durationMs: Math.max(0, pause.durationMs),
          reason: null,
          createdAt: pause.pauseStartedAt,
          updatedAt: now,
        });
      }

      setMeta(META_LAST_TICK, String(now));
      setMeta(META_LAST_STATE, snapshot.state);
      setMeta(META_LAST_SEGMENT, snapshot.currentSegmentId ?? '');
    }
    this.recover();
    logger.warn('timer', 'adopted live session into local ledger', {
      sessionId,
      state: snapshot.state,
      segments: snapshot.segments.length,
      pauses: snapshot.pauseEvents.length,
    });
    return true;
  }

  // ============ 状态转换 ============

  toggle(): TimerSnapshot {
    const event = getToggleEvent(this.state);
    if (!event) {
      logger.warn('timer', `toggle ignored in state ${this.state}`);
      return this.getSnapshot();
    }
    if (event === 'START') return this.start();
    if (event === 'PAUSE') return this.pause();
    if (event === 'RESUME') return this.resume();
    return this.getSnapshot();
  }

  start(): TimerSnapshot {
    const result = transition(this.state, 'START');
    if (!result.ok) {
      logger.warn('timer', result.reason ?? 'start failed');
      return this.getSnapshot();
    }
    const now = Date.now();
    const session: FocusSession = {
      id: crypto.randomUUID(),
      title: null,
      status: 'active',
      startedAt: now,
      endedAt: null,
      activeElapsedMs: 0,
      pauseElapsedMs: 0,
      wallElapsedMs: 0,
      defaultTaskId: null,
      defaultTaskSource: null,
      defaultTaskTitle: null,
      note: null,
      createdAt: now,
      updatedAt: now,
    };
    insertSession(session);
    this.session = session;

    const segment = this.createSegment(session.id, now);
    this.currentSegment = segment;
    this.activeElapsedMs = 0;
    this.currentSegmentActiveBaseMs = 0;
    this.pauseElapsedMs = 0;
    this.lastTick = now;
    this.state = 'running';
    this.persistMeta(now);
    this.startTick();

    logger.info('timer', 'started', { sessionId: session.id, segmentId: segment.id });
    this.emit();
    return this.getSnapshot();
  }

  /** 带任务原子启动：开始专注时同时写入 Session 默认任务 + 第一个 Segment 任务。
   *  避免出现"先 start 再 link"的中间脏状态。 */
  startWithTask(taskId: string, taskSource: TaskSource, taskTitle?: string): TimerSnapshot {
    const result = transition(this.state, 'START');
    if (!result.ok) {
      logger.warn('timer', result.reason ?? 'startWithTask failed');
      return this.getSnapshot();
    }
    const now = Date.now();
    const session: FocusSession = {
      id: crypto.randomUUID(),
      title: null,
      status: 'active',
      startedAt: now,
      endedAt: null,
      activeElapsedMs: 0,
      pauseElapsedMs: 0,
      wallElapsedMs: 0,
      // Session 默认任务 = 用户选择的任务
      defaultTaskId: taskId,
      defaultTaskSource: taskSource,
      defaultTaskTitle: taskTitle ?? null,
      note: null,
      createdAt: now,
      updatedAt: now,
    };
    insertSession(session);
    this.session = session;

    // 创建第一个 Segment 并原子写入任务关联
    const segment = this.createSegment(session.id, now);
    segment.taskId = taskId;
    segment.taskSource = taskSource;
    if (taskTitle != null) segment.title = taskTitle;
    segment.updatedAt = now;
    updateSegment(segment);
    this.currentSegment = segment;

    this.activeElapsedMs = 0;
    this.currentSegmentActiveBaseMs = 0;
    this.pauseElapsedMs = 0;
    this.lastTick = now;
    this.state = 'running';
    this.persistMeta(now);
    this.startTick();

    logger.info('timer', 'started with task', {
      sessionId: session.id,
      segmentId: segment.id,
      taskId,
      taskTitle,
    });
    this.emit();
    return this.getSnapshot();
  }

  pause(): TimerSnapshot {
    if (this.state !== 'running') {
      const result = transition(this.state, 'PAUSE');
      logger.warn('timer', result.reason ?? 'pause failed');
      return this.getSnapshot();
    }
    const now = Date.now();
    const gapStart = this.settleActive(now);
    if (gapStart > 0) return this.enterIdlePause(now, gapStart, 'wall-clock-gap');
    return this.createPause(now, now, null, 'manual');
  }

  /**
   * 统一暂停入口：关闭当前片段、写 pause 事件、持久化。
   * pauseStartedAt 可能早于 now（断档时暂停从断档起点算），调用方必须先结算 active。
   */
  private createPause(
    now: number,
    pauseStartedAt: number,
    reason: string | null,
    origin: 'manual' | 'idle',
  ): TimerSnapshot {
    const result = transition(this.state, 'PAUSE');
    if (!result.ok) {
      logger.warn('timer', result.reason ?? 'pause failed');
      return this.getSnapshot();
    }
    this.closeSegment(pauseStartedAt);
    if (this.session && this.currentSegment) {
      const pause: PauseEvent = {
        id: crypto.randomUUID(),
        sessionId: this.session.id,
        segmentId: this.currentSegment.id,
        pauseStartedAt,
        pauseEndedAt: null,
        durationMs: 0,
        reason,
        createdAt: now,
        updatedAt: now,
      };
      insertPause(pause);
      this.currentPause = pause;
    }
    this.state = 'paused';
    // PAUSE 是持久化边界：5 秒周期到达前退出也不能丢失刚结算的专注时长。
    try {
      this.persistSnapshot();
    } catch (error) {
      this.stopTick();
      this.emit();
      throw error;
    }
    this.stopTick();
    logger.info('timer', origin === 'idle' ? 'idle pause entered' : 'paused', {
      activeMs: this.activeElapsedMs,
      pauseStartedAt,
      reason,
    });
    this.emit();
    return this.getSnapshot();
  }

  /** 空闲/断档自动暂停：reason 用共享标识，统计据此与手动暂停区分。 */
  private enterIdlePause(now: number, pauseStartedAt: number, source: string): TimerSnapshot {
    const snapshot = this.createPause(now, pauseStartedAt, IDLE_PAUSE_REASON, 'idle');
    logger.warn('timer', 'idle auto-pause', {
      source,
      sessionId: this.session?.id,
      segmentId: this.currentSegment?.id,
      pauseStartedAt,
      idleMs: Math.max(0, now - pauseStartedAt),
      thresholdSeconds: this.idleAutoPauseSeconds,
    });
    return snapshot;
  }

  resume(): TimerSnapshot {
    const result = transition(this.state, 'RESUME');
    if (!result.ok) {
      logger.warn('timer', result.reason ?? 'resume failed');
      return this.getSnapshot();
    }
    const now = Date.now();
    // 结束当前 pause 并累加 pauseElapsedMs
    if (this.currentPause && this.session) {
      const duration = Math.max(0, now - this.currentPause.pauseStartedAt);
      this.currentPause.pauseEndedAt = now;
      this.currentPause.durationMs = duration;
      this.currentPause.updatedAt = now;
      updatePause(this.currentPause);
      this.pauseElapsedMs += duration;
    }
    this.currentPause = null;

    // 本项目规则固定为：resume 始终创建新的 focus segment。
    // 即使 settings.segmentBehavior === 'continue-segment' 也无视，
    // 保证"暂停后继续，专注时间从 0 开始"这一核心语义。
    if (this.session) {
      // 先结算旧 segment（写入其独立时长）
      this.closeSegment(now);
      // 新建 segment，重置 active 基准 = 当前累计 activeElapsedMs
      // 这样新 segment 的独立时长 = activeElapsedMs - base，从 0 开始
      const seg = this.createSegment(this.session.id, now);
      this.currentSegment = seg;
      this.currentSegmentActiveBaseMs = this.activeElapsedMs;
      // 新 segment 沿用 session 默认任务（含标题）
      if (this.session.defaultTaskId && this.session.defaultTaskSource) {
        seg.taskId = this.session.defaultTaskId;
        seg.taskSource = this.session.defaultTaskSource;
        if (this.session.defaultTaskTitle) seg.title = this.session.defaultTaskTitle;
        updateSegment(seg);
      }
    }

    this.lastTick = now;
    this.state = 'running';
    // RESUME 同时落盘已结束的 pause、旧 segment 和新 segment 的零基准。
    this.persistSnapshot();
    this.startTick();
    logger.info('timer', 'resumed (always new segment)', {
      newSegmentId: this.currentSegment?.id,
      activeBase: this.currentSegmentActiveBaseMs,
      pauseMs: this.pauseElapsedMs,
    });
    this.emit();
    return this.getSnapshot();
  }

  stop(): TimerSnapshot {
    const fromState = this.state;
    const result = transition(this.state, 'STOP');
    if (!result.ok) {
      logger.warn('timer', result.reason ?? 'stop failed');
      return this.getSnapshot();
    }
    const now = Date.now();
    if (fromState === 'running') {
      const gapStart = this.settleActive(now);
      if (gapStart > 0) {
        // 断档超过阈值：先把剩余时间记成空闲暂停，再按暂停路径结束会话，
        // 保证 active + pause = wall，而不是把睡眠/关机时间吞进专注。
        this.enterIdlePause(now, gapStart, 'wall-clock-gap');
        return this.stop();
      }
    }
    // 关闭可能存在的暂停
    if (this.currentPause && this.session) {
      const duration = Math.max(0, now - this.currentPause.pauseStartedAt);
      this.currentPause.pauseEndedAt = now;
      this.currentPause.durationMs = duration;
      this.currentPause.updatedAt = now;
      updatePause(this.currentPause);
      this.pauseElapsedMs += duration;
      this.currentPause = null;
    }
    // 关闭 segment
    this.closeSegment(now);
    // 关闭 session
    if (this.session) {
      this.session.status = 'finished';
      this.session.endedAt = now;
      this.session.activeElapsedMs = this.activeElapsedMs;
      this.session.pauseElapsedMs = this.pauseElapsedMs;
      this.session.wallElapsedMs = Math.max(0, now - this.session.startedAt);
      this.session.updatedAt = now;
      updateSession(this.session);
    }
    this.state = 'finished';
    this.stopTick();
    this.clearMeta();
    logger.info('timer', 'stopped', {
      activeMs: this.activeElapsedMs,
      pauseMs: this.pauseElapsedMs,
      wallMs: this.session?.wallElapsedMs,
    });
    this.emit();
    // 完成后先保留结算画面，让时间之带完成拉远并稳定冻结，再自动回到 idle。
    if (this.resetTimeout) clearTimeout(this.resetTimeout);
    this.resetTimeout = setTimeout(() => {
      this.resetTimeout = null;
      this.reset();
    }, FINISHED_PRESENTATION_HOLD_MS);
    return this.getSnapshot();
  }

  reset(): TimerSnapshot {
    const result = transition(this.state, 'RESET');
    if (!result.ok) {
      // 直接强制重置（finished -> idle）
      if (this.state !== 'finished' && this.state !== 'idle') {
        logger.warn('timer', `force reset from ${this.state}`);
      }
    }
    // 取消 pending 的自动 reset（避免冗余触发或清空新专注）
    if (this.resetTimeout) {
      clearTimeout(this.resetTimeout);
      this.resetTimeout = null;
    }
    this.session = null;
    this.currentSegment = null;
    this.currentPause = null;
    this.activeElapsedMs = 0;
    this.pauseElapsedMs = 0;
    this.lastTick = 0;
    this.state = 'idle';
    this.stopTick();
    this.clearMeta();
    this.emit();
    return this.getSnapshot();
  }

  resetIfSession(id: string): boolean {
    if (this.session?.id === id) {
      logger.info('timer', 'reset timer because current session was deleted', { sessionId: id });
      this.reset();
      return true;
    }
    return false;
  }

  /** 若计时器仍在 finished 结算展示窗口内，立即重置为 idle。
   *  用于删除历史记录后避免用户回到计时界面看到 finished 的 UI 空洞。 */
  resetIfFinished(): void {
    if (this.state === 'finished') {
      logger.info('timer', 'reset finished timer after history deletion');
      this.reset();
    }
  }

  // ============ 任务关联 ============

  linkSegmentTask(
    segmentId: string,
    taskId: string,
    taskSource: TaskSource,
    taskTitle?: string,
  ): void {
    const seg = getSegment(segmentId);
    if (!seg) throw new Error(`segment 不存在: ${segmentId}`);
    seg.taskId = taskId;
    seg.taskSource = taskSource;
    if (taskTitle != null) seg.title = taskTitle;
    seg.updatedAt = Date.now();
    updateSegment(seg);
    if (this.currentSegment?.id === segmentId) {
      this.currentSegment = seg;
    }
    this.noteHumanRecordChange(seg.sessionId, 'ipc:link-segment-task');
    logger.info('timer', 'linked task to segment', { segmentId, taskId, taskSource });
    this.emit();
  }

  /** 清除某 segment 的任务关联 */
  clearSegmentTask(segmentId: string): void {
    const seg = getSegment(segmentId);
    if (!seg) throw new Error(`segment 不存在: ${segmentId}`);
    seg.taskId = null;
    seg.taskSource = null;
    seg.title = null;
    seg.updatedAt = Date.now();
    updateSegment(seg);
    if (this.currentSegment?.id === segmentId) {
      this.currentSegment = seg;
    }
    this.noteHumanRecordChange(seg.sessionId, 'ipc:clear-segment-task');
    logger.info('timer', 'cleared segment task link', { segmentId });
    this.emit();
  }

  linkSessionTask(
    sessionId: string,
    taskId: string,
    taskSource: TaskSource,
    taskTitle?: string,
  ): void {
    const isCurrent = this.session?.id === sessionId;
    const s = isCurrent ? this.session! : getSession(sessionId);
    if (!s) throw new Error(`session 不存在: ${sessionId}`);
    s.defaultTaskId = taskId;
    s.defaultTaskSource = taskSource;
    s.defaultTaskTitle = taskTitle ?? null;
    s.updatedAt = Date.now();
    updateSession(s);
    // 仅当操作的是当前活跃 session 时才同步到 currentSegment
    if (isCurrent && this.currentSegment && !this.currentSegment.taskId) {
      this.currentSegment.taskId = taskId;
      this.currentSegment.taskSource = taskSource;
      if (taskTitle != null) this.currentSegment.title = taskTitle;
      this.currentSegment.updatedAt = Date.now();
      updateSegment(this.currentSegment);
    }
    this.noteHumanRecordChange(sessionId, 'ipc:link-session-task');
    logger.info('timer', 'linked task to session', { sessionId, taskId, taskSource });
    this.emit();
  }

  /** 清除 session 的默认任务 */
  clearSessionDefaultTask(sessionId: string): void {
    const isCurrent = this.session?.id === sessionId;
    const s = isCurrent ? this.session! : getSession(sessionId);
    if (!s) throw new Error(`session 不存在: ${sessionId}`);
    s.defaultTaskId = null;
    s.defaultTaskSource = null;
    s.defaultTaskTitle = null;
    s.updatedAt = Date.now();
    updateSession(s);
    this.noteHumanRecordChange(sessionId, 'ipc:clear-session-task');
    logger.info('timer', 'cleared session default task', { sessionId });
    this.emit();
  }

  /** 批量关联一个 session 的 segments 到指定任务
   *  onlyUnlinked=true: 只关联未设置任务的 segment
   *  onlyUnlinked=false: 覆盖所有 segment
   *  返回被更新的 segment 数量
   */
  linkSegmentsBatch(
    sessionId: string,
    taskId: string,
    taskSource: TaskSource,
    taskTitle: string | null,
    onlyUnlinked: boolean,
  ): number {
    const segs = listSegments(sessionId);
    let count = 0;
    for (const seg of segs) {
      if (onlyUnlinked && seg.taskId) continue;
      seg.taskId = taskId;
      seg.taskSource = taskSource;
      if (taskTitle != null) seg.title = taskTitle;
      seg.updatedAt = Date.now();
      updateSegment(seg);
      if (this.currentSegment?.id === seg.id) {
        this.currentSegment = seg;
      }
      count++;
    }
    // 同步更新 session 默认任务（便于后续新建 segment 继承）
    if (count > 0) {
      const isCurrent = this.session?.id === sessionId;
      const s = isCurrent ? this.session! : getSession(sessionId);
      if (s) {
        s.defaultTaskId = taskId;
        s.defaultTaskSource = taskSource;
        s.defaultTaskTitle = taskTitle;
        s.updatedAt = Date.now();
        updateSession(s);
      }
    }
    logger.info('timer', 'batch linked segments', { sessionId, count, onlyUnlinked });
    this.emit();
    return count;
  }

  setSegmentTitle(segmentId: string, title: string): void {
    const seg = getSegment(segmentId);
    if (!seg) throw new Error(`segment 不存在: ${segmentId}`);
    seg.title = title;
    seg.updatedAt = Date.now();
    updateSegment(seg);
    if (this.currentSegment?.id === segmentId) {
      this.currentSegment = seg;
    }
    this.noteHumanRecordChange(seg.sessionId, 'ipc:set-segment-title');
    this.emit();
  }

  /**
   * 人工改了账本字段就推进记录版本并广播。
   * 计时内部的 settle / stop 不调用它：每秒累计不是版本变更。
   */
  private noteHumanRecordChange(sessionId: string, sourceClient: string): void {
    try {
      noteRecordMutated(getDb(), { sessionId, domain: 'human', sourceClient });
    } catch (error) {
      logger.warn('timer', 'failed to record human ledger change', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 合并多个 segment 为一个（按时间顺序拼接，时长相加） */
  mergeSegments(segmentIds: string[]): void {
    if (!this.session || segmentIds.length < 2) return;
    if (
      this.currentSegment &&
      segmentIds.includes(this.currentSegment.id) &&
      (this.state === 'running' || this.state === 'paused')
    ) {
      throw new Error('当前片段仍在计时，不能参与合并；请只选择已经结束的片段。');
    }
    const allSegments = listSegments(this.session.id);
    const segs = allSegments.filter((s) => segmentIds.includes(s.id));
    if (segs.length < 2) return;
    if (segs.some((segment) => !segment.endedAt)) {
      throw new Error('只能合并已经结束的专注片段。');
    }
    segs.sort((a, b) => a.startedAt - b.startedAt);
    const selectedIndexes = segs.map((segment) =>
      allSegments.findIndex((candidate) => candidate.id === segment.id),
    );
    if (
      selectedIndexes.some(
        (index, position) => position > 0 && index !== selectedIndexes[0] + position,
      )
    ) {
      throw new Error('只能合并时间线上相邻的专注片段。');
    }
    const first = segs[0];
    const last = segs[segs.length - 1];
    const totalActive = segs.reduce((sum, s) => sum + s.activeElapsedMs, 0);
    // 保留第一个，删除其余
    first.endedAt = last.endedAt;
    first.activeElapsedMs = totalActive;
    first.updatedAt = Date.now();
    updateSegment(first);
    reassignPausesToSegment(
      segs.slice(1).map((segment) => segment.id),
      first.id,
    );
    for (let i = 1; i < segs.length; i++) {
      deleteSegment(segs[i].id);
    }
    this.noteHumanRecordChange(first.sessionId, 'ipc:merge-segments');
    logger.info('timer', 'merged segments', {
      count: segs.length,
      into: first.id,
      totalActiveMs: totalActive,
    });
    this.emit();
  }

  // ============ 内部辅助 ============

  private createSegment(sessionId: string, startedAt: number): FocusSegment {
    const now = startedAt;
    const segment: FocusSegment = {
      id: crypto.randomUUID(),
      sessionId,
      taskId: null,
      taskSource: null,
      title: null,
      startedAt,
      endedAt: null,
      activeElapsedMs: 0,
      note: null,
      cloudFocusId: null,
      tomatodoSubject: null,
      createdAt: now,
      updatedAt: now,
    };
    insertSegment(segment);
    return segment;
  }

  private closeSegment(now: number): void {
    // PAUSE 现在也会关片段；resume 再调一次时必须幂等，不能把结束时间改到恢复时刻，
    // 否则一段 45 分钟专注加 10 小时暂停会被哨兵看成一个 10 小时的片段。
    if (!this.currentSegment || this.currentSegment.endedAt !== null) return;
    this.currentSegment.endedAt = now;
    // segment 独立时长 = 累计 activeElapsedMs - 该 segment 开始时的基准
    // 这样新 segment 从 0 开始，旧 segment 保留自己的真实时长
    this.currentSegment.activeElapsedMs = Math.max(
      0,
      this.activeElapsedMs - this.currentSegmentActiveBaseMs,
    );
    this.currentSegment.updatedAt = now;
    updateSegment(this.currentSegment);
  }

  /**
   * 把自 lastTick 到 now 的活跃时间计入 activeElapsedMs。
   * 返回 0 表示正常结算；返回非 0 表示这次跨过了空闲阈值，值是“断档起点”
   * （lastTick + 阈值）。此时只补记阈值以内，剩余时间由调用方转成空闲暂停。
   */
  private settleActive(now: number): number {
    if (this.state !== 'running' || this.lastTick === 0) return 0;
    const delta = Math.max(0, now - this.lastTick);
    const thresholdMs = this.idleAutoPauseSeconds * 1000;
    if (delta > thresholdMs) {
      const gapStart = this.lastTick + thresholdMs;
      this.activeElapsedMs += thresholdMs;
      this.lastTick = now;
      return gapStart;
    }
    this.activeElapsedMs += delta;
    this.lastTick = now;
    return 0;
  }

  private startTick(): void {
    this.stopTick();
    this.tickTimer = setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        this.handleBackgroundWriteError(error);
      }
    }, TICK_INTERVAL_MS);
    this.persistTimer = setInterval(() => {
      try {
        this.persistSnapshot();
      } catch (error) {
        this.handleBackgroundWriteError(error);
      }
    }, PERSIST_INTERVAL_MS);
    this.idleCheckTimer = setInterval(() => {
      try {
        this.checkIdle();
      } catch (error) {
        this.handleBackgroundWriteError(error);
      }
    }, IDLE_CHECK_INTERVAL_MS);
  }

  private stopTick(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.persistTimer) {
      clearInterval(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.idleCheckTimer) {
      clearInterval(this.idleCheckTimer);
      this.idleCheckTimer = null;
    }
  }

  /**
   * 读取系统空闲时长，达到阈值立即暂停。主进程每 5 秒调用一次。
   * 同时兜住“睡眠后第一个 tick”：那种断档不一定还读得到空闲秒数，按墙钟直接判。
   */
  checkIdle(now: number = Date.now()): boolean {
    if (this.state !== 'running') return false;
    const gapStart = this.settleActive(now);
    if (gapStart > 0) {
      this.enterIdlePause(now, gapStart, 'wall-clock-gap');
      return true;
    }
    const idleSeconds = this.readSystemIdleSeconds();
    if (idleSeconds < this.idleAutoPauseSeconds) return false;
    logger.info('timer', 'system idle threshold reached', {
      idleSeconds,
      thresholdSeconds: this.idleAutoPauseSeconds,
      sessionId: this.session?.id,
    });
    this.enterIdlePause(now, now, 'system-idle');
    return true;
  }

  private readSystemIdleSeconds(): number {
    try {
      const value = Number(this.getIdleSeconds());
      return Number.isFinite(value) ? Math.max(0, value) : 0;
    } catch (error) {
      logger.warn('timer', 'idle probe failed; keeping timer running', {
        error: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }
  }

  private tick(): void {
    if (this.state !== 'running') return;
    const now = Date.now();
    const gapStart = this.settleActive(now);
    if (gapStart > 0) {
      this.enterIdlePause(now, gapStart, 'wall-clock-gap');
      return;
    }
    this.emit();
  }

  /** 周期性持久化 activeElapsedMs 快照，便于崩溃恢复 */
  private persistSnapshot(): void {
    if (this.state !== 'running' && this.state !== 'paused') return;
    const now = Date.now();
    const gapStart = this.settleActive(now);
    if (gapStart > 0) {
      this.enterIdlePause(now, gapStart, 'wall-clock-gap');
      return;
    }
    if (this.currentSegment && this.session) {
      // segment 写入独立时长（差值），session 写入累计值
      this.currentSegment.activeElapsedMs = Math.max(
        0,
        this.activeElapsedMs - this.currentSegmentActiveBaseMs,
      );
      this.currentSegment.updatedAt = now;
      updateSegment(this.currentSegment);
      this.session.activeElapsedMs = this.activeElapsedMs;
      this.session.pauseElapsedMs = this.pauseElapsedMs;
      this.session.wallElapsedMs = Math.max(0, now - this.session.startedAt);
      this.session.updatedAt = now;
      updateSession(this.session);
    }
    this.persistMeta(now);
  }

  /**
   * 后台定时器不能把数据库写入错误抛成未捕获异常：记录可读日志并停下周期任务，
   * 让用户看到“超限被拒绝”，而不是整个主进程静默崩溃。
   */
  private handleBackgroundWriteError(error: unknown): void {
    if (error instanceof FocusSegmentTooLongError) {
      logger.error('timer', 'segment duration limit rejected a background write', {
        sessionId: this.session?.id,
        segmentId: this.currentSegment?.id,
        error: error.message,
      });
    } else {
      logger.error('timer', 'background timer write failed', error);
    }
    this.stopTick();
  }

  private persistMeta(now: number): void {
    setMeta(META_LAST_TICK, String(now));
    setMeta(META_LAST_STATE, this.state);
    if (this.currentSegment) {
      setMeta(META_LAST_SEGMENT, this.currentSegment.id);
    }
  }

  private clearMeta(): void {
    setMeta(META_LAST_TICK, '0');
    setMeta(META_LAST_STATE, 'idle');
    setMeta(META_LAST_SEGMENT, '');
  }

  // ============ 快照 ============

  getSnapshot(): TimerSnapshot {
    const now = Date.now();
    // 注意：activeElapsedMs / pauseElapsedMs 返回"已结算"的基础值，
    // 渲染层结合 lastTick 用 Date.now() 动态计算实时显示值，
    // 这样即使主进程推送延迟，UI 也能持续刷新。
    const activeMs = this.activeElapsedMs;
    const pauseMs = this.pauseElapsedMs;
    let wallMs = 0;
    let currentPauseStartedAt: number | null = null;

    if (this.session) {
      wallMs = Math.max(0, now - this.session.startedAt);
      if (this.state === 'paused' && this.currentPause) {
        currentPauseStartedAt = this.currentPause.pauseStartedAt;
      }
    }

    const segments: SegmentSummary[] = this.buildSegmentSummaries(now);
    const pauseEvents: PauseEventSummary[] = this.buildPauseEventSummaries();

    return {
      state: this.state,
      sessionId: this.session?.id ?? null,
      currentSegmentId: this.currentSegment?.id ?? null,
      currentTaskId: this.currentSegment?.taskId ?? this.session?.defaultTaskId ?? null,
      // 当前片段标题优先；否则用 session 默认任务标题；均为空则 null（渲染层显示"未关联任务"）
      currentTaskTitle: this.currentSegment?.title ?? this.session?.defaultTaskTitle ?? null,
      currentTaskSource: this.currentSegment?.taskSource ?? this.session?.defaultTaskSource ?? null,
      // Session 默认任务（用于任务区高亮"本次默认"标识 + TimerPanel 显示）
      sessionDefaultTaskId: this.session?.defaultTaskId ?? null,
      sessionDefaultTaskTitle: this.session?.defaultTaskTitle ?? null,
      activeElapsedMs: activeMs,
      pauseElapsedMs: pauseMs,
      wallElapsedMs: wallMs,
      currentPauseStartedAt,
      segments,
      pauseEvents,
      // lastTick = 上次活跃结算时间（running 时）；渲染层用 (now - lastTick) 算增量
      lastTick: this.lastTick > 0 ? this.lastTick : now,
    };
  }

  private buildSegmentSummaries(_now: number): SegmentSummary[] {
    if (!this.session) return [];
    const segs = listSegments(this.session.id);
    return segs.map((s) => {
      // 当前运行中的 segment：返回独立时长（累计值 - 基准），渲染层用 lastTick 动态算增量
      // 其它已结算 segment：直接用 DB 中的独立时长
      const activeMs =
        this.currentSegment?.id === s.id
          ? Math.max(0, this.activeElapsedMs - this.currentSegmentActiveBaseMs)
          : s.activeElapsedMs;
      return {
        id: s.id,
        taskId: s.taskId,
        // segment.title 存储的是关联任务标题（linkSegmentTask 时写入）
        taskTitle: s.title,
        taskSource: s.taskSource,
        title: s.title,
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        activeElapsedMs: activeMs,
      };
    });
  }

  /** 构建暂停事件摘要（含当前进行中的暂停），暴露给前端构建混合时间线 */
  private buildPauseEventSummaries(): PauseEventSummary[] {
    if (!this.session) return [];
    const pauses = listPauses(this.session.id);
    return pauses.map((p) => ({
      id: p.id,
      segmentId: p.segmentId,
      pauseStartedAt: p.pauseStartedAt,
      pauseEndedAt: p.pauseEndedAt,
      durationMs: p.durationMs,
      isCurrent: this.currentPause?.id === p.id,
    }));
  }

  dispose(): void {
    // 如果计时器仍在运行或暂停，先正常停止以关闭 session/segment
    // 防止退出后 recover() 将停机时间计入专注时长
    if (this.state === 'running' || this.state === 'paused') {
      try {
        this.stop();
      } catch (err) {
        logger.warn('timer', 'dispose: stop() failed, persisting as-is', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // 取消自动重置定时器（stop 内部设置的 1.5s reset）
    if (this.resetTimeout) {
      clearTimeout(this.resetTimeout);
      this.resetTimeout = null;
    }
    this.stopTick();
    // 退出前最后持久化一次
    this.persistSnapshot();
  }
}
