import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LIVE_FOCUS_PROTOCOL_VERSION } from '@shared/sync/liveFocusProtocol';
import type { TimerSnapshot } from '@shared/types';

const runtimeConnection = vi.hoisted(() => ({
  current: null as { endpoint: string; accessToken: string; deviceId: string } | null,
}));

vi.mock('../electron/sync/deviceSyncService.js', () => ({
  getDeviceSyncRuntimeConnection: () => runtimeConnection.current,
  runDeviceSync: vi.fn(),
  setDeviceSyncLiveTelemetry: vi.fn(),
}));

vi.mock('../electron/db/index.js', () => ({
  getSession: vi.fn(),
  deleteSession: vi.fn(),
}));

import { FocusTimerController } from '../electron/timer/focusTimerController';
import { runDeviceSync } from '../electron/sync/deviceSyncService';
import { getSession } from '../electron/db/index';

const now = 1_783_000_000_000;

function snapshot(state: TimerSnapshot['state']): TimerSnapshot {
  const active = state === 'running' || state === 'paused';
  return {
    state,
    sessionId: active ? 'remote-session' : null,
    currentSegmentId: state === 'running' ? 'remote-segment' : null,
    currentTaskId: null,
    currentTaskTitle: null,
    currentTaskSource: null,
    sessionDefaultTaskId: null,
    sessionDefaultTaskTitle: null,
    activeElapsedMs: active ? 1_000 : 0,
    pauseElapsedMs: state === 'paused' ? 200 : 0,
    wallElapsedMs: active ? 1_000 : 0,
    currentPauseStartedAt: state === 'paused' ? now - 200 : null,
    segments: active
      ? [
          {
            id: 'remote-segment',
            taskId: null,
            taskTitle: null,
            taskSource: null,
            title: null,
            startedAt: now - 1_000,
            endedAt: state === 'running' ? null : now - 200,
            activeElapsedMs: 1_000,
          },
        ]
      : [],
    pauseEvents:
      state === 'paused'
        ? [
            {
              id: 'remote-pause',
              segmentId: 'remote-segment',
              pauseStartedAt: now - 200,
              pauseEndedAt: null,
              durationMs: 0,
              isCurrent: true,
            },
          ]
        : [],
    lastTick: now,
  };
}

