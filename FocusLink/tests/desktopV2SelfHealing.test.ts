import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.userData } }));
vi.mock('../electron/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { closeDatabase, getDb, initDatabase } from '../electron/db/index';
import {
  convergeOpenV2ConflictsLocally,
  readDesktopV2Status,
} from '../electron/sync/v2OutboxStore';
import {
  failDeviceSyncHealingRound,
  readDeviceSyncHealingStatus,
  shouldDeferAutomaticDeviceSync,
} from '../electron/sync/deviceSyncHealingStore';
import {
  DEVICE_SYNC_HEALING_CAP_MS,
  beginDeviceSyncHealing,
  completeDeviceSyncHealing,
  deviceSyncHealingDelayMs,
  failDeviceSyncHealing,
  shouldWaitForDeviceSyncHealing,
} from '../shared/sync/deviceSyncSelfHealing';

const SCOPE = 'scope-local-priority';

beforeEach(() => {
  fixture.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'focuslink-v2-heal-'));
  initDatabase();
});

afterEach(() => {
  closeDatabase();
  fs.rmSync(fixture.userData, { recursive: true, force: true });
});

function insertConflict(conflictId: string, entityId: string, status = 'open'): void {
  getDb()
    .prepare(
      `INSERT INTO sync_v2_conflicts (
         connection_scope, conflict_id, entity_type, entity_id, base_payload,
         local_payload, remote_payload, conflict_fields, source_device_ids,
         status, resolution_op_id, created_at, resolved_at
       ) VALUES (?, ?, 'focus_metadata_v2', ?, NULL, '{"title":"local"}',
         '{"title":"remote"}', '["payload"]', '["device-phone1"]', ?, NULL, ?, NULL)`,
    )
    .run(SCOPE, conflictId, entityId, status, 100);
}

function insertOutboxConflict(opId: string, entityId: string): void {
  getDb()
    .prepare(
      `INSERT INTO sync_v2_outbox (
         connection_scope, op_id, entity_type, entity_id, kind, base_revision,
         base_fingerprint, payload, device_id, account_generation, state,
         attempt_count, next_retry_at, lease_id, lease_expires_at, claimed_at,
         error_code, created_at, updated_at
       ) VALUES (?, ?, 'focus_metadata_v2', ?, 'put', 1, NULL, '{"title":"local"}',
         'device-desktop1', 1, 'conflict', 1, 0, NULL, NULL, NULL,
         'revision_conflict', 100, 100)`,
    )
    .run(SCOPE, opId, entityId);
}

