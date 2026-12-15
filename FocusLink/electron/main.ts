// Electron 主进程入口
// 单实例锁、主窗口+专注小窗、托盘、快捷键、IPC、崩溃恢复、snapshot 推送
import {
  app,
  BrowserWindow,
  shell,
  powerMonitor,
  ipcMain,
  screen,
  nativeImage,
  Menu,
} from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { logger } from './logger.js';
import {
  initDatabase,
  closeDatabase,
  listSegments,
  getSetting,
  setSetting,
  getActiveSession,
  getMeta,
  getDb,
  insertSession,
} from './db/index.js';
import { TimerManager } from './timer/manager.js';
import { FocusTimerController } from './timer/focusTimerController.js';
import { createTray, destroyTray } from './tray.js';
import { registerIpc, setTimerForHotkeys } from './ipc.js';
import { getSettings, updateSettings } from './settingsStore.js';
import {
  unregisterAll,
  setHotkeyHandlers,
  setStateGetter,
  registerAllHotkeys,
  broadcastResults,
  type HotkeyHandlers,
} from './hotkeys.js';
import type { TimerSnapshot } from '@shared/types';
import { APP_VERSION, APP_COMMIT, APP_BUILD_TIME, APP_RELEASE_DIR } from '@shared/version';
import { hasTicktickLinkedSegments, shouldAutoSyncFinishedSession } from '@shared/autoSyncPolicy';
import { shouldAutoSyncTomatodoSession } from '@shared/tomatodoPolicy';
import {
  MINI_WINDOW_COLLAPSED_SIZE,
  MINI_WINDOW_COLLAPSED_HEIGHT,
  MINI_WINDOW_DOCK_TRANSITION_MS,
  MINI_WINDOW_EDGE_RELEASE_DISTANCE,
  MINI_WINDOW_EXPANDED_SIZE,
  MINI_WINDOW_SIZE_PRESETS,
  anchorMiniWindowToPlacement,
  areMiniWindowBoundsClose,
  detectMiniWindowEdge,
  getExpandedMiniWindowSize,
  resizeMiniWindowAroundCenter,
  resolveMiniWindowDockPlacement,
  type MiniWindowDockPlacement,
  type MiniWindowEdge,
} from '@shared/miniWindowLayout';
import { MAIN_WINDOW_DEFAULT_SIZE, MAIN_WINDOW_MIN_SIZE } from '@shared/mainWindowLayout';
import {
  getLoginItemSettings,
  shouldRunDeviceSyncAtLogin,
  shouldAutoSelectDidaTaskSource,
  shouldStartHiddenToTray,
  shouldForceShowAfterFirstPaintTimeout,
  planSecondInstanceAction,
  detectWindowPlacementProblem,
  centerWindowInWorkArea,
  isInteractiveSessionName,
  MAIN_WINDOW_FIRST_PAINT_FALLBACK_MS,
  type MainWindowShowTrigger,
  type WindowPlacementProblem,
} from '@shared/startupPolicy';
import { enqueueSessionSync, runPending } from './sync/syncService.js';
import { resolveDidaExecTarget } from './tasks/cliProvider.js';
import {
  syncSessionToTomatodo,
  uploadPendingTomatodoRecords,
  getPendingTomatodoCount,
  getTomatodoSyncStatus,
} from './sync/tomatodoSyncService.js';
import {
  getDeviceSyncRuntimeConnection,
  runAutomaticDeviceSync,
} from './sync/deviceSyncService.js';
import { AutomationService } from './automation/service.js';
import { configureRecordVersioning, onRecordMutated } from './automation/recordVersioning.js';
import { ensureCliAlias } from './automation/cliAlias.js';
import { installDeviceSyncProxy } from './sync/deviceSyncProxy.js';
import { startFoxlinkBusinessApi, type FoxlinkBusinessApi } from './mcp/businessApi.js';
import { migrateLegacyLoopbackAccountConnection } from './sync/deviceSyncAccountService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 应用图标：开发态从项目根 build/，打包后从 resources/build/ 读取 */
function getAppIcon(): Electron.NativeImage {
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, 'build', 'icon.ico')
    : path.join(__dirname, '..', 'build', 'icon.ico');
  try {
    return nativeImage.createFromPath(iconPath);
  } catch {
    return nativeImage.createEmpty();
  }
}

let mainWindow: BrowserWindow | null = null;
let miniWindow: BrowserWindow | null = null;
let miniDockedEdge: MiniWindowEdge | null = null;
let miniDockedPlacement: MiniWindowDockPlacement | null = null;
let miniEdgeTimer: NodeJS.Timeout | null = null;
let miniDockTransitionActive = false;
let miniDockSnapBounds: Electron.Rectangle | null = null;
let miniBoundsMutationUntil = 0;
let miniEdgeSuppressUntil = 0;
let localTimer: TimerManager | null = null;
let timer: FocusTimerController | null = null;
// 标记用户真正想退出（点托盘"退出"），区分于"关闭窗口最小化到托盘"
let isQuitting = false;
// 上次计时器状态，用于检测状态转换触发小窗自动显示/隐藏
let lastTimerState: TimerSnapshot['state'] | null = null;
const autoSyncSessions = new Set<string>();
const autoSyncInFlight = new Set<Promise<void>>();
let runtimeUiInitialized = false;
let snapshotUnsubscribe: (() => void) | null = null;
let foxlinkBusinessApi: FoxlinkBusinessApi | null = null;
let automationService: AutomationService | null = null;
let recordChangeBridgeInstalled = false;

/**
 * 本地自动化业务服务：界面与 HTTP/CLI 共用同一入口。
 *
 * 计时控制直接复用 FocusTimerController（它自己也在共享调度内执行），
 * 番茄状态与同步复用既有会话级服务，不在这里复制任何业务算法。
 */
function startAutomationService(controller: FocusTimerController): AutomationService {
  const service = new AutomationService({
    database: getDb(),
    timer: {
      getSnapshot: () => controller.getSnapshot(),
      onSnapshot: (listener) => controller.onSnapshot(listener),
      toggle: () => controller.toggle(),
      pause: () => controller.pause(),
      resume: () => controller.resume(),
      stop: () => controller.stop(),
      abort: () => controller.abortActive(),
      startWithTask: (taskId, taskSource, taskTitle) =>
        controller.startWithTask(taskId, taskSource, taskTitle),
    },
    tomatodo: {
      status: (sessionId) => {
        const status = getTomatodoSyncStatus(sessionId);
        return {
          enabled: status.enabled,
          autoSyncEnabled: status.autoSyncEnabled,
          minutes: status.minutes,
          subject: status.subject,
          recordName: status.recordName,
          writtenLocally: status.writtenLocally,
          cloudSynced: status.cloudSynced,
          state: status.state,
        };
      },
      sync: async (sessionId) => {
        const result = await syncSessionToTomatodo(sessionId, { recordApproval: true });
        return {
          ok: result.ok,
          synced: result.synced,
          skipped: result.skipped,
          failed: result.failed,
          phoneSynced: result.results.some((item) => item.phoneSynced),
          cloudSynced: result.results.some((item) => item.cloudSynced),
          error: result.results.find((item) => item.error)?.error,
        };
      },
    },
    now: () => Date.now(),
    scope: () => getDeviceSyncRuntimeConnection()?.scope ?? 'local',
    generation: () => getDeviceSyncRuntimeConnection()?.generation ?? 0,
    appVersion: () => APP_VERSION,
  });
  service.start();
  // 人工写入、云端导入与 API 写入共用同一份版本与提交事件；
  // 主进程在这里把变更广播给所有窗口，打开中的历史与统计据此重取。
  configureRecordVersioning({
    scope: () => getDeviceSyncRuntimeConnection()?.scope ?? 'local',
  });
  if (!recordChangeBridgeInstalled) {
    recordChangeBridgeInstalled = true;
    onRecordMutated((change) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('records:changed', change);
      }
    });
  }
  return service;
}

