import { memo, useEffect, useState } from 'react';
import type { FocusSegment, FocusSession, TomatodoSubject } from '@shared/types';
import type { SessionDetail, TomatodoSyncStatus } from '@shared/ipc/api';
import { formatDuration, formatMinutes } from '../../lib/time';
import { formatLedgerClock, formatLedgerSpan, isSameLedgerDay } from './ledgerTimeFormat';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { TomatodoSubjectChips } from './TomatodoSubjectChips';

interface Props {
  sessions: FocusSession[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onLink: (session: FocusSession, segmentId?: string) => void;
  /** 删除成功后由页面层刷新账本读数并清理选中态 */
  onDeleted: (sessionId: string) => void;
  reloadToken: number;
  /** 记录本身被改动时递增（人工保存 / AI 补录 / 云端导入）；详情与番茄控件据此重取。 */
  recordRevision: number;
  notify: (message: string) => void;
  filterLabel?: string;
  onResetFilter: () => void;
  /** 当前统计范围：卡片与深潜区读数都按它裁切（v1.6.0 数据对齐） */
  range: { start: number; end: number };
  /** 每个会话在当前范围内真正发生的专注时长（analytics.sessionActive，按片段精确裁切） */
  clippedActiveBySession?: Readonly<Record<string, number>>;
}

type DeleteTarget =
  { session: FocusSession; segment: null } | { session: FocusSession; segment: FocusSegment };

/* 片段/暂停落在 [rangeStart, rangeEnd) 内真正发生的毫秒数。
   完全落在范围内时原样返回（不做比例换算，避免取整漂移）；
   部分重叠时按墙钟重叠比例折算 —— 片段只存起止时间，没有逐秒分布，
   比例折算是唯一能给出的口径，且与 shared 层 legacy 摊分同源。 */
function scopedMs(
  ms: number,
  start: number,
  end: number,
  rangeStart: number,
  rangeEnd: number,
): number {
  const span = end - start;
  if (span <= 0) return ms;
  const overlap = Math.min(end, rangeEnd) - Math.max(start, rangeStart);
  if (overlap <= 0) return 0;
  if (overlap >= span) return ms;
  return Math.round((ms * overlap) / span);
}

/* 番茄 To-do 的会话级控件。一次专注 = 一条番茄记录，所以标题与分类都挂在会话上，
   不再逐个片段编辑。学科分类决定统计口径，标题只改番茄 To-do 里显示的那行文字；
   留空保存 = 清除自定义标题，记录名回落成学科名。 */
const TOMATODO_STATE_LABELS: Record<TomatodoSyncStatus['state'], string> = {
  'not-written': '未写入',
  'local-pending': '已写入本地 · 待上传',
  'confirmation-pending': '等待同步确认',
  'expired-history': '历史已停止重试',
  'cloud-synced': '上传已确认',
};

/* 未提交的番茄标题草稿，按会话 id 暂存。
   记录变更会让详情与控件重取，控件可能被重挂载；草稿放在模块级缓存里才不会被清掉。
   保存成功、按 Esc 或明确清空时才移除。 */
const pendingRecordNameDrafts = new Map<string, string>();

function TomatodoSessionField({
  sessionId,
  status,
  disabled,
  onSaved,
  notify,
}: {
  sessionId: string;
  status: TomatodoSyncStatus;
  disabled: boolean;
  onSaved: () => void;
  notify: (message: string) => void;
}) {
  const [draft, setDraftValue] = useState(
    () => pendingRecordNameDrafts.get(sessionId) ?? status.recordName,
  );
  /* 用户没动过输入框时跟随外部值；一旦开始输入就不再被刷新覆盖，
     否则 AI 改同一条记录会把用户正在敲的标题清掉。 */
  const [dirty, setDirty] = useState(() => pendingRecordNameDrafts.has(sessionId));
  const [saving, setSaving] = useState(false);
  const setDraft = (value: string) => {
    pendingRecordNameDrafts.set(sessionId, value);
    setDraftValue(value);
    setDirty(true);
  };
  const clearDraft = () => {
    pendingRecordNameDrafts.delete(sessionId);
    setDirty(false);
  };
  useEffect(() => {
    if (dirty) return;
    setDraftValue(status.recordName);
  }, [status.recordName, dirty]);
  const commit = async () => {
    const next = draft.trim();
    if (saving || next === status.recordName.trim()) return;
    setSaving(true);
    try {
      const result = await window.focuslink.tomatodo.setSessionRecordName(sessionId, next || null);
      if (result.ok) {
        notify('番茄标题已保存');
        clearDraft();
      } else {
        notify(
          `番茄标题已保存在本机，但番茄 To-do 记录未更新确认（${result.error ?? '未知原因'}）`,
        );
        clearDraft();
      }
      onSaved();
    } catch (cause) {
      notify(`番茄标题保存失败：${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      setSaving(false);
    }
  };
  const selectSubject = async (subject: TomatodoSubject) => {
    if (saving) return;
    setSaving(true);
    try {
      const result = await window.focuslink.tomatodo.setSessionSubject(sessionId, subject);
      notify(
        result.ok
          ? `番茄分类已改为 ${subject}`
          : `番茄分类已保存在本机，但番茄 To-do 记录未更新确认（${result.error ?? '未知原因'}）`,
      );
      onSaved();
    } catch (cause) {
      notify(`番茄分类保存失败：${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="mt-1.5 flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[10.5px] text-fg-subtle">番茄标题</span>
        <input
          type="text"
          value={draft}
          disabled={disabled || saving}
          aria-label="番茄 Todo 记录标题"
          placeholder={status.subject}
          className="w-[11rem] rounded-md border border-border/50 bg-bg-card/50 px-1.5 py-0.5 text-[10.5px] text-fg placeholder:text-fg-subtle focus:border-accent/50 focus:outline-none disabled:opacity-40"
          onChange={(event) => {
            setDraft(event.target.value);
            // 真实输入才算脏：程序化聚焦未必触发 onFocus，不能只靠它。
            setDirty(true);
          }}
          onFocus={() => setDirty(true)}
          onBlur={() => {
            void commit();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              void commit();
            }
            if (event.key === 'Escape') {
              clearDraft();
              setDraftValue(status.recordName);
            }
          }}
        />
        <span className="text-[10px] text-fg-subtle">
          {saving ? '保存中…' : `${status.minutes} 分钟 · ${TOMATODO_STATE_LABELS[status.state]}`}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[10.5px] text-fg-subtle" title="学科分类决定番茄 To-do 的统计口径">
          分类
        </span>
        <TomatodoSubjectChips
          compact
          includeFallback
          value={status.subject}
          disabled={disabled || saving}
          onChange={(subject) => {
            void selectSubject(subject);
          }}
        />
        {status.customRecordName === null && (
          <span className="text-[10px] text-fg-subtle">未设标题时记录名就是分类名</span>
        )}
      </div>
    </div>
  );
}

function SessionLedgerImpl({
  sessions,
  selectedId,
  onSelect,
  onLink,
  onDeleted,
  reloadToken,
  recordRevision,
  notify,
  filterLabel,
  onResetFilter,
  range,
  clippedActiveBySession,
}: Props) {
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  /* 番茄 To-do 是独立并行通道：读取失败或未启用时静默降级，账本本身照常显示。
     一次专注 = 一条番茄记录，所以这里只保存当前会话的状态快照。 */
  const [tomatodoStatus, setTomatodoStatus] = useState<TomatodoSyncStatus | null>(null);
  const [tomatodoReload, setTomatodoReload] = useState(0);
  /* v1.5.5：删除入口在 v1.3.15 被整段删掉后再没恢复（见 IMPLEMENTATION_LOG
     FL-UI-20261004-STATS-DELETE）。本组件自己记住刚删掉的会话 id，让列表与读数
     立刻收敛，不必等 analytics 重新取数回来。 */
  const [removedIds, setRemovedIds] = useState<string[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleting, setDeleting] = useState(false);
  const visibleSessions = removedIds.length
    ? sessions.filter((session) => !removedIds.includes(session.id))
    : sessions;
  const selected =
    visibleSessions.find((session) => session.id === selectedId) ?? visibleSessions[0];
  const selectedSessionId = selected?.id;
  useEffect(() => {
    let cancelled = false;
    setDetail(null);
    setError(null);
    if (!selectedSessionId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void window.focuslink.sessions
      .get(selectedSessionId)
      .then((result) => {
        if (!cancelled) {
          setDetail(result);
          if (!result) setError('这条会话已不存在，请刷新统计。');
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : '读取会话失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedSessionId, reloadToken, recordRevision, retry]);

  /* 番茄记录名与分类来自主进程的番茄状态快照；番茄通道未启用时保持 null，
     会话区就不会出现番茄控件。 */
  useEffect(() => {
    let cancelled = false;
    if (!selectedSessionId) {
      setTomatodoStatus(null);
      return;
    }
    /* 刷新时保留上一条同会话的状态：置空会卸载标题输入框，正在输入的草稿随之消失。 */
    setTomatodoStatus((current) =>
      current && current.sessionId === selectedSessionId ? current : null,
    );
    void window.focuslink.tomatodo
      .status(selectedSessionId)
      .then((status) => {
        if (cancelled) return;
        setTomatodoStatus(status.enabled ? status : null);
      })
      .catch(() => {
        /* 番茄 To-do 未安装/未启用/桥不可用都不影响历史账本；不在这里打扰用户。 */
      });
    return () => {
      cancelled = true;
    };
  }, [selectedSessionId, reloadToken, recordRevision, tomatodoReload]);

  const current = detail?.session.id === selected?.id ? detail : null;
  const rows = current
    ? [
        ...current.segments.map((segment, index) => ({
          id: segment.id,
          kind: 'focus',
          title: segment.title || `专注片段 ${index + 1}`,
          start: segment.startedAt,
          end: segment.endedAt,
          ms: segment.activeElapsedMs,
          linked: Boolean(segment.taskId),
          segment,
        })),
        ...current.pauses.map((pause) => ({
          id: pause.id,
          kind: 'pause',
          title: pause.reason || '暂停',
          start: pause.pauseStartedAt,
          end: pause.pauseEndedAt,
          ms: pause.durationMs,
          linked: false,
          segment: null,
        })),
      ].sort((a, b) => a.start - b.start)
    : [];
  /* v1.6.0 数据对齐：跨午夜会话在「今天」视图里，卡片与深潜区原本显示的是**整段**
     时长（10/06 22:00 → 10/07 08:00 的会话在 10/07 卡片上写 41 分钟，而当天贡献
     0 分钟），与页头/卡贴按范围裁切后的 totals 对不上。现在统一按当前范围裁切，
     并把整段值作为小字注脚保留，用户两边都能看到。 */
  const scopedRows = rows.map((row) => ({
    ...row,
    scopedMs: scopedMs(row.ms, row.start, row.end ?? range.end, range.start, range.end),
  }));
  const shownRows = scopedRows.filter((row) => row.scopedMs > 0);
  const total = shownRows.reduce((sum, row) => sum + Math.max(0, row.scopedMs), 0);
  const rowsClipped =
    shownRows.length !== rows.length || shownRows.some((row) => row.scopedMs !== row.ms);
  const selectedClippedActiveMs =
    selected && clippedActiveBySession?.[selected.id] !== undefined
      ? clippedActiveBySession[selected.id]
      : (selected?.activeElapsedMs ?? 0);
  const selectedClippedPauseMs = current
    ? current.pauses.reduce(
        (sum, pause) =>
          sum +
          scopedMs(
            pause.durationMs,
            pause.pauseStartedAt,
            pause.pauseEndedAt ?? range.end,
            range.start,
            range.end,
          ),
        0,
      )
    : (selected?.pauseElapsedMs ?? 0);
  const sessionScoped = Boolean(
    selected &&
    (selectedClippedActiveMs !== selected.activeElapsedMs ||
      (current !== null && selectedClippedPauseMs !== selected.pauseElapsedMs)),
  );
  const selectedCrossDay = selected
    ? !isSameLedgerDay(
        selected.startedAt,
        selected.endedAt ?? selected.startedAt + Math.max(0, selected.wallElapsedMs),
      )
    : false;
  const titleOf = (session: FocusSession) =>
    session.title || session.defaultTaskTitle || '专注会话';
  const linkedLabel = (session: FocusSession) =>
    session.defaultTaskId || session.defaultTaskTitle
      ? `已关联 · ${session.defaultTaskTitle || '任务'}`
      : (session.linkedSegmentCount ?? 0) > 0
        ? '片段已关联'
        : '未关联';
  const copyRecord = async () => {
    if (!selected) return;
    try {
      const text = await window.focuslink.sessions.export(selected.id, 'markdown');
      await navigator.clipboard.writeText(text);
      notify('会话记录已复制');
    } catch (cause) {
      notify(`复制失败：${cause instanceof Error ? cause.message : String(cause)}`);
    }
  };
  /* 进行中的会话由主进程拒绝删除（ipc.ts sessions:delete）。这里直接给出同一条
     规则，避免让用户点一次必然失败的按钮。 */
  const sessionInProgress = selected?.endedAt === null;
  const performDelete = async () => {
    const target = deleteTarget;
    setDeleteTarget(null);
    if (!target) return;
    setDeleting(true);
    try {
      if (target.segment) {
        await window.focuslink.segments.delete(target.segment.id);
        notify('专注片段已删除');
      } else {
        await window.focuslink.sessions.delete(target.session.id);
        setRemovedIds((ids) =>
          ids.includes(target.session.id) ? ids : [...ids, target.session.id],
        );
        setDetail(null);
        notify('会话记录已删除');
        onDeleted(target.session.id);
      }
    } catch (cause) {
      notify(`删除失败：${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <aside className="detail-pane" aria-label="会话时间账本">
      <div className="detail-head-bar">
        <div className="detail-head-title">会话时间账本</div>
        <span id="sessionBadgeCount">{visibleSessions.length} 条记录</span>
      </div>
      {filterLabel && (
        <div className="ledger-filter">
          筛选：{filterLabel}
          <button type="button" className="sc-link-btn" onClick={onResetFilter}>
            清除筛选
          </button>
        </div>
      )}
      <div className="session-card-stream" id="sessionCardStream" aria-label="会话列表">
        {!visibleSessions.length && (
          <div className="ledger-empty">
            没有符合条件的会话
            <br />
            <span>调整日期、分类或搜索条件后再查看。</span>
          </div>
        )}
        {visibleSessions.map((session) => {
          const clippedActive = clippedActiveBySession?.[session.id];
          const cardActiveMs =
            clippedActive === undefined ? session.activeElapsedMs : clippedActive;
          const cardClipped = cardActiveMs !== session.activeElapsedMs;
          /* 行首读数是「当前范围切片」而不是整段：跨午夜会话在当天视图里
             从 00:00 起算，用户不会再把它读成 18:43 一直拖到次日 10:28。
             整段真实起止放在 title 与深潜区，点开就能对照。 */
          const sessionEnd =
            session.endedAt ?? session.startedAt + Math.max(0, session.wallElapsedMs);
          const sliceStart = Math.max(session.startedAt, range.start);
          const sliceEnd = Math.min(sessionEnd, range.end + 1);
          const crossDay = !isSameLedgerDay(session.startedAt, sessionEnd);
          return (
            <div
              key={session.id}
              className={`session-card ${selected?.id === session.id ? 'active' : ''}`}
            >
              <button
                type="button"
                className="session-select"
                aria-pressed={selected?.id === session.id}
                onClick={() => onSelect(session.id)}
              >
                <span className="sc-top">
                  <span className="sc-time-wrap">
                    <span
                      className="sc-time-pill"
                      title={`整段 ${formatLedgerClock(session.startedAt, session.endedAt)}`}
                    >
                      {formatLedgerSpan(sliceStart, sliceEnd, range.start)}
                    </span>
                    {crossDay && <span className="sc-scope-note scope-badge">跨天</span>}
                  </span>
                  <span
                    className="sc-dur"
                    title={
                      cardClipped
                        ? `当前范围 ${formatMinutes(cardActiveMs)} · 整段 ${formatMinutes(session.activeElapsedMs)}`
                        : undefined
                    }
                  >
                    {formatMinutes(cardActiveMs)}
                  </span>
                </span>
                <span className="sc-title" title={titleOf(session)}>
                  {titleOf(session)}
                </span>
              </button>
              <div className="sc-footer">
                <span className="sc-meta">{linkedLabel(session)}</span>
                <button
                  type="button"
                  className="sc-link-btn"
                  onClick={(event) => {
                    event.currentTarget.focus();
                    onLink(session);
                  }}
                >
                  {session.defaultTaskId || session.defaultTaskTitle ? '更换任务' : '关联任务'}
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {selected && (
        <section className="card-widget deep-dive-box" id="deepDiveBox" aria-busy={loading}>
          <div className="dd-head">
            <h4 id="ddTitle">{titleOf(selected)}</h4>
            <p id="ddMeta">
              <span className="dd-meta-label">整段</span>{' '}
              {formatLedgerClock(selected.startedAt, selected.endedAt)} · 总历时{' '}
              {formatDuration(selected.wallElapsedMs)}
            </p>
            {(selectedCrossDay || sessionScoped) && (
              <p className="dd-scope-note" id="ddScopeNote">
                {selectedCrossDay && <span className="scope-badge">跨天</span>}
                {sessionScoped && <span className="scope-badge">按范围裁切</span>}
              </p>
            )}
          </div>
          <div className="ledger-totals">
            <span title={sessionScoped ? '当前范围内发生的专注时长' : undefined}>
              专注 <strong>{formatMinutes(selectedClippedActiveMs)}</strong>
            </span>
            <span title={sessionScoped ? '当前范围内发生的暂停时长' : undefined}>
              暂停 <strong>{formatMinutes(selectedClippedPauseMs)}</strong>
            </span>
          </div>
          {loading && <p role="status">正在读取片段…</p>}
          {error && (
            <div role="alert">
              {error}
              <button
                type="button"
                className="btn-tool"
                onClick={() => setRetry((value) => value + 1)}
              >
                重试
              </button>
            </div>
          )}
          {current && (
            <>
              <div>
                <h5>会话时序</h5>
                <div className="horiz-flow-track" id="ddTrack" aria-label="专注与暂停时长分布">
                  {shownRows.map((row) => (
                    <div
                      key={row.id}
                      className={row.kind === 'focus' ? 'hf-seg-focus' : 'hf-seg-pause'}
                      style={{ flex: Math.max(0, row.scopedMs) / (total || 1) }}
                      title={`${row.title} · ${formatMinutes(row.scopedMs)}`}
                    />
                  ))}
                </div>
              </div>
              {tomatodoStatus && (
                <div>
                  <h5>番茄 Todo</h5>
                  <TomatodoSessionField
                    sessionId={tomatodoStatus.sessionId}
                    status={tomatodoStatus}
                    disabled={deleting}
                    notify={notify}
                    onSaved={() => setTomatodoReload((value) => value + 1)}
                  />
                </div>
              )}
              <div>
                <h5>
                  片段与暂停
                  {rowsClipped && <span className="seg-scope-note"> 已按当前范围裁切</span>}
                </h5>
                <div className="segment-mini-list" id="ddSegmentList">
                  {!rows.length && <p className="ledger-empty">旧记录没有可还原的片段明细。</p>}
                  {Boolean(rows.length) && !shownRows.length && (
                    <p className="ledger-empty">这条会话在当前范围内没有片段或暂停。</p>
                  )}
                  {shownRows.map(({ segment, ...row }) => (
                    <div className="seg-mini-row" key={row.id}>
                      <div className="seg-row-top">
                        <div className="seg-name-wrap">
                          <span className={`seg-dot ${row.kind}`} />
                          <span className="seg-name-txt" title={row.title}>
                            {row.title}
                          </span>
                        </div>
                        <span className="seg-dur-txt">{formatMinutes(row.scopedMs)}</span>
                      </div>
                      <div className="seg-time-sub">
                        {formatLedgerSpan(row.start, row.end, selected.startedAt)}
                      </div>
                      {segment && (
                        <div className="seg-row-actions">
                          <button
                            type="button"
                            className="sc-link-btn"
                            onClick={(event) => {
                              event.currentTarget.focus();
                              onLink(selected, row.id);
                            }}
                          >
                            {row.linked ? '更换任务' : '关联片段'}
                          </button>
                          {!sessionInProgress && segment.endedAt !== null && (
                            <button
                              type="button"
                              className="sc-link-btn ledger-delete-btn"
                              aria-label={`删除片段 ${row.title}`}
                              disabled={deleting}
                              onClick={(event) => {
                                event.currentTarget.focus();
                                setDeleteTarget({ session: selected, segment });
                              }}
                            >
                              删除片段
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
          <div className="ledger-actions">
            <span id="ddProjectLabel">{linkedLabel(selected)}</span>
            <div className="ledger-action-buttons">
              <button
                type="button"
                className="btn-tool"
                onClick={() => {
                  void copyRecord();
                }}
              >
                复制记录
              </button>
              {/* v1.5.5 恢复：v1.3.15 重写统计页时删掉了记录删除入口，此后第三栏
                  只能看、只能关联，无法删除。删除确认必须走应用内 alertdialog
                  （FRONTEND_SPEC 第 8 节），不得退回原生 confirm。 */}
              <button
                type="button"
                className="btn-tool ledger-delete-btn"
                title={sessionInProgress ? '进行中的专注结束后才能删除' : '删除记录'}
                aria-label="删除记录"
                disabled={sessionInProgress || deleting}
                onClick={(event) => {
                  event.currentTarget.focus();
                  setDeleteTarget({ session: selected, segment: null });
                }}
              >
                删除整场
              </button>
            </div>
          </div>
        </section>
      )}
      {/* 删除确认按 FRONTEND_SPEC 第 8 节：portal 顶层 alertdialog、危险主按钮、
          默认聚焦「取消」；正文点明会话时间、有效专注与两类后果。 */}
      <ConfirmDialog
        open={deleteTarget !== null}
        danger
        title={deleteTarget?.segment ? '删除专注片段' : '删除记录'}
        description={
          deleteTarget?.segment
            ? `${formatLedgerClock(deleteTarget.segment.startedAt, deleteTarget.segment.endedAt)} · 整段专注 ${formatMinutes(deleteTarget.segment.activeElapsedMs)}\n将永久删除完整片段，包括其他日期的部分。其余片段、暂停和已写入番茄 To-do 的整场记录会保留。`
            : deleteTarget
              ? `${titleOf(deleteTarget.session)}\n${new Date(deleteTarget.session.startedAt).toLocaleString('zh-CN')} 开始 · 有效专注 ${formatMinutes(deleteTarget.session.activeElapsedMs)}\n删除后 FocusLink 本地记录永久删除；番茄 To-do 只清理本机记录，不代表远端记录已验证删除。此操作不可撤销。`
              : undefined
        }
        confirmLabel={deleteTarget?.segment ? '删除片段' : '删除记录'}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          void performDelete();
        }}
      />
    </aside>
  );
}

/* memo：账本的入参在父级已全部稳定（sessions/range/clippedActive 走 useMemo，
   回调用 useCallback），因此勾选、拖列宽、敲搜索框都不该让账本整列重渲染。 */
export const SessionLedger = memo(SessionLedgerImpl);
