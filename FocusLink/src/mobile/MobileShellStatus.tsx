import { useEffect, useState } from 'react';

import {
  formatClockDuration,
  projectLiveFocusDurations,
  type LiveFocusSnapshotLike,
} from './runtimeModel';

/**
 * 顶栏药丸与非专注页活动条都会按秒刷新。它们必须自己持有秒级状态：
 * 一旦把 now 放在 MobileApp 根组件里，每次跳秒都会重渲染整棵子树，
 * 包括常驻挂载的任务页列表——这是手机端「滑动时一顿一顿」的直接来源。
 */
function useLiveNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

export interface MobileSessionChipProps {
  snapshot: LiveFocusSnapshotLike | null;
  active: boolean;
  /** 已配对（云端）时为 true；本机模式为 false。 */
  configured: boolean;
  /** 已配对时的连接状态词，直接进 `state-*` 类名。 */
  connectionState: string;
  online: boolean;
  /** 同步活动的一句话状态（未在专注时显示）。 */
  syncLabel: string | null;
  syncDetail: string | null;
  connectionLabel: string;
  pullBusy: boolean;
  onPress: () => void;
}

/**
 * 顶栏只保留一个状态点：运行/暂停时显示已专注时长 + 状态词，空闲时显示同步状态。
 * 药丸是顶栏里唯一会按秒变化的东西，所以秒表就锁在这里。
 */
export function MobileSessionChip({
  snapshot,
  active,
  configured,
  connectionState,
  online,
  syncLabel,
  syncDetail,
  connectionLabel,
  pullBusy,
  onPress,
}: MobileSessionChipProps) {
  const now = useLiveNow(active);
  const sessionActive = active && snapshot !== null;
  const state = snapshot?.state ?? 'idle';
  const elapsed = sessionActive
    ? formatClockDuration(projectLiveFocusDurations(snapshot, now).primaryElapsedMs)
    : null;
  const stateLabel = state === 'paused' ? '已暂停' : '专注中';

  return (
    <button
      className={`mobile-sync-pill state-${configured ? connectionState : 'local'}`}
      type="button"
      onClick={onPress}
      disabled={configured && pullBusy}
      title={configured ? (syncDetail ?? connectionLabel) : '本机模式；点击打开多端同步'}
      aria-label={
        elapsed
          ? `本次专注 ${elapsed}，${stateLabel}；点击打开本机与同步状态`
          : configured
            ? `多端同步：${syncDetail ?? connectionLabel}，点击刷新`
            : '当前为本机模式，点击打开多端同步'
      }
    >
      <span
        className={`network-dot ${sessionActive || online ? 'online' : 'offline'}`}
        aria-hidden="true"
      />
      {elapsed ? (
        <>
          <span className="mobile-sync-pill-time">{elapsed}</span>
          <span className="mobile-sync-pill-state">{stateLabel}</span>
        </>
      ) : (
        <span>{configured ? (syncLabel ?? connectionLabel) : '本机'}</span>
      )}
    </button>
  );
}

export interface MobileLiveActivityBarProps {
  snapshot: LiveFocusSnapshotLike | null;
  active: boolean;
  visible: boolean;
  pending: boolean;
  onCommand: (command: 'pause' | 'resume') => void;
}

/**
 * 非专注页的活动专注条：任务简称 + 当前时间 + 暂停/继续，没有活动会话时整条移除。
 * 同样自己按秒推进，避免把整页拖进 1Hz 重渲染。
 */
export function MobileLiveActivityBar({
  snapshot,
  active,
  visible,
  pending,
  onCommand,
}: MobileLiveActivityBarProps) {
  const now = useLiveNow(active);
  if (!visible || !snapshot) return null;
  const state = snapshot.state;
  const title = snapshot.title?.trim() || snapshot.taskTitle?.trim() || '自由专注';
  const elapsedMs = projectLiveFocusDurations(snapshot, now).primaryElapsedMs;

  return (
    <div className="live-activity-bar" role="status" aria-live="polite">
      <span className={`live-activity-dot state-${state}`} aria-hidden="true" />
      <span className="live-activity-label">{title}</span>
      <span className="live-activity-time">{formatClockDuration(elapsedMs)}</span>
      <button
        type="button"
        disabled={pending}
        onClick={() => onCommand(state === 'paused' ? 'resume' : 'pause')}
      >
        {state === 'paused' ? '继续' : '暂停'}
      </button>
    </div>
  );
}