const RENDERER_UNRESPONSIVE_GRACE_MS = 5_000;
const RENDERER_RECOVERY_WINDOW_MS = 60_000;
const RENDERER_MAX_RECOVERIES_PER_WINDOW = 3;

/**
 * A renderer reload is safe for FocusLink because the timer and ledger live in the main process.
 * Give transient Chromium stalls a short grace period, then recover the UI without ending focus.
 * A bounded retry window prevents a broken bundle from entering a tight reload loop.
 */
function attachRendererHealthRecovery(win: BrowserWindow, kind: 'main' | 'mini'): void {
  let unresponsiveTimer: NodeJS.Timeout | null = null;
  let recoveryInFlight = false;
  let recoveryWindowStartedAt = 0;
  let recoveryCount = 0;

  const clearUnresponsiveTimer = () => {
    if (unresponsiveTimer) clearTimeout(unresponsiveTimer);
    unresponsiveTimer = null;
  };

  const context = () => {
    try {
      return {
        kind,
        url: win.webContents.getURL(),
        rendererPid: win.webContents.getOSProcessId(),
      };
    } catch {
      return { kind };
    }
  };

  const recover = (trigger: 'unresponsive' | 'render-process-gone', details?: unknown) => {
    if (isQuitting || win.isDestroyed() || recoveryInFlight) return;
    const now = Date.now();
    if (
      recoveryWindowStartedAt === 0 ||
      now - recoveryWindowStartedAt >= RENDERER_RECOVERY_WINDOW_MS
    ) {
      recoveryWindowStartedAt = now;
      recoveryCount = 0;
    }
    if (recoveryCount >= RENDERER_MAX_RECOVERIES_PER_WINDOW) {
      const retryInMs = Math.max(
        1_000,
        RENDERER_RECOVERY_WINDOW_MS - (now - recoveryWindowStartedAt),
      );
      logger.error('renderer', 'automatic recovery budget exhausted; retry scheduled', {
        ...context(),
        trigger,
        recoveryCount,
        retryInMs,
        details,
      });
      clearUnresponsiveTimer();
      unresponsiveTimer = setTimeout(() => {
        recoveryWindowStartedAt = 0;
        recoveryCount = 0;
        recover(trigger, details);
      }, retryInMs);
      unresponsiveTimer.unref?.();
      return;
    }

    recoveryInFlight = true;
    recoveryCount += 1;
    logger.warn('renderer', 'reloading renderer after health failure', {
      ...context(),
      trigger,
      recoveryAttempt: recoveryCount,
      details,
    });
    try {
      win.webContents.reloadIgnoringCache();
    } catch (error) {
      recoveryInFlight = false;
      logger.error('renderer', 'renderer reload failed', {
        ...context(),
        trigger,
        error,
      });
    }
  };

  win.on('unresponsive', () => {
    logger.warn('renderer', 'renderer became unresponsive', context());
    clearUnresponsiveTimer();
    unresponsiveTimer = setTimeout(() => recover('unresponsive'), RENDERER_UNRESPONSIVE_GRACE_MS);
    unresponsiveTimer.unref?.();
  });
  win.on('responsive', () => {
    clearUnresponsiveTimer();
    logger.info('renderer', 'renderer became responsive', context());
  });
  win.webContents.on('did-finish-load', () => {
    if (recoveryInFlight) {
      logger.info('renderer', 'renderer recovery completed', {
        ...context(),
        recoveryAttempt: recoveryCount,
      });
    }
    recoveryInFlight = false;
    clearUnresponsiveTimer();
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    clearUnresponsiveTimer();
    logger.error('renderer', 'render process gone', { ...context(), details });
    if (details.reason !== 'clean-exit') recover('render-process-gone', details);
  });
  win.on('closed', clearUnresponsiveTimer);
}

// ============ 单实例锁 ============
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const action = planSecondInstanceAction({
      argv,
      windowExists: mainWindow !== null,
      windowDestroyed: mainWindow?.isDestroyed() ?? true,
    });
    if (action === 'ignore-hidden-start') {
      logger.info('main', 'second instance hidden startup ignored');
      return;
    }
    /* 主窗口不存在时必须重建。此前这里只有 `if (mainWindow) {...}`、没有 else，
       于是「窗口已不在」的那个实例会把用户之后每一次点图标都静默吞掉 —— 2026-09-29
       的「安装后打不开」就是这样变成永久状态的。 */
    presentMainWindow('second-instance', action === 'recreate');
  });
}

const isDev = !app.isPackaged;

/* 启动上下文自检（FL-INSTALL-012）：把「谁把我拉起来的」写进日志。
   2026-10-01 复发时，应用自报 `visible:true` 而用户看不到窗口 —— 事后无法判断
   进程当时在哪个会话/桌面。SESSIONNAME 为空或 `Services` 表示非交互上下文
   （自动化/服务拉起），此时窗口永远不可能出现在用户桌面上。

   这里只记错、不强杀：真正的硬退出交给 `selfHealWindowPlacement()` 的
   「本会话一个显示器都没有」分支 —— 那是确定可判定的信号；
   而 SESSIONNAME 在某些合法的计划任务启动里也可能缺失，直接退出会误伤。 */
if (process.platform === 'win32' && !isInteractiveSessionName(process.env['SESSIONNAME'])) {
  logger.error(
    'main',
    'started outside an interactive session; the window may be invisible to the user',
    {
      sessionName: process.env['SESSIONNAME'] ?? '',
      pid: process.pid,
      argv: process.argv.slice(1),
    },
  );
}

/* 让窗口落回用户真正看得见的显示器（FL-INSTALL-012）。
   2026-10-01 复发：应用写下 `visible:true` 而用户看不到窗口、实例却占着单实例锁。
   这里在每次呈现前先自检落点：落在所有显示器之外就移回主显示器工作区；
   连显示器都没有（非交互上下文）就记错并退出，把锁让给用户自己的启动。 */
function selfHealWindowPlacement(win: BrowserWindow): WindowPlacementProblem {
  const displays = screen.getAllDisplays();
  const problem = detectWindowPlacementProblem({
    displayWorkAreas: displays.map((d) => d.workArea),
    windowBounds: win.getBounds(),
  });
  if (problem === null) return null;

  const primary = displays.find((d) => d.id === screen.getPrimaryDisplay()?.id) ?? displays[0];
  if (!primary) {
    logger.error(
      'main',
      'no display in this session; quitting to release the single-instance lock',
      {
        problem,
        pid: process.pid,
        sessionName: process.env['SESSIONNAME'] ?? '',
      },
    );
    app.exit(1);
    return problem;
  }

  const from = win.getBounds();
  const target = centerWindowInWorkArea({ windowSize: from, workArea: primary.workArea });
  logger.warn('main', 'main window was off every display; recentering into the primary work area', {
    problem,
    from,
    to: target,
    pid: process.pid,
  });
  win.setBounds(target);
  return problem;
}

/* 主窗口呈现的唯一入口：show / restore / focus，窗口已不在时重建，
   并且**必须留下可机检的证据**。
   安装门禁从此不接受「进程存在」当作「应用已打开」：日志里没有
   `main window shown` 且 `visible:true` 就不算打开（FL-INSTALL-011）。 */
