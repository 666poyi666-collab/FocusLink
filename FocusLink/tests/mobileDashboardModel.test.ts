import { describe, expect, it } from 'vitest';
import {
  buildMobileDashboard,
  buildMobileDashboardInRange,
  mergeMobileDashboardRecords,
  mobileCustomStatsRange,
  mobileDashboardRecordSyncLabel,
  mobileDashboardRecordSyncTone,
  mobileDashboardWeekRange,
  mobileStatsRange,
  mobileTimelineIntervalAt,
  resolveMobileTimelineTasks,
  selectMobileDashboardLedger,
  summarizeMobileDashboardRecords,
} from '../src/mobile/dashboardModel';
import type {
  CachedBundle,
  PendingDeviceSyncBundle,
  PendingDeviceSyncState,
} from '../src/mobile/cache';
import type { DeviceSyncSessionBundle } from '../shared/sync/deviceProtocol';
import type { SyncedTask } from '../shared/sync/taskSnapshotProtocol';

const now = new Date(2026, 6, 21, 12, 0, 0, 0).getTime();

describe('mergeMobileDashboardRecords', () => {
  it('keeps cloud records synced when there are no local rows', () => {
    const cloud = makeRecord(0, 'cloud');
    const merged = mergeMobileDashboardRecords([cloud], []);

    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      entityId: 'session-cloud',
      origin: 'cloud',
      syncState: 'synced',
      sourceDeviceId: 'desktop-1',
      revision: 1,
      cacheKey: 'cloud:session-cloud',
    });
    expect(mobileDashboardRecordSyncLabel(merged[0])).toBe('已同步');
  });

  it('keeps local-only sessions and labels them as local, not synced', () => {
    const pending = makePending('session-local', 'pending', 0, 'phone-1');
    const merged = mergeMobileDashboardRecords([], [pending]);

    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      entityId: 'session-local',
      origin: 'local',
      syncState: 'pending',
      sourceDeviceId: 'phone-1',
      revision: 0,
      changeSeq: 0,
      cacheKey: 'local:session-local',
    });
    expect(mobileDashboardRecordSyncLabel(merged[0])).toBe('本机 · 未同步');
    expect(mobileDashboardRecordSyncLabel(merged[0])).not.toContain('已同步');
  });

  it('deduplicates a session by entityId and keeps the cloud copy', () => {
    const cloud = makeRecord(0, 'same');
    const local = makePending('session-same', 'conflict', 0, 'phone-1');
    // 本机副本故意换一个标题，确认最终展示的是云端那份。
    local.bundle.session.title = '本机旧标题';
    local.bundle.session.activeElapsedMs = 60_000;

    const merged = mergeMobileDashboardRecords([cloud], [local]);

    expect(merged).toHaveLength(1);
    expect(merged[0].origin).toBe('cloud');
    expect(merged[0].bundle.session.title).toBe('函数复习');
    expect(merged[0].bundle.session.activeElapsedMs).toBe(25 * 60_000);
    expect(summarizeMobileDashboardRecords(merged)).toMatchObject({ total: 1, cloud: 1, local: 0 });
  });

  it('keeps every sync state visible with distinct labels', () => {
    const states: PendingDeviceSyncState[] = [
      'pending',
      'uploading',
      'retry',
      'conflict',
      'rejected',
    ];
    const local = states.map((state, index) =>
      makePending(`session-${state}`, state, 0, `device-${index}`),
    );
    const merged = mergeMobileDashboardRecords([], local);
    const labels = merged.map((record) => mobileDashboardRecordSyncLabel(record));

    expect(labels).toEqual([
      '本机 · 未同步',
      '本机 · 上传中',
      '本机 · 待重试',
      '本机 · 同步冲突',
      '本机 · 同步失败',
    ]);
    expect(merged.map((record) => mobileDashboardRecordSyncTone(record))).toEqual(states);
    expect(summarizeMobileDashboardRecords(merged)).toEqual({
      total: 5,
      cloud: 0,
      local: 5,
      pending: 1,
      uploading: 1,
      retry: 1,
      conflict: 1,
      rejected: 1,
    });
  });

  it('preserves sessions from multiple devices instead of collapsing them by device', () => {
    const desktop = makeRecord(0, 'desktop');
    const phone = makePending('session-phone', 'pending', 0, 'phone-1');
    const tablet = makePending('session-tablet', 'retry', -1, 'tablet-1');

    const merged = mergeMobileDashboardRecords([desktop], [phone, tablet]);

    expect(merged).toHaveLength(3);
    expect(merged.map((record) => record.sourceDeviceId)).toEqual([
      'desktop-1',
      'phone-1',
      'tablet-1',
    ]);
    expect(merged.map((record) => record.entityId)).toEqual([
      'session-desktop',
      'session-phone',
      'session-tablet',
    ]);
  });

  it('feeds local focus time into the shared ledger totals', () => {
    const cloud = makeRecord(0, 'cloud');
    const local = makePending('session-local', 'pending', 0, 'phone-1');
    // 云端 09:00 那一段与本机记录错开两小时，避免共享账本把重叠区间合并。
    const offset = 2 * 60 * 60_000;
    local.bundle.session.startedAt += offset;
    local.bundle.session.endedAt = local.bundle.session.startedAt + 30 * 60_000;
    local.bundle.session.createdAt += offset;
    local.bundle.session.updatedAt += offset;
    local.bundle.session.activeElapsedMs = 20 * 60_000;
    local.bundle.segments[0].startedAt += offset;
    local.bundle.segments[0].activeElapsedMs = 20 * 60_000;
    local.bundle.segments[0].endedAt = local.bundle.segments[0].startedAt + 20 * 60_000;
    local.bundle.segments[0].createdAt += offset;
    local.bundle.segments[0].updatedAt += offset;
    local.bundle.pauses[0].pauseStartedAt = local.bundle.segments[0].endedAt;
    local.bundle.pauses[0].pauseEndedAt = local.bundle.pauses[0].pauseStartedAt + 5 * 60_000;
    const merged = mergeMobileDashboardRecords([cloud], [local]);

    const analytics = buildMobileDashboard(merged, 'today', now);

    expect(analytics.totals).toMatchObject({
      focusMs: 45 * 60_000,
      pauseMs: 10 * 60_000,
    });
    expect(analytics.activeDays).toBe(1);
    expect(analytics.tasks).toMatchObject([{ title: '函数复习', activeMs: 45 * 60_000 }]);
  });
});

