// 空闲自动暂停与断档恢复的契约：
// 1) 系统空闲达到阈值必须自动暂停，暂停原因可识别，且绝不自动恢复；
// 2) 睡眠/关机造成的墙钟断档只能按阈值截断，剩余时间转空闲暂停；
// 3) 启动恢复不得把断档时间整段补记成专注。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function createMemDb() {
  const sessions: any[] = [];
  const segments: any[] = [];
  const pauses: any[] = [];
  const metaStore = new Map<string, string>();
  return {
    sessions,
    segments,
    pauses,
    insertSession: (s: any) => sessions.push({ ...s }),
    updateSession: (s: any) => {
      const i = sessions.findIndex((x) => x.id === s.id);
      if (i >= 0) sessions[i] = { ...s };
      else sessions.push({ ...s });
    },
    getSession: (id: string) => sessions.find((x) => x.id === id) || null,
    getActiveSession: () => sessions.find((x) => x.status === 'active') || null,
    insertSegment: (s: any) => segments.push({ ...s }),
    updateSegment: (s: any) => {
      const i = segments.findIndex((x) => x.id === s.id);
      if (i >= 0) segments[i] = { ...s };
      else segments.push({ ...s });
    },
    listSegments: (sid: string) =>
      segments.filter((x) => x.sessionId === sid).sort((a, b) => a.startedAt - b.startedAt),
    getSegment: (id: string) => segments.find((x) => x.id === id) || null,
    deleteSegment: (id: string) => {
      const i = segments.findIndex((x) => x.id === id);
      if (i >= 0) segments.splice(i, 1);
    },
    insertPause: (p: any) => pauses.push({ ...p }),
    updatePause: (p: any) => {
      const i = pauses.findIndex((x) => x.id === p.id);
      if (i >= 0) pauses[i] = { ...p };
      else pauses.push({ ...p });
    },
    getOpenPause: (sid: string) =>
      pauses
        .filter((x) => x.sessionId === sid && x.pauseEndedAt == null)
        .sort((a, b) => b.pauseStartedAt - a.pauseStartedAt)[0] || null,
    listPauses: (sid: string) =>
      pauses.filter((x) => x.sessionId === sid).sort((a, b) => a.pauseStartedAt - b.pauseStartedAt),
    getMeta: (k: string) => metaStore.get(k) ?? null,
    setMeta: (k: string, v: string) => metaStore.set(k, v),
    clear: () => {
      sessions.length = 0;
      segments.length = 0;
      pauses.length = 0;
      metaStore.clear();
    },
  };
}

const memDb = createMemDb();

vi.mock('../electron/db/index', () => ({
  initDatabase: () => null,
  getDb: () => null,
  getActiveSession: () => memDb.getActiveSession(),
  insertSession: (s: any) => memDb.insertSession(s),
  updateSession: (s: any) => memDb.updateSession(s),
  getSession: (id: string) => memDb.getSession(id),
  insertSegment: (s: any) => memDb.insertSegment(s),
  updateSegment: (s: any) => memDb.updateSegment(s),
  listSegments: (sid: string) => memDb.listSegments(sid),
  getSegment: (id: string) => memDb.getSegment(id),
  deleteSegment: (id: string) => memDb.deleteSegment(id),
  reassignPausesToSegment: (fromIds: string[], toId: string) => {
    for (const pause of memDb.pauses) {
      if (fromIds.includes(pause.segmentId)) pause.segmentId = toId;
    }
  },
  insertPause: (p: any) => memDb.insertPause(p),
  updatePause: (p: any) => memDb.updatePause(p),
  getOpenPause: (sid: string) => memDb.getOpenPause(sid),
  listPauses: (sid: string) => memDb.listPauses(sid),
  getMeta: (k: string) => memDb.getMeta(k),
  setMeta: (k: string, v: string) => memDb.setMeta(k, v),
}));

import { TimerManager } from '../electron/timer/manager';
import {
  IDLE_PAUSE_REASON,
  isIdlePauseReason,
  normalizeIdleAutoPauseSeconds,
} from '../shared/focus/focusTimeLimits';

const REAL_DATE_NOW = Date.now;
const THRESHOLD_SECONDS = 600;
const THRESHOLD_MS = THRESHOLD_SECONDS * 1000;

let fakeNow = 0;
let systemIdleSeconds = 0;
let timer: TimerManager | null = null;

function createTimer(): TimerManager {
  return new TimerManager({
    idleAutoPauseSeconds: THRESHOLD_SECONDS,
    getIdleSeconds: () => systemIdleSeconds,
  });
}

beforeEach(() => {
  memDb.clear();
  fakeNow = 1_000_000;
  systemIdleSeconds = 0;
  Date.now = () => fakeNow;
  timer = createTimer();
});

afterEach(() => {
  timer?.dispose();
  timer = null;
  Date.now = REAL_DATE_NOW;
});