function presentMainWindow(trigger: MainWindowShowTrigger, force: boolean): BrowserWindow | null {
  if (!mainWindow || mainWindow.isDestroyed()) {
    try {
      mainWindow = createMainWindow();
      logger.warn('main', 'main window recreated', { trigger, force });
    } catch (error) {
      logger.error('main', 'main window recreate failed', {
        trigger,
        force,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
  const win = mainWindow;
  if (!win || win.isDestroyed()) return null;

  const placement = selfHealWindowPlacement(win);

  if (!win.isVisible()) win.show();
  if (win.isMinimized()) win.restore();
  win.focus();
  const visible = win.isVisible();
  const record = { trigger, force, visible, pid: process.pid, bounds: win.getBounds(), placement };
  if (visible) {
    logger.info('main', 'main window shown', record);
  } else {
    logger.error('main', 'main window failed to become visible', record);
  }
  return win;
}

function devUrl(): string {
  return process.env['VITE_DEV_SERVER_URL'] || 'http://localhost:5174';
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: MAIN_WINDOW_DEFAULT_SIZE.width,
    height: MAIN_WINDOW_DEFAULT_SIZE.height,
    minWidth: MAIN_WINDOW_MIN_SIZE.width,
    minHeight: MAIN_WINDOW_MIN_SIZE.height,
    show: false,
    frame: false,
    titleBarStyle: 'hidden',
    autoHideMenuBar: true,
    backgroundColor: '#f5f7f4',
    title: 'FocusLink',
    icon: getAppIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // The timer and its settlement animations must keep advancing while the main window is
      // hidden to the tray or minimized; the authoritative elapsed values still come from main.
      backgroundThrottling: false,
    },
  });
  attachRendererHealthRecovery(win, 'main');

  logger.info('main', 'createMainWindow', { isDev, isPackaged: app.isPackaged });
  if (isDev) {
    win.loadURL(devUrl());
    win.webContents.openDevTools({ mode: 'detach' });
  } else {
    win.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  // 关闭窗口：根据设置决定是最小化到托盘还是退出
  win.on('close', (e) => {
    if (!isQuitting) {
      const settings = getSettings();
      if (settings.closeToTray || settings.minimizeToTray) {
        e.preventDefault();
        win.hide();
        logger.info('main', 'window hidden to tray (close-to-tray)');
        return;
      }
    }
  });

  win.on('closed', () => {
    mainWindow = null;
  });

  // 主窗口最小化：根据设置自动显示专注小窗
  win.on('minimize', () => {
    const settings = getSettings();
    if (settings.miniWindow.autoShowOnMainHide) {
      logger.info('main', 'main window minimized, auto-show mini window');
      showMiniWindow(false);
    }
  });

  // 主窗口隐藏到托盘：根据设置自动显示专注小窗
  win.on('hide', () => {
    const settings = getSettings();
    if (settings.miniWindow.autoShowOnMainHide) {
      logger.info('main', 'main window hidden, auto-show mini window');
      showMiniWindow(false);
    }
  });

  // Switching to another application also counts as leaving the main work surface.
  win.on('blur', () => {
    if (!isQuitting && getSettings().miniWindow.autoShowOnMainHide) {
      showMiniWindow(false);
    }
  });

  /* 首帧兜底（FL-INSTALL-011）：渲染进程因为崩溃、死循环或加载失败而没有完成
     首帧时，`ready-to-show` 永远不触发，窗口会一直停在 `show: false`。
     此前没有任何兜底，这种状态无法自愈，用户看到的就是「打不开」。
     超时后强制显示，并留下 `trigger: 'first-paint-timeout'` 的可检索证据。 */
  let firstPaintFallback: NodeJS.Timeout | null = setTimeout(() => {
    firstPaintFallback = null;
    const settings = getSettings();
    if (
      shouldForceShowAfterFirstPaintTimeout({
        startMinimizedToTray: settings.startMinimizedToTray,
        argv: process.argv,
        windowDestroyed: win.isDestroyed(),
        windowVisible: win.isVisible(),
      })
    ) {
      logger.warn('main', 'main window first paint timed out; forcing show', {
        timeoutMs: MAIN_WINDOW_FIRST_PAINT_FALLBACK_MS,
      });
      presentMainWindow('first-paint-timeout', true);
    }
  }, MAIN_WINDOW_FIRST_PAINT_FALLBACK_MS);
  firstPaintFallback.unref?.();
  const clearFirstPaintFallback = () => {
    if (firstPaintFallback) clearTimeout(firstPaintFallback);
    firstPaintFallback = null;
  };
  win.once('closed', clearFirstPaintFallback);

  win.once('ready-to-show', () => {
    clearFirstPaintFallback();
    const settings = getSettings();
    if (shouldStartHiddenToTray(settings.startMinimizedToTray, process.argv)) {
      logger.info('main', 'main window hidden on startup', { argv: process.argv.slice(1) });
      return;
    }
    presentMainWindow('ready-to-show', false);
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http')) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  return win;
}

function createMiniWindow(): BrowserWindow {
  const settings = getSettings();
  const cfg = settings.miniWindow;
  // 小窗固定尺寸：收纳条与展开控制台尺寸都来自 shared 唯一真值。
  const MIN_W = MINI_WINDOW_SIZE_PRESETS[0].width;
  const MIN_H = MINI_WINDOW_COLLAPSED_HEIGHT;
  const MAX_W = MINI_WINDOW_SIZE_PRESETS[1].width;
  const MAX_H = MINI_WINDOW_SIZE_PRESETS[1].height;
  const DEFAULT_W = MINI_WINDOW_SIZE_PRESETS[1].width;
  const DEFAULT_H = MINI_WINDOW_SIZE_PRESETS[1].height;

  // 启动时校验保存的尺寸是否合理，不合理则恢复默认
  let initWidth = cfg.width && cfg.width >= MIN_W && cfg.width <= MAX_W ? cfg.width : DEFAULT_W;
  let initHeight =
    cfg.height && cfg.height >= MIN_H && cfg.height <= MAX_H ? cfg.height : DEFAULT_H;
  if (cfg.collapsed) {
    initWidth = MINI_WINDOW_COLLAPSED_SIZE.width;
    initHeight = MINI_WINDOW_COLLAPSED_SIZE.height;
  } else {
    const expanded = getExpandedMiniWindowSize(initWidth, initHeight);
    initWidth = expanded.width;
    initHeight = expanded.height;
  }
  let initX = cfg.x;
  let initY = cfg.y;
  // 校验位置是否在屏幕内（避免上次保存位置已不在任何屏幕）
  if (initX !== null && initY !== null) {
    const testDisplay = screen.getDisplayMatching({
      x: initX,
      y: initY,
      width: initWidth,
      height: initHeight,
    });
    const wa = testDisplay.workArea;
    if (
      initX < wa.x - 100 ||
      initX > wa.x + wa.width - 100 ||
      initY < wa.y - 100 ||
      initY > wa.y + wa.height - 100
    ) {
      // 位置离屏 → 重置到默认
      initX = null;
      initY = null;
    }
  }
  const useHeight = cfg.collapsed ? MINI_WINDOW_COLLAPSED_HEIGHT : initHeight;

  const opts: Electron.BrowserWindowConstructorOptions = {
    width: initWidth,
    height: useHeight,
    minWidth: MIN_W,
    minHeight: MIN_H,
    maxWidth: MAX_W,
    maxHeight: MAX_H,
    frame: false,
    thickFrame: false,
    transparent: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#00000000',
    title: 'FocusLink Mini',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // Mini remains a live timer surface even when the main renderer is hidden.
      backgroundThrottling: false,
    },
  };

  if (initX !== null && initY !== null) {
    opts.x = initX;
    opts.y = initY;
  } else {
    // 默认位置：右上角附近
    const primary = screen.getPrimaryDisplay();
    opts.x = primary.workArea.x + primary.workArea.width - initWidth - 24;
    opts.y = primary.workArea.y + 24;
  }

  const win = new BrowserWindow(opts);
  attachRendererHealthRecovery(win, 'mini');

  if (cfg.collapsed) {
    win.setContentSize(MINI_WINDOW_COLLAPSED_SIZE.width, MINI_WINDOW_COLLAPSED_SIZE.height, false);
  }

  if (cfg.collapsed && cfg.edgeAutoCollapse) {
    const initialBounds = win.getBounds();
    const initialDisplay = screen.getDisplayMatching(initialBounds);
    miniDockedEdge = detectMiniWindowEdge(
      initialBounds,
      initialDisplay.workArea,
      MINI_WINDOW_EDGE_RELEASE_DISTANCE,
    );
    miniDockedPlacement = miniDockedEdge
      ? resolveMiniWindowDockPlacement(
          initialBounds,
          initialDisplay.workArea,
          miniDockedEdge,
          MINI_WINDOW_EDGE_RELEASE_DISTANCE,
        )
      : null;
  } else {
    miniDockedEdge = null;
    miniDockedPlacement = null;
  }

  // 应用透明度（通过 setOpacity 控制整个窗口透明度）
  if (cfg.opacity < 1.0) {
    win.setOpacity(cfg.opacity);
  }

  if (isDev) {
    win.loadURL(devUrl().replace(/\/$/, '') + '/mini.html');
  } else {
    win.loadFile(path.join(__dirname, '../dist/mini.html'));
  }
  win.webContents.on('did-finish-load', () => {
    if (!getSettings().miniWindow.collapsed) return;
    win.webContents.send('mini:dock-transition', {
      phase: 'settled',
      edge: miniDockedEdge,
      placement: miniDockedPlacement,
    });
  });

  // 节流保存窗口位置和大小
  let saveTimer: NodeJS.Timeout | null = null;
  let applyingSnap = false;
  let nativeMoveLoopActive = false;
  const scheduleSave = () => {
    if (applyingSnap || Date.now() < miniBoundsMutationUntil) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!miniWindow || miniWindow.isDestroyed()) return;
      const cur = getSettings();
      let bounds = miniWindow.getBounds();
      if (!cur.miniWindow.collapsed) {
        const snapped = getExpandedMiniWindowSize(bounds.width, bounds.height);
        if (snapped.width !== bounds.width || snapped.height !== bounds.height) {
          applyingSnap = true;
          miniWindow.setBounds({ ...bounds, width: snapped.width, height: snapped.height }, false);
          applyingSnap = false;
          bounds = miniWindow.getBounds();
        }
      }
      // 收起时只保存位置，保留上次展开尺寸。
      const saveHeight = cur.miniWindow.collapsed ? cur.miniWindow.height : bounds.height;
      const saveWidth = cur.miniWindow.collapsed ? cur.miniWindow.width : bounds.width;
      updateSettings({
        miniWindow: {
          ...cur.miniWindow,
          width: saveWidth,
          height: saveHeight,
          x: bounds.x,
          y: bounds.y,
        },
      });
      logger.info('main', 'mini window bounds saved', {
        w: saveWidth,
        h: saveHeight,
        x: bounds.x,
        y: bounds.y,
      });
    }, 400);
  };

  const scheduleEdgeTransition = () => {
    const now = Date.now();
    if (nativeMoveLoopActive || now < miniEdgeSuppressUntil) return;

    if (miniDockTransitionActive) {
      const current = win.getBounds();
      const isProgrammaticSnap =
        miniDockSnapBounds !== null && areMiniWindowBoundsClose(current, miniDockSnapBounds);
      if (isProgrammaticSnap) return;

      // Any different native move during the fold cue is a new user drag.
      // Cancel the pending resize immediately so the window never collapses
      // underneath the pointer.
      if (miniEdgeTimer) clearTimeout(miniEdgeTimer);
      miniEdgeTimer = null;
      miniDockTransitionActive = false;
      miniDockSnapBounds = null;
      miniBoundsMutationUntil = 0;
      win.webContents.send('mini:dock-transition', {
        phase: 'cancel',
        edge: null,
        placement: null,
      });
    } else if (now < miniBoundsMutationUntil) {
      return;
    }

    if (miniEdgeTimer) clearTimeout(miniEdgeTimer);
    miniEdgeTimer = null;

    const cur = getSettings();
    if (!cur.miniWindow.edgeAutoCollapse) {
      miniDockedEdge = null;
      miniDockedPlacement = null;
      return;
    }

    const bounds = win.getBounds();
    const display = screen.getDisplayMatching(bounds);
    const edge = detectMiniWindowEdge(bounds, display.workArea);

    if (cur.miniWindow.collapsed) {
      const releaseEdge = detectMiniWindowEdge(
        bounds,
        display.workArea,
        MINI_WINDOW_EDGE_RELEASE_DISTANCE,
      );
      if (releaseEdge) {
        const nextPlacement = resolveMiniWindowDockPlacement(
          bounds,
          display.workArea,
          releaseEdge,
          MINI_WINDOW_EDGE_RELEASE_DISTANCE,
        );
        if (miniDockedEdge !== releaseEdge || miniDockedPlacement !== nextPlacement) {
          miniDockedEdge = releaseEdge;
          miniDockedPlacement = nextPlacement;
          win.webContents.send('mini:dock-transition', {
            phase: 'settled',
            edge: miniDockedEdge,
            placement: miniDockedPlacement,
          });
        }
        return;
      }
      // A manually collapsed window stays compact when moved. Only a docked
      // capsule expands automatically after it clearly leaves every edge.
      if (!miniDockedEdge) return;
      miniEdgeTimer = setTimeout(() => {
        if (!miniWindow || miniWindow.isDestroyed()) return;
        const latestBounds = miniWindow.getBounds();
        const latestDisplay = screen.getDisplayMatching(latestBounds);
        const stillAway = !detectMiniWindowEdge(
          latestBounds,
          latestDisplay.workArea,
          MINI_WINDOW_EDGE_RELEASE_DISTANCE,
        );
        if (stillAway) {
          // Drag-away is different from a click-to-expand: preserve the user's
          // new location instead of snapping the larger panel back to its old edge.
          miniDockedEdge = null;
          miniDockedPlacement = null;
          expandMiniWindow();
        }
      }, 140);
      return;
    }

    if (!edge) return;
    const delay = Math.max(180, Math.min(900, cur.miniWindow.edgeCollapseDelayMs));
    miniEdgeTimer = setTimeout(() => {
      if (!miniWindow || miniWindow.isDestroyed()) return;
      const latestBounds = miniWindow.getBounds();
      const latestDisplay = screen.getDisplayMatching(latestBounds);
      const latestEdge = detectMiniWindowEdge(latestBounds, latestDisplay.workArea);
      if (!latestEdge) return;
      const latestPlacement = resolveMiniWindowDockPlacement(
        latestBounds,
        latestDisplay.workArea,
        latestEdge,
      );

      // A real Windows drag reaches this timer only after WM_EXITSIZEMOVE. The
      // delay is a post-release settle period; it never resizes under the pointer.
      // Programmatic moves and non-Windows development builds use the same
      // debounced fallback. Snap first, then show the renderer fold cue.
      const snapped = anchorMiniWindowToPlacement(
        latestBounds,
        MINI_WINDOW_EXPANDED_SIZE,
        latestDisplay.workArea,
        latestPlacement,
      );
      miniDockedEdge = latestEdge;
      miniDockedPlacement = latestPlacement;
      miniDockSnapBounds = snapped;
      applyMiniWindowBounds(snapped);
      miniBoundsMutationUntil = Date.now() + MINI_WINDOW_DOCK_TRANSITION_MS + 80;
      miniDockTransitionActive = true;
      miniWindow.webContents.send('mini:dock-transition', {
        phase: 'prepare',
        edge: latestEdge,
        placement: latestPlacement,
      });
      miniEdgeTimer = setTimeout(() => {
        miniEdgeTimer = null;
        miniDockTransitionActive = false;
        miniDockSnapBounds = null;
        collapseMiniWindow(latestEdge, latestPlacement);
      }, MINI_WINDOW_DOCK_TRANSITION_MS);
    }, delay);
  };

  win.on('resize', scheduleSave);
  win.on('move', () => {
    scheduleSave();
    if (!nativeMoveLoopActive) scheduleEdgeTransition();
  });

  if (process.platform === 'win32') {
    const WM_ENTERSIZEMOVE = 0x0231;
    const WM_EXITSIZEMOVE = 0x0232;
    win.hookWindowMessage(WM_ENTERSIZEMOVE, () => {
      nativeMoveLoopActive = true;
      if (miniEdgeTimer) clearTimeout(miniEdgeTimer);
      miniEdgeTimer = null;
      if (miniDockTransitionActive) {
        miniDockTransitionActive = false;
        miniDockSnapBounds = null;
        miniBoundsMutationUntil = 0;
        win.webContents.send('mini:dock-transition', {
          phase: 'cancel',
          edge: null,
          placement: null,
        });
      }
    });
    win.hookWindowMessage(WM_EXITSIZEMOVE, () => {
      nativeMoveLoopActive = false;
      scheduleEdgeTransition();
    });
  }

  win.on('closed', () => {
    if (saveTimer) clearTimeout(saveTimer);
    if (miniEdgeTimer) clearTimeout(miniEdgeTimer);
    miniEdgeTimer = null;
    miniDockTransitionActive = false;
    miniDockSnapBounds = null;
    miniDockedEdge = null;
    miniDockedPlacement = null;
    nativeMoveLoopActive = false;
    miniWindow = null;
  });

  return win;
}

