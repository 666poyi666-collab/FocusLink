import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function source(relative: string): string {
  return readFileSync(resolve(process.cwd(), relative), 'utf8');
}

describe('desktop interactive optimistic wiring', () => {
  it('routes every desktop control surface through the optimistic UI entry points', () => {
    const ipc = source('electron/ipc.ts');
    const tray = source('electron/tray.ts');
    const main = source('electron/main.ts');
    expect(ipc).toContain("ipcMain.handle('timer:toggle', () => timer.toggleFromUi())");
    expect(ipc).toContain("ipcMain.handle('timer:stop', () => timer.stopFromUi())");
    expect(ipc).toContain('timer.startWithTaskFromUi(args.taskId, args.taskSource, title)');
    expect(tray).toContain('.toggleFromUi()');
    expect(tray).toContain('.stopFromUi()');
    expect(main).toContain('await timer?.toggleFromUi()');
    expect(main).toContain('await timer?.stopFromUi()');
  });

  it('never lets a pending display state trigger finish side effects', () => {
    const main = source('electron/main.ts');
    expect(main).toContain('if (snap.pendingAction || snap.ledgerImportPending) return;');
  });

  it('keeps the main and mini controls responsive while the ACK is in flight', () => {
    const panel = source('src/features/focus/TimerPanel.tsx');
    const mini = source('src/features/mini/MiniWindow.tsx');
    expect(panel).toContain('snapshot?.pendingAction');
    expect(panel).not.toContain('actionPending');
    expect(panel).not.toContain('setSnapshot(snap)');
    expect(mini).toContain('snapshot?.pendingAction');
    expect(mini).not.toContain('commandPendingRef.current');
    expect(mini).not.toContain('disabled={primaryAction.disabled || commandPending}');
    expect(mini).not.toContain('disabled={isMiniStopDisabled(state) || commandPending}');
  });
});