describe('系统空闲自动暂停', () => {
  it('阈值只允许 60 秒到 1 小时，非法值回落 10 分钟', () => {
    expect(normalizeIdleAutoPauseSeconds(undefined)).toBe(600);
    expect(normalizeIdleAutoPauseSeconds(0)).toBe(60);
    expect(normalizeIdleAutoPauseSeconds(120)).toBe(120);
    expect(normalizeIdleAutoPauseSeconds(99_999)).toBe(3600);
    expect(normalizeIdleAutoPauseSeconds('90')).toBe(90);
    expect(normalizeIdleAutoPauseSeconds(Number.NaN)).toBe(600);
  });

  it('系统空闲达到阈值时自动暂停，写入可识别原因，且不会自动恢复', () => {
    timer!.start();
    fakeNow += 30_000;

    systemIdleSeconds = THRESHOLD_SECONDS;
    expect(timer!.checkIdle(fakeNow)).toBe(true);

    const paused = timer!.getSnapshot();
    expect(paused.state).toBe('paused');
    expect(paused.activeElapsedMs).toBe(30_000);
    expect(paused.pauseEvents).toHaveLength(1);
    expect(paused.pauseEvents[0].pauseStartedAt).toBe(fakeNow);
    expect(memDb.pauses[0].reason).toBe(IDLE_PAUSE_REASON);
    expect(isIdlePauseReason(memDb.pauses[0].reason)).toBe(true);

    // 用户离开多久都不会自动续跑；只有手动 resume 能回到 running。
    systemIdleSeconds = 0;
    fakeNow += 15 * 60_000;
    expect(timer!.checkIdle(fakeNow)).toBe(false);
    expect(timer!.getSnapshot().state).toBe('paused');

    timer!.resume();
    expect(timer!.getSnapshot().state).toBe('running');
    expect(timer!.getSnapshot().segments).toHaveLength(2);
    expect(timer!.getSnapshot().pauseEvents[0].durationMs).toBe(15 * 60_000);
  });

  it('空闲未达阈值时保持运行', () => {
    timer!.start();
    fakeNow += 60_000;
    systemIdleSeconds = THRESHOLD_SECONDS - 1;

    expect(timer!.checkIdle(fakeNow)).toBe(false);
    expect(timer!.getSnapshot().state).toBe('running');
    expect(memDb.pauses).toHaveLength(0);
  });

  it('墙钟断档超过阈值时只补记阈值，并把剩余时间写成空闲暂停', () => {
    timer!.start();
    const startedAt = fakeNow;
    fakeNow += 2 * 60 * 60 * 1000;

    // 睡眠后系统空闲读数可能已经归零；只能靠墙钟断档识别。
    systemIdleSeconds = 0;
    expect(timer!.checkIdle(fakeNow)).toBe(true);

    const paused = timer!.getSnapshot();
    expect(paused.state).toBe('paused');
    expect(paused.activeElapsedMs).toBe(THRESHOLD_MS);
    expect(paused.currentPauseStartedAt).toBe(startedAt + THRESHOLD_MS);
    expect(memDb.segments[0].endedAt).toBe(startedAt + THRESHOLD_MS);
    expect(memDb.pauses[0].reason).toBe(IDLE_PAUSE_REASON);

    // active + 仍在进行的空闲暂停 = 墙钟，断档没有被吞掉也没有被记成专注。
    expect(paused.activeElapsedMs + (fakeNow - paused.currentPauseStartedAt!)).toBe(
      paused.wallElapsedMs,
    );
  });
});

describe('启动恢复的空闲断档', () => {
  it('上次 tick 距现在超过阈值时按空闲暂停恢复，不补记断档', () => {
    timer?.dispose();
    timer = null;
    memDb.clear();

    const now = 5_000_000_000;
    fakeNow = now;
    const lastTick = now - 2 * 60 * 60 * 1000;
    const sessionId = 'recover-session';
    const segmentId = 'recover-segment';
    memDb.insertSession({
      id: sessionId,
      title: null,
      status: 'active',
      startedAt: lastTick - 60_000,
      endedAt: null,
      activeElapsedMs: 60_000,
      pauseElapsedMs: 0,
      wallElapsedMs: 120_000,
      defaultTaskId: null,
      defaultTaskSource: null,
      defaultTaskTitle: null,
      note: null,
      createdAt: lastTick - 60_000,
      updatedAt: lastTick,
    });
    memDb.insertSegment({
      id: segmentId,
      sessionId,
      taskId: null,
      taskSource: null,
      title: null,
      startedAt: lastTick - 60_000,
      endedAt: null,
      activeElapsedMs: 60_000,
      note: null,
      cloudFocusId: null,
      tomatodoSubject: null,
      createdAt: lastTick - 60_000,
      updatedAt: lastTick,
    });
    memDb.setMeta('timer.lastTick', String(lastTick));
    memDb.setMeta('timer.lastState', 'running');
    memDb.setMeta('timer.lastSegmentId', segmentId);

    timer = createTimer();
    timer.recover();

    const recovered = timer.getSnapshot();
    expect(recovered.state).toBe('paused');
    // 60 秒旧专注 + 最多 600 秒阈值；绝不是完整的 2 小时断档。
    expect(recovered.activeElapsedMs).toBe(60_000 + THRESHOLD_MS);
    expect(recovered.currentPauseStartedAt).toBe(lastTick + THRESHOLD_MS);
    expect(recovered.segments[0].endedAt).toBe(lastTick + THRESHOLD_MS);
    expect(memDb.pauses).toHaveLength(1);
    expect(memDb.pauses[0].reason).toBe(IDLE_PAUSE_REASON);
    expect(memDb.pauses[0].pauseStartedAt).toBe(lastTick + THRESHOLD_MS);
  });
});