function applyMiniWindowBounds(bounds: Electron.Rectangle): void {
  if (!miniWindow || miniWindow.isDestroyed()) return;
  miniBoundsMutationUntil = Date.now() + 260;
  // 44px is the product-owned collapsed height and also the stable Windows
  // frameless minimum, so the renderer and native bounds always stay identical.
  miniWindow.setBounds(bounds, false);
}

/** 收起小窗：围绕中心缩成进度胶囊；贴边时始终钉住接触边。 */
function collapseMiniWindow(edge?: MiniWindowEdge, placement?: MiniWindowDockPlacement): void {
  if (!miniWindow || miniWindow.isDestroyed()) return;
  const cur = getSettings();
  if (cur.miniWindow.collapsed) return;
  if (miniDockTransitionActive) {
    if (miniEdgeTimer) clearTimeout(miniEdgeTimer);
    miniEdgeTimer = null;
    miniDockTransitionActive = false;
    miniDockSnapBounds = null;
  }
  const bounds = miniWindow.getBounds();
  const display = screen.getDisplayMatching(bounds);
  const dockedEdge =
    edge ??
    (cur.miniWindow.edgeAutoCollapse ? detectMiniWindowEdge(bounds, display.workArea) : null);
  const dockedPlacement =
    placement ??
    (dockedEdge ? resolveMiniWindowDockPlacement(bounds, display.workArea, dockedEdge) : null);
  const target = dockedPlacement
    ? anchorMiniWindowToPlacement(
        bounds,
        MINI_WINDOW_COLLAPSED_SIZE,
        display.workArea,
        dockedPlacement,
      )
    : resizeMiniWindowAroundCenter(bounds, MINI_WINDOW_COLLAPSED_SIZE, display.workArea);
  miniDockedEdge = dockedEdge;
  miniDockedPlacement = dockedPlacement;
  applyMiniWindowBounds(target);
  miniWindow.webContents.send('mini:dock-transition', {
    phase: 'settled',
    edge: dockedEdge,
    placement: dockedPlacement,
  });
  const next = updateSettings({
    miniWindow: {
      ...cur.miniWindow,
      x: target.x,
      y: target.y,
      collapsed: true,
    },
  });
  broadcastMiniSettings(next);
  logger.info('main', 'mini window collapsed', {
    edge: dockedEdge,
    placement: dockedPlacement,
    x: target.x,
    y: target.y,
  });
}

