import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  migrateStoredDeviceSyncError,
  normalizeStoredDeviceSyncError,
} from '../shared/sync/deviceSyncStatusCode';
import type { DeviceSyncManagedDevice, DeviceSyncStatus } from '../shared/ipc/api';
import type { DeviceSyncHealingStatus } from '../shared/sync/deviceSyncSelfHealing';
import {
  createDeviceSyncHealthObservation,
  createPairingQrMatrix,
  formatDeviceSyncCountdown,
  observeDeviceSyncHealth,
  presentDeviceSyncError,
  presentDeviceSyncHealth,
  presentDeviceSyncOverview,
  presentLocalDevicePresence,
  presentManagedDeviceActivity,
  presentManagedDeviceLastActive,
  presentManagedDevicePlatform,
  presentManagedDevicePresence,
  presentObservedTime,
  presentTomatodoQueue,
  presentTomatodoBridgeStatus,
  recordDeviceSyncAttempt,
  SETTINGS_LEDGER_FRESH_AFTER_MS,
  type DeviceSyncHealthObservation,
} from '../src/features/settings/deviceSyncStatusPresentation';

function statusFixture(overrides: Partial<DeviceSyncStatus> = {}): DeviceSyncStatus {
  return {
    signedIn: true,
    accountId: 'account-fixture',
    accountLabel: 'FocusLink',
    enabled: true,
    endpoint: 'https://fixture.invalid',
    autoSync: true,
    liveControlEnabled: true,
    liveConnected: true,
    liveRevision: 12,
    liveState: 'idle',
    configured: true,
    tokenConfigured: true,
    deviceId: 'device-current',
    cursor: 'c1',
    running: false,
    lastSyncAt: 1_700_000_000_000,
    lastError: null,
    unresolvedConflicts: 0,
    ...overrides,
  };
}

