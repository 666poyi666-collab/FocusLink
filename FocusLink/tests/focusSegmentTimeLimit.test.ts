// 单段哨兵：8 小时是落库硬上限，有效时长或墙钟任一超限都必须拒绝写入。
// 同时锁定空闲暂停的持久化标识，后续统计靠它区分手动暂停。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FocusSegment, FocusSession } from '../shared/types';

const fixture = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.userData } }));
vi.mock('../electron/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { logger } from '../electron/logger';
import {
  closeDatabase,
  getSegment,
  initDatabase,
  insertPause,
  insertSegment,
  insertSession,
  listPauses,
  listSegments,
  updateSegment,
} from '../electron/db/index';
import {
  FOCUS_SEGMENT_MAX_MS,
  FocusSegmentTooLongError,
  IDLE_PAUSE_REASON,
  isIdlePauseReason,
} from '../shared/focus/focusTimeLimits';

const HOUR = 60 * 60 * 1000;
const BASE = new Date(2026, 11, 9, 9).getTime();

function session(overrides: Partial<FocusSession> = {}): FocusSession {
  return {
    id: 'sentinel-session',
    title: null,
    status: 'active',
    startedAt: BASE,
    endedAt: null,
    activeElapsedMs: 0,
    pauseElapsedMs: 0,
    wallElapsedMs: 0,
    defaultTaskId: null,
    defaultTaskSource: null,
    defaultTaskTitle: null,
    note: null,
    createdAt: BASE,
    updatedAt: BASE,
    ...overrides,
  };
}

function segment(overrides: Partial<FocusSegment> = {}): FocusSegment {
  return {
    id: 'sentinel-segment',
    sessionId: 'sentinel-session',
    taskId: null,
    taskSource: null,
    title: null,
    startedAt: BASE,
    endedAt: null,
    activeElapsedMs: 0,
    note: null,
    cloudFocusId: null,
    tomatodoSubject: null,
    createdAt: BASE,
    updatedAt: BASE,
    ...overrides,
  };
}

beforeEach(() => {
  fixture.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'focuslink-segment-limit-'));
  initDatabase();
  vi.mocked(logger.error).mockClear();
});

afterEach(() => {
  closeDatabase();
  fs.rmSync(fixture.userData, { recursive: true, force: true });
});

describe('单段 8 小时哨兵', () => {
  it('有效时长超过 8 小时的片段在写 SQL 前被拒绝，并留下可读日志', () => {
    insertSession(session());
    const oversized = segment({
      endedAt: BASE + 9 * HOUR,
      activeElapsedMs: 9 * HOUR,
    });

    expect(() => insertSegment(oversized)).toThrow(FocusSegmentTooLongError);
    expect(() => insertSegment(oversized)).toThrow(/8 小时上限/);
    expect(listSegments('sentinel-session')).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith(
      'database',
      'refused to persist over-limit focus segment',
      expect.objectContaining({ segmentId: 'sentinel-segment', maxMs: FOCUS_SEGMENT_MAX_MS }),
    );
  });

  it('未结束片段的有效时长超过 8 小时同样拒绝', () => {
    insertSession(session());
    const running = segment({
      startedAt: Date.now() - 60_000,
      endedAt: null,
      activeElapsedMs: 9 * HOUR,
    });

    expect(() => insertSegment(running)).toThrow(FocusSegmentTooLongError);
    expect(listSegments('sentinel-session')).toHaveLength(0);
  });

  it('墙钟超过 8 小时同样拒绝，即使有效时长很短', () => {
    insertSession(session());
    const wallOnly = segment({
      endedAt: BASE + 9 * HOUR,
      activeElapsedMs: 30 * 60 * 1000,
    });

    expect(() => insertSegment(wallOnly)).toThrow(FocusSegmentTooLongError);
    expect(listSegments('sentinel-session')).toHaveLength(0);
  });

  it('更新已有片段时也拒绝超限值，数据库保留原值', () => {
    insertSession(session());
    const valid = segment({ endedAt: BASE + 2 * HOUR, activeElapsedMs: 2 * HOUR });
    insertSegment(valid);

    expect(() =>
      updateSegment({ ...valid, endedAt: BASE + 9 * HOUR, activeElapsedMs: 9 * HOUR }),
    ).toThrow(FocusSegmentTooLongError);

    const stored = getSegment(valid.id);
    expect(stored?.activeElapsedMs).toBe(2 * HOUR);
    expect(stored?.endedAt).toBe(BASE + 2 * HOUR);
  });

  it('恰好 8 小时仍允许落库（上限是“超过”不是“达到”）', () => {
    insertSession(session());
    const boundary = segment({
      endedAt: BASE + FOCUS_SEGMENT_MAX_MS,
      activeElapsedMs: FOCUS_SEGMENT_MAX_MS,
    });

    expect(() => insertSegment(boundary)).not.toThrow();
    expect(listSegments('sentinel-session')).toHaveLength(1);
  });
});

describe('空闲暂停标识', () => {
  it('reason 持久化为共享标识，能与手动暂停（null）区分', () => {
    insertSession(session({ status: 'finished', endedAt: BASE + HOUR }));
    insertPause({
      id: 'idle-pause',
      sessionId: 'sentinel-session',
      segmentId: null,
      pauseStartedAt: BASE,
      pauseEndedAt: BASE + 60_000,
      durationMs: 60_000,
      reason: IDLE_PAUSE_REASON,
      createdAt: BASE,
      updatedAt: BASE + 60_000,
    });
    insertPause({
      id: 'manual-pause',
      sessionId: 'sentinel-session',
      segmentId: null,
      pauseStartedAt: BASE + 60_000,
      pauseEndedAt: BASE + 120_000,
      durationMs: 60_000,
      reason: null,
      createdAt: BASE + 60_000,
      updatedAt: BASE + 120_000,
    });

    const pauses = listPauses('sentinel-session');
    expect(pauses.map((pause) => pause.reason)).toEqual([IDLE_PAUSE_REASON, null]);
    expect(isIdlePauseReason(pauses[0].reason)).toBe(true);
    expect(isIdlePauseReason(pauses[1].reason)).toBe(false);
  });
});