/** 展开小窗：在原位置恢复控制台；从边缘展开时继续贴住该边。 */
function expandMiniWindow(): void {
  if (!miniWindow || miniWindow.isDestroyed()) return;
  const cur = getSettings();
  if (!cur.miniWindow.collapsed) return;
  if (miniEdgeTimer) clearTimeout(miniEdgeTimer);
  miniEdgeTimer = null;
  if (miniDockTransitionActive) {
    miniDockTransitionActive = false;
    miniDockSnapBounds = null;
  }
  miniWindow.webContents.send('mini:dock-transition', {
    phase: 'cancel',
    edge: null,
    placement: null,
  });
  const bounds = miniWindow.getBounds();
  const restore = getExpandedMiniWindowSize(cur.miniWindow.width, cur.miniWindow.height);
  const display = screen.getDisplayMatching(bounds);
  const edge = miniDockedEdge;
  const placement = miniDockedPlacement;
  const target = placement
    ? anchorMiniWindowToPlacement(bounds, restore, display.workArea, placement)
    : resizeMiniWindowAroundCenter(bounds, restore, display.workArea);
  applyMiniWindowBounds(target);
  // A click on the docked capsule opens a usable panel. A later drag to an
  // edge re-arms auto-collapse; no hover loop can resize it underneath input.
  miniEdgeSuppressUntil = Date.now() + 900;
  miniDockedEdge = null;
  miniDockedPlacement = null;
  const next = updateSettings({
    miniWindow: {
      ...cur.miniWindow,
      width: restore.width,
      height: restore.height,
      x: target.x,
      y: target.y,
      collapsed: false,
    },
  });
  broadcastMiniSettings(next);
  logger.info('main', 'mini window expanded', {
    edge,
    placement,
    x: target.x,
    y: target.y,
  });
}

/** 重置小窗位置和大小为默认 */
function resetMiniWindow(): void {
  if (!miniWindow || miniWindow.isDestroyed()) return;
  const cur = getSettings();
  const next = updateSettings({
    miniWindow: {
      ...cur.miniWindow,
      width: MINI_WINDOW_SIZE_PRESETS[1].width,
      height: MINI_WINDOW_SIZE_PRESETS[1].height,
      x: null,
      y: null,
      collapsed: false,
    },
  });
  const primary = screen.getPrimaryDisplay();
  miniDockedEdge = null;
  miniDockedPlacement = null;
  miniEdgeSuppressUntil = Date.now() + 900;
  miniWindow.webContents.send('mini:dock-transition', {
    phase: 'cancel',
    edge: null,
    placement: null,
  });
  applyMiniWindowBounds({
    x: primary.workArea.x + primary.workArea.width - MINI_WINDOW_SIZE_PRESETS[1].width - 24,
    y: primary.workArea.y + 24,
    width: MINI_WINDOW_SIZE_PRESETS[1].width,
    height: MINI_WINDOW_SIZE_PRESETS[1].height,
  });
  broadcastMiniSettings(next);
  logger.info('main', 'mini window reset to default');
}

function broadcastMiniSettings(settings: ReturnType<typeof getSettings>): void {
  for (const window of getAllWindows()) {
    window.webContents.send('settings:changed', settings);
  }
}

function showMiniWindow(activate = true): void {
  if (!miniWindow) {
    miniWindow = createMiniWindow();
  }
  if (activate) miniWindow.show();
  else miniWindow.showInactive();
  miniWindow.setAlwaysOnTop(true);
}

function hideMiniWindow(): void {
  if (miniWindow) {
    miniWindow.hide();
  }
}

function toggleMiniWindow(): void {
  if (miniWindow && miniWindow.isVisible()) {
    hideMiniWindow();
  } else {
    showMiniWindow();
  }
}

/**
 * Reassert the native topmost Z-order as an explicit user action. Keep this separate from
 * automatic mini-window showing so settings never steal focus or disturb drag/dock state.
 */
function bringMiniWindowToFront(): boolean {
  if (!miniWindow || miniWindow.isDestroyed()) {
    miniWindow = createMiniWindow();
  }
  if (!miniWindow.isVisible()) miniWindow.showInactive();
  miniWindow.setAlwaysOnTop(true);
  miniWindow.moveTop();
  return miniWindow.isAlwaysOnTop();
}

function toggleMainWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isVisible() && mainWindow.isFocused()) {
    mainWindow.hide();
  } else {
    mainWindow.show();
    mainWindow.focus();
  }
}

/**
 * 预热计时命令的读取路径。
 *
 * 实测结论（2026-09-11）：会话内第一次 `timer:toggle` 在主进程侧耗时约 43ms，
 * 之后 6ms。逐段归因后，这笔成本的绝大部分是**首次创建小窗**（21.33ms，已由启动预热
 * 消除），其余是首次走完 start() 那条路径本身的成本。
 *
 * 因此这里做两件事：
 *  1. 只读触碰：活动会话 / 元数据 / 设置；
 *  2. 写路径预热：把一次真实的 `insertSession` 包在事务里执行、随后强制回滚。
 *     代码路径被跑热（V8 编译 + better-sqlite3 准备语句），但**不留下任何数据**——
 *     异常在事务内抛出即触发 ROLLBACK，这是 better-sqlite3 的语义。
 */
