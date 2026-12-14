import type {
  DeviceSyncManagedDevice,
  DeviceSyncStatus,
  TomatodoBridgeStatus,
} from '@shared/ipc/api';
import { managedDeviceKindLabel, managedDeviceStateLabel } from '@shared/deviceRosterPolicy';
import {
  describeDeviceSyncHealingWait,
  parseDeviceSyncHealingStatus,
  type DeviceSyncHealingStatus,
} from '@shared/sync/deviceSyncSelfHealing';

export type DeviceSyncErrorKind =
  | 'transport-unavailable'
  | 'conflict-present'
  | 'operation-rejected'
  | 'authentication-failed'
  | 'authorization-failed'
  | 'credential-repair'
  | 'sync-failed';

export interface DeviceSyncErrorPresentation {
  kind: DeviceSyncErrorKind;
  tone: 'warning' | 'danger';
  title: string;
  detail: string | null;
}

export type SettingsFactTone = 'success' | 'warning' | 'danger' | 'neutral';

export interface SettingsStatusFact {
  label: string;
  value: string;
  detail: string;
  tone: SettingsFactTone;
}

export interface DeviceSyncOverviewPresentation {
  connection: SettingsStatusFact;
  freshness: SettingsStatusFact;
  latestSuccess: SettingsStatusFact;
}

export interface TomatodoQueuePresentation {
  queue: SettingsStatusFact;
  expiredHistory: SettingsStatusFact | null;
}

export interface ObservedTimePresentation {
  relative: string;
  exact: string | null;
}

const TRANSPORT_ERROR_CODES = new Set(['network_error', 'timeout']);
const CONFLICT_ERROR_CODES = new Set(['conflict_present']);
export const SETTINGS_LEDGER_FRESH_AFTER_MS = 15 * 60_000;

/**
 * Convert the durable Sync v2 error code into the single Settings presentation.
 *
 * Sync v2 intentionally persists compact, credential-safe codes rather than
 * upstream response text. Retired localized values are migrated by the main
 * process before they cross IPC; renderer code only handles machine codes.
 */
export function presentDeviceSyncError(
  lastError: string | null | undefined,
  unresolvedConflicts: number | null | undefined = 0,
): DeviceSyncErrorPresentation | null {
  const value = lastError?.trim() ?? '';
  if (!value) return null;
  const conflictCount =
    typeof unresolvedConflicts === 'number' &&
    Number.isSafeInteger(unresolvedConflicts) &&
    unresolvedConflicts > 0
      ? unresolvedConflicts
      : 0;

  if (TRANSPORT_ERROR_CODES.has(value)) {
    return {
      kind: 'transport-unavailable',
      tone: 'warning',
      title: '最近一次同步尝试未完成',
      detail:
        value === 'timeout'
          ? '最近一次云端请求超时；本机数据已保留，这不等同于当前设备离线。'
          : '最近一次云端请求未建立连接；本机数据已保留，这不等同于当前设备离线。',
    };
  }

  if (CONFLICT_ERROR_CODES.has(value)) {
    // A stale status code is not evidence of a durable conflict. Once the
    // authoritative count reaches zero, use the normal latest-success state.
    if (conflictCount === 0) return null;
    return {
      kind: 'conflict-present',
      tone: 'warning',
      title: '同步已连接，有记录待确认',
      detail: null,
    };
  }

  if (value === 'authentication_failed') {
    return {
      kind: 'authentication-failed',
      tone: 'danger',
      title: '最近一次设备凭据校验未通过',
      detail: '本机数据已保留；请用另一台设备的 8 位码重新配对后再同步。',
    };
  }

  if (value === 'authorization_failed') {
    return {
      kind: 'authorization-failed',
      tone: 'danger',
      title: '最近一次设备授权被拒绝',
      detail: '本机数据已保留；请确认该设备仍在已配对设备列表中。',
    };
  }

  // Sync v2 的 401 先尝试一次凭据续期；续期也失败才落到这个码。
  // 它和「输入过的码校验失败」不是同一件事：这里需要重新配对，不要提示用户重试输入。
  if (value === 'credential_repair_required') {
    return {
      kind: 'credential-repair',
      tone: 'danger',
      title: '设备凭据需要重新配对',
      detail: '本机数据已保留；请用手机重新扫码或输入新的 8 位码完成配对。',
    };
  }

  if (value === 'contract_error') {
    return {
      kind: 'sync-failed',
      tone: 'danger',
      title: '最近一次同步尝试失败',
      detail: '云端响应或同步协议异常，请稍后重试。',
    };
  }

  if (value === 'rejected_operation') {
    return {
      kind: 'operation-rejected',
      tone: 'warning',
      title: '同步已连接，部分记录未同步',
      detail: '云端拒绝了部分同步记录；记录已安全保留，等待后续处理。',
    };
  }

  if (value === 'response_too_large') {
    return {
      kind: 'sync-failed',
      tone: 'danger',
      title: '最近一次同步尝试失败',
      detail: '云端账本超过单次同步上限，请稍后重试。',
    };
  }

  if (value === 'cursor_ahead') {
    return {
      kind: 'sync-failed',
      tone: 'danger',
      title: '最近一次同步尝试失败',
      detail: '本机同步游标异常，已保留数据等待重新同步。',
    };
  }

  if (value === 'invalid_exchange_request') {
    return {
      kind: 'sync-failed',
      tone: 'danger',
      title: '最近一次同步尝试失败',
      detail: '本机同步请求未通过校验，请稍后重试。',
    };
  }

  return {
    kind: 'sync-failed',
    tone: 'danger',
    title: '最近一次同步尝试失败',
    detail: '云端同步暂时失败，请稍后重试。',
  };
}

