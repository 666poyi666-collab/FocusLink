import { isSyncV2ClientErrorCode, type SyncV2ClientErrorCode } from './v2ClientError';

/**
 * Durable lifecycle of one desktop Sync v2 connection.
 *
 * We deliberately separate "is the machine allowed to try again now" from the
 * persisted error code: a retryable transport failure must not look like a
 * device that needs re-pairing, and a rejected credential must stop the
 * background loop instead of being retried forever.
 */
export type DeviceSyncHealingState = 'idle' | 'syncing' | 'backoff' | 'needs-repair';

export interface DeviceSyncHealingStatus {
  state: DeviceSyncHealingState;
  /** Consecutive failures since the last successful round. */
  attempt: number;
  /** Epoch milliseconds of the next automatic attempt; null when none is scheduled. */
  nextRetryAt: number | null;
  /** Last durable machine code; never contains credentials or upstream text. */
  lastErrorCode: SyncV2ClientErrorCode | null;
  updatedAt: number;
}

export const DEVICE_SYNC_HEALING_BASE_MS = 15_000;
export const DEVICE_SYNC_HEALING_CAP_MS = 15 * 60_000;
export const DEVICE_SYNC_HEALING_MAX_ATTEMPTS = 12;
/** A crashed "syncing" marker must not block automatic recovery forever. */
export const DEVICE_SYNC_HEALING_STALE_SYNC_MS = 2 * 60_000;

const RETRY_AFTER_MIN_MS = 1_000;
const RETRY_AFTER_MAX_MS = 5 * 60_000;
const RETRYABLE_CODES: readonly SyncV2ClientErrorCode[] = [
  'network_error',
  'timeout',
  'rate_limited',
  'server_error',
  'sync_failed',
];
const REPAIR_CODES: readonly SyncV2ClientErrorCode[] = [
  'authentication_failed',
  'authorization_failed',
  'credential_repair_required',
];

export function createIdleDeviceSyncHealingStatus(now = Date.now()): DeviceSyncHealingStatus {
  return {
    state: 'idle',
    attempt: 0,
    nextRetryAt: null,
    lastErrorCode: null,
    updatedAt: now,
  };
}

export function isRetryableDeviceSyncFailure(code: SyncV2ClientErrorCode): boolean {
  return RETRYABLE_CODES.includes(code);
}

export function requiresDeviceSyncCredentialRepair(code: SyncV2ClientErrorCode): boolean {
  return REPAIR_CODES.includes(code);
}

/**
 * Exponential backoff: 15 s, 30 s, 60 s, ... capped at 15 minutes. A server
 * `Retry-After` hint is a floor (never shortens our own wait) and is clamped so
 * a hostile header cannot pin the device for a week.
 */
export function deviceSyncHealingDelayMs(
  attempt: number,
  retryAfterMs: number | null = null,
): number {
  const safeAttempt = Number.isSafeInteger(attempt) && attempt > 0 ? Math.min(attempt, 64) : 1;
  const backoff = Math.min(
    DEVICE_SYNC_HEALING_CAP_MS,
    DEVICE_SYNC_HEALING_BASE_MS * 2 ** (safeAttempt - 1),
  );
  if (retryAfterMs === null || !Number.isSafeInteger(retryAfterMs) || retryAfterMs <= 0) {
    return backoff;
  }
  const hinted = Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, retryAfterMs));
  return Math.min(DEVICE_SYNC_HEALING_CAP_MS, Math.max(backoff, hinted));
}

/** Marks the start of one round. Attempt count survives so the UI can show retries. */
export function beginDeviceSyncHealing(
  previous: DeviceSyncHealingStatus,
  now = Date.now(),
): DeviceSyncHealingStatus {
  return {
    state: 'syncing',
    attempt: previous.attempt,
    nextRetryAt: null,
    lastErrorCode: previous.lastErrorCode,
    updatedAt: now,
  };
}