function warmTimerCommandPath(): void {
  try {
    const started = process.hrtime.bigint();
    getActiveSession();
    getMeta('timer.lastTick');
    getMeta('timer.lastState');
    getMeta('timer.lastSegment');
    getSettings();
    const readMs = Number(process.hrtime.bigint() - started) / 1e6;

    const w0 = process.hrtime.bigint();
    warmTimerWritePath();
    const writeMs = Number(process.hrtime.bigint() - w0) / 1e6;

    logger.info('main', 'timer command path warmed', {
      readMs: Number(readMs.toFixed(2)),
      writeMs: Number(writeMs.toFixed(2)),
    });
  } catch (error) {
    // 预热失败绝不能影响启动：真正的命令路径仍然会在用户点击时自行初始化。
    logger.warn('main', 'timer warmup skipped', { error: String(error) });
  }
}

/**
 * 写路径预热：在事务里执行一次真实的会话写入，然后强制回滚。
 * 目的是让「第一次 insertSession」的编译与准备成本发生在启动时而不是用户点击时。
 * @returns 是否确认回滚成功（未真正落库）。
 */
function warmTimerWritePath(): boolean {
  const db = getDb();
  const now = Date.now();
  let rolledBack = false;
  const tx = db.transaction(() => {
    insertSession({
      id: '__warmup__',
      title: null,
      status: 'active',
      startedAt: now,
      endedAt: null,
      activeElapsedMs: 0,
      pauseElapsedMs: 0,
      wallElapsedMs: 0,
      defaultTaskId: null,
      defaultTaskSource: null,
      defaultTaskTitle: null,
      note: null,
      createdAt: now,
      updatedAt: now,
    });
    // 抛出即回滚；better-sqlite3 会把异常原样抛出，这里在下层捕获。
    throw new Error('__focuslink_warmup_rollback__');
  });
  try {
    tx();
  } catch (error) {
    rolledBack = String(error).includes('__focuslink_warmup_rollback__');
    if (!rolledBack) throw error;
  }
  // 兜底校验：预热绝不能留下记录。
  const leftover = db
    .prepare('SELECT COUNT(*) AS n FROM focus_sessions WHERE id = ?')
    .get('__warmup__') as { n: number } | undefined;
  if (leftover && leftover.n > 0) {
    db.prepare('DELETE FROM focus_sessions WHERE id = ?').run('__warmup__');
    logger.warn('main', 'warmup row unexpectedly persisted; deleted');
    return false;
  }
  return rolledBack;
}

/**
 * 把 snapshot 推送到所有渲染窗口 - 计时数字实时刷新的关键。
 *
 * 这里曾加过分段计时（2026-09-12），结论已固定在上面的小窗预热注释里：
 * 广播本身（主窗/小窗各一次 `webContents.send`）合计仅 0.03ms，
 * 曾经的 ~21ms 全部来自「首次惰性创建小窗」，已由启动预热消除。
 */
function pushSnapshot(snap: TimerSnapshot): void {
  const stateChanged = lastTimerState !== snap.state;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tick', snap);
    if (stateChanged) mainWindow.webContents.send('timer:state-changed', snap);
    if (stateChanged && snap.ledgerImportPending) {
      mainWindow.webContents.send('toast:show', {
        id: `ledger-pending-${Date.now()}`,
        type: 'info',
        message: '专注已结束，记录已保存在云端，等待导入本机',
      });
    }
  }
  if (miniWindow && !miniWindow.isDestroyed()) {
    miniWindow.webContents.send('tick', snap);
    if (stateChanged) miniWindow.webContents.send('timer:state-changed', snap);
  }
  // 检测状态转换：专注开始/结束时自动控制小窗
  handleTimerStateTransition(snap);
}

/** 专注开始/结束时根据设置自动显示/隐藏小窗 */
function handleTimerStateTransition(snap: TimerSnapshot): void {
  // Optimistic display states and a confirmed finish whose ledger is still
  // importing are not the moment to declare success or trigger external writes.
  // Gating the tracked state here keeps a later authoritative transition visible.
  if (snap.pendingAction || snap.ledgerImportPending) return;
  const prev = lastTimerState;
  lastTimerState = snap.state;
  if (prev === snap.state) return;
  // getSettings performs compatibility checks backed by SQLite. It is only needed for an actual
  // state transition, not for every one-second timer tick.
  const cur = getSettings();

  // 专注开始：从非 running 状态转为 running
  const justStarted = snap.state === 'running' && prev !== 'running';
  if (justStarted && cur.miniWindow.autoShowOnFocusStart) {
    // 仅当主窗口不在前台时才自动显示小窗
    const mainVisible =
      mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused();
    if (!mainVisible) {
      logger.info('main', 'focus started and main window not focused, auto-show mini window');
      showMiniWindow(false);
    }
  }
  // v0.1.5：移除 autoCollapseOnFocusStart 逻辑（贴边收纳不稳定，交给 UI AI 重做）

  // 专注结束：从 running/paused 转为 finished
  const justFinished = snap.state === 'finished' && (prev === 'running' || prev === 'paused');
  if (justFinished && snap.sessionId) {
    const operation = autoSyncFinishedSession(snap.sessionId);
    autoSyncInFlight.add(operation);
    void operation.finally(() => autoSyncInFlight.delete(operation));
  }
  if (justFinished && cur.miniWindow.autoHideOnFocusEnd) {
    logger.info('main', 'focus finished, auto-hide mini window');
    hideMiniWindow();
  }
}