describe('mobile dashboard ranges', () => {
  it('uses half-open local calendar windows for current and previous ranges', () => {
    expect(rangeDateKeys(mobileStatsRange('today', now))).toEqual(['2026-07-21', '2026-07-22']);
    expect(rangeDateKeys(mobileStatsRange('yesterday', now))).toEqual(['2026-07-20', '2026-07-21']);
    expect(rangeDateKeys(mobileStatsRange('7d', now))).toEqual(['2026-07-15', '2026-07-22']);
    expect(rangeDateKeys(mobileStatsRange('previous-7d', now))).toEqual([
      '2026-07-08',
      '2026-07-15',
    ]);
    expect(rangeDateKeys(mobileStatsRange('30d', now))).toEqual(['2026-06-22', '2026-07-22']);
    expect(rangeDateKeys(mobileStatsRange('previous-30d', now))).toEqual([
      '2026-05-23',
      '2026-06-22',
    ]);
    const today = mobileStatsRange('today', now);
    expect(new Date(today.start).getHours()).toBe(0);
    expect(new Date(today.end).getHours()).toBe(0);
  });

  it('starts the weekly KPI window on Monday', () => {
    // 2026-07-21 是周二；2026-07-20 是周一；2026-07-26 是周日。
    expect(rangeDateKeys(mobileDashboardWeekRange(now))).toEqual(['2026-07-20', '2026-07-27']);
    expect(rangeDateKeys(mobileDashboardWeekRange(new Date(2026, 6, 20, 9).getTime()))).toEqual([
      '2026-07-20',
      '2026-07-27',
    ]);
    expect(rangeDateKeys(mobileDashboardWeekRange(new Date(2026, 6, 26, 23).getTime()))).toEqual([
      '2026-07-20',
      '2026-07-27',
    ]);
  });

  it('normalizes an inclusive custom date selection without accepting rolled dates', () => {
    const range = mobileCustomStatsRange('2026-03-07', '2026-03-09');
    expect(range && rangeDateKeys(range)).toEqual(['2026-03-07', '2026-03-10']);
    expect(mobileCustomStatsRange('2026-02-30', '2026-03-02')).toBeNull();
    expect(mobileCustomStatsRange('2026-03-10', '2026-03-09')).toBeNull();
    expect(mobileCustomStatsRange('2026/03/07', '2026-03-09')).toBeNull();
  });

  it('keeps custom local dates half-open across a daylight-saving transition', () => {
    const previousTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    process.env.TZ = 'America/New_York';
    try {
      const range = mobileCustomStatsRange('2026-03-07', '2026-03-09');
      const dstNow = new Date(2026, 2, 9, 12, 0, 0, 0).getTime();
      const yesterday = mobileStatsRange('yesterday', dstNow);
      const sevenDays = mobileStatsRange('7d', dstNow);
      expect(range).not.toBeNull();
      expect(range && rangeDateKeys(range)).toEqual(['2026-03-07', '2026-03-10']);
      expect(range && range.end - range.start).toBe(71 * 60 * 60_000);
      expect(rangeDateKeys(yesterday)).toEqual(['2026-03-08', '2026-03-09']);
      expect(yesterday.end - yesterday.start).toBe(23 * 60 * 60_000);
      expect(rangeDateKeys(sevenDays)).toEqual(['2026-03-03', '2026-03-10']);
      expect(sevenDays.end - sevenDays.start).toBe(167 * 60 * 60_000);
    } finally {
      process.env.TZ = previousTimezone;
    }
  });
});