describe('desktop device-sync Settings presentation', () => {
  it.each([
    ['network_error', 0, 'transport-unavailable', 'warning', '最近一次同步尝试未完成'],
    ['timeout', 0, 'transport-unavailable', 'warning', '最近一次同步尝试未完成'],
    ['conflict_present', 2, 'conflict-present', 'warning', '同步已连接，有记录待确认'],
    ['authentication_failed', 0, 'authentication-failed', 'danger', '最近一次设备凭据校验未通过'],
    ['authorization_failed', 0, 'authorization-failed', 'danger', '最近一次设备授权被拒绝'],
    ['contract_error', 0, 'sync-failed', 'danger', '最近一次同步尝试失败'],
    ['rejected_operation', 0, 'operation-rejected', 'warning', '同步已连接，部分记录未同步'],
    ['response_too_large', 0, 'sync-failed', 'danger', '最近一次同步尝试失败'],
    ['cursor_ahead', 0, 'sync-failed', 'danger', '最近一次同步尝试失败'],
    ['invalid_exchange_request', 0, 'sync-failed', 'danger', '最近一次同步尝试失败'],
    ['sync_failed', 0, 'sync-failed', 'danger', '最近一次同步尝试失败'],
  ] as const)(
    'maps %s through its machine-code category',
    (code, unresolvedConflicts, kind, tone, title) => {
      expect(presentDeviceSyncError(code, unresolvedConflicts)).toMatchObject({
        kind,
        tone,
        title,
      });
    },
  );

  it('migrates retired localized values before they reach the renderer', () => {
    expect(normalizeStoredDeviceSyncError('无法连接跨设备同步服务（旧地址）')).toBe(
      'network_error',
    );
    expect(normalizeStoredDeviceSyncError('跨设备同步请求超时')).toBe('timeout');
    expect(normalizeStoredDeviceSyncError('存在 2 个未解决的跨设备冲突')).toBe('conflict_present');
    expect(normalizeStoredDeviceSyncError('Bearer fl2_secret_should_not_render')).toBe(
      'sync_failed',
    );
  });

  it('persists a migrated machine code exactly once at the main-process boundary', () => {
    const persisted: string[] = [];
    expect(
      migrateStoredDeviceSyncError('无法连接跨设备同步服务（旧地址）', (normalized) => {
        persisted.push(normalized);
      }),
    ).toBe('network_error');
    expect(
      migrateStoredDeviceSyncError('network_error', (normalized) => {
        persisted.push(normalized);
      }),
    ).toBe('network_error');
    expect(persisted).toEqual(['network_error']);
  });

  it('ignores stale conflict_present when the durable conflict count is zero', () => {
    expect(presentDeviceSyncError('conflict_present', 0)).toBeNull();
  });

  it('keeps current live connectivity separate from a historical transport error', () => {
    const overview = presentDeviceSyncOverview(
      statusFixture({ lastError: 'network_error', liveConnected: true, liveState: 'running' }),
      1_700_000_060_000,
    );
    expect(overview.connection).toMatchObject({
      value: '实时连接',
      detail: '专注中 · revision 12',
      tone: 'success',
    });
    expect(overview.freshness).toMatchObject({ value: '新鲜', tone: 'success' });
    expect(presentDeviceSyncError('network_error')).toMatchObject({
      title: '最近一次同步尝试未完成',
    });
    expect(presentDeviceSyncError('network_error')?.detail).toContain('不等同于当前设备离线');
  });

  it('renders current realtime offline separately from the last successful ledger sync', () => {
    const overview = presentDeviceSyncOverview(
      statusFixture({
        liveConnected: false,
        lastError: 'network_error',
        lastSyncAt: 1_700_000_000_000,
      }),
      1_700_000_060_000,
    );
    expect(overview.connection).toMatchObject({ value: '未连接', tone: 'neutral' });
    expect(overview.freshness).toMatchObject({ value: '新鲜', tone: 'success' });
    expect(overview.latestSuccess.value).toBe('1 分钟前');
  });

  it('marks a valid but old ledger checkpoint as stale without calling the live link offline', () => {
    const overview = presentDeviceSyncOverview(
      statusFixture({
        liveConnected: true,
        lastSyncAt: 1_700_000_000_000,
      }),
      1_700_000_000_000 + SETTINGS_LEDGER_FRESH_AFTER_MS + 1,
    );
    expect(overview.connection).toMatchObject({ value: '实时连接', tone: 'success' });
    expect(overview.freshness).toMatchObject({ value: '待刷新', tone: 'warning' });
    expect(overview.latestSuccess.tone).toBe('warning');
  });

  it('formats freshness without converting missing observations into activity', () => {
    expect(presentObservedTime(null, 100_000)).toEqual({ relative: '尚无记录', exact: null });
    expect(presentObservedTime(40_000, 100_000).relative).toBe('1 分钟前');
    expect(presentObservedTime(100_000 + 120_000, 100_000).relative).toBe('设备时间待校准');
  });

  it('shows exact managed-device activity and does not infer that a device is online', () => {
    const device: DeviceSyncManagedDevice = {
      deviceId: 'device-other',
      devicePublicId: 'public-other',
      displayName: '平板',
      platform: 'android',
      deviceKind: 'tablet',
      appVersion: '0.12.104',
      expiresAt: null,
      revokedAt: null,
      lastSeenAt: 1_700_000_000_000,
      stale: false,
      registeredAt: 1_699_000_000_000,
    };
    const result = presentManagedDeviceActivity(device, 1_700_000_300_000);
    expect(result.value).toBe('最近活动 5 分钟前');
    expect(result.detail).toContain('最近活动');
    expect(JSON.stringify(result)).not.toContain('在线');

    expect(
      presentManagedDeviceActivity({ ...device, expiresAt: 1_700_000_100_000 }, 1_700_000_300_000),
    ).toMatchObject({ value: '设备凭据已过期', tone: 'danger' });
  });

  it('presents the TomaToDo bridge boundary without leaking raw launch errors', () => {
    expect(
      presentTomatodoBridgeStatus({
        state: 'connected',
        connected: true,
        running: true,
        installed: true,
        launched: false,
      }),
    ).toMatchObject({ value: '连接已确认', tone: 'success' });
    const failed = presentTomatodoBridgeStatus({
      state: 'launch-failed',
      connected: false,
      running: false,
      installed: true,
      launched: true,
      error: 'secret upstream fixture',
    });
    expect(failed).toMatchObject({ value: '最近连接失败', tone: 'danger' });
    expect(JSON.stringify(failed)).not.toContain('secret upstream fixture');
  });

  it('separates uploadable TomaToDo records from expired local history', () => {
    expect(presentTomatodoQueue(0, 223, null)).toEqual({
      queue: {
        label: '上传队列',
        value: '当前无可上传记录',
        detail: '这里只表示可投递队列为空，不代表手机端已经显示',
        tone: 'neutral',
      },
      expiredHistory: {
        label: '过期历史',
        value: '223 条历史已停止重试',
        detail: '全部超过 7 天上传窗口；日期未改、记录仍保留在本机',
        tone: 'neutral',
      },
    });
    expect(presentTomatodoQueue(2, 223, null).queue.value).toBe('等待同步确认');
    expect(presentTomatodoQueue(0, 0, null).expiredHistory).toBeNull();
  });

  it('does not classify an empty status as an error', () => {
    expect(presentDeviceSyncError(null)).toBeNull();
    expect(presentDeviceSyncError('   ')).toBeNull();
  });

  it('never renders an unknown upstream error or credential-like text', () => {
    const hostile = 'Bearer fl2_secret_should_not_render from https://private.example/path';
    const presented = presentDeviceSyncError(hostile);
    expect(presented).toMatchObject({
      kind: 'sync-failed',
      detail: '云端同步暂时失败，请稍后重试。',
    });
    expect(JSON.stringify(presented)).not.toContain(hostile);
    expect(JSON.stringify(presented)).not.toContain('fl2_');
  });

  it('keeps both the main-process durable status and renderer refresh failure code-only', () => {
    const serviceSource = fs.readFileSync(
      path.join(process.cwd(), 'electron', 'sync', 'deviceSyncService.ts'),
      'utf8',
    );
    const settingsSource = fs.readFileSync(
      path.join(process.cwd(), 'src', 'features', 'settings', 'SettingsPanel.tsx'),
      'utf8',
    );
    const presenterSource = fs.readFileSync(
      path.join(process.cwd(), 'src', 'features', 'settings', 'deviceSyncStatusPresentation.ts'),
      'utf8',
    );
    expect(serviceSource).toContain(
      'setMeta(lastErrorMetaKey(connection.scope), classifySyncV2Error(error));',
    );
    expect(serviceSource).toContain(
      "setMeta(lastErrorMetaKey(connection.scope), 'conflict_present');",
    );
    expect(serviceSource).not.toContain('个未解决的跨设备冲突`');
    expect(serviceSource).toContain('migrateStoredDeviceSyncError(rawStoredError');
    expect(presenterSource).not.toContain('LEGACY_');
    expect(presenterSource).not.toContain('未解决的跨设备冲突');
    expect(presenterSource).not.toContain('无法连接跨设备同步服务');
    expect(settingsSource).toMatch(
      /const refreshDeviceSyncStatus[\s\S]*?lastError: 'sync_failed',[\s\S]*?\}\s*:\s*null/,
    );
  });
});