async function autoSyncFinishedSession(sessionId: string): Promise<void> {
  if (autoSyncSessions.has(sessionId)) return;
  autoSyncSessions.add(sessionId);
  const operations: Promise<unknown>[] = [];

  // FocusLink's own cross-device ledger replication is a separate domain from dida/TomaToDo.
  // It only exports completed bundles and never exposes provider credentials or local bridges.
  operations.push(
    runAutomaticDeviceSync()
      .then((result) => {
        if (result && (result.pushed > 0 || result.imported > 0)) {
          logger.info('deviceSync', 'auto sync after focus finished', result);
        }
      })
      .catch((error) => {
        logger.warn('deviceSync', 'auto sync after focus finished failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }),
  );

  // 番茄 Todo 同步：独立并行通道，不受 dida syncMode 影响，按学科分类写入本地库
  //
  // 2026-10-13 用户决定：番茄记录的标题要逐场批准，所以自动写入默认关闭
  // （`tomatodo.autoSyncEnabled`，见 shared/tomatodoPolicy.ts）。这里是唯一的自动写入口；
  // 界面的「立即上传」与 IPC `tomatodo:sync-session` 是手动入口，不受此开关影响。
  const settings = getSettings();
  if (shouldAutoSyncTomatodoSession(settings.tomatodo)) {
    operations.push(
      syncSessionToTomatodo(sessionId)
        .then((ttResult) => {
          if (ttResult.total > 0) {
            logger.info('tomatodoSync', 'auto sync after focus finished', {
              sessionId,
              total: ttResult.total,
              synced: ttResult.synced,
              cloudSynced: ttResult.results.filter((result) => result.cloudSynced).length,
              skipped: ttResult.skipped,
              failed: ttResult.failed,
              dbPath: ttResult.dbPath,
            });
          }
        })
        .catch((err) => {
          logger.warn('tomatodoSync', 'auto sync failed', {
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }),
    );
  } else {
    logger.info('tomatodoSync', 'auto sync skipped: waiting for user approval', { sessionId });
  }

  // dida 同步（原有逻辑）
  const segments = listSegments(sessionId);
  if (!shouldAutoSyncFinishedSession(settings.syncMode, segments)) {
    if (settings.syncMode === 'local-only') {
      logger.info('sync', 'auto sync skipped: local-only mode', { sessionId });
    } else if (!hasTicktickLinkedSegments(segments)) {
      logger.info('sync', 'auto sync skipped: no ticktick-linked segments', { sessionId });
    }
    await Promise.allSettled(operations);
    return;
  }

  try {
    enqueueSessionSync(sessionId);
  } catch (err) {
    logger.warn('sync', 'auto enqueue failed', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    await Promise.allSettled(operations);
    return;
  }

  operations.push(
    runPending()
      .then((result) => {
        logger.info('sync', 'auto sync after focus finished', { sessionId, ...result });
      })
      .catch((err) => {
        logger.warn('sync', 'auto sync run failed', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }),
  );
  await Promise.allSettled(operations);
}

function getAllWindows(): BrowserWindow[] {
  const wins: BrowserWindow[] = [];
  if (mainWindow && !mainWindow.isDestroyed()) wins.push(mainWindow);
  if (miniWindow && !miniWindow.isDestroyed()) wins.push(miniWindow);
  return wins;
}

function ensureTrayAndHotkeys(): void {
  if (!mainWindow || !timer) return;
  if (runtimeUiInitialized) return;
  runtimeUiInitialized = true;
  let trayCreated = false;
  try {
    createTray(mainWindow, timer, {
      onShowMini: showMiniWindow,
      onHideMini: hideMiniWindow,
      onCollapseMini: collapseMiniWindow,
      onExpandMini: expandMiniWindow,
      onResetMini: resetMiniWindow,
    });
    trayCreated = true;
    setTimerForHotkeys(timer);

    // 注入状态查询函数（快捷键触发日志用）
    setStateGetter(() => timer?.getSnapshot().state ?? 'unknown');

    let pendingTimerHotkeys = 0;
    const runTimerHotkey = async (action: 'toggle' | 'stop') => {
      pendingTimerHotkeys += 1;
      if (pendingTimerHotkeys === 1) {
        for (const win of getAllWindows()) win.webContents.send('timer:command-pending', true);
      }
      try {
        if (action === 'toggle') await timer?.toggleFromUi();
        else await timer?.stopFromUi();
      } catch (error) {
        for (const win of getAllWindows())
          win.webContents.send('toast:show', {
            type: 'error',
            message: error instanceof Error ? error.message : '操作未确认，请重试',
          });
        throw error;
      } finally {
        pendingTimerHotkeys -= 1;
        if (pendingTimerHotkeys === 0) {
          for (const win of getAllWindows()) win.webContents.send('timer:command-pending', false);
        }
      }
    };
    const hotkeyHandlers: HotkeyHandlers = {
      toggleTimer: () => runTimerHotkey('toggle'),
      stopTimer: () => runTimerHotkey('stop'),
      toggleWindow: () => toggleMainWindow(),
      linkTask: () => {
        mainWindow?.show();
        mainWindow?.focus();
        mainWindow?.webContents.send('navigate', 'tasks');
      },
      toggleMiniWindow: () => toggleMiniWindow(),
    };
    setHotkeyHandlers(hotkeyHandlers);

    // ready-to-show and the already-loaded fallback can race. Keep exactly one snapshot listener.
    snapshotUnsubscribe = timer.onSnapshot(pushSnapshot);

    // 注册快捷键并广播结果
    const settings = getSettings();
    const results = registerAllHotkeys(settings);
    broadcastResults(getAllWindows(), results);
  } catch (error) {
    logger.error('main', 'tray/hotkey initialization failed', error);
    // Once createTray returns it owns a timer listener; retrying initialization would duplicate it.
    // Keep the usable tray/snapshot path and degrade only the failed optional shortcut setup.
    if (!trayCreated) {
      snapshotUnsubscribe?.();
      snapshotUnsubscribe = null;
      runtimeUiInitialized = false;
      destroyTray();
    }
  }
}

app.whenReady().then(async () => {
  logger.init();
  // 移除默认菜单栏（File/Edit/View/Window/Help）— 专业应用不显示默认菜单
  Menu.setApplicationMenu(null);
  // 版本标识：启动时输出完整版本信息，避免用户打开旧版
  logger.info('main', `FocusLink version: ${APP_VERSION}`, {
    commit: APP_COMMIT,
    buildTime: APP_BUILD_TIME,
    releaseDir: APP_RELEASE_DIR,
    electronVersion: app.getVersion(),
    isDev,
  });
  console.log(`FocusLink version: ${APP_VERSION}`);
  console.log(`commit: ${APP_COMMIT}`);
  console.log(`buildTime: ${APP_BUILD_TIME}`);
  console.log(`releaseDir: ${APP_RELEASE_DIR}`);

  initDatabase();
  migrateLegacyLoopbackAccountConnection();
  warmTimerCommandPath();

  let settings = getSettings();
  const didaSourceMigrationKey = 'migration.taskSourceDidaV060';
  const didaSourceMigrationDone = getSetting(didaSourceMigrationKey) === '1';
  if (!didaSourceMigrationDone) {
    try {
      const target = resolveDidaExecTarget(settings.ticktickCli.executable);
      const didaInstalled = target.kind !== 'path-command' || fs.existsSync(target.executablePath);
      if (
        shouldAutoSelectDidaTaskSource({
          migrationDone: didaSourceMigrationDone,
          didaInstalled,
          taskSource: settings.taskSource,
        })
      ) {
        settings = updateSettings({ taskSource: 'ticktick-cli' });
        logger.info('main', 'selected dida CLI as the default task source', {
          executablePath: target.executablePath,
        });
      }
      if (didaInstalled) {
        setSetting(didaSourceMigrationKey, '1');
      }
    } catch (error) {
      logger.warn('main', 'dida default source detection deferred', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  localTimer = new TimerManager({
    idleAutoPauseSeconds: settings.idleAutoPauseSeconds,
    getIdleSeconds: () => powerMonitor.getSystemIdleTime(),
  });
  timer = new FocusTimerController(localTimer);
  timer.setSegmentBehavior(settings.segmentBehavior);
  automationService = startAutomationService(timer);
  // 安装版自带 focuslink 命令：写一层转发别名，装完即可在任意目录使用。
  ensureCliAlias(path.dirname(app.getPath('exe')));
  // 隔离实例（UI 冒烟、并行开发）与已安装实例共用 127.0.0.1:18770 时会 EADDRINUSE，
  // 旧行为还会把整个进程带崩。只读冒烟不需要业务 API，用显式开关跳过监听。
  if (process.env['FOXLINK_DISABLE_BUSINESS_API'] === '1') {
    logger.info('main', 'business API disabled by FOXLINK_DISABLE_BUSINESS_API');
  } else {
    foxlinkBusinessApi = startFoxlinkBusinessApi(timer, automationService, {
      automationDirectory: path.join(app.getPath('userData'), 'automation'),
    });
  }

  mainWindow = createMainWindow();

  /* 预热小窗：**不要把「第一次创建小窗」的成本留给用户点击那一刻。**
     实测（2026-09-12）：点「开始专注」会触发 autoShowOnFocusStart，而小窗此前是惰性创建，
     首次 showMiniWindow 耗时 21.33ms（`lazilyCreated: true`），之后每次只有 1.5ms。
     这 21ms 正好落在用户点击后那一帧上，也是长期被感受为「点开始会卡一下」的成因之一。
     这里在启动时把它建好并保持隐藏；真正显示时只走 show/setAlwaysOnTop（约 1.5ms）。
     构造函数本身不做显示，所以对用户不可见、不改变任何既有交互。 */
  try {
    const warmStarted = process.hrtime.bigint();
    // 必须把结果赋给模块级 miniWindow，否则 showMiniWindow 仍会认为「还没建」而再建一次
    // （第一次实测就是这样：建了但没接上，lazilyCreated 依然是 true）。
    miniWindow = createMiniWindow();
    if (miniWindow.isVisible()) {
      miniWindow.hide();
      logger.warn('main', 'pre-warmed mini window was visible; hidden again');
    }
    const warmMs = Number(process.hrtime.bigint() - warmStarted) / 1e6;
    logger.info('main', 'mini window pre-warmed at startup', { ms: Number(warmMs.toFixed(2)) });

    /* 这里曾再往前一步：启动时用 `showInactive()` 真的显示一次小窗、`did-finish-load` 后
       立刻隐藏，把「首次显示」的 106ms 也挪到启动。**已回退**，理由如下：
         · 收益只有 6.9ms（首次 start 往返 25.3 → 21.8ms），
         · 代价是预热期间小窗要真实可见 106ms，若 `did-finish-load` 触发偏晚就会闪一下；
         · 而且预热用的 mini 页面启动后会一直留在目标列表里（窗口 hidden，但渲染进程常驻）。
       宁可保留一个 6.9ms 的首次显示成本，也不接受「可能闪现一个小窗」的风险。 */
  } catch (error) {
    miniWindow = null;
    logger.warn('main', 'mini window pre-warm skipped', { error: String(error) });
  }

  // 设置 IPC，传入按域分流的 onSettingsChanged 回调
  registerIpc(timer, mainWindow, (domains, s) => {
    if (!timer) return;
    // 计时行为变更
    if (domains.includes('general')) {
      timer.setSegmentBehavior(s.segmentBehavior);
      localTimer?.setIdleAutoPauseSeconds(s.idleAutoPauseSeconds);
    }
    if (domains.includes('deviceSync')) {
      timer.reloadConfiguration();
      // 端点可能刚被改过：按新端点重新解析系统代理（Clash 等 fake-ip 环境必需）。
      void installDeviceSyncProxy(s.deviceSync.endpoint);
      void runAutomaticDeviceSync().catch((error) => {
        logger.warn('deviceSync', 'cloud sync after settings change failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    // 只有快捷键域变更才重新注册 - 主题/小窗/任务来源变更不再触发快捷键重注册
    if (domains.includes('hotkeys')) {
      unregisterAll();
      const results = registerAllHotkeys(s);
      broadcastResults(getAllWindows(), results);
    }
    // 开机自启
    if (domains.includes('general') || domains.includes('deviceSync')) {
      app.setLoginItemSettings(
        getLoginItemSettings(
          shouldRunDeviceSyncAtLogin({
            autoStart: s.autoStart,
            syncEnabled: s.deviceSync.enabled,
            autoSync: s.deviceSync.autoSync,
          }),
        ),
      );
    }
    // Tray actions do not depend on mutable settings. Recreating it leaked the previous timer
    // listener and multiplied native menu rebuilds on every tick, so keep the single tray alive.
  });

  // 崩溃恢复
  timer.recover();

  // 启动时自动处理积压的同步队列（迁移重置的失败项等）
  void runPending()
    .then((result) => {
      if (result.processed > 0) {
        logger.info('sync', 'startup sync completed', result);
      }
    })
    .catch((err) => {
      logger.warn('sync', 'startup sync failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });

  // 设备同步、实时专注都走 Node 全局 fetch（undici），而 undici 不读 Windows 系统代理。
  // Clash 开 fake-ip 时同步域名会被解析成保留网段，直连必失败，因此必须在第一次同步前
  // 按 Chromium 的代理解析结果把 undici 接到同一个代理上（只跟随，不改用户的代理设置）。
  await installDeviceSyncProxy();

  void runAutomaticDeviceSync().catch((error) => {
    logger.warn('deviceSync', 'startup sync failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  });

  // 启动后立即检查，并持续探测番茄 Todo：用户晚于 FocusLink 启动客户端时也能自动补传。
  //
  // 2026-10-13 起自动写入默认关闭，这里也必须一起关：否则旧队列里的待传意图会在用户
  // 没批准的情况下被后台补传。手动上传（界面按钮 / IPC `tomatodo:upload-pending`）不受影响。
  const TOMATODO_UPLOAD_INTERVAL_MS = 20_000;
  let tomatodoUploadInFlight = false;
  const runTomatodoPendingUpload = () => {
    if (tomatodoUploadInFlight) return;
    if (!shouldAutoSyncTomatodoSession(getSettings().tomatodo)) return;
    const pending = getPendingTomatodoCount();
    if (pending === 0) return;
    tomatodoUploadInFlight = true;
    void uploadPendingTomatodoRecords()
      .then((result) => {
        if (result.uploaded > 0) {
          logger.info('tomatodoSync', 'periodic pending upload', result);
        }
      })
      .catch((err) => {
        logger.warn('tomatodoSync', 'periodic upload failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        tomatodoUploadInFlight = false;
      });
  };
  runTomatodoPendingUpload();
  setInterval(runTomatodoPendingUpload, TOMATODO_UPLOAD_INTERVAL_MS);

  const DEVICE_SYNC_INTERVAL_MS = 60_000;
  const deviceSyncInterval = setInterval(() => {
    void runAutomaticDeviceSync().catch((error) => {
      logger.warn('deviceSync', 'periodic sync failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }, DEVICE_SYNC_INTERVAL_MS);
  deviceSyncInterval.unref?.();

  // 专注小窗 IPC 控制
  ipcMain.on('mini:show', () => showMiniWindow());
  ipcMain.on('mini:hide', () => hideMiniWindow());
  ipcMain.on('mini:toggle', () => toggleMiniWindow());
  ipcMain.handle('mini:bring-to-front', () => bringMiniWindowToFront());
  ipcMain.on('mini:collapse', () => collapseMiniWindow());
  ipcMain.on('mini:expand', () => expandMiniWindow());
  ipcMain.on('mini:reset', () => resetMiniWindow());
  ipcMain.handle('mini:get-config', () => getSettings().miniWindow);
  // 设置变化时实时应用透明度
  ipcMain.on('mini:set-opacity', (_e, opacity: number) => {
    if (miniWindow && !miniWindow.isDestroyed()) {
      miniWindow.setOpacity(Math.max(0.6, Math.min(1.0, opacity)));
    }
  });

  // 托盘 + 快捷键 + snapshot 推送
  mainWindow.once('ready-to-show', () => {
    ensureTrayAndHotkeys();
    if (settings.showMiniOnStart) {
      showMiniWindow();
    }
  });
  if (mainWindow.webContents.isLoading() === false) {
    ensureTrayAndHotkeys();
  }

  app.setLoginItemSettings(
    getLoginItemSettings(
      shouldRunDeviceSyncAtLogin({
        autoStart: settings.autoStart,
        syncEnabled: settings.deviceSync.enabled,
        autoSync: settings.deviceSync.autoSync,
      }),
    ),
  );

  // 电源事件
  powerMonitor.on('suspend', () => {
    logger.info('main', 'system suspend');
  });
  powerMonitor.on('resume', () => {
    logger.info('main', 'system resume');
    timer?.reconnect();
    void runAutomaticDeviceSync().catch((error) => {
      logger.warn('deviceSync', 'resume sync failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });

  app.on('activate', () => {
    /* 与 second-instance 走同一条呈现路径，避免两处各自演化出不同的可见性语义。 */
    presentMainWindow('activate', true);
  });
});

// 关闭主窗口后保留托盘，不退出
app.on('window-all-closed', () => {
  if (process.platform === 'darwin') {
    // macOS 不退出
  }
  // Windows/Linux 关闭窗口后保留托盘
});

// 真正退出（点托盘"退出"时 isQuitting=true）
app.on('before-quit', (e) => {
  if (isQuitting) return;
  e.preventDefault();
  isQuitting = true;
  logger.info('main', 'before-quit: persisting & cleaning up');
  void (async () => {
    try {
      timer?.dispose();
    } catch (err) {
      logger.error('main', 'timer dispose error', err);
    }

    const pending = [...autoSyncInFlight];
    if (pending.length > 0) {
      logger.info('main', 'before-quit: waiting for sync handoff', { count: pending.length });
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
      ]);
    }
    snapshotUnsubscribe?.();
    snapshotUnsubscribe = null;
    runtimeUiInitialized = false;
    destroyTray();
    unregisterAll();
    await foxlinkBusinessApi?.close();
    foxlinkBusinessApi = null;
    automationService?.dispose();
    automationService = null;
    closeDatabase();
    app.exit(0);
  })();
});

process.on('uncaughtException', (err) => {
  logger.error('main', 'uncaughtException', err);
});
process.on('unhandledRejection', (reason) => {
  logger.error('main', 'unhandledRejection', reason);
});
