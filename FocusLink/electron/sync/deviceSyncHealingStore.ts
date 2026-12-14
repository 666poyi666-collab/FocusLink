import {
  beginDeviceSyncHealing,
  completeDeviceSyncHealing,
  createIdleDeviceSyncHealingStatus,
  failDeviceSyncHealing,
  parseDeviceSyncHealingStatus,
  shouldWaitForDeviceSyncHealing,
  type DeviceSyncHealingStatus,
} from '@shared/sync/deviceSyncSelfHealing';
import type { SyncV2ClientErrorCode } from '@shared/sync/v2ClientError';
import { getMeta, setMeta } from '../db/index.js';

const HEALING_META_PREFIX = 'syncV2.desktop.healingV1';

/**
 * One durable status row per connection scope. The row is deliberately stored
 * beside the checkpoint (not inside it) so a corrupt/non-monotonic checkpoint
 * reset cannot erase the fact that a credential needs repair.
 */
function healingMetaKey(connectionScope: string): string {
  return `${HEALING_META_PREFIX}.${connectionScope}`;
}

export function readDeviceSyncHealingStatus(
  connectionScope: string,
  now = Date.now(),
): DeviceSyncHealingStatus {
  const raw = getMeta(healingMetaKey(connectionScope));
  if (!raw) return createIdleDeviceSyncHealingStatus(now);
  try {
    return (
      parseDeviceSyncHealingStatus(JSON.parse(raw) as unknown) ??
      createIdleDeviceSyncHealingStatus(now)
    );
  } catch {
    return createIdleDeviceSyncHealingStatus(now);
  }
}

export function writeDeviceSyncHealingStatus(
  connectionScope: string,
  status: DeviceSyncHealingStatus,
): void {
  setMeta(healingMetaKey(connectionScope), JSON.stringify(status));
}

export function beginDeviceSyncHealingRound(
  connectionScope: string,
  now = Date.now(),
): DeviceSyncHealingStatus {
  const next = beginDeviceSyncHealing(readDeviceSyncHealingStatus(connectionScope, now), now);
  writeDeviceSyncHealingStatus(connectionScope, next);
  return next;
}

export function completeDeviceSyncHealingRound(
  connectionScope: string,
  now = Date.now(),
): DeviceSyncHealingStatus {
  const next = completeDeviceSyncHealing(now);
  writeDeviceSyncHealingStatus(connectionScope, next);
  return next;
}

export function failDeviceSyncHealingRound(
  connectionScope: string,
  input: {
    code: SyncV2ClientErrorCode;
    retryAfterMs?: number | null;
    now?: number;
  },
): DeviceSyncHealingStatus {
  const now = input.now ?? Date.now();
  const next = failDeviceSyncHealing({
    previous: readDeviceSyncHealingStatus(connectionScope, now),
    code: input.code,
    retryAfterMs: input.retryAfterMs ?? null,
    now,
  });
  writeDeviceSyncHealingStatus(connectionScope, next);
  return next;
}

/** Automatic callers must respect backoff and the terminal needs-repair state. */
export function shouldDeferAutomaticDeviceSync(connectionScope: string, now = Date.now()): boolean {
  return shouldWaitForDeviceSyncHealing(readDeviceSyncHealingStatus(connectionScope, now), now);
}