describe('desktop cross-device workspace presentation', () => {
  const NOW = 1_700_000_000_000;

  function managedDevice(
    overrides: Partial<DeviceSyncManagedDevice> = {},
  ): DeviceSyncManagedDevice {
    return {
      deviceId: 'device-other',
      devicePublicId: 'public-other',
      displayName: '已配对手机',
      platform: 'android',
      deviceKind: 'phone',
      appVersion: '1.12.7',
      expiresAt: null,
      revokedAt: null,
      lastSeenAt: NOW - 60_000,
      stale: false,
      registeredAt: NOW - 86_400_000,
      ...overrides,
    };
  }

  function statusWithHealing(
    healing: DeviceSyncHealingStatus | null,
    overrides: Partial<DeviceSyncStatus> = {},
  ): DeviceSyncStatus {
    return { ...statusFixture(overrides), healing } as DeviceSyncStatus;
  }

  it('uses the main-process healing status for the retry countdown and attempt count', () => {
    const health = presentDeviceSyncHealth(
      statusWithHealing(
        {
          state: 'backoff',
          attempt: 3,
          nextRetryAt: NOW + 45_000,
          lastErrorCode: 'network_error',
          updatedAt: NOW - 1_000,
        },
        { lastError: 'network_error', lastSyncAt: NOW - 600_000 },
      ),
      createDeviceSyncHealthObservation(),
      NOW,
    );
    expect(health.nextRetry).toMatchObject({ label: '下次重试', value: '00:45' });
    expect(health.nextRetry.detail).toContain('45 秒后自动重试');
    expect(health.retryCount).toMatchObject({ value: '3 次', tone: 'warning' });
    expect(health.retryCount.detail).toContain('主进程');
  });

  it('pauses the countdown at needs-repair instead of promising a retry', () => {
    const health = presentDeviceSyncHealth(
      statusWithHealing(
        {
          state: 'needs-repair',
          attempt: 2,
          nextRetryAt: null,
          lastErrorCode: 'credential_repair_required',
          updatedAt: NOW,
        },
        { lastError: 'credential_repair_required' },
      ),
      null,
      NOW,
    );
    expect(health.nextRetry).toMatchObject({ value: '需要重新配对', tone: 'warning' });
    expect(health.nextRetry.detail).toContain('重新配对');
    expect(health.retryCount.value).toBe('2 次');
    expect(health.failure?.value).toBe('设备凭据需要重新配对');
  });

  it('ignores a malformed healing payload instead of trusting renderer JSON', () => {
    const status = {
      ...statusFixture(),
      healing: { state: 'backoff' },
    } as DeviceSyncStatus;
    expect(presentDeviceSyncHealth(status, null, NOW).retryCount.value).toBe('0 次');
  });

  it('maps the post-repair credential failure separately from a rejected pairing code', () => {
    expect(presentDeviceSyncError('credential_repair_required')).toMatchObject({
      kind: 'credential-repair',
      tone: 'danger',
      title: '设备凭据需要重新配对',
    });
    expect(presentDeviceSyncError('credential_repair_required')?.detail).toContain(
      '用手机重新扫码',
    );
  });

  it('only calls the local device online when the live link is confirmed', () => {
    expect(presentLocalDevicePresence(statusFixture())).toMatchObject({
      state: 'online',
      label: '在线',
    });
    expect(presentLocalDevicePresence(statusFixture({ liveConnected: false }))).toMatchObject({
      state: 'offline',
      label: '离线',
    });
    expect(presentLocalDevicePresence(statusFixture({ signedIn: false }))).toMatchObject({
      state: 'offline',
    });
    expect(
      presentLocalDevicePresence(statusFixture({ lastError: 'credential_repair_required' })),
    ).toMatchObject({ state: 'error', label: '异常' });
    expect(presentLocalDevicePresence(null)).toMatchObject({ state: 'offline' });
  });

  it('infers managed-device presence from lastSeenAt and keeps expiry/revocation red', () => {
    expect(
      presentManagedDevicePresence(managedDevice(), 'device-current', statusFixture(), NOW),
    ).toMatchObject({ state: 'online', label: '在线' });
    expect(
      presentManagedDevicePresence(
        managedDevice({ lastSeenAt: NOW - 10 * 60_000 }),
        'device-current',
        statusFixture(),
        NOW,
      ),
    ).toMatchObject({ state: 'offline', label: '离线' });
    expect(
      presentManagedDevicePresence(
        managedDevice({ revokedAt: NOW - 1 }),
        'device-current',
        statusFixture(),
        NOW,
      ),
    ).toMatchObject({ state: 'error', label: '异常' });
    expect(
      presentManagedDevicePresence(
        managedDevice({ expiresAt: NOW - 1 }),
        'device-current',
        statusFixture(),
        NOW,
      ),
    ).toMatchObject({ state: 'error', label: '异常' });
    expect(
      presentManagedDevicePresence(managedDevice(), managedDevice().deviceId, statusFixture(), NOW),
    ).toMatchObject({ state: 'online' });
    expect(presentManagedDevicePlatform(managedDevice())).toBe('Android');
    expect(presentManagedDevicePlatform(managedDevice({ platform: 'windows' }))).toBe('Windows');
    expect(
      presentManagedDevicePlatform(managedDevice({ platform: 'web', deviceKind: 'tablet' })),
    ).toBe('Web');
    expect(presentManagedDeviceLastActive(managedDevice(), NOW)).toBe('最后活跃 1 分钟前');
    expect(presentManagedDeviceLastActive(managedDevice({ lastSeenAt: null }), NOW)).toBe(
      '尚未上报活动',
    );
  });

  it('shows a human failure reason instead of the durable machine code', () => {
    const health = presentDeviceSyncHealth(
      statusFixture({ lastError: 'authentication_failed', lastSyncAt: NOW - 90_000 }),
      createDeviceSyncHealthObservation(),
      NOW,
    );
    expect(health.lastSuccess).toMatchObject({ label: '最近成功', value: '1 分钟前' });
    expect(health.failure).toMatchObject({
      label: '最近失败',
      value: '最近一次设备凭据校验未通过',
      tone: 'danger',
    });
    expect(JSON.stringify(health.failure)).not.toContain('authentication_failed');
  });

  it('keeps the empty failure slot neutral when no attempt has failed', () => {
    const health = presentDeviceSyncHealth(statusFixture({ lastError: null }), null, NOW);
    expect(health.failure).toBeNull();
    expect(health.retryCount).toMatchObject({ label: '重试次数', value: '0 次', tone: 'neutral' });
  });

  it('counts down to the next automatic check from the last observed attempt', () => {
    const observation: DeviceSyncHealthObservation = {
      ...createDeviceSyncHealthObservation(),
      lastAttemptAt: NOW - 30_000,
    };
    const health = presentDeviceSyncHealth(
      statusFixture({ lastError: 'network_error', lastSyncAt: NOW - 600_000 }),
      observation,
      NOW,
    );
    expect(health.nextRetry).toMatchObject({
      label: '下次重试',
      value: '00:30',
      tone: 'neutral',
    });
    expect(health.nextRetry.detail).toContain('每 60 秒');
    expect(health.retryCount).toMatchObject({ value: '0 次' });
    expect(formatDeviceSyncCountdown(42)).toBe('00:42');
    expect(formatDeviceSyncCountdown(600)).toBe('10:00');
    expect(formatDeviceSyncCountdown(-5)).toBe('00:00');
  });

  it('says when automatic retry is off or not yet observed', () => {
    expect(
      presentDeviceSyncHealth(statusFixture({ autoSync: false }), null, NOW).nextRetry.value,
    ).toBe('自动重试已关闭');
    expect(
      presentDeviceSyncHealth(
        statusFixture({ lastSyncAt: null, lastError: null }),
        createDeviceSyncHealthObservation(),
        NOW,
      ).nextRetry.value,
    ).toBe('等待首次自动检查');
    expect(presentDeviceSyncHealth(null, null, NOW).nextRetry.value).toBe('正在检查');
  });

  it('counts observed retries and clears them on a success', () => {
    let observation = createDeviceSyncHealthObservation();
    observation = observeDeviceSyncHealth(
      observation,
      statusFixture({ running: true, lastSyncAt: null }),
      1_000,
    );
    expect(observation.lastAttemptAt).toBe(1_000);
    observation = observeDeviceSyncHealth(
      observation,
      statusFixture({ running: false, lastSyncAt: null, lastError: 'network_error' }),
      2_000,
    );
    expect(observation.consecutiveFailures).toBe(1);
    observation = observeDeviceSyncHealth(
      observation,
      statusFixture({ running: true, lastSyncAt: null }),
      3_000,
    );
    observation = observeDeviceSyncHealth(
      observation,
      statusFixture({ running: false, lastSyncAt: null, lastError: 'network_error' }),
      4_000,
    );
    expect(observation.consecutiveFailures).toBe(2);

    let manual = recordDeviceSyncAttempt(observation, {
      at: 5_000,
      succeeded: false,
      errorCode: 'sync_failed',
    });
    expect(manual.consecutiveFailures).toBe(3);
    manual = recordDeviceSyncAttempt(manual, { at: 6_000, succeeded: true });
    expect(manual.consecutiveFailures).toBe(0);

    const recovered = observeDeviceSyncHealth(
      observation,
      statusFixture({ running: false, lastSyncAt: 7_000, lastError: null }),
      8_000,
    );
    expect(recovered).toMatchObject({
      consecutiveFailures: 0,
      lastSuccessAt: 7_000,
      lastAttemptAt: 7_000,
    });
  });

  it('builds a scannable version-1 pairing QR that matches the reference matrix', () => {
    const matrix = createPairingQrMatrix('12345678');
    expect(matrix).not.toBeNull();
    expect(matrix!.size).toBe(21);
    expect(matrix!.modules).toHaveLength(21 * 21);
    expect(matrix!.mask).toBeGreaterThanOrEqual(0);
    expect(matrix!.mask).toBeLessThan(8);
    const rows: string[] = [];
    for (let y = 0; y < matrix!.size; y += 1) {
      let row = '';
      for (let x = 0; x < matrix!.size; x += 1) {
        row += matrix!.modules[y * matrix!.size + x] ? '1' : '0';
      }
      rows.push(row);
    }
    // 交叉核对：segno 以 version=1 / error=M / mode=numeric / mask=6 生成的同一矩阵。
    expect(rows).toEqual([
      '111111101011001111111',
      '100000101000101000001',
      '101110101101101011101',
      '101110100010001011101',
      '101110101100101011101',
      '100000100111101000001',
      '111111101010101111111',
      '000000000101100000000',
      '100111111110110010111',
      '101010010110101011110',
      '101110100100011010000',
      '111101011011000001111',
      '111001111010001001001',
      '000000001011100100111',
      '111111101100111110010',
      '100000101011110111100',
      '101110101001101100001',
      '101110101111100011100',
      '101110100000001001111',
      '100000100010011010101',
      '111111101001000000110',
    ]);
    const at = (x: number, y: number) => matrix!.modules[y * matrix!.size + x];
    for (const [originX, originY] of [
      [0, 0],
      [14, 0],
      [0, 14],
    ]) {
      for (let y = 0; y < 7; y += 1) {
        for (let x = 0; x < 7; x += 1) {
          const ring = Math.max(Math.abs(x - 3), Math.abs(y - 3));
          expect(at(originX + x, originY + y)).toBe(ring !== 2);
        }
      }
    }
    for (let x = 8; x < 13; x += 1) {
      expect(at(x, 6)).toBe(x % 2 === 0);
    }
    expect(createPairingQrMatrix('12345678')).toEqual(matrix);
    expect(createPairingQrMatrix('87654321')!.modules).not.toEqual(matrix!.modules);
    expect(createPairingQrMatrix('1234567')).toBeNull();
    expect(createPairingQrMatrix('abcdefgh')).toBeNull();
  });
});
