import { liveSegmentActiveElapsedMs } from '@shared/sync/liveFocusTime';
import {
  liveSegmentTask,
  liveSegmentTitle,
  type LiveFocusTaskContext,
} from '@shared/sync/liveFocusProtocol';
import type { FocusSegment, FocusSession, PauseEvent } from '@shared/types';
import type { DeviceSyncSessionBundle } from '@shared/sync/deviceProtocol';
import type { LiveFocusSnapshotLike } from './runtimeModel';

/**
 * Project the currently displayed live/offline session into the same ledger shape
 * the desktop injects into sessions.analytics. Without this, the desktop counts
 * the session that is still running while the phone only sums completed bundles,
 * so "today" can never agree during a focus session.
 */
export function activeLiveFocusBundle(
  snapshot: LiveFocusSnapshotLike | null,
): DeviceSyncSessionBundle | null {
  if (!snapshot || snapshot.state === 'idle' || !snapshot.sessionId) return null;
  const offset = snapshot.observedAt - snapshot.serverTime;
  const local = (timestamp: number | null) => (timestamp === null ? null : timestamp + offset);
  const startedAt =
    local(snapshot.startedAt) ??
    local(snapshot.segments[0]?.startedAt ?? null) ??
    snapshot.observedAt;
  const sessionTask: LiveFocusTaskContext | null =
    snapshot.taskId && snapshot.taskSource
      ? {
          taskId: snapshot.taskId,
          taskSource: snapshot.taskSource,
          taskTitle: snapshot.taskTitle,
        }
      : null;

  const segments = snapshot.segments.map((segment) => {
    const start = local(segment.startedAt) ?? startedAt;
    const end = local(segment.endedAt);
    const task = liveSegmentTask(segment, sessionTask);
    return {
      id: segment.id,
      sessionId: snapshot.sessionId!,
      taskId: task?.taskId ?? null,
      taskSource: task?.taskSource ?? null,
      title: liveSegmentTitle(segment, sessionTask, snapshot.title),
      startedAt: start,
      endedAt: end,
      activeElapsedMs: liveSegmentActiveElapsedMs(segment, snapshot.pauses, snapshot.serverTime),
      note: null,
      tomatodoSubject: null,
      createdAt: start,
      updatedAt: end ?? start,
    } satisfies Omit<FocusSegment, 'cloudFocusId'>;
  });

  const pauses = snapshot.pauses.map((pause) => {
    const start = local(pause.startedAt) ?? snapshot.observedAt;
    const end = local(pause.endedAt);
    return {
      id: pause.id,
      sessionId: snapshot.sessionId!,
      segmentId: pause.segmentId,
      pauseStartedAt: start,
      pauseEndedAt: end,
      durationMs: end === null ? 0 : Math.max(0, end - start),
      reason: null,
      createdAt: start,
      updatedAt: end ?? start,
    } satisfies PauseEvent;
  });

  const closedPauseMs = pauses.reduce((sum, pause) => sum + pause.durationMs, 0);
  const session: FocusSession = {
    id: snapshot.sessionId,
    title: snapshot.title,
    status: 'active',
    startedAt,
    endedAt: null,
    activeElapsedMs: snapshot.activeElapsedMs,
    pauseElapsedMs: closedPauseMs,
    wallElapsedMs: snapshot.wallElapsedMs,
    defaultTaskId: sessionTask?.taskId ?? null,
    defaultTaskSource: sessionTask?.taskSource ?? null,
    defaultTaskTitle: sessionTask?.taskTitle ?? null,
    note: null,
    createdAt: startedAt,
    updatedAt: snapshot.updatedAt,
  };

  return { session, segments, pauses };
}
