// 计时器时间护栏：空闲自动暂停与单段写入上限的唯一数值来源。
//
// 这些数字同时被三个地方使用：TimerManager（运行中空闲暂停 / 启动恢复）、
// db 写入层（片段落库前哨兵）、设置归一化。任何一处都不得再写裸数字，
// 否则阈值、上限和暂停标识会各写一份，统计就再也分不清手动暂停与空闲暂停。

/** 默认空闲多久自动暂停（秒）。设置项 AppSettings.idleAutoPauseSeconds 的默认值。 */
export const DEFAULT_IDLE_AUTO_PAUSE_SECONDS = 600;

/** 设置允许的下限：低于一分钟会让用户只是读一段话就被暂停。 */
export const MIN_IDLE_AUTO_PAUSE_SECONDS = 60;

/** 设置允许的上限：再长就失去“离开电脑自动暂停”的意义。 */
export const MAX_IDLE_AUTO_PAUSE_SECONDS = 3600;

/** 运行中读取系统空闲时长的周期（毫秒）。 */
export const IDLE_CHECK_INTERVAL_MS = 5_000;

/**
 * 空闲自动暂停在 pause_events.reason 中的稳定标识。
 * 统计侧用 isIdlePauseReason() 区分「手动暂停」与「空闲暂停」，不要比较文案片段。
 */
export const IDLE_PAUSE_REASON = '空闲自动暂停';

/** 单段专注的硬上限：有效时长或墙钟任一超过 8 小时都拒绝落库。 */
export const FOCUS_SEGMENT_MAX_HOURS = 8;
export const FOCUS_SEGMENT_MAX_MS = FOCUS_SEGMENT_MAX_HOURS * 60 * 60 * 1000;

/** 把设置值收敛到允许区间；非法、负数、NaN 一律回落到默认 10 分钟。 */
export function normalizeIdleAutoPauseSeconds(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_IDLE_AUTO_PAUSE_SECONDS;
  return Math.min(
    MAX_IDLE_AUTO_PAUSE_SECONDS,
    Math.max(MIN_IDLE_AUTO_PAUSE_SECONDS, Math.round(numeric)),
  );
}

/** true 表示这条暂停是系统空闲自动产生的，而不是用户点出来的。 */
export function isIdlePauseReason(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && reason.trim() === IDLE_PAUSE_REASON;
}

export interface SegmentTiming {
  startedAt: number;
  endedAt: number | null;
  activeElapsedMs: number;
}

/** 片段墙钟跨度：已结束用真实结束点，未结束用 now，永不为负。 */
export function segmentWallMs(segment: SegmentTiming, now = Date.now()): number {
  const end = segment.endedAt ?? now;
  return Math.max(0, end - segment.startedAt);
}

export interface SegmentLimitDetails {
  segmentId: string | null;
  sessionId: string | null;
  activeElapsedMs: number;
  wallElapsedMs: number;
}

/**
 * 单段超限错误。message 是给用户/日志直接看的可读中文，
 * code 供上层判断这是“拒绝写入”而不是普通数据库错误。
 */
export class FocusSegmentTooLongError extends Error {
  readonly code = 'FOCUS_SEGMENT_TOO_LONG';

  constructor(
    readonly details: SegmentLimitDetails,
    readonly maxMs: number = FOCUS_SEGMENT_MAX_MS,
  ) {
    super(
      `单段专注超过 ${FOCUS_SEGMENT_MAX_HOURS} 小时上限：有效 ${formatHours(
        details.activeElapsedMs,
      )} 小时、墙钟 ${formatHours(details.wallElapsedMs)} 小时；已拒绝写入，请结束当前专注后重新开始。`,
    );
    this.name = 'FocusSegmentTooLongError';
  }
}

function formatHours(ms: number): string {
  return (ms / 3_600_000).toFixed(1);
}

/**
 * 片段落库前的唯一哨兵。有效时长与墙钟任一超过 8 小时就抛错，调用方必须在写 SQL 前调用。
 * 拒绝而不是截断：静默改写用户账本会制造第二个谎言，超限必须让用户看见。
 */
export function assertSegmentWithinLimits(
  segment: SegmentTiming & { id?: string; sessionId?: string },
  now = Date.now(),
): void {
  const activeElapsedMs = Number.isFinite(segment.activeElapsedMs)
    ? Math.max(0, Math.round(segment.activeElapsedMs))
    : 0;
  const wallElapsedMs = segmentWallMs(segment, now);
  if (activeElapsedMs <= FOCUS_SEGMENT_MAX_MS && wallElapsedMs <= FOCUS_SEGMENT_MAX_MS) return;
  throw new FocusSegmentTooLongError({
    segmentId: segment.id ?? null,
    sessionId: segment.sessionId ?? null,
    activeElapsedMs,
    wallElapsedMs,
  });
}
