import { describe, expect, it } from 'vitest';

import type { CachedBundle } from '../src/mobile/cache';
import { activeLiveFocusBundle } from '../src/mobile/activeLedgerProjection';
import {
  buildMobileDashboardInRange,
  mergeMobileDashboardRecords,
} from '../src/mobile/dashboardModel';
import type { LiveFocusSnapshotLike } from '../src/mobile/runtimeModel';

const MIN = 60_000;
const day = new Date(2026, 6, 21, 0, 0, 0, 0).getTime();
const now = new Date(2026, 6, 21, 12, 0, 0, 0).getTime();

function live(overrides: Partial<LiveFocusSnapshotLike> = {}): LiveFocusSnapshotLike {
  const startedAt = now - 30 * MIN;
  return {
    state: 'running',
    revision: 4,
    sessionId: 'active-session',
    startedAt,
    updatedAt: now,
    serverTime: now,
    observedAt: now,
    activeElapsedMs: 30 * MIN,
    pauseElapsedMs: 0,
    wallElapsedMs: 30 * MIN,
    currentStateStartedAt: startedAt,
    segments: [{ id: 'active-segment', startedAt, endedAt: null }],
    pauses: [],
    title: '函数复习',
    ownerDeviceId: 'desktop-1',
    taskId: 'task-1',
    taskSource: 'local',
    taskTitle: '函数复习',
    ...overrides,
  };
}

function completed(id: string, start: number, duration: number): CachedBundle {
  return {
    entityId: id,
    revision: 1,
    changeSeq: 1,
    sourceDeviceId: 'desktop-1',
    bundle: {
      session: {
        id,
        title: '旧任务',
        status: 'finished',
        startedAt: start,
        endedAt: start + duration,
        activeElapsedMs: duration,
        pauseElapsedMs: 0,
        wallElapsedMs: duration,
        defaultTaskId: null,
        defaultTaskSource: null,
        defaultTaskTitle: null,
        note: null,
        createdAt: start,
        updatedAt: start + duration,
      },
      segments: [
        {
          id: `${id}-segment`,
          sessionId: id,
          taskId: null,
          taskSource: null,
          title: null,
          startedAt: start,
          endedAt: start + duration,
          activeElapsedMs: duration,
          note: null,
          tomatodoSubject: null,
          createdAt: start,
          updatedAt: start + duration,
        },
      ],
      pauses: [],
    },
  };
}

describe('mobile active-session stats parity', () => {
  it('projects the running session and counts it like the desktop', () => {
    const bundle = activeLiveFocusBundle(live());
    expect(bundle?.session).toMatchObject({
      id: 'active-session',
      status: 'active',
      endedAt: null,
      activeElapsedMs: 30 * MIN,
      defaultTaskId: 'task-1',
    });
    expect(bundle?.segments[0]).toMatchObject({
      id: 'active-segment',
      endedAt: null,
      activeElapsedMs: 30 * MIN,
    });
    const completedRecord = completed('earlier', day + 9 * 60 * MIN, 15 * MIN);
    const merged = mergeMobileDashboardRecords([completedRecord], [], {
      entityId: bundle!.session.id,
      bundle: bundle!,
      origin: 'cloud',
    });
    const analytics = buildMobileDashboardInRange(
      merged,
      { start: day, end: day + 24 * 60 * MIN },
      now,
    );
    expect(merged).toHaveLength(2);
    expect(analytics.totals.focusMs).toBe(45 * MIN);
    expect(analytics.sessionActive).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: 'active-session', activeMs: 30 * MIN }),
      ]),
    );
  });

  it('does not double-count when the completed bundle for the same session already exists', () => {
    const bundle = activeLiveFocusBundle(live())!;
    const completedSame = completed('active-session', now - 31 * MIN, 31 * MIN);
    const merged = mergeMobileDashboardRecords([completedSame], [], {
      entityId: bundle.session.id,
      bundle,
      origin: 'cloud',
    });
    expect(merged).toHaveLength(1);
    expect(merged[0].active).toBeUndefined();
    expect(merged[0].bundle.session.status).toBe('finished');
  });

  it('returns null when there is no active focus to project', () => {
    expect(activeLiveFocusBundle(null)).toBeNull();
    expect(activeLiveFocusBundle(live({ state: 'idle', sessionId: null }))).toBeNull();
  });
});