function commandResponse(
  state: 'idle' | 'running' | 'paused',
  revision: number,
  sessionId = 'remote-session',
  ack: { status: 'applied' | 'conflict' | 'rejected'; errorCode?: string | null } = {
    status: 'applied',
  },
): Response {
  const observedAt = Date.now();
  const active = state !== 'idle';
  return new Response(
    JSON.stringify({
      protocolVersion: LIVE_FOCUS_PROTOCOL_VERSION,
      serverTime: observedAt,
      ack: {
        status: ack.status,
        errorCode: ack.errorCode ?? null,
        completedEntityId: state === 'idle' ? sessionId : null,
      },
      snapshot: {
        revision,
        state,
        session: active
          ? {
              id: sessionId,
              title: null,
              state,
              startedAt: observedAt - 1_000,
              activeElapsedMs: 1_000,
              pauseElapsedMs: state === 'paused' ? 200 : 0,
              wallElapsedMs: 1_000,
              currentPauseStartedAt: state === 'paused' ? observedAt - 200 : null,
              segments: [{ id: 'server-segment', startedAt: observedAt - 1_000, endedAt: null }],
              pauses: [],
              task: null,
              updatedAt: observedAt,
              lastCommandDeviceId: 'desktop-test-device',
            }
          : null,
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function deferredFetch() {
  const resolvers: Array<(response: Response) => void> = [];
  const bodies: Array<{ action?: string; sessionId?: string; expectedRevision?: number }> = [];
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
    if (init?.body) bodies.push(JSON.parse(String(init.body)).command);
    return new Promise<Response>((resolve) => resolvers.push(resolve));
  });
  return { spy, resolvers, bodies };
}

function liveController(state: TimerSnapshot['state']): FocusTimerController {
  const local = { getSnapshot: () => snapshot('idle'), onSnapshot: vi.fn(), dispose: vi.fn() };
  const controller = new FocusTimerController(local as never);
  const internal = controller as unknown as {
    liveMode: boolean;
    snapshot: TimerSnapshot;
    confirmedSnapshot: TimerSnapshot | null;
  };
  internal.liveMode = true;
  internal.snapshot = snapshot(state);
  internal.confirmedSnapshot = internal.snapshot;
  return controller;
}

describe('desktop interactive live focus feedback', () => {
  beforeEach(() => {
    runtimeConnection.current = {
      endpoint: 'http://127.0.0.1:18787',
      accessToken: 'desktop-live-test-token',
      deviceId: 'desktop-test-device',
    };
    vi.mocked(runDeviceSync).mockReset();
    vi.mocked(getSession).mockReset();
  });

  it('publishes start immediately and reconciles only after the authority ACK', async () => {
    const controller = liveController('idle');
    const seen: TimerSnapshot[] = [];
    controller.onSnapshot((value) => seen.push(value));
    const { spy, resolvers, bodies } = deferredFetch();
    try {
      const pending = controller.toggleFromUi();
      expect(controller.getSnapshot()).toMatchObject({
        state: 'running',
        pendingAction: 'start',
      });
      expect(seen[0]?.pendingAction).toBe('start');
      expect(bodies).toHaveLength(1);
      expect(bodies[0]?.action).toBe('start');
      resolvers[0](commandResponse('running', 2, bodies[0]?.sessionId ?? 'remote-session'));
      await expect(pending).resolves.toMatchObject({ state: 'running' });
      expect(controller.getSnapshot().pendingAction).toBeUndefined();
      expect(controller.getSnapshot().sessionId).toBe(bodies[0]?.sessionId);
    } finally {
      controller.dispose();
      spy.mockRestore();
    }
  });

  it('queues rapid start then pause without waiting for the first ACK', async () => {
    const controller = liveController('idle');
    const { spy, resolvers, bodies } = deferredFetch();
    try {
      const start = controller.toggleFromUi();
      expect(controller.getSnapshot().state).toBe('running');
      const pause = controller.toggleFromUi();
      expect(controller.getSnapshot()).toMatchObject({ state: 'paused', pendingAction: 'pause' });
      expect(bodies).toHaveLength(1);
      const startedId = bodies[0]?.sessionId ?? 'remote-session';
      resolvers[0](commandResponse('running', 2, startedId));
      await start;
      // Still showing the user's next intent while the pause is being sent.
      expect(controller.getSnapshot()).toMatchObject({ state: 'paused', pendingAction: 'pause' });
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toMatchObject({ action: 'pause', expectedRevision: 2 });
      resolvers[1](commandResponse('paused', 3, startedId));
      await expect(pause).resolves.toMatchObject({ state: 'paused' });
      expect(controller.getSnapshot().pendingAction).toBeUndefined();
    } finally {
      controller.dispose();
      spy.mockRestore();
    }
  });

  it('rolls back to the confirmed snapshot when the authority rejects the command', async () => {
    const controller = liveController('running');
    const seen: TimerSnapshot[] = [];
    controller.onSnapshot((value) => seen.push(value));
    const { spy, resolvers } = deferredFetch();
    try {
      const pending = controller.toggleFromUi();
      expect(controller.getSnapshot()).toMatchObject({
        state: 'paused',
        pendingAction: 'pause',
      });
      resolvers[0](
        commandResponse('running', 2, 'remote-session', {
          status: 'conflict',
          errorCode: 'revision_conflict',
        }),
      );
      await expect(pending).rejects.toThrow('云端 revision 已变化');
      expect(controller.getSnapshot()).toMatchObject({ state: 'running' });
      expect(controller.getSnapshot().pendingAction).toBeUndefined();
      expect(seen.at(-1)?.pendingAction).toBeUndefined();
    } finally {
      controller.dispose();
      spy.mockRestore();
    }
  });

  it('holds the finished screen through finish ACK while ledger import is pending', async () => {
    const controller = liveController('running');
    const { spy, resolvers } = deferredFetch();
    vi.mocked(runDeviceSync).mockImplementation(() => new Promise(() => {}));
    try {
      const pending = controller.stopFromUi();
      expect(controller.getSnapshot()).toMatchObject({
        state: 'finished',
        pendingAction: 'finish',
      });
      expect(controller.getSnapshot().segments.every((segment) => segment.endedAt !== null)).toBe(
        true,
      );
      resolvers[0](commandResponse('idle', 2, 'remote-session'));
      const result = await pending;
      expect(result).toMatchObject({
        state: 'finished',
        sessionId: 'remote-session',
        ledgerImportPending: true,
      });
      expect(result.pendingAction).toBeUndefined();
    } finally {
      controller.dispose();
      spy.mockRestore();
    }
  });
});
