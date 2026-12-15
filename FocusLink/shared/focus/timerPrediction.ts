import type { SegmentSummary, TaskSource, TimerPendingAction, TimerSnapshot } from '../types';

export interface TimerPredictionTask {
  taskId: string;
  taskSource: TaskSource;
  taskTitle?: string | null;
}

export interface TimerPredictionInput {
  now: number;
  sessionId?: string;
  segmentId?: string;
  pauseId?: string;
  task?: TimerPredictionTask | null;
  title?: string | null;
}

/**
 * Pure display prediction for an interactive live timer command.
 *
 * The result is deliberately never written to SQLite or reported as an authority ACK.
 * The controller publishes it for one frame, then replaces it with the authoritative
 * snapshot or rolls back to the last confirmed one. Keeping this pure lets the desktop
 * and its contract tests use the exact same transition instead of duplicating the math.
 */
export function predictTimerSnapshot(
  snapshot: TimerSnapshot,
  action: TimerPendingAction,
  input: TimerPredictionInput,
): TimerSnapshot {
  const now = input.now;
  if (action === 'start') return predictStart(input, now);

  const segments = snapshot.segments.map((segment) => ({ ...segment }));
  const pauseEvents = snapshot.pauseEvents.map((pause) => ({ ...pause }));
  const currentSegment = segments.find((segment) => segment.id === snapshot.currentSegmentId);
  const runningDelta = snapshot.state === 'running' ? Math.max(0, now - snapshot.lastTick) : 0;
  const activeElapsedMs = snapshot.activeElapsedMs + runningDelta;
  const startedAt = earliestStart(snapshot);
  const wallElapsedMs = Math.max(snapshot.wallElapsedMs, now - startedAt);

  if (action === 'pause') {
    if (currentSegment) {
      currentSegment.activeElapsedMs += runningDelta;
      currentSegment.endedAt = now;
    }
    const segmentId = currentSegment?.id ?? snapshot.currentSegmentId ?? null;
    pauseEvents.push({
      id: input.pauseId ?? `pending-pause-${now}`,
      segmentId,
      pauseStartedAt: now,
      pauseEndedAt: null,
      durationMs: 0,
      isCurrent: true,
    });
    return {
      ...snapshot,
      state: 'paused',
      pendingAction: action,
      activeElapsedMs,
      wallElapsedMs,
      currentSegmentId: null,
      currentPauseStartedAt: now,
      segments,
      pauseEvents,
      lastTick: now,
      ledgerImportPending: undefined,
    };
  }

  if (action === 'resume') {
    const openPause = pauseEvents.find((pause) => pause.pauseEndedAt === null);
    let pauseElapsedMs = snapshot.pauseElapsedMs;
    if (openPause) {
      const duration = Math.max(0, now - openPause.pauseStartedAt);
      openPause.pauseEndedAt = now;
      openPause.durationMs = duration;
      openPause.isCurrent = false;
      pauseElapsedMs += duration;
    }
    const segmentId = input.segmentId ?? `pending-segment-${now}`;
    const taskId = snapshot.currentTaskId ?? snapshot.sessionDefaultTaskId;
    const taskTitle = snapshot.currentTaskTitle ?? snapshot.sessionDefaultTaskTitle;
    const taskSource = snapshot.currentTaskSource ?? null;
    segments.push({
      id: segmentId,
      taskId,
      taskTitle,
      taskSource,
      title: taskTitle,
      startedAt: now,
      endedAt: null,
      activeElapsedMs: 0,
    });
    return {
      ...snapshot,
      state: 'running',
      pendingAction: action,
      activeElapsedMs,
      pauseElapsedMs,
      wallElapsedMs,
      currentSegmentId: segmentId,
      currentPauseStartedAt: null,
      segments,
      pauseEvents,
      lastTick: now,
      ledgerImportPending: undefined,
    };
  }

  // finish
  if (currentSegment) {
    currentSegment.activeElapsedMs += runningDelta;
    currentSegment.endedAt = now;
  }
  let pauseElapsedMs = snapshot.pauseElapsedMs;
  for (const pause of pauseEvents) {
    if (pause.pauseEndedAt === null) {
      pause.pauseEndedAt = now;
      pause.durationMs = Math.max(0, now - pause.pauseStartedAt);
      pause.isCurrent = false;
      pauseElapsedMs += pause.durationMs;
    }
  }
  for (const segment of segments) {
    if (segment.endedAt === null) segment.endedAt = now;
  }
  return {
    ...snapshot,
    state: 'finished',
    pendingAction: action,
    activeElapsedMs,
    pauseElapsedMs,
    wallElapsedMs,
    currentSegmentId: null,
    currentPauseStartedAt: null,
    segments,
    pauseEvents,
    lastTick: now,
    ledgerImportPending: undefined,
  };
}

function predictStart(input: TimerPredictionInput, now: number): TimerSnapshot {
  const segmentId = input.segmentId ?? `pending-segment-${now}`;
  const task = input.task ?? null;
  const title = input.title ?? task?.taskTitle ?? null;
  const taskSource = task?.taskSource ?? null;
  const segment: SegmentSummary = {
    id: segmentId,
    taskId: task?.taskId ?? null,
    taskTitle: task?.taskTitle ?? null,
    taskSource,
    title,
    startedAt: now,
    endedAt: null,
    activeElapsedMs: 0,
  };
  return {
    state: 'running',
    pendingAction: 'start',
    sessionId: input.sessionId ?? `pending-session-${now}`,
    currentSegmentId: segmentId,
    currentTaskId: task?.taskId ?? null,
    currentTaskTitle: title,
    currentTaskSource: taskSource,
    sessionDefaultTaskId: task?.taskId ?? null,
    sessionDefaultTaskTitle: title,
    activeElapsedMs: 0,
    pauseElapsedMs: 0,
    wallElapsedMs: 0,
    currentPauseStartedAt: null,
    segments: [segment],
    pauseEvents: [],
    lastTick: now,
  };
}

function earliestStart(snapshot: TimerSnapshot): number {
  const starts = [
    ...snapshot.segments.map((segment) => segment.startedAt),
    ...snapshot.pauseEvents.map((pause) => pause.pauseStartedAt),
  ].filter((value) => Number.isFinite(value) && value > 0);
  return starts.length > 0 ? Math.min(...starts) : snapshot.lastTick;
}