describe('desktop local-priority conflict convergence', () => {
  it('resolves every open conflict, supersedes terminal outbox work and audits all of it', () => {
    insertConflict('remote-1-focus_metadata_v2-session-a', 'session-a');
    insertConflict('remote-2-focus_metadata_v2-session-b', 'session-b');
    insertOutboxConflict('ack-local-attempt', 'session-a');
    expect(readDesktopV2Status(SCOPE)).toMatchObject({ pending: 0, conflicts: 3, rejected: 0 });

    const converged = convergeOpenV2ConflictsLocally(SCOPE, 500);

    expect(converged).toEqual({ resolvedConflicts: 2, supersededOperations: 1 });
    expect(readDesktopV2Status(SCOPE).conflicts).toBe(0);
    const conflicts = getDb()
      .prepare(
        `SELECT conflict_id, status, resolution_op_id, resolved_at
         FROM sync_v2_conflicts WHERE connection_scope = ? ORDER BY conflict_id`,
      )
      .all(SCOPE) as Array<{
      conflict_id: string;
      status: string;
      resolution_op_id: string;
      resolved_at: number;
    }>;
    expect(conflicts).toEqual([
      {
        conflict_id: 'remote-1-focus_metadata_v2-session-a',
        status: 'resolved',
        resolution_op_id: 'local-priority:remote-1-focus_metadata_v2-session-a',
        resolved_at: 500,
      },
      {
        conflict_id: 'remote-2-focus_metadata_v2-session-b',
        status: 'resolved',
        resolution_op_id: 'local-priority:remote-2-focus_metadata_v2-session-b',
        resolved_at: 500,
      },
    ]);
    const history = getDb()
      .prepare(
        `SELECT op_id, entity_id, status, revision, error_code, completed_at
         FROM sync_v2_operation_history WHERE connection_scope = ? ORDER BY op_id`,
      )
      .all(SCOPE) as Array<Record<string, unknown>>;
    expect(history).toEqual([
      {
        op_id: 'local-priority-outbox:ack-local-attempt',
        entity_id: 'session-a',
        status: 'locally-superseded',
        revision: null,
        error_code: 'local_priority_convergence',
        completed_at: 500,
      },
      {
        op_id: 'local-priority:remote-1-focus_metadata_v2-session-a',
        entity_id: 'session-a',
        status: 'resolved',
        revision: null,
        error_code: 'local_priority_convergence',
        completed_at: 500,
      },
      {
        op_id: 'local-priority:remote-2-focus_metadata_v2-session-b',
        entity_id: 'session-b',
        status: 'resolved',
        revision: null,
        error_code: 'local_priority_convergence',
        completed_at: 500,
      },
    ]);
    expect(convergeOpenV2ConflictsLocally(SCOPE, 600)).toEqual({
      resolvedConflicts: 0,
      supersededOperations: 0,
    });
  });

  it('rolls the whole pass back when the audit insert fails', () => {
    insertConflict('remote-1-focus_metadata_v2-session-a', 'session-a');
    insertOutboxConflict('ack-local-attempt', 'session-a');
    getDb().exec(`
      CREATE TRIGGER fail_local_priority_audit
      BEFORE INSERT ON sync_v2_operation_history
      WHEN NEW.error_code = 'local_priority_convergence'
      BEGIN
        SELECT RAISE(ABORT, 'audit failure');
      END;
    `);

    expect(() => convergeOpenV2ConflictsLocally(SCOPE, 500)).toThrow(/audit failure/);

    const conflict = getDb()
      .prepare(
        `SELECT status, resolution_op_id, resolved_at FROM sync_v2_conflicts
         WHERE connection_scope = ? AND conflict_id = ?`,
      )
      .get(SCOPE, 'remote-1-focus_metadata_v2-session-a') as Record<string, unknown>;
    expect(conflict).toEqual({ status: 'open', resolution_op_id: null, resolved_at: null });
    const outbox = getDb()
      .prepare(`SELECT state FROM sync_v2_outbox WHERE connection_scope = ? AND op_id = ?`)
      .get(SCOPE, 'ack-local-attempt') as Record<string, unknown>;
    expect(outbox).toEqual({ state: 'conflict' });
    expect(
      getDb()
        .prepare(
          'SELECT COUNT(*) AS count FROM sync_v2_operation_history WHERE connection_scope = ?',
        )
        .get(SCOPE),
    ).toEqual({ count: 0 });
  });
});

