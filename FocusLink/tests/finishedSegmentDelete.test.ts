import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FocusSegment, FocusSession } from '../shared/types';

const fixture = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.userData } }));
vi.mock('../electron/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { onRecordMutated } from '../electron/automation/recordVersioning';
import {
  closeDatabase,
  deleteFinishedSegment,
  getSession,
  initDatabase,
  insertPause,
  insertSegment,
  insertSession,
  listPauses,
  listSegments,
} from '../electron/db/index';

const minute = 60_000;
const start = new Date(2026, 11, 6, 22).getTime();
const session: FocusSession = {
  id: 'overnight',
  title: '复习',
  status: 'finished',
  startedAt: start,
  endedAt: start + 720 * minute,
  activeElapsedMs: 695 * minute,
  pauseElapsedMs: 25 * minute,
  wallElapsedMs: 720 * minute,
  defaultTaskId: null,
  defaultTaskSource: null,
  defaultTaskTitle: null,
  note: null,
  createdAt: start,
  updatedAt: start + 720 * minute,
};

function segment(id: string, offset: number, duration: number): FocusSegment {
  const startedAt = start + offset * minute;
  const endedAt = startedAt + duration * minute;
  return {
    id,
    sessionId: session.id,
    taskId: null,
    taskSource: null,
    title: null,
    startedAt,
    endedAt,
    activeElapsedMs: duration * minute,
    cloudFocusId: null,
    note: null,
    tomatodoSubject: null,
    createdAt: startedAt,
    updatedAt: endedAt,
  };
}

beforeEach(() => {
  fixture.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'focuslink-segment-delete-'));
  initDatabase();
});

afterEach(() => {
  closeDatabase();
  fs.rmSync(fixture.userData, { recursive: true, force: true });
});

it('removes only the overnight segment, retains the session and pause, and broadcasts once', () => {
  insertSession(session);
  insertSegment(segment('keep', 0, 30));
  // 单段上限 8 小时落地后，任何 >8h 的 fixture 都与哨兵自相矛盾；7h45m 仍覆盖跨夜长片段。
  const overnight = segment('remove', 30, 465);
  insertSegment(overnight);
  const pauseStart = overnight.endedAt!;
  insertPause({
    id: 'pause',
    sessionId: session.id,
    segmentId: overnight.id,
    pauseStartedAt: pauseStart,
    pauseEndedAt: session.endedAt,
    durationMs: 25 * minute,
    reason: null,
    createdAt: pauseStart,
    updatedAt: session.endedAt!,
  });
  const listener = vi.fn();
  const unsubscribe = onRecordMutated(listener);
  try {
    expect(deleteFinishedSegment(overnight.id)).toBe(true);
    expect(deleteFinishedSegment(overnight.id)).toBe(false);
    expect(listSegments(session.id).map(({ id }) => id)).toEqual(['keep']);
    expect(listPauses(session.id)).toEqual([
      expect.objectContaining({ id: 'pause', segmentId: null, durationMs: 25 * minute }),
    ]);
    expect(getSession(session.id)).toMatchObject({
      activeElapsedMs: 30 * minute,
      pauseElapsedMs: 25 * minute,
      endedAt: session.endedAt,
      wallElapsedMs: 720 * minute,
    });
    expect(listener).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: session.id, domain: 'human' }),
    );
    expect(deleteFinishedSegment('keep')).toBe(true);
    expect(getSession(session.id)?.activeElapsedMs).toBe(0);
  } finally {
    unsubscribe();
  }
});

it('rejects even a closed segment when its parent session is still active', () => {
  insertSession({ ...session, status: 'active', endedAt: null });
  insertSegment(segment('keep', 0, 30));
  expect(() => deleteFinishedSegment('keep')).toThrow('结束后才能删除');
  expect(listSegments(session.id)).toHaveLength(1);
});
