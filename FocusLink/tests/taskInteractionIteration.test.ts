import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * PC 任务页交互契约（v1.12.2）。
 *
 * 任务页的每个变更都是「乐观改本地 → await IPC」，但旧实现缺两件事：
 *
 *   ① 失败不回滚。勾选失败走 `refresh(true)` 整表重取（列表会闪一次）；
 *      标题、子任务勾选、删除失败**只打 console.error** —— 界面上改动留着，库里没落上。
 *      删除最严重：任务从列表消失了，实际还在库里。
 *
 *   ② 没有在途保护。连点两下勾选会发出两次互相矛盾的请求，
 *      第二次回来时本地已经是第三种状态。
 *
 * 现在每个变更都：登记在途 id（重复操作直接忽略）→ 乐观更新 → 失败按快照精确回滚。
 */
describe('PC 任务页交互（v1.12.2）', () => {
  const source = readFileSync(resolve('src/features/tasks/TaskWorkspace.tsx'), 'utf8');
  const css = readFileSync(resolve('src/styles/task-workbench.css'), 'utf8');
  // prettier 会按行宽折行，语义断言一律在折叠空白后的源码上做。
  const flat = source.replace(/\s+/g, ' ');

  describe('在途保护', () => {
    it('维护在途任务集合，并在途期间拒绝同一 id 的重复操作', () => {
      expect(flat).toContain('const pendingTaskIds = useRef<Set<string>>(new Set());');
      expect(flat).toContain('const beginTaskOp = useCallback((taskId: string): boolean => {');
      expect(flat).toContain('if (pendingTaskIds.current.has(taskId)) return false;');
      expect(flat).toContain('const endTaskOp = useCallback((taskId: string) => {');
    });

    it('四个变更入口都在途保护，并且都在 finally 里释放', () => {
      for (const marker of [
        'handleToggleTaskDone',
        'handleCommitTaskTitle',
        'performDeleteTask',
        'handleToggleSubtask',
      ]) {
        const start = flat.indexOf(`const ${marker} = async`);
        expect(start, `缺少 ${marker}`).toBeGreaterThan(-1);
        const body = flat.slice(start, start + 2600);
        expect(body, `${marker} 必须先登记在途`).toContain('beginTaskOp(');
        expect(body, `${marker} 必须释放占位`).toContain('endTaskOp(');
        expect(body, `${marker} 释放必须放在 finally`).toContain('} finally {');
      }
    });

    it('在途态在界面上可见，勾选圈在途期间不可再点', () => {
      expect(flat).toContain("isTaskPending(t.id) ? ' is-syncing' : ''");
      expect(flat).toContain('disabled={isTaskPending(t.id)}');
      expect(flat).toContain('aria-busy={isTaskPending(t.id)}');
      expect(css).toContain('.task-entry.is-syncing .entry-title');
      expect(css).toContain('.task-check-circle:disabled');
    });
  });

  describe('失败精确回滚', () => {
    it('勾选失败回滚到操作前的值，不再整表重取', () => {
      expect(flat).toContain('{ ...t, isCompleted: task.isCompleted } : t');
      // 整表重取会让列表闪一次，用户分不清是失败还是刷新。
      expect(flat).not.toContain("addToast('操作失败，已还原', 'error'); void refresh(true);");
    });

    it('标题提交失败回滚，并明确告诉用户没存上', () => {
      expect(flat).toContain('const previous = tasks.find((task) => task.id === taskId)?.title;');
      expect(flat).toContain('{ ...t, title: previous } : t');
      expect(flat).toContain("addToast('标题保存失败，已还原', 'error');");
    });

    it('删除失败把任务放回原位，而不是只打日志', () => {
      expect(flat).toContain('const snapshot = tasks;');
      expect(flat).toContain('setTasks(snapshot);');
      expect(flat).toContain('setSelectedTaskId(previousSelected);');
      expect(flat).toContain(
        "addToast(`删除「${removed?.title ?? '任务'}」失败，已还原`, 'error');",
      );
    });

    it('子任务勾选失败回滚到操作前的值', () => {
      expect(flat).toContain(
        'c.id === subtask.id ? { ...c, isCompleted: subtask.isCompleted } : c',
      );
    });

    it('没有任何变更入口是「失败后只 console.error」', () => {
      // 标题/子任务/删除旧实现都是 catch 里只有一行 console.error。
      const silent = source.match(/catch \(e\) \{\s*console\.error\([^)]*\);\s*\}/g);
      expect(silent ?? []).toEqual([]);
    });
  });

  describe('标题提交不再发无意义请求', () => {
    it('未改动或清空时不发请求', () => {
      expect(flat).toContain('if (previous === undefined || previous === trimmed) return;');
    });
  });
});
