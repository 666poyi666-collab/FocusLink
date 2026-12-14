import {
  ChevronDown,
  ChevronRight,
  Check,
  Palette,
  Play,
  Plus,
  RotateCcw,
  Search,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { SyncedTask, SyncedTaskProject } from '@shared/sync/taskSnapshotProtocol';
import {
  defaultTaskProjectColor,
  FOCUSLINK_INBOX_PROJECT_ID,
  isFocusLinkInboxProject,
  TASK_PROJECT_COLOR_PALETTE,
} from '@shared/taskProjectPolicy';
import {
  ALL_PROJECTS,
  buildSyncedTaskForest,
  countSyncedTaskTree,
  findSyncedTaskPath,
  filterSyncedTaskForest,
  groupSyncedTaskForest,
  NO_PROJECT,
  projectNameForTask,
  type TaskProjectFilter,
  type TaskStatusFilter,
  type SyncedTaskTreeNode,
} from './taskBrowserModel';
import { MobileConfirmDialog } from './MobileConfirmDialog';

interface TaskBrowserProps {
  pendingLocalCount?: number;
  pendingLocalIssue?: string | null;
  tasks: readonly SyncedTask[];
  projects: readonly SyncedTaskProject[];
  publishedAt: number | null;
  revision: number;
  selectedTaskId: string;
  canStart: boolean;
  onSelect: (task: SyncedTask) => void;
  onStart: (task: SyncedTask) => void;
  onCreate?: (title: string, projectId: string | null) => Promise<void>;
  /** Resolves with the new project id so the task composer can target it immediately. */
  onCreateProject?: (name: string) => Promise<string | void>;
  onUpdateProject?: (
    project: SyncedTaskProject,
    input: { name?: string; color?: string | null },
  ) => Promise<void>;
  onDeleteProject?: (project: SyncedTaskProject) => Promise<void>;
  onMoveTask?: (task: SyncedTask, projectId: string) => Promise<void>;
  onToggleComplete?: (task: SyncedTask) => Promise<void>;
}

export function TaskBrowser({
  pendingLocalCount = 0,
  pendingLocalIssue = null,
  tasks,
  projects,
  publishedAt,
  selectedTaskId,
  canStart,
  onSelect,
  onStart,
  onCreate,
  onCreateProject,
  onUpdateProject,
  onDeleteProject,
  onMoveTask,
  onToggleComplete,
}: TaskBrowserProps) {
  const [query, setQuery] = useState('');
  const [projectFilter, setProjectFilter] = useState<TaskProjectFilter>(ALL_PROJECTS);
  const [quickAddProjectId, setQuickAddProjectId] = useState<string>(FOCUSLINK_INBOX_PROJECT_ID);
  const [statusFilter, setStatusFilter] = useState<TaskStatusFilter | 'all'>('open');
  const [draft, setDraft] = useState('');
  const [creating, setCreating] = useState(false);
  const [projectDraft, setProjectDraft] = useState('');
  const [projectComposerOpen, setProjectComposerOpen] = useState(false);
  const [movingTask, setMovingTask] = useState(false);
  const [mutationNotice, setMutationNotice] = useState<string | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [collapsedTasks, setCollapsedTasks] = useState<Set<string>>(() => new Set());
  // 新建任务收在底部 sheet 里，列表上方不再常驻表单。
  const [createOpen, setCreateOpen] = useState(false);
  const draftInputRef = useRef<HTMLInputElement>(null);
  const detailSheetRef = useRef<HTMLElement>(null);
  const groupRegionPrefix = useId();
  const taskForest = useMemo(() => {
    if (statusFilter === 'all') {
      return [
        ...filterSyncedTaskForest(tasks, query, projectFilter, 'open'),
        ...filterSyncedTaskForest(tasks, query, projectFilter, 'completed'),
      ];
    }
    return filterSyncedTaskForest(tasks, query, projectFilter, statusFilter);
  }, [projectFilter, query, statusFilter, tasks]);
  const totalOpen = useMemo(() => tasks.filter((task) => !task.isCompleted).length, [tasks]);
  const totalCompleted = useMemo(() => tasks.filter((task) => task.isCompleted).length, [tasks]);
  // 协议没有单独的 completedAt：今天已完成按「已完成且最后更新落在今天」统计真实数据。
  const completedToday = useMemo(() => {
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    const from = dayStart.getTime();
    return tasks.filter(
      (task) => task.isCompleted && typeof task.updatedAt === 'number' && task.updatedAt >= from,
    ).length;
  }, [tasks]);
  const groups = useMemo(() => groupSyncedTaskForest(taskForest, projects), [projects, taskForest]);
  const listCount = useMemo(() => {
    const allGroups = groupSyncedTaskForest(buildSyncedTaskForest(tasks), projects);
    return Math.max(projects.length, allGroups.length);
  }, [projects, tasks]);
  const projectFilterLabel =
    projectFilter === ALL_PROJECTS
      ? '全部清单'
      : projectFilter === NO_PROJECT
        ? '收件箱'
        : (projects.find((project) => project.id === projectFilter)?.name ?? '全部清单');
  const forceGroupsOpen = query.trim().length > 0 || projectFilter !== ALL_PROJECTS;
  const allTaskForest = useMemo(() => buildSyncedTaskForest(tasks), [tasks]);
  const selectedTaskPath = useMemo(
    () => findSyncedTaskPath(allTaskForest, selectedTaskId),
    [allTaskForest, selectedTaskId],
  );
  const selectedTask = selectedTaskPath?.[selectedTaskPath.length - 1] ?? null;
  const selectedPathKeys = useMemo(
    () => new Set((selectedTaskPath ?? []).map((task) => `${task.source}:${task.id}`)),
    [selectedTaskPath],
  );
  const selectedParentPath =
    selectedTaskPath
      ?.slice(0, -1)
      .map((task) => task.title)
      .filter(Boolean) ?? [];
  // Keep the destination explicit even while the list filter is set to "全部清单".
  useEffect(() => {
    setQuickAddProjectId(
      projectFilter === ALL_PROJECTS || projectFilter === NO_PROJECT
        ? FOCUSLINK_INBOX_PROJECT_ID
        : projectFilter,
    );
  }, [projectFilter]);
  // 新建 sheet 打开时聚焦标题输入；Escape 关闭并把焦点还给触发按钮。
  useEffect(() => {
    if (!createOpen) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    draftInputRef.current?.focus();
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setCreateOpen(false);
    };
    const previousOverflow = document.body.style.overflow;
    document.addEventListener('keydown', closeOnEscape);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', closeOnEscape);
      document.body.style.overflow = previousOverflow;
      opener?.focus();
    };
  }, [createOpen]);
  // Phone detail is a bottom sheet: Escape closes it and focus returns to the row that opened it.
  useEffect(() => {
    if (!detailOpen) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const sheet = detailSheetRef.current;
    const sideBySide = window.matchMedia('(min-width: 860px) and (min-height: 620px)');
    sheet?.focus();
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || sideBySide.matches) return;
      event.preventDefault();
      setDetailOpen(false);
    };
    const previousOverflow = document.body.style.overflow;
    document.addEventListener('keydown', closeOnEscape);
    if (!sideBySide.matches) document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', closeOnEscape);
      document.body.style.overflow = previousOverflow;
      opener?.focus();
    };
  }, [detailOpen]);
  const selectStatusFilter = (next: TaskStatusFilter | 'all') => {
    setStatusFilter(next);
    setDetailOpen(false);
  };
  const selectTask = (task: SyncedTask) => {
    setDetailOpen(true);
    onSelect(task);
  };
  const mutationError = (action: string, error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    setMutationNotice(`${action}失败：${detail}`);
  };
  const updateProjectWithNotice = onUpdateProject
    ? async (project: SyncedTaskProject, input: { name?: string; color?: string | null }) => {
        setMutationNotice(null);
        try {
          await onUpdateProject(project, input);
        } catch (error) {
          mutationError('保存清单', error);
          throw error;
        }
      }
    : undefined;
  // WebView 里 window.confirm 不落地；删除清单的确认改走应用内弹窗。
  const [pendingProjectDelete, setPendingProjectDelete] = useState<SyncedTaskProject | null>(null);
  const deleteProjectWithNotice = onDeleteProject
    ? async (project: SyncedTaskProject) => {
        if (isFocusLinkInboxProject(project.id)) return;
        setPendingProjectDelete(project);
      }
    : undefined;
  const confirmDeleteProject = async (project: SyncedTaskProject) => {
    if (!onDeleteProject) return;
    setMutationNotice(null);
    try {
      await onDeleteProject(project);
    } catch (error) {
      mutationError('删除清单', error);
    }
  };
  const toggleCompleteWithNotice = onToggleComplete
    ? async (task: SyncedTask) => {
        setMutationNotice(null);
        try {
          await onToggleComplete(task);
        } catch (error) {
          mutationError(task.isCompleted ? '恢复任务' : '完成任务', error);
        }
      }
    : undefined;

  const toggleGroup = (key: string) => {
    setExpandedGroups((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleTask = (key: string) => {
    setCollapsedTasks((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <section className="task-browser view-surface" aria-labelledby="task-browser-title">
      <h2 className="sr-only" id="task-browser-title">
        任务
      </h2>
      <div className="task-summary" role="group" aria-label="任务概览">
        <div className="task-summary-item">
          <strong className="task-summary-number">{totalOpen}</strong>
          <small>待办任务</small>
        </div>
        <div className="task-summary-item">
          <strong className="task-summary-number">{completedToday}</strong>
          <small>今天已完成</small>
        </div>
        <div className="task-summary-item">
          <strong className="task-summary-number">{listCount}</strong>
          <small>任务清单</small>
        </div>
      </div>
      <div className="task-row-head">
        <label className="task-search">
          <Search aria-hidden="true" />
          <span className="sr-only">搜索任务</span>
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索任务"
            autoComplete="off"
            enterKeyHint="search"
          />
        </label>
        <button
          className="task-new-action"
          type="button"
          onClick={() => setCreateOpen(true)}
          disabled={!onCreate}
        >
          新建
        </button>
      </div>

      <div className="task-status-switch" role="group" aria-label="任务状态">
        <button
          type="button"
          className={statusFilter === 'open' ? 'is-active' : ''}
          aria-pressed={statusFilter === 'open'}
          onClick={() => selectStatusFilter('open')}
        >
          <span>待办</span>
          <strong>{totalOpen}</strong>
        </button>
        <button
          type="button"
          className={statusFilter === 'completed' ? 'is-active' : ''}
          aria-pressed={statusFilter === 'completed'}
          onClick={() => selectStatusFilter('completed')}
        >
          <span>已完成</span>
          <strong>{totalCompleted}</strong>
        </button>
        <button
          type="button"
          className={statusFilter === 'all' ? 'is-active' : ''}
          aria-pressed={statusFilter === 'all'}
          onClick={() => selectStatusFilter('all')}
        >
          <span>全部</span>
          <strong>{totalOpen + totalCompleted}</strong>
        </button>
      </div>

      {mutationNotice && (
        <p className="task-mutation-notice" role="status" aria-live="polite">
          {mutationNotice}
        </p>
      )}

      <div className="task-group-title">
        <span>按清单组织</span>
        <span>{projectFilterLabel}</span>
      </div>

      {taskForest.length === 0 ? (
        <div className="task-empty">
          <p className="task-empty-line">
            {tasks.length === 0
              ? '还没有任务'
              : statusFilter === 'completed'
                ? '没有符合条件的已完成任务'
                : statusFilter === 'all'
                  ? '没有符合条件的任务'
                  : '没有符合条件的待办'}
          </p>
          {tasks.length === 0 ? (
            <button
              className="task-empty-action"
              type="button"
              onClick={() => setCreateOpen(true)}
              disabled={!onCreate}
            >
              <Plus aria-hidden="true" />
              新建第一个任务
            </button>
          ) : (
            <p className="task-empty-hint">换个关键词，或切换上面的分段。</p>
          )}
        </div>
      ) : (
        <div className="task-browser-workspace">
          <div className="task-project-list" aria-label="任务清单">
            {groups.map((group, groupIndex) => {
              const selectedInside = treeContainsTask(group.tasks, selectedTaskId);
              const open = forceGroupsOpen || expandedGroups.has(group.key) || selectedInside;
              const regionId = `${groupRegionPrefix}-group-${groupIndex}`;
              return (
                <section className={`task-project-group ${open ? 'is-open' : ''}`} key={group.key}>
                  <button
                    className="task-project-toggle"
                    type="button"
                    onClick={() => toggleGroup(group.key)}
                    aria-expanded={open}
                    aria-controls={regionId}
                  >
                    <span
                      className="task-project-icon"
                      style={{ color: group.color ?? undefined }}
                      aria-hidden="true"
                    />
                    <strong>{group.name}</strong>
                    <span className="task-project-count">{countSyncedTaskTree(group.tasks)}</span>
                    <ChevronRight className="task-project-chevron" aria-hidden="true" />
                  </button>
                  {open && (
                    <div className="task-list" id={regionId} role="group" aria-label={group.name}>
                      {group.tasks.map((task) => (
                        <TaskBranch
                          key={`${task.source}:${task.id}`}
                          task={task}
                          depth={0}
                          ancestorTitles={[]}
                          projects={projects}
                          selectedTaskId={selectedTaskId}
                          canStart={canStart}
                          pendingLocalCount={pendingLocalCount}
                          collapsedTasks={collapsedTasks}
                          selectedPathKeys={selectedPathKeys}
                          forceOpen={forceGroupsOpen}
                          onToggle={toggleTask}
                          onSelect={selectTask}
                          onStart={onStart}
                          onToggleComplete={toggleCompleteWithNotice}
                        />
                      ))}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
          <aside
            ref={detailSheetRef}
            tabIndex={-1}
            className={`task-selection-detail ${selectedTask ? 'has-selection' : 'is-empty'} ${detailOpen && selectedTask ? 'is-open' : ''}`}
            aria-label="所选任务详情"
            onClick={(event) => {
              if (event.target === event.currentTarget) setDetailOpen(false);
            }}
          >
            <div className="task-sheet">
              <span className="task-sheet-grabber" aria-hidden="true" />
              {selectedTask ? (
                <>
                  <div className="task-sheet-head">
                    <span className="task-selection-kicker">任务详情</span>
                    <button
                      type="button"
                      className="task-selection-close"
                      onClick={() => setDetailOpen(false)}
                      aria-label="关闭任务详情"
                    >
                      <ChevronDown aria-hidden="true" />
                    </button>
                  </div>
                  <strong className="task-selection-title">
                    {selectedTask.title || '未命名任务'}
                  </strong>
                  <p className="task-selection-path">
                    父路径：
                    {[projectNameForTask(selectedTask, projects), ...selectedParentPath].join(
                      ' / ',
                    )}
                  </p>
                  {onMoveTask && selectedTask.source === 'local' && (
                    <label className="task-selection-project">
                      <span>所属清单</span>
                      <select
                        value={selectedTask.projectId ?? FOCUSLINK_INBOX_PROJECT_ID}
                        disabled={movingTask}
                        onChange={(event) => {
                          setMovingTask(true);
                          setMutationNotice(null);
                          void onMoveTask(selectedTask, event.target.value)
                            .catch((error) => mutationError('移动任务', error))
                            .finally(() => setMovingTask(false));
                        }}
                      >
                        <option value={FOCUSLINK_INBOX_PROJECT_ID}>收件箱</option>
                        {projects
                          .filter((project) => !isFocusLinkInboxProject(project.id))
                          .map((project) => (
                            <option key={project.id} value={project.id}>
                              {project.name}
                            </option>
                          ))}
                      </select>
                    </label>
                  )}
                  {selectedTask.tags.length > 0 && (
                    <div className="task-selection-tags">
                      {selectedTask.tags.slice(0, 4).map((tag) => (
                        <span key={tag}>{tag}</span>
                      ))}
                    </div>
                  )}
                  <div className="task-selection-actions">
                    {!selectedTask.isCompleted && (
                      <button
                        className="task-selection-start m-button-primary"
                        type="button"
                        onClick={() => onStart(selectedTask)}
                        disabled={!canStart}
                        title={canStart ? '关联并开始专注' : '当前已有专注或操作正在确认'}
                      >
                        <Play aria-hidden="true" />
                        关联并开始专注
                      </button>
                    )}
                    {toggleCompleteWithNotice && (
                      <button
                        type="button"
                        className={`task-selection-complete ${selectedTask.isCompleted ? 'is-restore' : ''}`}
                        onClick={() => void toggleCompleteWithNotice(selectedTask)}
                        disabled={movingTask}
                      >
                        {selectedTask.isCompleted ? (
                          <RotateCcw aria-hidden="true" />
                        ) : (
                          <Check aria-hidden="true" />
                        )}
                        {selectedTask.isCompleted ? '恢复为待办' : '标记完成'}
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <p className="task-selection-hint">
                  选择一个任务后，这里会显示完整路径和开始操作。
                </p>
              )}
            </div>
          </aside>
        </div>
      )}

      <div className="task-snapshot-meta">
        {pendingLocalCount > 0 ? (
          <span role="status">
            {pendingLocalIssue ?? `${pendingLocalCount} 项任务已保存在本机，等待云端确认`}
          </span>
        ) : (
          <span>本机任务</span>
        )}
        {publishedAt && <span>最近同步 {formatSnapshotTime(publishedAt)}</span>}
      </div>

      <aside
        tabIndex={-1}
        className={`task-create-detail ${createOpen ? 'is-open' : ''}`}
        aria-label="新建任务"
        onClick={(event) => {
          if (event.target === event.currentTarget) setCreateOpen(false);
        }}
      >
        <div className="task-sheet task-create-sheet">
          <span className="task-sheet-grabber" aria-hidden="true" />
          <div className="task-sheet-head">
            <span className="task-selection-kicker">新建任务</span>
            <button
              type="button"
              className="task-selection-close"
              onClick={() => setCreateOpen(false)}
              aria-label="关闭新建任务"
            >
              <ChevronDown aria-hidden="true" />
            </button>
          </div>
          <form
            className="task-mobile-create"
            id="task-quick-composer"
            onSubmit={(event) => {
              event.preventDefault();
              const title = draft.trim();
              if (!title || creating || !onCreate) return;
              setCreating(true);
              void onCreate(title, quickAddProjectId || FOCUSLINK_INBOX_PROJECT_ID)
                .then(() => setDraft(''))
                .then(() => setStatusFilter('open'))
                .then(() => setMutationNotice(null))
                .then(() => {
                  const destination = quickAddProjectId || FOCUSLINK_INBOX_PROJECT_ID;
                  setQuery('');
                  setProjectFilter(destination);
                  setExpandedGroups((groups) => new Set(groups).add(`local:${destination}`));
                  setCreateOpen(false);
                })
                .catch((error) => mutationError('创建任务', error))
                .finally(() => setCreating(false));
            }}
          >
            <input
              ref={draftInputRef}
              className="task-title-input"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="任务标题"
              aria-label="添加任务"
              enterKeyHint="done"
            />
            <label className="task-add-destination">
              <span className="task-field-label">清单</span>
              <select
                value={quickAddProjectId}
                onChange={(event) => setQuickAddProjectId(event.target.value)}
                aria-label="新任务所属清单"
                disabled={creating || !onCreate}
              >
                <option value={FOCUSLINK_INBOX_PROJECT_ID}>收件箱</option>
                {projects
                  .filter((project) => !isFocusLinkInboxProject(project.id))
                  .map((project) => (
                    <option key={`${project.source}:${project.id}`} value={project.id}>
                      {project.name}
                    </option>
                  ))}
              </select>
            </label>
            <p className="task-create-note">
              先保存在本机；联网且打开应用时自动同步，云端确认前会保留待同步提示。
            </p>
            <div className="task-create-actions">
              <button
                className="project-create-disclosure"
                type="button"
                aria-expanded={projectComposerOpen}
                onClick={() => setProjectComposerOpen((open) => !open)}
              >
                {projectComposerOpen ? '收起清单管理' : '管理清单'}
              </button>
              <button
                className="task-create-submit"
                type="submit"
                disabled={!draft.trim() || creating || !onCreate}
              >
                {creating ? '创建中' : '创建'}
              </button>
            </div>
          </form>
          {projectComposerOpen && (
            <div className="mobile-project-manager">
              <form
                className="project-mobile-create"
                onSubmit={(event) => {
                  event.preventDefault();
                  const name = projectDraft.trim();
                  if (!name || !onCreateProject || creating) return;
                  setCreating(true);
                  void onCreateProject(name)
                    .then((createdProjectId) => {
                      setProjectDraft('');
                      if (createdProjectId) {
                        setProjectFilter(createdProjectId);
                        setQuickAddProjectId(createdProjectId);
                        setStatusFilter('open');
                        setProjectComposerOpen(false);
                      }
                    })
                    .then(() => setMutationNotice(null))
                    .catch((error) => mutationError('创建清单', error))
                    .finally(() => setCreating(false));
                }}
              >
                <input
                  value={projectDraft}
                  onChange={(event) => setProjectDraft(event.target.value)}
                  placeholder="清单名称"
                  aria-label="清单名称"
                  autoFocus
                />
                <button
                  type="submit"
                  disabled={!projectDraft.trim() || !onCreateProject || creating}
                >
                  创建
                </button>
              </form>
              <div className="mobile-project-editor-list" aria-label="清单颜色设置">
                {projects
                  .filter((project) => !isFocusLinkInboxProject(project.id))
                  .map((project, index) => (
                    <MobileProjectEditor
                      key={project.id}
                      project={project}
                      fallbackColor={defaultTaskProjectColor(index + 1)}
                      onSave={updateProjectWithNotice}
                      onDelete={deleteProjectWithNotice}
                    />
                  ))}
              </div>
            </div>
          )}
        </div>
      </aside>
      <MobileConfirmDialog
        open={pendingProjectDelete !== null}
        title={`删除清单「${pendingProjectDelete?.name ?? ''}」？`}
        description="清单里的任务和子任务会移到收件箱，不会被删除。"
        confirmLabel="删除清单"
        danger
        onCancel={() => setPendingProjectDelete(null)}
        onConfirm={() => {
          const target = pendingProjectDelete;
          setPendingProjectDelete(null);
          if (target) void confirmDeleteProject(target);
        }}
      />
    </section>
  );
}

function MobileProjectEditor({
  project,
  fallbackColor,
  onSave,
  onDelete,
}: {
  project: SyncedTaskProject;
  fallbackColor: string;
  onSave?: (
    project: SyncedTaskProject,
    input: { name?: string; color?: string | null },
  ) => Promise<void>;
  onDelete?: (project: SyncedTaskProject) => Promise<void>;
}) {
  const [name, setName] = useState(project.name);
  const [color, setColor] = useState(project.color ?? fallbackColor);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setName(project.name);
    setColor(project.color ?? fallbackColor);
  }, [fallbackColor, project.color, project.name]);
  return (
    <details className="mobile-project-editor">
      <summary>
        <Palette aria-hidden="true" />
        <i style={{ background: color }} />
        <strong>{project.name}</strong>
        <ChevronRight aria-hidden="true" />
      </summary>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!onSave || !name.trim() || saving) return;
          setSaving(true);
          void onSave(project, { name: name.trim(), color })
            .catch(() => {
              setName(project.name);
              setColor(project.color ?? fallbackColor);
            })
            .finally(() => setSaving(false));
        }}
      >
        <input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} />
        <div className="mobile-project-palette">
          {TASK_PROJECT_COLOR_PALETTE.map((candidate) => (
            <button
              key={candidate}
              type="button"
              className={candidate === color ? 'selected' : ''}
              style={{ '--project-color': candidate } as CSSProperties}
              onClick={() => {
                if (!onSave || candidate === color || saving) return;
                setColor(candidate);
                setSaving(true);
                void onSave(project, {
                  name: name.trim() || project.name,
                  color: candidate,
                })
                  .catch(() => setColor(project.color ?? fallbackColor))
                  .finally(() => setSaving(false));
              }}
              disabled={!onSave || saving}
              aria-label={`选择颜色 ${candidate}`}
              aria-pressed={candidate === color}
            />
          ))}
        </div>
        <button type="submit" disabled={!onSave || !name.trim() || saving}>
          {saving ? '保存中' : '保存清单'}
        </button>
        {onDelete && (
          <button
            type="button"
            className="project-delete-button"
            disabled={saving}
            onClick={() => {
              if (saving) return;
              setSaving(true);
              void onDelete(project)
                .catch(() => undefined)
                .finally(() => setSaving(false));
            }}
            aria-label={`删除清单 ${project.name}`}
          >
            删除清单（任务移到收件箱）
          </button>
        )}
      </form>
    </details>
  );
}

function TaskBranch({
  task,
  depth,
  ancestorTitles,
  projects,
  selectedTaskId,
  canStart,
  pendingLocalCount,
  collapsedTasks,
  selectedPathKeys,
  forceOpen,
  onToggle,
  onSelect,
  onStart,
  onToggleComplete,
}: {
  task: SyncedTaskTreeNode;
  depth: number;
  ancestorTitles: readonly string[];
  projects: readonly SyncedTaskProject[];
  selectedTaskId: string;
  canStart: boolean;
  pendingLocalCount: number;
  collapsedTasks: ReadonlySet<string>;
  selectedPathKeys: ReadonlySet<string>;
  forceOpen: boolean;
  onToggle: (key: string) => void;
  onSelect: (task: SyncedTask) => void;
  onStart: (task: SyncedTask) => void;
  onToggleComplete?: (task: SyncedTask) => Promise<void>;
}) {
  const key = `${task.source}:${task.id}`;
  const selected = task.id === selectedTaskId;
  const hasChildren = task.children.length > 0;
  const open = isTaskBranchOpen(key, collapsedTasks, selectedPathKeys, forceOpen);
  const visibleDepth = Math.min(depth, 2);
  const hiddenAncestorTitles = task.hiddenAncestorTitles ?? [];
  const parentPath = [
    projectNameForTask(task, projects),
    ...ancestorTitles,
    ...hiddenAncestorTitles,
  ]
    .filter(Boolean)
    .join(' / ');
  const actions = createTaskBranchActions(task, key, { onToggle, onSelect, onStart });
  return (
    <div className={`task-tree-branch ${hasChildren ? 'is-parent' : 'is-leaf'}`} data-depth={depth}>
      <article
        className={`task-row ${selected ? 'is-selected' : ''} ${task.isCompleted ? 'is-completed' : ''} ${hasChildren ? 'has-children' : ''}`}
        style={{ '--task-depth': visibleDepth } as CSSProperties}
      >
        <button
          className={`task-mobile-complete ${task.isCompleted ? 'is-restore' : ''}`}
          type="button"
          onClick={() => void onToggleComplete?.(task)}
          aria-label={`${task.isCompleted ? '恢复' : '完成'} ${task.title}`}
        >
          {task.isCompleted ? <RotateCcw aria-hidden="true" /> : <Check aria-hidden="true" />}
        </button>
        <button
          className="task-row-main"
          type="button"
          aria-label={`选择 ${task.title}`}
          onClick={actions.select}
        >
          <span className="task-row-copy">
            <strong>{task.title}</strong>
            <small>
              {(depth > 0 || hiddenAncestorTitles.length > 0) && parentPath
                ? `父级 ${parentPath}`
                : hasChildren
                  ? (() => {
                      const completedCount = task.children.filter((c) => c.isCompleted).length;
                      const totalCount = task.children.length;
                      return completedCount > 0
                        ? `${completedCount}/${totalCount} 项完成`
                        : `${totalCount} 项子任务`;
                    })()
                  : projectNameForTask(task, projects)}
              {pendingLocalCount > 0 ? ' · 待同步' : ' · 本机已保存'}
            </small>
          </span>
        </button>
        <button
          className="task-focus-action"
          type="button"
          aria-label={`关联 ${task.title} 并开始专注`}
          onClick={actions.start}
          disabled={!canStart}
          title={canStart ? '关联并开始专注' : '仅在待机且实时连接已确认时可开始'}
        >
          <span>专注</span>
          <span aria-hidden="true">→</span>
        </button>
        {hasChildren ? (
          <button
            className="task-branch-toggle"
            type="button"
            aria-label={open ? `收起 ${task.title} 的子任务` : `展开 ${task.title} 的子任务`}
            aria-expanded={open}
            onClick={actions.toggle}
          >
            {open ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
          </button>
        ) : (
          <span className="task-status-mark" aria-hidden="true" />
        )}
      </article>
      {hasChildren && open && (
        <div className="task-children" role="group" aria-label={`${task.title} 的子任务`}>
          {task.children.map((child) => (
            <TaskBranch
              key={`${child.source}:${child.id}`}
              task={child}
              depth={depth + 1}
              ancestorTitles={[...ancestorTitles, ...hiddenAncestorTitles, task.title]}
              projects={projects}
              selectedTaskId={selectedTaskId}
              canStart={canStart}
              pendingLocalCount={pendingLocalCount}
              collapsedTasks={collapsedTasks}
              selectedPathKeys={selectedPathKeys}
              forceOpen={forceOpen}
              onToggle={onToggle}
              onSelect={onSelect}
              onStart={onStart}
              onToggleComplete={onToggleComplete}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function createTaskBranchActions(
  task: SyncedTask,
  key: string,
  handlers: {
    onToggle: (key: string) => void;
    onSelect: (task: SyncedTask) => void;
    onStart: (task: SyncedTask) => void;
  },
) {
  return {
    toggle: () => handlers.onToggle(key),
    select: () => handlers.onSelect(task),
    start: () => handlers.onStart(task),
  };
}

/** A programmatic selection must remain reachable even after its parents were manually collapsed. */
export function isTaskBranchOpen(
  key: string,
  collapsedTasks: ReadonlySet<string>,
  selectedPathKeys: ReadonlySet<string>,
  forceOpen: boolean,
): boolean {
  return forceOpen || selectedPathKeys.has(key) || !collapsedTasks.has(key);
}

function treeContainsTask(nodes: readonly SyncedTaskTreeNode[], taskId: string): boolean {
  return nodes.some((node) => node.id === taskId || treeContainsTask(node.children, taskId));
}

function formatSnapshotTime(timestamp: number): string {
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(timestamp);
}