describe('mobile dashboard ledger', () => {
  it('builds the mobile surface from the shared effective-day ledger', () => {
    const result = buildMobileDashboard([makeRecord(0, 'one')], 'today', now);

    expect(result.dayLedgers).toHaveLength(1);
    expect(result.dayLedgers[0].totals).toMatchObject({
      focusMs: 25 * 60_000,
      pauseMs: 5 * 60_000,
      gapMs: 0,
      observationMs: 30 * 60_000,
    });
    expect(result.tasks).toEqual([
      {
        key: 'ticktick:task-1',
        taskId: 'task-1',
        title: '函数复习',
        activeMs: 25 * 60_000,
        segmentCount: 1,
        estimated: false,
      },
    ]);
  });

  it('keeps each day independent and aggregates exact focus and pause', () => {
    const current = makeRecord(0, 'current');
    const previous = makeRecord(-1, 'previous');
    const result = buildMobileDashboardInRange(
      [previous, current],
      mobileStatsRange('7d', now),
      now,
    );

    expect(result.totals).toMatchObject({ focusMs: 50 * 60_000, pauseMs: 10 * 60_000 });
    expect(result.dayLedgers).toHaveLength(7);
    expect(result.dayLedgers.filter((ledger) => ledger.status === 'observed')).toHaveLength(2);
    expect(result.tasks).toMatchObject([{ title: '函数复习', activeMs: 50 * 60_000 }]);
  });

  it('selects the requested day and otherwise falls back to the latest observed day', () => {
    const analytics = buildMobileDashboardInRange(
      [makeRecord(-1, 'previous'), makeRecord(0, 'current')],
      mobileStatsRange('7d', now),
      now,
    );

    expect(selectMobileDashboardLedger(analytics.dayLedgers, '2026-07-20')?.date).toBe(
      '2026-07-20',
    );
    expect(selectMobileDashboardLedger(analytics.dayLedgers, null)?.date).toBe('2026-07-21');
    expect(selectMobileDashboardLedger(analytics.dayLedgers, '2099-01-01')).toBeUndefined();
  });
});

describe('mobile timeline task resolution', () => {
  it('uses the current task snapshot instead of the finished session as task completion', () => {
    const record = makeRecord(0, 'one');
    const focus = makeInterval(
      'focus',
      record.bundle.segments[0].startedAt,
      record.bundle.segments[0].endedAt!,
      record.bundle.segments[0].id,
    );
    const pause = makeInterval(
      'pause',
      record.bundle.pauses[0].pauseStartedAt,
      record.bundle.pauses[0].pauseEndedAt!,
      record.bundle.pauses[0].id,
    );

    expect(record.bundle.session.status).toBe('finished');
    expect(resolveMobileTimelineTasks(focus, [record], [makeTask(false)])).toMatchObject([
      { title: '函数复习', state: 'pending' },
    ]);
    expect(resolveMobileTimelineTasks(focus, [record], [makeTask(true)])).toMatchObject([
      { title: '函数复习', state: 'completed' },
    ]);
    expect(resolveMobileTimelineTasks(focus, [record], [])).toMatchObject([{ state: 'missing' }]);
    expect(resolveMobileTimelineTasks(focus, [record], null)).toMatchObject([{ state: 'unknown' }]);
    expect(resolveMobileTimelineTasks(pause, [record], [makeTask(false)])).toMatchObject([
      { title: '函数复习', state: 'pending' },
    ]);
  });

  it('marks an unlinked segment without inventing a task', () => {
    const record = makeRecord(0, 'one');
    record.bundle.segments[0].taskId = null;
    record.bundle.segments[0].taskSource = null;
    record.bundle.segments[0].title = '自由阅读';
    const focus = makeInterval(
      'focus',
      record.bundle.segments[0].startedAt,
      record.bundle.segments[0].endedAt!,
      record.bundle.segments[0].id,
    );

    expect(resolveMobileTimelineTasks(focus, [record], [makeTask(false)])).toMatchObject([
      { title: '自由阅读', state: 'unlinked' },
    ]);
  });

  it('assigns an adjacent timeline boundary to one interval without overlap', () => {
    const startedAt = new Date(2026, 6, 21, 9, 0, 0, 0).getTime();
    const boundary = startedAt + 25 * 60_000;
    const first = makeInterval('focus', startedAt, boundary, 'segment-1');
    const second = makeInterval('pause', boundary, boundary + 5 * 60_000, 'pause-1');

    expect(mobileTimelineIntervalAt([first, second], boundary - 1)).toBe(first);
    expect(mobileTimelineIntervalAt([first, second], boundary)).toBe(second);
    expect(mobileTimelineIntervalAt([first, second], second.endedAt)).toBeUndefined();
  });
});