export function presentObservedTime(
  timestamp: number | null | undefined,
  now = Date.now(),
): ObservedTimePresentation {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) {
    return { relative: '尚无记录', exact: null };
  }

  const exact = new Date(timestamp).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const elapsed = now - timestamp;
  if (elapsed < -60_000) return { relative: '设备时间待校准', exact };
  if (elapsed < 60_000) return { relative: '刚刚', exact };
  if (elapsed < 60 * 60_000) {
    return { relative: `${Math.floor(elapsed / 60_000)} 分钟前`, exact };
  }
  if (elapsed < 24 * 60 * 60_000) {
    return { relative: `${Math.floor(elapsed / (60 * 60_000))} 小时前`, exact };
  }
  if (elapsed < 7 * 24 * 60 * 60_000) {
    return { relative: `${Math.floor(elapsed / (24 * 60 * 60_000))} 天前`, exact };
  }
  return { relative: exact, exact };
}

export function presentDeviceSyncOverview(
  status: DeviceSyncStatus | null | undefined,
  now = Date.now(),
): DeviceSyncOverviewPresentation {
  const observed = presentObservedTime(status?.lastSyncAt, now);
  const syncAge = status?.lastSyncAt ? Math.max(0, now - status.lastSyncAt) : null;
  const freshness: SettingsStatusFact =
    syncAge === null
      ? {
          label: '账本新鲜度',
          value: '尚未确认',
          detail: status?.signedIn ? '等待第一次云端账本确认' : '配对后才会检查账本新鲜度',
          tone: 'neutral',
        }
      : syncAge <= SETTINGS_LEDGER_FRESH_AFTER_MS
        ? {
            label: '账本新鲜度',
            value: '新鲜',
            detail: `最近成功确认在 ${observed.relative}`,
            tone: 'success',
          }
        : {
            label: '账本新鲜度',
            value: '待刷新',
            detail: `最近成功确认在 ${observed.relative}；本机缓存仍可读取`,
            tone: 'warning',
          };
  const latestSuccess: SettingsStatusFact = status?.lastSyncAt
    ? {
        label: '最后成功同步',
        value: observed.relative,
        detail: observed.exact ?? '尚无成功同步时间',
        tone: freshness.tone,
      }
    : {
        label: '最后成功同步',
        value: '尚无成功记录',
        detail: status?.signedIn ? '配对完成后等待第一次账本同步' : '配对后才会产生云端确认时间',
        tone: 'neutral',
      };

  if (!status) {
    return {
      connection: {
        label: '当前实时连接',
        value: '正在检查',
        detail: '正在读取设备同步状态',
        tone: 'neutral',
      },
      freshness,
      latestSuccess,
    };
  }

  if (!status.signedIn) {
    return {
      connection: {
        label: '当前实时连接',
        value: '尚未配对',
        detail: '输入另一台设备的 8 位本机码即可加入同步',
        tone: 'neutral',
      },
      freshness,
      latestSuccess,
    };
  }

  if (!status.enabled) {
    return {
      connection: {
        label: '当前实时连接',
        value: '同步已关闭',
        detail: '本机任务和专注记录仍会保留',
        tone: 'neutral',
      },
      freshness,
      latestSuccess,
    };
  }

  if (!status.liveControlEnabled) {
    return {
      connection: {
        label: '当前实时连接',
        value: '实时控制未启用',
        detail: status.running ? '账本同步正在执行' : '账本同步仍可单独执行',
        tone: 'neutral',
      },
      freshness,
      latestSuccess,
    };
  }

  if (!status.liveConnected) {
    return {
      connection: {
        label: '当前实时连接',
        value: '未连接',
        detail: '实时链路尚未确认；本机计时可继续使用',
        tone: 'neutral',
      },
      freshness,
      latestSuccess,
    };
  }

  const liveStateLabel =
    status.liveState === 'running'
      ? '专注中'
      : status.liveState === 'paused'
        ? '暂停中'
        : status.liveState === 'idle'
          ? '空闲'
          : '状态待确认';
  return {
    connection: {
      label: '实时连接',
      value: '实时连接',
      detail: `${liveStateLabel} · revision ${status.liveRevision ?? 0}`,
      tone: 'success',
    },
    freshness,
    latestSuccess,
  };
}

