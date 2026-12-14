import { readDeviceSyncJsonResponse } from '@shared/sync/httpTransport';
import { SYNC_V2_MAX_RESPONSE_BYTES, parseDeviceToken } from '@shared/sync/v2Protocol';

export const DEVICE_SYNC_CREDENTIAL_REFRESH_TIMEOUT_MS = 15_000;
const DEVICE_SYNC_CREDENTIAL_REFRESH_PATH = '/sync/v2/devices';
const DEVICE_ID_PATTERN = /^device-[A-Za-z0-9-]{6,194}$/;

export interface DeviceSyncCredentialRefreshResult {
  accessToken: string;
  expiresAt: number | null;
}

export class DeviceSyncCredentialRefreshError extends Error {
  /** Stable, credential-free diagnostic; never the upstream body. */
  readonly reason:
    | 'invalid_input'
    | 'http_unauthorized'
    | 'http_forbidden'
    | 'http_error'
    | 'invalid_response'
    | 'timeout'
    | 'network_error';

  constructor(reason: DeviceSyncCredentialRefreshError['reason']) {
    super('device credential refresh failed');
    this.name = 'DeviceSyncCredentialRefreshError';
    this.reason = reason;
  }
}

/**
 * Exchanges the current device credential for a rotated one through the
 * existing device-rotation route. The response is validated against the
 * current account/device before it may replace the protected credential, so a
 * compromised or confused endpoint cannot switch this install to another
 * account.
 *
 * This module stays transport-only on purpose: persistence and connection
 * invalidation belong to the caller, which owns the sync generation.
 */
export async function requestDeviceSyncCredentialRefresh(input: {
  endpoint: string;
  accessToken: string;
  deviceId: string;
  fetchImpl?: typeof fetch;
  now?: number;
  timeoutMs?: number;
}): Promise<DeviceSyncCredentialRefreshResult> {
  const current = parseDeviceToken(input.accessToken.trim());
  if (!current || !DEVICE_ID_PATTERN.test(input.deviceId)) {
    throw new DeviceSyncCredentialRefreshError('invalid_input');
  }
  if (input.deviceId !== `device-${current.devicePublicId}`) {
    throw new DeviceSyncCredentialRefreshError('invalid_input');
  }
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    input.timeoutMs ?? DEVICE_SYNC_CREDENTIAL_REFRESH_TIMEOUT_MS,
  );
  const doFetch = input.fetchImpl ?? fetch;
  const now = input.now ?? Date.now();
  try {
    const response = await doFetch(
      `${input.endpoint.replace(/\/$/, '')}${DEVICE_SYNC_CREDENTIAL_REFRESH_PATH}/${encodeURIComponent(input.deviceId)}/rotate`,
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${input.accessToken}`,
        },
        redirect: 'error',
        signal: controller.signal,
      },
    );
    if (response.status === 401) throw new DeviceSyncCredentialRefreshError('http_unauthorized');
    if (response.status === 403) throw new DeviceSyncCredentialRefreshError('http_forbidden');
    if (!response.ok) throw new DeviceSyncCredentialRefreshError('http_error');
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      throw new DeviceSyncCredentialRefreshError('invalid_response');
    }
    const value = (await readDeviceSyncJsonResponse(
      response,
      SYNC_V2_MAX_RESPONSE_BYTES,
    )) as unknown;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new DeviceSyncCredentialRefreshError('invalid_response');
    }
    const record = value as Record<string, unknown>;
    const accessToken = record.accessToken;
    const expiresAt = record.expiresAt;
    if (
      typeof accessToken !== 'string' ||
      typeof expiresAt !== 'number' ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now
    ) {
      throw new DeviceSyncCredentialRefreshError('invalid_response');
    }
    const rotated = parseDeviceToken(accessToken.trim());
    if (
      !rotated ||
      rotated.accountPublicId !== current.accountPublicId ||
      rotated.devicePublicId !== current.devicePublicId ||
      rotated.randomSecret === current.randomSecret
    ) {
      throw new DeviceSyncCredentialRefreshError('invalid_response');
    }
    return { accessToken: accessToken.trim(), expiresAt };
  } catch (error) {
    if (error instanceof DeviceSyncCredentialRefreshError) throw error;
    if (error instanceof Error && error.name === 'AbortError') {
      throw new DeviceSyncCredentialRefreshError('timeout');
    }
    if (error instanceof TypeError) throw new DeviceSyncCredentialRefreshError('network_error');
    throw new DeviceSyncCredentialRefreshError('network_error');
  } finally {
    clearTimeout(timeout);
  }
}