describe('device credential refresh validation', () => {
  const currentToken = `fl2_account1_desktop1_${'a'.repeat(32)}`;
  const validToken = `fl2_account1_desktop1_${'b'.repeat(32)}`;

  it('rejects an endpoint that switches account or device', async () => {
    const { requestDeviceSyncCredentialRefresh } =
      await import('../electron/sync/deviceSyncCredentialRefresh');
    await expect(
      requestDeviceSyncCredentialRefresh({
        endpoint: 'https://sync.example.test',
        accessToken: currentToken,
        deviceId: 'device-desktop1',
        now: 1_000,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              accessToken: `fl2_account2_desktop1_${'b'.repeat(32)}`,
              expiresAt: 2_000,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      }),
    ).rejects.toMatchObject({ reason: 'invalid_response' });
  });

  it('rejects an unchanged secret and a rejected rotation request', async () => {
    const { requestDeviceSyncCredentialRefresh } =
      await import('../electron/sync/deviceSyncCredentialRefresh');
    await expect(
      requestDeviceSyncCredentialRefresh({
        endpoint: 'https://sync.example.test',
        accessToken: currentToken,
        deviceId: 'device-desktop1',
        now: 1_000,
        fetchImpl: async () =>
          new Response(JSON.stringify({ accessToken: currentToken, expiresAt: 2_000 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      }),
    ).rejects.toMatchObject({ reason: 'invalid_response' });

    await expect(
      requestDeviceSyncCredentialRefresh({
        endpoint: 'https://sync.example.test',
        accessToken: currentToken,
        deviceId: 'device-desktop1',
        fetchImpl: async () => new Response('{}', { status: 401 }),
      }),
    ).rejects.toMatchObject({ reason: 'http_unauthorized' });

    await expect(
      requestDeviceSyncCredentialRefresh({
        endpoint: 'https://sync.example.test',
        accessToken: currentToken,
        deviceId: 'device-desktop1',
        now: 1_000,
        fetchImpl: async () =>
          new Response(JSON.stringify({ accessToken: validToken, expiresAt: 2_000 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      }),
    ).resolves.toEqual({ accessToken: validToken, expiresAt: 2_000 });
  });
});

describe('desktop healing state machine', () => {
  it('backs off exponentially and never widens past fifteen minutes', () => {
    expect([1, 2, 3, 4, 5].map((attempt) => deviceSyncHealingDelayMs(attempt))).toEqual([
      15_000, 30_000, 60_000, 120_000, 240_000,
    ]);
    expect(deviceSyncHealingDelayMs(7)).toBe(DEVICE_SYNC_HEALING_CAP_MS);
    expect(deviceSyncHealingDelayMs(64)).toBe(DEVICE_SYNC_HEALING_CAP_MS);
    expect(deviceSyncHealingDelayMs(1, 45_000)).toBe(45_000);
    expect(deviceSyncHealingDelayMs(3, 45_000)).toBe(60_000);
    expect(deviceSyncHealingDelayMs(1, 999_999)).toBe(300_000);
  });

  it('separates retryable backoff from terminal needs-repair', () => {
    const idle = completeDeviceSyncHealing(100);
    const syncing = beginDeviceSyncHealing(idle, 200);
    expect(syncing).toMatchObject({ state: 'syncing', attempt: 0, nextRetryAt: null });
    expect(shouldWaitForDeviceSyncHealing(syncing, 201)).toBe(true);
    expect(shouldWaitForDeviceSyncHealing(syncing, 200 + 2 * 60_000)).toBe(false);

    const backoff = failDeviceSyncHealing({ previous: syncing, code: 'network_error', now: 300 });
    expect(backoff).toMatchObject({
      state: 'backoff',
      attempt: 1,
      lastErrorCode: 'network_error',
      nextRetryAt: 300 + 15_000,
    });
    expect(shouldWaitForDeviceSyncHealing(backoff, 15_299)).toBe(true);
    expect(shouldWaitForDeviceSyncHealing(backoff, 15_300)).toBe(false);

    const repair = failDeviceSyncHealing({
      previous: backoff,
      code: 'credential_repair_required',
      now: 400,
    });
    expect(repair).toEqual({
      state: 'needs-repair',
      attempt: 2,
      nextRetryAt: null,
      lastErrorCode: 'credential_repair_required',
      updatedAt: 400,
    });
    expect(shouldWaitForDeviceSyncHealing(repair, 10 * 60_000)).toBe(true);
    expect(completeDeviceSyncHealing(500)).toMatchObject({ state: 'idle', attempt: 0 });

    const capped = failDeviceSyncHealing({
      previous: {
        ...backoff,
        attempt: 12,
      },
      code: 'network_error',
      now: 550,
    });
    expect(capped).toMatchObject({ state: 'backoff', attempt: 12, nextRetryAt: 550 + 900_000 });

    const superseded = failDeviceSyncHealing({
      previous: backoff,
      code: 'aborted',
      now: 600,
    });
    expect(superseded).toMatchObject({
      state: 'backoff',
      attempt: 1,
      nextRetryAt: backoff.nextRetryAt,
    });
  });

  it('persists the retry deadline and attempts for the caller to query', () => {
    expect(shouldDeferAutomaticDeviceSync(SCOPE, 100)).toBe(false);
    failDeviceSyncHealingRound(SCOPE, { code: 'server_error', retryAfterMs: 45_000, now: 1_000 });
    expect(readDeviceSyncHealingStatus(SCOPE)).toMatchObject({
      state: 'backoff',
      attempt: 1,
      nextRetryAt: 46_000,
      lastErrorCode: 'server_error',
    });
    expect(shouldDeferAutomaticDeviceSync(SCOPE, 45_999)).toBe(true);
    expect(shouldDeferAutomaticDeviceSync(SCOPE, 46_000)).toBe(false);
    failDeviceSyncHealingRound(SCOPE, {
      code: 'credential_repair_required',
      now: 50_000,
    });
    expect(readDeviceSyncHealingStatus(SCOPE)).toMatchObject({
      state: 'needs-repair',
      attempt: 2,
      nextRetryAt: null,
    });
    expect(shouldDeferAutomaticDeviceSync(SCOPE, 100_000)).toBe(true);
  });
});