export function presentTomatodoQueue(
  uploadable: number,
  expired: number,
  error: string | null | undefined,
): TomatodoQueuePresentation {
  const safeUploadable = Number.isSafeInteger(uploadable) && uploadable > 0 ? uploadable : 0;
  const safeExpired = Number.isSafeInteger(expired) && expired > 0 ? expired : 0;
  const expiredHistory: SettingsStatusFact | null =
    safeExpired > 0
      ? {
          label: '过期历史',
          value: `${safeExpired} 条历史已停止重试`,
          detail: '全部超过 7 天上传窗口；日期未改、记录仍保留在本机',
          tone: 'neutral',
        }
      : null;

  if (error) {
    return {
      queue: {
        label: '上传队列',
        value: '状态未知',
        detail: '无法读取本机待上传记录，请检查数据库路径或文件权限',
        tone: 'danger',
      },
      expiredHistory,
    };
  }
  if (safeUploadable > 0) {
    return {
      queue: {
        label: '上传队列',
        value: '等待同步确认',
        detail: `${safeUploadable} 条待处理记录已留在本机；只有收到上传确认后才会移出队列`,
        tone: 'warning',
      },
      expiredHistory,
    };
  }
  return {
    queue: {
      label: '上传队列',
      value: '当前无可上传记录',
      detail: '这里只表示可投递队列为空，不代表手机端已经显示',
      tone: safeExpired > 0 ? 'neutral' : 'success',
    },
    expiredHistory,
  };
}

export function presentManagedDeviceActivity(
  device: DeviceSyncManagedDevice,
  now = Date.now(),
): SettingsStatusFact {
  const state = managedDeviceStateLabel(device);
  const observed = presentObservedTime(device.lastSeenAt, now);
  const detail = observed.exact ? `最近活动 ${observed.exact}` : '尚未上报最近活动时间';
  if (device.revokedAt !== null) {
    return { label: '设备状态', value: state, detail, tone: 'danger' };
  }
  if (device.expiresAt !== null && device.expiresAt <= now) {
    const expired = presentObservedTime(device.expiresAt, now);
    return {
      label: '设备状态',
      value: '设备凭据已过期',
      detail: expired.exact ? `凭据到期 ${expired.exact}` : detail,
      tone: 'danger',
    };
  }
  if (device.stale) {
    return { label: '设备状态', value: state, detail, tone: 'warning' };
  }
  return {
    label: '设备状态',
    value: state === '最近在线' ? `最近活动 ${observed.relative}` : state,
    detail,
    tone: 'neutral',
  };
}

export function presentTomatodoBridgeStatus(
  status: TomatodoBridgeStatus | null | undefined,
): SettingsStatusFact {
  if (!status) {
    return {
      label: '桌面桥接',
      value: '正在检查',
      detail: '正在读取番茄 To-do 运行状态',
      tone: 'neutral',
    };
  }
  if (status.state === 'connected') {
    return {
      label: '桌面桥接',
      value: '连接已确认',
      detail: '已校验番茄 To-do 窗口与桥接能力，可执行上传',
      tone: 'success',
    };
  }
  if (status.state === 'stopped') {
    return {
      label: '桌面桥接',
      value: '当前未连接',
      detail: '需要上传时可由手动操作按需启动',
      tone: 'neutral',
    };
  }
  if (status.state === 'restart-required') {
    return {
      label: '桌面桥接',
      value: '需要重新启动',
      detail: '番茄 To-do 已运行但没有可验证桥接，请完全退出后再连接',
      tone: 'warning',
    };
  }
  if (status.state === 'not-installed') {
    return {
      label: '桌面桥接',
      value: '未找到安装',
      detail: '未发现番茄 To-do 标准安装程序',
      tone: 'neutral',
    };
  }
  if (status.state === 'launch-timeout') {
    return {
      label: '桌面桥接',
      value: '最近连接超时',
      detail: '未在等待时间内发现经过身份校验的桥接窗口',
      tone: 'warning',
    };
  }
  return {
    label: '桌面桥接',
    value: '最近连接失败',
    detail: '未建立经过身份校验的桥接；可检查安装状态后重试',
    tone: 'danger',
  };
}