function makeRecord(dayOffset: number, suffix: string): CachedBundle {
  const day = new Date(now);
  day.setDate(day.getDate() + dayOffset);
  day.setHours(9, 0, 0, 0);
  const startedAt = day.getTime();
  const entityId = `session-${suffix}`;
  return {
    entityId,
    revision: 1,
    changeSeq: 1,
    sourceDeviceId: 'desktop-1',
    bundle: {
      session: {
        id: entityId,
        title: '函数复习',
        status: 'finished',
        startedAt,
        endedAt: startedAt + 30 * 60_000,
        activeElapsedMs: 25 * 60_000,
        pauseElapsedMs: 5 * 60_000,
        wallElapsedMs: 30 * 60_000,
        defaultTaskId: 'task-1',
        defaultTaskSource: 'ticktick',
        defaultTaskTitle: '函数复习',
        note: null,
        createdAt: startedAt,
        updatedAt: startedAt + 30 * 60_000,
      },
      segments: [
        {
          id: `segment-${suffix}`,
          sessionId: entityId,
          taskId: 'task-1',
          taskSource: 'ticktick',
          title: '函数复习',
          startedAt,
          endedAt: startedAt + 25 * 60_000,
          activeElapsedMs: 25 * 60_000,
          note: null,
          tomatodoSubject: null,
          createdAt: startedAt,
          updatedAt: startedAt + 25 * 60_000,
        },
      ],
      pauses: [
        {
          id: `pause-${suffix}`,
          sessionId: entityId,
          segmentId: `segment-${suffix}`,
          pauseStartedAt: startedAt + 25 * 60_000,
          pauseEndedAt: startedAt + 30 * 60_000,
          durationMs: 5 * 60_000,
          reason: null,
          createdAt: startedAt + 25 * 60_000,
          updatedAt: startedAt + 30 * 60_000,
        },
      ],
    },
  };
}

function makePending(
  entityId: string,
  state: PendingDeviceSyncState,
  dayOffset: number,
  syncDeviceId: string,
): PendingDeviceSyncBundle {
  const source = makeRecord(dayOffset, entityId.replace(/^session-/, ''));
  const bundle = structuredClone(source.bundle) as DeviceSyncSessionBundle;
  bundle.session.id = entityId;
  bundle.session.title = '函数复习';
  for (const segment of bundle.segments) segment.sessionId = entityId;
  for (const pause of bundle.pauses) pause.sessionId = entityId;
  return {
    opId: `op-${entityId}`,
    entityId,
    bundle,
    state,
    attemptCount: state === 'retry' ? 2 : 0,
    nextRetryAt: state === 'retry' ? now + 60_000 : 0,
    lastErrorCode: state === 'conflict' || state === 'rejected' ? 'conflict' : null,
    syncDeviceId,
    createdAt: bundle.session.createdAt,
    updatedAt: bundle.session.updatedAt,
  };
}

function makeInterval(
  kind: 'focus' | 'pause',
  startedAt: number,
  endedAt: number,
  sourceId: string,
) {
  return {
    kind,
    startedAt,
    endedAt,
    durationMs: endedAt - startedAt,
    sessionIds: ['session-one'],
    sourceIds: [sourceId],
    estimated: false as const,
  };
}

function makeTask(isCompleted: boolean): SyncedTask {
  return {
    id: 'task-1',
    source: 'ticktick',
    projectId: null,
    title: '函数复习',
    status: isCompleted ? 'completed' : null,
    priority: null,
    startDate: null,
    dueDate: null,
    recurrence: null,
    tags: [],
    parentId: null,
    isCompleted,
    updatedAt: now,
  };
}

function rangeDateKeys(range: { start: number; end: number }): [string, string] {
  return [dateKey(range.start), dateKey(range.end)];
}

function dateKey(timestamp: number): string {
  const date = new Date(timestamp);
  return [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}
