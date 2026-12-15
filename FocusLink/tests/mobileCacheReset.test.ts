import 'fake-indexeddb/auto';

import { beforeEach, describe, expect, it } from 'vitest';

import { fingerprintDeviceSyncValue } from '../shared/sync/deviceProtocol';
import type { FocusLedgerV2, FocusMetadataV2, SyncV2Change } from '../shared/sync/v2Protocol';
import { readMobileCache } from '../src/mobile/cache';
import {
  applyMobileV2ChangesAndCheckpoint,
  enqueueMobileV2Mutation,
  readMobileV2Bootstrap,
  readMobileV2EntityState,
  readMobileV2Status,
  resetMobileV2ReadCache,
  writeMobileV2Bootstrap,
} from '../src/mobile/v2Cache';

const DATABASE_NAME = 'focuslink-mobile-preview';
const checkpoint = {
  key: 'syncV2.bootstrap' as const,
  state: 'v2-active' as const,
  bootstrapId: 'b1',
  cursor: 'c2',
  boundDeviceId: 'phone',
  boundAccountId: 'account-1',
  syncEpoch: 'epoch-1',
  cursorEpoch: 'cursor-1',
  accountGeneration: 1,
  updatedAt: 1,
};
const metadata: FocusMetadataV2 = {
  sessionId: 'session-1',
  title: '物理',
  note: null,
  subject: '物理',
  tags: [],
  taskAssociation: null,
  updatedAt: 1,
  updatedByDeviceId: 'desktop-1',
};
const ledger: FocusLedgerV2 = {
  sessionId: 'session-1',
  startedAt: 1,
  endedAt: 60_001,
  status: 'finished',
  activeElapsedMs: 60_000,
  pausedElapsedMs: 0,
  wallElapsedMs: 60_000,
  originDeviceId: 'desktop-1',
  segments: [
    {
      id: 'segment-1',
      sessionId: 'session-1',
      startedAt: 1,
      endedAt: 60_001,
      activeElapsedMs: 60_000,
      taskId: null,
      taskSource: null,
      title: null,
      note: null,
      tomatodoSubject: null,
      createdAt: 1,
      updatedAt: 60_001,
    },
  ],
  pauses: [],
};

function change(
  entityType: SyncV2Change['entityType'],
  entityId: string,
  value: unknown,
): SyncV2Change {
  return {
    entityType,
    entityId,
    changeSeq: entityType === 'focus_ledger_v2' ? 1 : 2,
    revision: 1,
    fingerprint: fingerprintDeviceSyncValue({ deleted: false, payload: value }),
    payload: value as SyncV2Change['payload'],
    deleted: false,
    sourceDeviceId: 'desktop-1',
  };
}

describe('mobile cache reset', () => {
  beforeEach(async () => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(DATABASE_NAME);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('database deletion blocked'));
    });
  });

  it('clears read projections and forces a full pull without deleting pending uploads', async () => {
    await writeMobileV2Bootstrap(checkpoint);
    await applyMobileV2ChangesAndCheckpoint({
      changes: [
        change('focus_ledger_v2', 'session-1', ledger),
        change('focus_metadata_v2', 'session-1', metadata),
      ],
      checkpoint: { ...checkpoint, cursor: 'c2' },
      serverTime: 3,
      deviceId: 'phone',
    });
    await enqueueMobileV2Mutation(
      {
        opId: 'pending-op',
        entityType: 'focus_metadata_v2',
        entityId: 'session-1',
        kind: 'put',
        baseRevision: 1,
        baseFingerprint: null,
        payload: metadata,
        deviceId: 'phone',
        accountGeneration: 1,
      },
      { ...checkpoint, cursor: 'c2' },
    );
    expect((await readMobileCache()).bundles).toHaveLength(1);
    expect(await readMobileV2EntityState('focus_ledger_v2', 'session-1')).not.toBeNull();

    await resetMobileV2ReadCache();

    const cache = await readMobileCache();
    expect(cache.bundles).toEqual([]);
    expect(cache.cursor).toBeNull();
    expect(cache.lastSyncAt).toBeNull();
    expect(await readMobileV2EntityState('focus_ledger_v2', 'session-1')).toBeNull();
    expect(await readMobileV2Bootstrap()).toMatchObject({
      state: 'uninitialized',
      cursor: null,
      boundDeviceId: 'phone',
      boundAccountId: 'account-1',
    });
    expect(await readMobileV2Status('phone')).toMatchObject({ pending: 1 });
  });
});