/* ─── 跨设备工作台：本机 / 配对 / 设备 / 同步健康 ────────────────────────
 * 设置页的一屏三栏只读四个事实域：本机是谁、这次配对怎么连、还有哪些设备、
 * 云端同步现在健康不健康。在线状态只在能证实时才写「在线」：当前设备看实时
 * 链路，其它设备只按最近活动时间推断，并且把推断依据一起显示出来。
 */

export type DevicePresenceState = 'online' | 'offline' | 'error';

export interface DevicePresence {
  state: DevicePresenceState;
  label: '在线' | '离线' | '异常';
  /** 结论的依据，直接显示在状态点旁边，避免把推断说成探针结果。 */
  detail: string;
}

/** 最近活动在这个窗口内才按在线呈现；超过就只保留「最后活跃」时间。 */
export const DEVICE_PRESENCE_ONLINE_WINDOW_MS = 5 * 60_000;
/** 主进程自动同步固定 60 秒一轮，健康条用它把「下一次自动检查」换算成倒计时。 */
export const DEVICE_SYNC_AUTO_RETRY_INTERVAL_MS = 60_000;

function presentFactPresence(state: DevicePresenceState, detail: string): DevicePresence {
  return {
    state,
    label: state === 'online' ? '在线' : state === 'offline' ? '离线' : '异常',
    detail,
  };
}

export function presentLocalDevicePresence(
  status: DeviceSyncStatus | null | undefined,
): DevicePresence {
  if (!status) return presentFactPresence('offline', '正在读取本机同步状态');
  if (!status.signedIn) return presentFactPresence('offline', '尚未配对，本机模式可继续使用');
  if (!status.enabled) return presentFactPresence('offline', '同步已关闭，本机账本仍可读取');
  if (
    status.lastError === 'authentication_failed' ||
    status.lastError === 'authorization_failed' ||
    status.lastError === 'credential_repair_required'
  ) {
    return presentFactPresence('error', '设备凭据需要重新配对');
  }
  if (status.liveConnected) return presentFactPresence('online', '实时链路已确认');
  return presentFactPresence('offline', '实时链路尚未确认；本机计时不受影响');
}

export function presentManagedDevicePlatform(device: DeviceSyncManagedDevice): string {
  if (device.platform === 'windows') return 'Windows';
  if (device.platform === 'android') return 'Android';
  if (device.platform === 'web') return 'Web';
  return managedDeviceKindLabel(device.deviceKind);
}

export function presentManagedDevicePresence(
  device: DeviceSyncManagedDevice,
  currentDeviceId: string | null | undefined,
  status: DeviceSyncStatus | null | undefined,
  now = Date.now(),
): DevicePresence {
  if (device.revokedAt !== null) return presentFactPresence('error', '设备已失效，后续同步已停止');
  if (device.expiresAt !== null && device.expiresAt <= now) {
    return presentFactPresence('error', '设备凭据已过期，需要重新配对');
  }
  if (currentDeviceId && device.deviceId === currentDeviceId) {
    return presentLocalDevicePresence(status);
  }
  if (
    typeof device.lastSeenAt === 'number' &&
    Number.isFinite(device.lastSeenAt) &&
    device.lastSeenAt > 0 &&
    now - device.lastSeenAt <= DEVICE_PRESENCE_ONLINE_WINDOW_MS
  ) {
    return presentFactPresence('online', '最近 5 分钟内有活动');
  }
  return presentFactPresence('offline', '最近 5 分钟内没有活动上报');
}

export function presentManagedDeviceLastActive(
  device: DeviceSyncManagedDevice,
  now = Date.now(),
): string {
  if (typeof device.lastSeenAt !== 'number' || !Number.isFinite(device.lastSeenAt)) {
    return '尚未上报活动';
  }
  return `最后活跃 ${presentObservedTime(device.lastSeenAt, now).relative}`;
}

export interface DeviceSyncHealthObservation {
  /** 最近一次被渲染层观察到的同步尝试时间；没观察到就保持 null，不凭空计时。 */
  lastAttemptAt: number | null;
  /** 自上次成功同步以来，渲染层观察到的连续失败次数。 */
  consecutiveFailures: number;
  /** 最近一次参与计数的错误码，用来把重复采样收敛成一次重试。 */
  failureSignature: string | null;
  /** 已计入观察的最近成功同步时间，用来检测新的成功并清零。 */
  lastSuccessAt: number | null;
  /** 上一次采样时同步是否进行中。 */
  wasRunning: boolean;
}

export function createDeviceSyncHealthObservation(): DeviceSyncHealthObservation {
  return {
    lastAttemptAt: null,
    consecutiveFailures: 0,
    failureSignature: null,
    lastSuccessAt: null,
    wasRunning: false,
  };
}