export function completeDeviceSyncHealing(now = Date.now()): DeviceSyncHealingStatus {
  return createIdleDeviceSyncHealingStatus(now);
}

export function failDeviceSyncHealing(input: {
  previous: DeviceSyncHealingStatus;
  code: SyncV2ClientErrorCode;
  retryAfterMs?: number | null;
  now?: number;
}): DeviceSyncHealingStatus {
  const now = input.now ?? Date.now();
  // An abort is a superseded request, not a failed connection. Keep the durable
  // state untouched so a token rotation cannot leave a phantom backoff behind.
  if (input.code === 'aborted') return { ...input.previous, updatedAt: now };
  const attempt = Math.min(
    DEVICE_SYNC_HEALING_MAX_ATTEMPTS,
    (Number.isSafeInteger(input.previous.attempt) && input.previous.attempt > 0
      ? input.previous.attempt
      : 0) + 1,
  );
  if (isRetryableDeviceSyncFailure(input.code)) {
    return {
      state: 'backoff',
      attempt,
      nextRetryAt: now + deviceSyncHealingDelayMs(attempt, input.retryAfterMs ?? null),
      lastErrorCode: input.code,
      updatedAt: now,
    };
  }
  // Credential repair, contract drift, cursor rollback and other deterministic
  // failures must not be hammered on the network cadence. They stay visible as
  // needs-repair until a manual sync or a fresh credential clears them.
  return {
    state: 'needs-repair',
    attempt,
    nextRetryAt: null,
    lastErrorCode: input.code,
    updatedAt: now,
  };
}

/**
 * True when an automatic caller must leave this connection alone right now.
 * A stale syncing marker (crash between start and finish) expires instead of
 * wedging recovery forever.
 */
export function shouldWaitForDeviceSyncHealing(
  status: DeviceSyncHealingStatus,
  now = Date.now(),
): boolean {
  if (status.state === 'needs-repair') return true;
  if (status.state === 'syncing') return now - status.updatedAt < DEVICE_SYNC_HEALING_STALE_SYNC_MS;
  if (status.state === 'backoff') {
    return status.nextRetryAt !== null && now < status.nextRetryAt;
  }
  return false;
}

export function parseDeviceSyncHealingStatus(value: unknown): DeviceSyncHealingStatus | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    !['idle', 'syncing', 'backoff', 'needs-repair'].includes(String(record.state)) ||
    !Number.isSafeInteger(record.attempt) ||
    Number(record.attempt) < 0 ||
    !(
      record.nextRetryAt === null ||
      (typeof record.nextRetryAt === 'number' &&
        Number.isFinite(record.nextRetryAt) &&
        record.nextRetryAt >= 0)
    ) ||
    !(record.lastErrorCode === null || isSyncV2ClientErrorCode(record.lastErrorCode)) ||
    typeof record.updatedAt !== 'number' ||
    !Number.isFinite(record.updatedAt) ||
    record.updatedAt < 0
  ) {
    return null;
  }
  return {
    state: record.state as DeviceSyncHealingState,
    attempt: Number(record.attempt),
    nextRetryAt: record.nextRetryAt as number | null,
    lastErrorCode: record.lastErrorCode as SyncV2ClientErrorCode | null,
    updatedAt: record.updatedAt,
  };
}

/** Human copy shared by desktop settings and the mobile status surface. */
export function describeDeviceSyncHealingWait(
  status: DeviceSyncHealingStatus,
  now = Date.now(),
): string | null {
  if (status.state === 'needs-repair') return '需要重新配对设备凭据';
  if (status.state !== 'backoff' || status.nextRetryAt === null) return null;
  const wait = Math.max(0, status.nextRetryAt - now);
  if (wait < 60_000) return `约 ${Math.max(1, Math.round(wait / 1_000))} 秒后自动重试`;
  return `约 ${Math.max(1, Math.round(wait / 60_000))} 分钟后自动重试`;
}