/**
 * 把每次状态采样折叠成健康条要的两个数字：下一次自动检查的锚点、连续失败次数。
 * lastSyncAt 由主进程在每轮同步成功结束时写入，因此它同时是「最近成功」和
 * 「上一轮自动同步确实跑过」的证据；running 只用来标记手动/自动尝试的起点。
 */
export function observeDeviceSyncHealth(
  previous: DeviceSyncHealthObservation,
  status: DeviceSyncStatus | null | undefined,
  now = Date.now(),
): DeviceSyncHealthObservation {
  if (!status) return previous;
  const successAt =
    typeof status.lastSyncAt === 'number' &&
    Number.isFinite(status.lastSyncAt) &&
    status.lastSyncAt > 0
      ? status.lastSyncAt
      : null;
  if (successAt !== null && successAt !== previous.lastSuccessAt) {
    return {
      lastAttemptAt: successAt,
      consecutiveFailures: 0,
      failureSignature: null,
      lastSuccessAt: successAt,
      wasRunning: status.running,
    };
  }
  if (status.running && !previous.wasRunning) {
    return { ...previous, lastAttemptAt: now, wasRunning: true };
  }
  if (!status.running && previous.wasRunning) {
    const signature = status.lastError?.trim() || null;
    return {
      lastAttemptAt: now,
      consecutiveFailures: signature
        ? previous.consecutiveFailures + 1
        : previous.consecutiveFailures,
      failureSignature: signature ?? previous.failureSignature,
      lastSuccessAt: previous.lastSuccessAt,
      wasRunning: false,
    };
  }
  return previous.wasRunning === status.running
    ? previous
    : { ...previous, wasRunning: status.running };
}

/** 手动点「立即同步」时由界面直接记账，不依赖 5 秒轮询是否恰好撞上 running。 */
export function recordDeviceSyncAttempt(
  previous: DeviceSyncHealthObservation,
  outcome: { at?: number; succeeded: boolean; errorCode?: string | null },
): DeviceSyncHealthObservation {
  const at =
    typeof outcome.at === 'number' && Number.isFinite(outcome.at) ? outcome.at : Date.now();
  if (outcome.succeeded) {
    return {
      ...previous,
      lastAttemptAt: at,
      consecutiveFailures: 0,
      failureSignature: null,
      wasRunning: false,
    };
  }
  return {
    ...previous,
    lastAttemptAt: at,
    consecutiveFailures: previous.consecutiveFailures + 1,
    failureSignature: outcome.errorCode?.trim() || previous.failureSignature,
    wasRunning: false,
  };
}

export function formatDeviceSyncCountdown(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`;
}

/**
 * 主进程把自愈状态附加在 deviceSync:status 的运行时 payload 上（api.ts 的类型
 * 还没有这个可选字段）。这里用共享解析器校验一遍：字段缺失或形状不对就当没有，
 * 绝不把不可信的 JSON 直接塞进倒计时。
 */
export function readDeviceSyncHealing(
  status: DeviceSyncStatus | null | undefined,
): DeviceSyncHealingStatus | null {
  if (!status) return null;
  const candidate = (status as DeviceSyncStatus & { healing?: unknown }).healing;
  return parseDeviceSyncHealingStatus(candidate);
}

export interface DeviceSyncHealthPresentation {
  lastSuccess: SettingsStatusFact;
  /** 没有历史失败时为 null；界面显示空的「最近失败」占位，而不是编一个原因。 */
  failure: SettingsStatusFact | null;
  nextRetry: SettingsStatusFact;
  retryCount: SettingsStatusFact;
}

export function presentDeviceSyncHealth(
  status: DeviceSyncStatus | null | undefined,
  observation: DeviceSyncHealthObservation | null | undefined,
  now = Date.now(),
): DeviceSyncHealthPresentation {
  const successObserved = presentObservedTime(status?.lastSyncAt, now);
  const lastSuccess: SettingsStatusFact = status?.lastSyncAt
    ? {
        label: '最近成功',
        value: successObserved.relative,
        detail: successObserved.exact ?? '尚无成功同步时间',
        tone: 'success',
      }
    : {
        label: '最近成功',
        value: '尚无成功同步',
        detail: status?.signedIn ? '配对完成后等待第一次账本同步' : '配对后才会产生同步记录',
        tone: 'neutral',
      };

  const error = presentDeviceSyncError(status?.lastError, status?.unresolvedConflicts);
  const failure: SettingsStatusFact | null = error
    ? {
        label: '最近失败',
        value: error.title,
        detail:
          error.kind === 'conflict-present'
            ? `${status?.unresolvedConflicts ?? 0} 条记录存在设备间差异，已安全保留，不会自动覆盖`
            : (error.detail ?? '同步状态等待确认'),
        tone: error.tone,
      }
    : null;

  const healing = readDeviceSyncHealing(status);
  const observationAnchor = observation?.lastAttemptAt ?? null;
  const retryAnchor = observationAnchor ?? status?.lastSyncAt ?? null;
  const healingWait = healing ? describeDeviceSyncHealingWait(healing, now) : null;
  let nextRetry: SettingsStatusFact;
  if (!status) {
    nextRetry = {
      label: '下次重试',
      value: '正在检查',
      detail: '正在读取自动同步状态',
      tone: 'neutral',
    };
  } else if (!status.signedIn) {
    nextRetry = {
      label: '下次重试',
      value: '配对后开始',
      detail: '配对后每 60 秒自动检查一次同步',
      tone: 'neutral',
    };
  } else if (!status.enabled) {
    nextRetry = {
      label: '下次重试',
      value: '同步已关闭',
      detail: '本机记录仍会保留，重新开启后恢复自动检查',
      tone: 'neutral',
    };
  } else if (healing?.state === 'needs-repair') {
    nextRetry = {
      label: '下次重试',
      value: '需要重新配对',
      detail: healingWait ?? '自动重试已暂停；重新配对后恢复',
      tone: 'warning',
    };
  } else if (status.running || healing?.state === 'syncing') {
    nextRetry = {
      label: '下次重试',
      value: '正在同步',
      detail: '本轮结束后按退避间隔重新计时',
      tone: 'neutral',
    };
  } else if (!status.autoSync) {
    nextRetry = {
      label: '下次重试',
      value: '自动重试已关闭',
      detail: '只在点击「立即同步」时尝试',
      tone: 'neutral',
    };
  } else if (healing?.state === 'backoff' && healing.nextRetryAt !== null) {
    const remainingMs = healing.nextRetryAt - now;
    nextRetry =
      remainingMs <= 0
        ? {
            label: '下次重试',
            value: '即将开始',
            detail: '退避时间已到，下一轮自动同步会立即重试',
            tone: 'neutral',
          }
        : {
            label: '下次重试',
            value: formatDeviceSyncCountdown(Math.ceil(remainingMs / 1_000)),
            detail: healingWait ?? '自动退避等待中',
            tone: 'neutral',
          };
  } else if (retryAnchor === null) {
    nextRetry = {
      label: '下次重试',
      value: '等待首次自动检查',
      detail: '自动同步每 60 秒检查一次',
      tone: 'neutral',
    };
  } else {
    const remainingMs = retryAnchor + DEVICE_SYNC_AUTO_RETRY_INTERVAL_MS - now;
    nextRetry =
      remainingMs <= 0
        ? {
            label: '下次重试',
            value: '即将开始',
            detail: '自动同步每 60 秒检查一次',
            tone: 'neutral',
          }
        : {
            label: '下次重试',
            value: formatDeviceSyncCountdown(Math.ceil(remainingMs / 1_000)),
            detail: '自动同步每 60 秒检查一次；从最近一次尝试起算',
            tone: 'neutral',
          };
  }

  // 自愈状态里的 attempt 是主进程的真实连续失败计数；只有旧 payload 没带它时，
  // 才退回渲染层观察值，并在文案里说明来源。
  const failures =
    healing && Number.isSafeInteger(healing.attempt) && healing.attempt >= 0
      ? healing.attempt
      : (observation?.consecutiveFailures ?? 0);
  const safeFailures = Number.isSafeInteger(failures) && failures > 0 ? failures : 0;
  const retryCount: SettingsStatusFact = {
    label: '重试次数',
    value: `${safeFailures} 次`,
    detail:
      healing !== null
        ? safeFailures > 0
          ? '主进程记录的连续失败次数；成功一轮即归零'
          : '主进程记录的连续失败次数为 0'
        : safeFailures > 0
          ? '自上次成功同步以来本页观察到的连续失败次数'
          : '自上次成功同步以来尚未观察到失败重试',
    tone: safeFailures > 0 ? 'warning' : 'neutral',
  };

  return { lastSuccess, failure, nextRetry, retryCount };
}

/* ─── 配对二维码：版本 1 · 纠错 M · 数字模式 ──────────────────────────
 * 8 位配对码只含数字，版本 1 的 16 个数据码字足够放下 41 位数字段，因此不需要
 * 引入运行期依赖。这里只实现这一条固定路径：手机扫到的就是与界面完全相同的
 * 8 位码，不额外编码一个并不存在的深层链接。
 */

const QR_VERSION_SIZE = 21;
const QR_DATA_CODEWORDS = 16;
const QR_ECC_CODEWORDS = 10;
const QR_FORMAT_MASK = 0x5412;
const QR_POLYNOMIAL = 0x11d;

const QR_GF_EXP = new Uint8Array(512);
const QR_GF_LOG = new Uint8Array(256);
{
  let value = 1;
  for (let index = 0; index < 255; index += 1) {
    QR_GF_EXP[index] = value;
    QR_GF_LOG[value] = index;
    value <<= 1;
    if (value & 0x100) value ^= QR_POLYNOMIAL;
  }
  for (let index = 255; index < 512; index += 1) {
    QR_GF_EXP[index] = QR_GF_EXP[index - 255];
  }
}

function qrGfMultiply(left: number, right: number): number {
  if (left === 0 || right === 0) return 0;
  return QR_GF_EXP[QR_GF_LOG[left] + QR_GF_LOG[right]];
}

function createQrGeneratorPoly(degree: number): number[] {
  let poly = [1];
  for (let index = 0; index < degree; index += 1) {
    const next = new Array<number>(poly.length + 1).fill(0);
    for (let term = 0; term < poly.length; term += 1) {
      next[term] ^= poly[term];
      next[term + 1] ^= qrGfMultiply(poly[term], QR_GF_EXP[index]);
    }
    poly = next;
  }
  return poly;
}

const QR_GENERATOR_POLY = createQrGeneratorPoly(QR_ECC_CODEWORDS);

function createQrEccCodewords(data: readonly number[]): number[] {
  const remainder = new Array<number>(QR_GENERATOR_POLY.length - 1).fill(0);
  for (const byte of data) {
    const factor = byte ^ remainder[0];
    remainder.shift();
    remainder.push(0);
    for (let index = 0; index < remainder.length; index += 1) {
      remainder[index] ^= qrGfMultiply(QR_GENERATOR_POLY[index + 1], factor);
    }
  }
  return remainder;
}

function encodeQrNumericCodewords(code: string): number[] {
  const bits: number[] = [];
  const pushBits = (value: number, length: number) => {
    for (let index = length - 1; index >= 0; index -= 1) {
      bits.push((value >>> index) & 1);
    }
  };
  pushBits(0b0001, 4);
  pushBits(code.length, 10);
  for (let index = 0; index < code.length; index += 3) {
    const group = code.slice(index, index + 3);
    pushBits(Number(group), group.length === 3 ? 10 : group.length === 2 ? 7 : 4);
  }
  const capacity = QR_DATA_CODEWORDS * 8;
  for (let index = 0; index < 4 && bits.length < capacity; index += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const codewords: number[] = [];
  for (let index = 0; index < bits.length; index += 8) {
    let byte = 0;
    for (let offset = 0; offset < 8; offset += 1) byte = (byte << 1) | bits[index + offset];
    codewords.push(byte);
  }
  const padding = [0xec, 0x11];
  let paddingIndex = 0;
  while (codewords.length < QR_DATA_CODEWORDS) {
    codewords.push(padding[paddingIndex % 2]);
    paddingIndex += 1;
  }
  return codewords;
}

interface QrCanvas {
  modules: boolean[][];
  reserved: boolean[][];
}

function createQrCanvas(): QrCanvas {
  const modules = Array.from({ length: QR_VERSION_SIZE }, () =>
    new Array<boolean>(QR_VERSION_SIZE).fill(false),
  );
  const reserved = Array.from({ length: QR_VERSION_SIZE }, () =>
    new Array<boolean>(QR_VERSION_SIZE).fill(false),
  );
  const set = (x: number, y: number, dark: boolean) => {
    modules[y][x] = dark;
    reserved[y][x] = true;
  };
  const drawFinder = (centerX: number, centerY: number) => {
    for (let offsetY = -4; offsetY <= 4; offsetY += 1) {
      for (let offsetX = -4; offsetX <= 4; offsetX += 1) {
        const x = centerX + offsetX;
        const y = centerY + offsetY;
        if (x < 0 || y < 0 || x >= QR_VERSION_SIZE || y >= QR_VERSION_SIZE) continue;
        const distance = Math.max(Math.abs(offsetX), Math.abs(offsetY));
        set(x, y, distance !== 2 && distance !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(QR_VERSION_SIZE - 4, 3);
  drawFinder(3, QR_VERSION_SIZE - 4);
  for (let index = 8; index < QR_VERSION_SIZE - 8; index += 1) {
    set(index, 6, index % 2 === 0);
    set(6, index, index % 2 === 0);
  }
  writeQrFormatBits(modules, reserved, 0);
  return { modules, reserved };
}

function writeQrFormatBits(modules: boolean[][], reserved: boolean[][], mask: number): void {
  // 纠错级别 M 的两位格式位是 00，掩码占低三位。
  const data = mask;
  let remainder = data;
  for (let index = 0; index < 10; index += 1) {
    remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
  }
  const bits = ((data << 10) | remainder) ^ QR_FORMAT_MASK;
  const set = (x: number, y: number, dark: boolean) => {
    modules[y][x] = dark;
    reserved[y][x] = true;
  };
  const bit = (index: number) => ((bits >>> index) & 1) !== 0;
  for (let index = 0; index <= 5; index += 1) set(8, index, bit(index));
  set(8, 7, bit(6));
  set(8, 8, bit(7));
  set(7, 8, bit(8));
  for (let index = 9; index < 15; index += 1) set(14 - index, 8, bit(index));
  for (let index = 0; index < 8; index += 1) set(QR_VERSION_SIZE - 1 - index, 8, bit(index));
  for (let index = 8; index < 15; index += 1) set(8, QR_VERSION_SIZE - 15 + index, bit(index));
  set(8, QR_VERSION_SIZE - 8, true);
}

function placeQrCodewords(canvas: QrCanvas, codewords: readonly number[]): void {
  const totalBits = codewords.length * 8;
  let bitIndex = 0;
  for (let right = QR_VERSION_SIZE - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vertical = 0; vertical < QR_VERSION_SIZE; vertical += 1) {
      for (let offset = 0; offset < 2; offset += 1) {
        const x = right - offset;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? QR_VERSION_SIZE - 1 - vertical : vertical;
        if (canvas.reserved[y][x] || bitIndex >= totalBits) continue;
        canvas.modules[y][x] = ((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) !== 0;
        bitIndex += 1;
      }
    }
  }
}

function qrMaskInverts(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

function qrRunPenalty(line: readonly boolean[]): number {
  let score = 0;
  let runLength = 1;
  for (let index = 1; index < line.length; index += 1) {
    if (line[index] === line[index - 1]) {
      runLength += 1;
      if (runLength === 5) score += 3;
      else if (runLength > 5) score += 1;
    } else {
      runLength = 1;
    }
  }
  return score;
}

function qrPenaltyScore(modules: boolean[][]): number {
  let score = 0;
  for (let index = 0; index < QR_VERSION_SIZE; index += 1) {
    score += qrRunPenalty(modules[index]);
    score += qrRunPenalty(modules.map((row) => row[index]));
  }
  for (let y = 0; y < QR_VERSION_SIZE - 1; y += 1) {
    for (let x = 0; x < QR_VERSION_SIZE - 1; x += 1) {
      const color = modules[y][x];
      if (
        modules[y][x + 1] === color &&
        modules[y + 1][x] === color &&
        modules[y + 1][x + 1] === color
      ) {
        score += 3;
      }
    }
  }
  const finderLike = [
    [true, false, true, true, true, false, true, false, false, false, false],
    [false, false, false, false, true, false, true, true, true, false, true],
  ];
  const matchesPattern = (line: readonly boolean[], offset: number, pattern: readonly boolean[]) =>
    pattern.every((value, index) => line[offset + index] === value);
  for (let index = 0; index < QR_VERSION_SIZE; index += 1) {
    const row = modules[index];
    const column = modules.map((entry) => entry[index]);
    for (let offset = 0; offset <= QR_VERSION_SIZE - 11; offset += 1) {
      for (const pattern of finderLike) {
        if (matchesPattern(row, offset, pattern)) score += 40;
        if (matchesPattern(column, offset, pattern)) score += 40;
      }
    }
  }
  return score;
}

export interface PairingQrMatrix {
  /** 模块边长（版本 1 固定 21）。 */
  size: number;
  /** 选中的掩码（0–7），写进格式信息，越靠前通常越容易被扫描器稳定识别。 */
  mask: number;
  /** 行优先；true 表示深色模块。渲染端自行留 4 模块静区。 */
  modules: boolean[];
}

export function createPairingQrMatrix(code: string): PairingQrMatrix | null {
  if (!/^\d{8}$/.test(code)) return null;
  const dataCodewords = encodeQrNumericCodewords(code);
  const codewords = [...dataCodewords, ...createQrEccCodewords(dataCodewords)];
  const base = createQrCanvas();
  let best: boolean[][] | null = null;
  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask += 1) {
    const modules = base.modules.map((row) => row.slice());
    const reserved = base.reserved.map((row) => row.slice());
    const canvas = { modules, reserved };
    placeQrCodewords(canvas, codewords);
    for (let y = 0; y < QR_VERSION_SIZE; y += 1) {
      for (let x = 0; x < QR_VERSION_SIZE; x += 1) {
        if (!reserved[y][x] && qrMaskInverts(mask, x, y)) modules[y][x] = !modules[y][x];
      }
    }
    writeQrFormatBits(modules, reserved, mask);
    const score = qrPenaltyScore(modules);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      best = modules;
    }
  }
  return best ? { size: QR_VERSION_SIZE, mask: bestMask, modules: best.flat() } : null;
}
