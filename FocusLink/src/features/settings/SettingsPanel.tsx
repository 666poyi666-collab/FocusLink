// 设置页 - 紧凑分组列表：左侧分组导航 + 右侧连续行列表。
// FocusLink 只有一套视觉语言；外观只切换 light/dark/system。
// 强调色贯穿全部界面与专注状态；暂停保持红色。
// - 开关统一 42×24px，关闭态有清楚边界，disabled 可识别；
// - 语义标签：已同步/未同步/同步失败仅用于同步队列；
//   番茄 To-do 使用「已写入本地/等待同步确认/上传已确认/历史已停止重试」。
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../../app/store';
import { ipcErrorMessage } from '../../app/ipcError';
import {
  resolveTaskWorkspaceAppearance,
  type AppSettings,
  type TaskWorkspaceAppearance,
} from '@shared/types';
import type {
  DeviceSyncManagedDevice,
  DeviceSyncStatus,
  TomatodoBridgeStatus,
} from '@shared/ipc/api';
import { APP_DISPLAY_VERSION } from '@shared/version';
import { resolveFontProfile, resolveTimerStyle } from '@shared/theme';
import { groupManagedDevices } from '@shared/deviceRosterPolicy';
import { motion } from 'framer-motion';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { Icon } from '../../ui/Icon';
import { TimerDial } from '../focus/TimerDial';
import {
  createDeviceSyncHealthObservation,
  createPairingQrMatrix,
  formatDeviceSyncCountdown,
  observeDeviceSyncHealth,
  presentDeviceSyncHealth,
  presentLocalDevicePresence,
  presentManagedDeviceLastActive,
  presentManagedDevicePlatform,
  presentManagedDevicePresence,
  presentTomatodoQueue,
  presentTomatodoBridgeStatus,
  recordDeviceSyncAttempt,
  type DevicePresence,
  type DeviceSyncHealthObservation,
  type DeviceSyncHealthPresentation,
  type SettingsStatusFact,
} from './deviceSyncStatusPresentation';
import '../../styles/settings-motion.css';

const HOTKEY_LABELS: Record<keyof AppSettings['hotkeys'], string> = {
  toggleTimer: '开始 / 暂停 / 继续',
  stopTimer: '结束当前专注',
  toggleWindow: '打开 / 隐藏主窗口',
  linkTask: '快速关联任务',
  toggleMiniWindow: '显示 / 隐藏专注小窗',
};

/**
 * 分组按「用户此刻在想什么」划分，而不是按实现模块。
 *
 * 旧结构把外观、字体、小窗、快捷键、开机自启、关于全都堆进「界面与体验」，
 * 而这两件事用户是一起想的。
 */
const TABS = [
  { id: 'appearance', label: '外观', icon: Icon.Palette },
  { id: 'focus', label: '专注', icon: Icon.Timer },
  { id: 'hotkeys', label: '快捷键', icon: Icon.Keyboard },
  { id: 'integrations', label: '连接与同步', icon: Icon.Link },
  { id: 'devices', label: '跨设备', icon: Icon.Cloud },
  { id: 'system', label: '系统', icon: Icon.Settings },
] as const;

type SettingsTabId = (typeof TABS)[number]['id'];

/** 需要实时状态轮询的分组：番茄连接、跨设备状态都在这两页。 */
const LIVE_STATUS_TABS: ReadonlySet<string> = new Set<SettingsTabId>(['integrations', 'devices']);

type SettingsSection = {
  id: string;
  tab: SettingsTabId;
  title: string;
  desc?: string;
  /** 搜索用的额外词条：同义词、英文名、以及分区内具体条目的名字。 */
  keywords: string;
  render: () => React.ReactNode;
};

const FOCUS_COLOR_OPTIONS = [
  { id: 'emerald', label: '翡翠', color: '#0e9f6e' },
  { id: 'cobalt', label: '钴蓝', color: '#2367c4' },
  { id: 'violet', label: '鸢尾', color: '#7149bc' },
  { id: 'amber', label: '琥珀', color: '#bb7718' },
  { id: 'graphite', label: '石墨', color: '#434c58' },
] as const;

const TASK_WORKSPACE_PALETTE_OPTIONS: ReadonlyArray<{
  id: TaskWorkspaceAppearance['palette'];
  label: string;
}> = [
  { id: 'linear', label: '纯净白 · 蓝' },
  { id: 'rose', label: '高级粉 · 高对比' },
  { id: 'contrast', label: '锐利黑白' },
];

const FONT_PROFILE_OPTIONS = [
  {
    id: 'noto',
    label: '现代无衬线',
    sample: '待完成 · 时间仪器',
    note: '中性清晰，适合高密度信息',
  },
  {
    id: 'noto-serif',
    label: '思源宋体',
    sample: '纸上时间 · 专注复盘',
    note: '现代书卷',
  },
  {
    id: 'wenkai',
    label: '霞鹜文楷',
    sample: '待完成 · 时间仪器',
    note: '楷体骨架，温润而有书写感',
  },
  {
    id: 'zhisong',
    label: '霞鹜新致宋',
    sample: '待完成 · 时间仪器',
    note: '现代宋体，横细竖重且有编辑气质',
  },
  {
    id: 'marker',
    label: '霞鹜漫黑',
    sample: '待完成 · 时间仪器',
    note: '马克笔笔触，轻松而有鲜明个性',
  },
  {
    id: 'xihei',
    label: '霞鹜新晰黑',
    sample: '清醒专注 · 正线体',
    note: '正线细黑，横竖克制、骨架清楚，适合 Cloud 式清爽界面',
  },
  {
    id: 'smiley',
    label: '得意黑',
    sample: '时间正在发生 12:48',
    note: '倾斜窄体展示字，轮廓大胆，与常规黑体明显不同',
  },
  {
    id: 'kuaile',
    label: '站酷快乐体',
    sample: '今天专注 · 轻快前进',
    note: '活泼几何',
  },
] as const satisfies ReadonlyArray<{
  id: AppSettings['fontProfile'];
  label: string;
  sample: string;
  note: string;
}>;

const TIMER_STYLE_OPTIONS = [
  { id: 'standard', label: '标准等宽', note: 'JetBrains Mono · 沉稳仪器读数' },
  { id: 'flip', label: '翻页机械', note: '上下分片翻牌 · 中央转轴' },
  { id: 'pixel', label: '像素点阵', note: '实体格点 · 专注核心充能' },
  { id: 'thin', label: '高反差编辑', note: 'Bodoni 衬线 · 纤细排版' },
  { id: 'segment', label: '七段数码', note: '真实段码 · 工业仪表' },
  { id: 'counter', label: '滚筒计数器', note: '里程表滚筒 · 逐位垂直进位' },
  { id: 'analog', label: '指针表圈', note: '60 刻度表圈 · 秒针擒纵步进' },
  { id: 'vernier', label: '游标标尺', note: '滑动秒刻度带 · 线性擒纵' },
  { id: 'draft', label: '制图描线', note: '描边空心数字 · 网格与尺寸标注' },
] as const satisfies ReadonlyArray<{
  id: AppSettings['timerStyle'];
  label: string;
  note: string;
}>;

/* 计时仪表预览：9 台真实 TimerDial 常驻在「外观 → 计时仪表」，props 恒定。
   每台都是数百个节点的仪器，而 TimerDial 本身没有 memo；不把预览单独 memo 的话，
   设置页任何一次 setState（挂载期 4 个 IPC 回包、配对倒计时、搜索输入）都会把 9 台
   仪器整体重算一遍。这里只固定 props 并 memo，渲染结果与原内联写法完全一致。 */
const InstrumentPreview = memo(function InstrumentPreview({
  style,
}: {
  style: AppSettings['timerStyle'];
}) {
  return <TimerDial ms={25 * 60_000 + 16_000} state="running" style={style} coreRatio={0.62} />;
});

type HotkeyKey = keyof AppSettings['hotkeys'];
type HotkeyRegistrationStatus = {
  registered: Partial<Record<HotkeyKey, { action: HotkeyKey; accelerator: string }>>;
  failed: Array<{ key: HotkeyKey; accelerator: string; success: boolean; error?: string }>;
};
type HotkeyBadgeState = {
  label: string;
  tone: 'ok' | 'warn' | 'error' | 'unknown';
  title?: string;
};
type DeviceSyncBusyAction = 'revoke' | 'logout' | 'pair-code' | null;
type SettingsNoticeTone = 'success' | 'error' | 'info';
type SettingsNotice = { tone: SettingsNoticeTone; text: string };
/** 「账本条数」只读取前 1000 条会话：够覆盖真实账本，又不会把整库拉进设置页。 */
const DEVICE_LEDGER_SAMPLE_LIMIT = 1_000;

export function SettingsPanel() {
  /* 按字段订阅：整仓订阅会让计时器每秒 tick、toast、同步队列写入都重渲染整个设置页
     （含下面 9 台计时仪表预览）。这里只取真正用到的三个字段，行为不变。 */
  const settings = useStore((state) => state.settings);
  const setSettings = useStore((state) => state.setSettings);
  const addToast = useStore((state) => state.addToast);
  const [capturing, setCapturing] = useState<keyof AppSettings['hotkeys'] | null>(null);
  // captureKey 清理函数 ref：组件卸载时若仍在捕获，需移除全局监听
  const captureCleanupRef = useRef<(() => void) | null>(null);

  /* 9 台真实仪表同步挂载会把设置页首帧变成 300ms 级长任务。先渲染等高空壳，
     浏览器空闲（最多 900ms）后再补真机，布局不跳动，首帧立刻可交互。 */
  const [instrumentPreviewsReady, setInstrumentPreviewsReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let idleHandle: number | null = null;
    let timeoutHandle: number | null = null;
    const show = () => {
      if (!cancelled) setInstrumentPreviewsReady(true);
    };
    if (typeof window.requestIdleCallback === 'function') {
      idleHandle = window.requestIdleCallback(show, { timeout: 900 });
    } else {
      timeoutHandle = window.setTimeout(show, 160);
    }
    return () => {
      cancelled = true;
      if (idleHandle !== null) window.cancelIdleCallback(idleHandle);
      if (timeoutHandle !== null) window.clearTimeout(timeoutHandle);
    };
  }, []);

  // 组件卸载时清理 captureKey 的全局监听，防止泄漏
  useEffect(() => {
    return () => {
      if (captureCleanupRef.current) {
        captureCleanupRef.current();
        captureCleanupRef.current = null;
      }
    };
  }, []);
  const [activeTab, setActiveTab] = useState<SettingsTabId>('appearance');
  const [search, setSearch] = useState('');
  const [hotkeyStatus, setHotkeyStatus] = useState<HotkeyRegistrationStatus | null>(null);
  const [tomatodoPending, setTomatodoPending] = useState<number>(0);
  const [tomatodoExpired, setTomatodoExpired] = useState<number>(0);
  const [tomatodoPendingError, setTomatodoPendingError] = useState<string | null>(null);
  const [tomatodoBridge, setTomatodoBridge] = useState<TomatodoBridgeStatus | null>(null);
  const [tomatodoUploading, setTomatodoUploading] = useState(false);
  const [tomatodoRefreshing, setTomatodoRefreshing] = useState(false);
  const [deviceSyncStatus, setDeviceSyncStatus] = useState<DeviceSyncStatus | null>(null);
  const [deviceSyncBusyAction, setDeviceSyncBusyAction] = useState<DeviceSyncBusyAction>(null);
  const deviceSyncSaving = deviceSyncBusyAction !== null;
  const [deviceSyncRunning, setDeviceSyncRunning] = useState(false);
  const [managedDevices, setManagedDevices] = useState<DeviceSyncManagedDevice[]>([]);
  const [deviceRosterError, setDeviceRosterError] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<DeviceSyncManagedDevice | null>(null);
  const [devicePairingOffer, setDevicePairingOffer] = useState<{
    code: string;
    expiresAt: number;
  } | null>(null);
  const [devicePairingRemaining, setDevicePairingRemaining] = useState(0);
  const [devicePairingCopied, setDevicePairingCopied] = useState(false);
  const [devicePairingNotice, setDevicePairingNotice] = useState<string | null>(null);
  const [deviceSyncNotice, setDeviceSyncNotice] = useState<SettingsNotice | null>(null);
  const [devicePairingPollTick, setDevicePairingPollTick] = useState(0);
  const [deviceSyncHealth, setDeviceSyncHealth] = useState<DeviceSyncHealthObservation>(
    createDeviceSyncHealthObservation,
  );
  const deviceSyncHealthRef = useRef<DeviceSyncHealthObservation>(
    createDeviceSyncHealthObservation(),
  );
  const deviceHealthLoadedRef = useRef(false);
  const [ledgerCount, setLedgerCount] = useState<number | null>(null);
  const [ledgerCountCapped, setLedgerCountCapped] = useState(false);
  const [ledgerCountLoading, setLedgerCountLoading] = useState(false);
  const [devicesNow, setDevicesNow] = useState(() => Date.now());
  const devicePairingAutoOfferAttemptedRef = useRef(false);
  useEffect(() => {
    if (!devicePairingOffer) {
      setDevicePairingRemaining(0);
      setDevicePairingCopied(false);
      return;
    }
    const update = () => {
      const remaining = Math.max(0, Math.ceil((devicePairingOffer.expiresAt - Date.now()) / 1_000));
      setDevicePairingRemaining(remaining);
      if (remaining === 0) {
        setDevicePairingOffer(null);
        devicePairingAutoOfferAttemptedRef.current = false;
      }
    };
    update();
    const timer = window.setInterval(update, 1_000);
    return () => window.clearInterval(timer);
  }, [devicePairingOffer]);
  // 配对倒计时和同步健康的重试倒计时都按秒走；只在跨设备页开启，离开即清理。
  useEffect(() => {
    if (activeTab !== 'devices') return;
    setDevicesNow(Date.now());
    const timer = window.setInterval(() => setDevicesNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [activeTab]);
  // 账本条数只在打开跨设备页时取一次，不参与 5 秒状态轮询。
  useEffect(() => {
    if (activeTab !== 'devices') return;
    void refreshLedgerCount();
  }, [activeTab]);
  /* 挂载期的 4 次状态查询挪到首帧之后的空闲时段。
     它们各自 await 一次 IPC，回包会各触发一次整页重渲染 —— 这正是设置页首访
     「点击→主线程空闲」远大于「点击→两帧」的那一段。查询内容、顺序、失败处理全不变，
     变的只是**何时发起**：用户看到的第一帧不再被回包打断。
     requestIdleCallback 带 800ms 超时兜底，长时间不空闲时照常执行，不会丢状态。 */
  useEffect(() => {
    let cancelled = false;
    const loadLiveStatus = () => {
      if (cancelled) return;
      void refreshHotkeyStatus();
      void refreshTomatodoPending();
      void refreshTomatodoBridge();
      void refreshDeviceSyncStatus();
    };
    const handle =
      typeof window.requestIdleCallback === 'function'
        ? window.requestIdleCallback(loadLiveStatus, { timeout: 800 })
        : window.setTimeout(loadLiveStatus, 0);
    return () => {
      cancelled = true;
      if (typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(handle);
      else window.clearTimeout(handle);
    };
  }, []);

  // 搜索会把任意分组的状态条拉到眼前，因此搜索期间也必须保持轮询，
  // 否则搜出来的「同步队列」「番茄连接」显示的是进入设置页那一刻的旧状态。
  const needsLiveStatus = LIVE_STATUS_TABS.has(activeTab) || search.trim().length > 0;
  useEffect(() => {
    if (!needsLiveStatus) return;
    void refreshSyncState();
    const interval = setInterval(() => void refreshSyncState(), 5000);
    return () => clearInterval(interval);
    // refreshSyncState 读取当前渲染闭包；切换 Tab 时重建轮询即可。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsLiveStatus]);

  useEffect(() => {
    const unsub = window.focuslink.on('hotkey:registered', () => {
      refreshHotkeyStatus();
    });
    return () => unsub();
  }, []);

  const refreshLedgerCount = async () => {
    setLedgerCountLoading(true);
    try {
      const sessions = await window.focuslink.sessions.list(DEVICE_LEDGER_SAMPLE_LIMIT);
      setLedgerCount(sessions.length);
      setLedgerCountCapped(sessions.length >= DEVICE_LEDGER_SAMPLE_LIMIT);
    } catch {
      setLedgerCount(null);
      setLedgerCountCapped(false);
    } finally {
      setLedgerCountLoading(false);
    }
  };

  /**
   * lastSyncAt 每轮同步成功都会推进，running 只在轮询恰好撞上时可见。
   * 这里把每次采样折进同一条观察记录：成功清零、失败累加，并落盘到 localStorage，
   * 让「重试次数」跨设置页开关保持真实，而不是每次打开都归零。
   */
  const applyDeviceSyncHealthObservation = (status: DeviceSyncStatus, now = Date.now()) => {
    if (!deviceHealthLoadedRef.current) {
      deviceSyncHealthRef.current = readStoredDeviceSyncHealth(status.deviceId);
      deviceHealthLoadedRef.current = true;
    }
    const next = observeDeviceSyncHealth(deviceSyncHealthRef.current, status, now);
    if (next === deviceSyncHealthRef.current) return;
    deviceSyncHealthRef.current = next;
    writeStoredDeviceSyncHealth(status.deviceId, next);
    setDeviceSyncHealth(next);
  };

  const noteDeviceSyncAttempt = (outcome: { succeeded: boolean; errorCode?: string | null }) => {
    const next = recordDeviceSyncAttempt(deviceSyncHealthRef.current, outcome);
    deviceSyncHealthRef.current = next;
    if (deviceSyncStatus) writeStoredDeviceSyncHealth(deviceSyncStatus.deviceId, next);
    setDeviceSyncHealth(next);
  };

  const refreshHotkeyStatus = async () => {
    try {
      const status = await window.focuslink.hotkey.status();
      setHotkeyStatus(status as HotkeyRegistrationStatus);
    } catch {
      setHotkeyStatus(null);
    }
  };

  const refreshTomatodoPending = async () => {
    try {
      const summary = await window.focuslink.tomatodo.pendingSummary();
      setTomatodoPending(summary.uploadable);
      setTomatodoExpired(summary.expired);
      setTomatodoPendingError(null);
    } catch (error) {
      setTomatodoPendingError(error instanceof Error ? error.message : String(error));
    }
  };

  const refreshTomatodoBridge = async () => {
    try {
      setTomatodoBridge(await window.focuslink.tomatodo.bridgeStatus());
    } catch (error) {
      setTomatodoBridge({
        state: 'launch-failed',
        connected: false,
        running: false,
        installed: true,
        launched: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleRefreshTomatodoStatus = async () => {
    setTomatodoRefreshing(true);
    try {
      await Promise.all([refreshTomatodoPending(), refreshTomatodoBridge()]);
    } finally {
      setTomatodoRefreshing(false);
    }
  };

  const refreshDeviceSyncStatus = async () => {
    try {
      const status = await window.focuslink.deviceSync.status();
      setDeviceSyncStatus(status);
      applyDeviceSyncHealthObservation(status);
      if (status.signedIn) {
        try {
          setManagedDevices(await window.focuslink.deviceSync.listDevices());
          setDeviceRosterError(false);
        } catch {
          // 设备列表走云端；离线时拿不到列表，不能把「没读到」显示成「0 台设备」。
          setManagedDevices([]);
          setDeviceRosterError(true);
        }
      } else {
        setManagedDevices([]);
        setDeviceRosterError(false);
      }
    } catch {
      setDeviceSyncStatus((current) =>
        current
          ? {
              ...current,
              running: false,
              lastError: 'sync_failed',
            }
          : null,
      );
    }
  };

  const handleRevokeDevice = (device: DeviceSyncManagedDevice) => {
    if (device.deviceId === deviceSyncStatus?.deviceId) {
      setDeviceSyncNotice({
        tone: 'info',
        text: '当前设备不能删除；如需离开同步，请用「退出此设备同步」。',
      });
      return;
    }
    // 原生 window.confirm 在打包 Electron 里会阻塞 renderer（与任务页同一问题），改走应用内弹窗。
    setRevokeTarget(device);
  };

  const performRevokeDevice = async (device: DeviceSyncManagedDevice) => {
    setDeviceSyncBusyAction('revoke');
    try {
      await window.focuslink.deviceSync.revokeDevice(device.deviceId);
      setManagedDevices((current) => current.filter((item) => item.deviceId !== device.deviceId));
      setDeviceSyncNotice({ tone: 'success', text: '设备已删除，后续同步已停止。' });
    } catch (error) {
      setDeviceSyncNotice({ tone: 'error', text: `删除设备失败：${ipcErrorMessage(error)}` });
    } finally {
      setDeviceSyncBusyAction(null);
    }
  };

  const refreshSyncState = async () => {
    await Promise.all([
      refreshTomatodoPending(),
      refreshTomatodoBridge(),
      refreshDeviceSyncStatus(),
    ]);
  };

  const handleDeviceSyncLogout = async () => {
    setDeviceSyncBusyAction('logout');
    try {
      setDeviceSyncStatus(await window.focuslink.deviceSync.logout());
      setDevicePairingOffer(null);
      setDevicePairingNotice(null);
      devicePairingAutoOfferAttemptedRef.current = false;
      setSettings(await window.focuslink.settings.get());
      setDeviceSyncNotice({ tone: 'success', text: '这台设备已退出同步；本机记录仍保留。' });
    } catch (error) {
      setDeviceSyncNotice({ tone: 'error', text: `退出失败：${ipcErrorMessage(error)}` });
    } finally {
      setDeviceSyncBusyAction(null);
    }
  };

  const handleCreateDevicePairingCode = async () => {
    setDeviceSyncBusyAction('pair-code');
    setDevicePairingNotice(null);
    try {
      const offer = await window.focuslink.deviceSync.createPairingCode();
      setDevicePairingOffer(offer);
      setDeviceSyncNotice(null);
    } catch (error) {
      setDevicePairingNotice(`生成配对码失败：${ipcErrorMessage(error)}`);
    } finally {
      setDeviceSyncBusyAction(null);
    }
  };

  useEffect(() => {
    if (
      activeTab !== 'devices' ||
      devicePairingOffer ||
      deviceSyncSaving ||
      devicePairingAutoOfferAttemptedRef.current
    )
      return;
    devicePairingAutoOfferAttemptedRef.current = true;
    void handleCreateDevicePairingCode();
    // The handler is stable for the lifetime of this settings panel; the effect only gates
    // the first roster view so a transient failover error cannot create a retry loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, devicePairingOffer, deviceSyncSaving, deviceSyncStatus?.signedIn]);

  useEffect(() => {
    if (
      activeTab !== 'devices' ||
      deviceSyncStatus?.signedIn ||
      !devicePairingOffer ||
      devicePairingOffer.expiresAt <= Date.now() ||
      deviceSyncSaving
    )
      return;
    let disposed = false;
    const timer = window.setTimeout(() => {
      void window.focuslink.deviceSync
        .pollPairingCode()
        .then(async (result) => {
          if (disposed) return;
          if (result.status === 'pending') {
            setDevicePairingPollTick((current) => current + 1);
            return;
          }
          setDeviceSyncStatus(result.result.status);
          applyDeviceSyncHealthObservation(result.result.status);
          setSettings(await window.focuslink.settings.get());
          setDevicePairingOffer(null);
          setDeviceSyncNotice({
            tone: result.result.syncError ? 'info' : 'success',
            text: result.result.syncError
              ? '两台设备已配对，网络恢复后会继续同步。'
              : '两台设备已配对，本机已加入多端同步。',
          });
        })
        .catch((error) => {
          if (disposed) return;
          setDevicePairingOffer(null);
          devicePairingAutoOfferAttemptedRef.current = false;
          setDevicePairingNotice(`配对等待失败：${ipcErrorMessage(error)}`);
        });
    }, 1_500);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [
    activeTab,
    devicePairingOffer,
    devicePairingPollTick,
    deviceSyncSaving,
    deviceSyncStatus?.signedIn,
    setSettings,
  ]);

  const handleRunDeviceSync = async () => {
    setDeviceSyncRunning(true);
    setDeviceSyncNotice(null);
    try {
      const result = await window.focuslink.deviceSync.syncNow();
      await refreshDeviceSyncStatus();
      noteDeviceSyncAttempt({ succeeded: true });
      if (result.unresolvedConflicts > 0 || result.rejected > 0) {
        setDeviceSyncNotice({
          tone: 'error',
          text: `同步未完全收敛：${result.unresolvedConflicts} 个冲突待处理，${result.rejected} 个被拒绝`,
        });
      } else {
        setDeviceSyncNotice({
          tone: 'success',
          text: `同步完成：上传 ${result.pushed}，导入 ${result.imported}`,
        });
      }
    } catch (error) {
      noteDeviceSyncAttempt({ succeeded: false, errorCode: 'sync_failed' });
      setDeviceSyncNotice({ tone: 'error', text: `同步失败：${ipcErrorMessage(error)}` });
      await refreshDeviceSyncStatus();
    } finally {
      setDeviceSyncRunning(false);
    }
  };

  const handleUploadPending = async () => {
    setTomatodoUploading(true);
    try {
      let bridge = await window.focuslink.tomatodo.bridgeStatus();
      setTomatodoBridge(bridge);

      if (bridge.state === 'restart-required') {
        addToast('请先完全退出番茄 To-do，再点击“连接并上传”', 'info');
        return;
      }

      if (!bridge.connected) {
        if (!bridge.installed) {
          addToast('未找到番茄 To-do，请先安装或检查安装位置', 'error');
          return;
        }
        bridge = await window.focuslink.tomatodo.ensureBridge();
        setTomatodoBridge(bridge);
        if (!bridge.connected) {
          const message =
            bridge.state === 'restart-required'
              ? '请完全退出番茄 To-do 后再点击“连接并上传”'
              : bridge.error || '番茄 To-do 连接尚未就绪，请稍后重试';
          addToast(message, bridge.state === 'restart-required' ? 'info' : 'error');
          return;
        }
      }

      const result = await window.focuslink.tomatodo.uploadPending();
      if (result.uploaded > 0) {
        addToast(
          `番茄 To-do 上传已确认：${result.uploaded} 条记录${result.expired > 0 ? `；${result.expired} 条历史已停止重试` : ''}`,
          'success',
        );
      } else if (result.expired > 0 && result.failed === 0) {
        addToast(`${result.expired} 条历史记录超过 7 天，已保留本机并停止重试`, 'info');
      } else if (result.error) {
        addToast(result.error, 'info');
      } else {
        addToast('没有待上传的记录', 'info');
      }
      await Promise.all([refreshTomatodoPending(), refreshTomatodoBridge()]);
    } catch (e) {
      addToast('上传失败：' + (e as Error).message, 'error');
    } finally {
      setTomatodoUploading(false);
    }
  };

  // 文本输入专用更新：乐观更新但延迟持久化（防抖），避免每次按键都 IPC + 磁盘写
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSettingsRef = useRef<Partial<AppSettings> | null>(null);
  const settingsWriteSeqRef = useRef(0);

  // 切页/关闭设置页时也要提交最后一次输入，不能因为清理 timer 静默丢掉 CLI 路径。
  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      const pending = pendingSettingsRef.current;
      pendingSettingsRef.current = null;
      if (pending) void window.focuslink.settings.set(pending).catch(() => undefined);
    };
  }, []);

  if (!settings) return null;

  const persistDebouncedSettings = async () => {
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = null;
    const pendingPartial = pendingSettingsRef.current;
    pendingSettingsRef.current = null;
    if (!pendingPartial) return;
    const seq = ++settingsWriteSeqRef.current;
    try {
      const next = await window.focuslink.settings.set(pendingPartial);
      if (seq === settingsWriteSeqRef.current) setSettings(next);
    } catch {
      pendingSettingsRef.current = pendingPartial;
      addToast('设置保存失败，离开前请重试', 'error');
    }
  };

  // 只向主进程发送实际变更的字段；主进程基于最新设置深合并，避免覆盖小窗等外部更新。
  const update = async (partial: Partial<AppSettings>) => {
    const pendingPartial = pendingSettingsRef.current;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = null;
    pendingSettingsRef.current = null;
    const writePartial = { ...(pendingPartial ?? {}), ...partial };
    const current = useStore.getState().settings ?? settings;
    const optimistic = { ...current, ...writePartial };
    setSettings(optimistic); // 立即更新 UI，避免文本输入卡顿
    const seq = ++settingsWriteSeqRef.current;
    try {
      const next = await window.focuslink.settings.set(writePartial);
      if (seq === settingsWriteSeqRef.current) setSettings(next); // 用服务端返回的真实值校正
    } catch {
      const latest = await window.focuslink.settings.get().catch(() => current);
      if (seq === settingsWriteSeqRef.current) setSettings(latest);
      addToast('设置保存失败，请重试', 'error');
    }
  };

  // 任务页外观：只写任务页分支，整对象提交避免乐观合并丢字段。
  const taskAppearance = resolveTaskWorkspaceAppearance(settings.taskWorkspaceAppearance);
  const updateTaskAppearance = (patch: Partial<TaskWorkspaceAppearance>) => {
    void update({ taskWorkspaceAppearance: { ...taskAppearance, ...patch } });
  };

  const updateDebounced = (partial: Partial<AppSettings>) => {
    const current = useStore.getState().settings ?? settings;
    const optimistic = { ...current, ...partial };
    setSettings(optimistic);
    pendingSettingsRef.current = { ...(pendingSettingsRef.current ?? {}), ...partial };
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      void persistDebouncedSettings();
    }, 400);
  };

  const captureKey = (key: keyof AppSettings['hotkeys']) => {
    setCapturing(key);
    const handler = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setCapturing(null);
        cleanup();
        return;
      }
      const parts: string[] = [];
      if (e.ctrlKey || e.metaKey) parts.push('CommandOrControl');
      if (e.altKey) parts.push('Alt');
      if (e.shiftKey) parts.push('Shift');
      const keyName = normalizeKey(e.key);
      if (keyName) parts.push(keyName);
      if (parts.length >= 2) {
        applyHotkey(key, parts.join('+'));
        cleanup();
      }
    };
    const cleanup = () => {
      window.removeEventListener('keydown', handler, true);
      setCapturing(null);
      captureCleanupRef.current = null;
    };
    // 若上次捕获未清理（理论上不会，但防御性处理）
    if (captureCleanupRef.current) {
      captureCleanupRef.current();
    }
    captureCleanupRef.current = cleanup;
    window.addEventListener('keydown', handler, true);
  };

  const applyHotkey = async (key: keyof AppSettings['hotkeys'], accelerator: string) => {
    try {
      // setHotkey 现在返回 { settings, registration }，注册失败会保留旧快捷键
      const res = await window.focuslink.settings.setHotkey(key, accelerator);
      setSettings(res.settings);
      await refreshHotkeyStatus();
      if (res.registration.success) {
        addToast(`已设置：${accelerator}`, 'success');
      } else {
        addToast(`快捷键注册失败：${accelerator}（可能被其他软件占用，已保留旧快捷键）`, 'error');
      }
    } catch (e) {
      addToast('设置失败：' + (e as Error).message, 'error');
    }
  };

  const resetHotkeys = async () => {
    const next = await window.focuslink.hotkey.resetDefaults();
    setSettings(next);
    await refreshHotkeyStatus();
    addToast('已恢复默认快捷键', 'success');
  };

  const bringMiniWindowToFront = async () => {
    try {
      const topmost = await window.focuslink.mini.bringToFront();
      addToast(
        topmost ? '专注小窗已置于最顶层' : '小窗层级未确认，请重试',
        topmost ? 'success' : 'error',
      );
    } catch (error) {
      addToast(`无法置顶专注小窗：${ipcErrorMessage(error)}`, 'error');
    }
  };

  const deviceHealth = presentDeviceSyncHealth(deviceSyncStatus, deviceSyncHealth, devicesNow);
  const localDevicePresence = presentLocalDevicePresence(deviceSyncStatus);
  const currentManagedDevice = deviceSyncStatus
    ? managedDevices.find((device) => device.deviceId === deviceSyncStatus.deviceId)
    : undefined;
  const localDeviceName = currentManagedDevice?.displayName ?? '这台电脑';
  const tomatodoBridgeFact = presentTomatodoBridgeStatus(tomatodoBridge);
  const tomatodoLocalFact: SettingsStatusFact = {
    label: '本机写入',
    value: '已开启',
    detail: '专注结束后先写入本机记录，桥接不可用时不会丢失',
    tone: 'success',
  };
  const tomatodoQueue = presentTomatodoQueue(
    tomatodoPending,
    tomatodoExpired,
    tomatodoPendingError,
  );
  const tomatodoPhoneFact: SettingsStatusFact = {
    label: '手机端显示',
    value: '需在番茄 To-do 核对',
    detail: '当前桥接没有手机端独立回读，上传确认不能代替手机投递确认',
    tone: 'neutral',
  };
  const tomatodoCanConnect =
    tomatodoBridge?.state === 'stopped' ||
    tomatodoBridge?.state === 'restart-required' ||
    tomatodoBridge?.state === 'launch-failed' ||
    tomatodoBridge?.state === 'launch-timeout';
  const tomatodoActionLabel = tomatodoBridge?.connected ? '立即上传' : '连接并上传';
  const tomatodoActionDisabled =
    tomatodoUploading ||
    tomatodoRefreshing ||
    !tomatodoBridge ||
    tomatodoBridge.state === 'not-installed' ||
    (!tomatodoBridge.connected && !tomatodoCanConnect);

  // ---- 分区注册表 ----------------------------------------------------------
  // 每个分区在这里定义且只定义一次：所属分组、搜索词条、内容渲染函数。
  // 旧结构把同一个 tab 的内容拆成 5 段 JSX 与别的 tab 交错排布，新增一个分区
  // 得在五处里挑一处插入，先后顺序也无从判断；注册表让数组顺序就是呈现顺序。
  const sections: SettingsSection[] = [
    {
      id: 'theme',
      tab: 'appearance',
      title: '外观',
      desc: '亮色优先设计；深色沿用同一套结构与状态语义。',
      keywords: '主题 模式 深色 夜间 黑暗 浅色 明亮 亮色 跟随系统 theme dark light',
      render: () => (
        <Row label="外观模式" desc="切换后主窗口与跟随主题的小窗会立即更新">
          <div className="settings-theme-choices">
            <ChoiceBtn
              active={settings.theme === 'light'}
              onClick={() => update({ theme: 'light' })}
            >
              <Icon.Sun size="xs" />
              明亮
            </ChoiceBtn>
            <ChoiceBtn active={settings.theme === 'dark'} onClick={() => update({ theme: 'dark' })}>
              <Icon.Moon size="xs" />
              深色
            </ChoiceBtn>
            <ChoiceBtn
              active={settings.theme === 'system'}
              onClick={() => update({ theme: 'system' })}
            >
              <Icon.Monitor size="xs" />
              跟随系统
            </ChoiceBtn>
          </div>
        </Row>
      ),
    },
    {
      id: 'visual',
      tab: 'appearance',
      title: '界面与读数',
      desc: '字体、强调色与计时读数各自独立选择；暂停始终使用红色语义。',
      keywords:
        '字体 界面字体 文楷 致宋 漫黑 晰黑 得意黑 思源宋体 站酷快乐体 无衬线 书卷 几何 强调色 主题色 配色 翡翠 钴蓝 鸢尾 琥珀 石墨 ' +
        '计时仪表 读数 样式 翻页 像素 七段 数码 衬线 font accent color timer style',
      render: () => (
        <div className="settings-visual-groups">
          <div className="settings-choice-group settings-choice-group-wide">
            <div className="settings-choice-heading">
              <strong>界面字体</strong>
              <span>应用于正文、任务与设置；计时数字保留各仪表自己的字形。</span>
            </div>
            <div className="font-profile-choices" aria-label="界面字体">
              {FONT_PROFILE_OPTIONS.map((profile) => (
                <button
                  key={profile.id}
                  type="button"
                  className={`font-profile-choice preview-${profile.id} ${resolveFontProfile(settings.fontProfile) === profile.id ? 'active' : ''}`}
                  onClick={() => update({ fontProfile: profile.id })}
                  aria-pressed={resolveFontProfile(settings.fontProfile) === profile.id}
                >
                  <span className="fp-name">{profile.label}</span>
                  <strong className="fp-sample">{profile.sample}</strong>
                  <span className="fp-note">{profile.note}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="settings-choice-group settings-choice-group-inline">
            <div className="settings-choice-heading">
              <strong>全局强调色</strong>
              <span>同步应用到导航、操作、选中态、统计、专注读数与时间之带。</span>
            </div>
            <div className="focus-color-choices" aria-label="专注强调色">
              {FOCUS_COLOR_OPTIONS.map((color) => (
                <button
                  key={color.id}
                  type="button"
                  className={`focus-color-swatch ${settings.focusColor === color.id ? 'active' : ''}`}
                  style={{ backgroundColor: color.color }}
                  onClick={() => update({ focusColor: color.id })}
                  aria-label={color.label}
                  aria-pressed={settings.focusColor === color.id}
                  title={color.label}
                />
              ))}
              <span className="focus-color-note">
                当前：{FOCUS_COLOR_OPTIONS.find((c) => c.id === settings.focusColor)?.label}
              </span>
            </div>
          </div>

          <div className="settings-choice-group settings-choice-group-wide">
            <div className="settings-choice-heading">
              <strong>计时仪表</strong>
              <span>只改变主计时读数；每种样式使用固定尺寸的真实预览。</span>
            </div>
            <div className="instrument-choices" aria-label="计时仪表样式">
              {TIMER_STYLE_OPTIONS.map((style) => (
                <button
                  key={style.id}
                  type="button"
                  className={`instrument-choice ${resolveTimerStyle(settings.timerStyle) === style.id ? 'active' : ''}`}
                  onClick={() => update({ timerStyle: style.id })}
                  aria-pressed={resolveTimerStyle(settings.timerStyle) === style.id}
                >
                  <span className="ic-name">{style.label}</span>
                  <span className="ic-preview">
                    {instrumentPreviewsReady ? <InstrumentPreview style={style.id} /> : null}
                  </span>
                  <span className="ic-note">{style.note}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="settings-choice-group settings-choice-group-inline">
            <div className="settings-choice-heading">
              <strong>状态语义</strong>
              <span>操作与专注跟随强调色，暂停始终保持警示红。</span>
            </div>
            <div className="settings-state-colors">
              <span className="interface">操作 · 当前强调色</span>
              <span className="focus">专注 · 当前强调色</span>
              <span className="pause">暂停 · 红</span>
            </div>
          </div>
        </div>
      ),
    },
    {
      id: 'task-workspace-appearance',
      tab: 'appearance',
      title: '任务界面',
      desc: '只作用于任务页，与全局主题和全局界面字体解耦；切换立即生效并在重启后保持。',
      keywords:
        '任务页 任务界面 外观 调色板 配色 纯净白 高级粉 锐利黑白 衬线 无衬线 密度 紧凑 标准 宽松 task workspace palette font density',
      render: () => (
        <div className="settings-visual-groups">
          <div className="settings-choice-group settings-choice-group-inline">
            <div className="settings-choice-heading">
              <strong>调色板</strong>
              <span>只改任务工作台配色，全局主题不受影响。</span>
            </div>
            <div className="settings-theme-choices" aria-label="任务页调色板">
              {TASK_WORKSPACE_PALETTE_OPTIONS.map((option) => (
                <ChoiceBtn
                  key={option.id}
                  active={taskAppearance.palette === option.id}
                  onClick={() => updateTaskAppearance({ palette: option.id })}
                >
                  {option.label}
                </ChoiceBtn>
              ))}
            </div>
          </div>
          <div className="settings-choice-group settings-choice-group-inline">
            <div className="settings-choice-heading">
              <strong>任务页字体</strong>
              <span>只影响任务页正文；全局「界面字体」保持不变。</span>
            </div>
            <div className="settings-theme-choices" aria-label="任务页字体">
              <ChoiceBtn
                active={taskAppearance.font === 'sans'}
                onClick={() => updateTaskAppearance({ font: 'sans' })}
              >
                无衬线
              </ChoiceBtn>
              <ChoiceBtn
                active={taskAppearance.font === 'serif'}
                onClick={() => updateTaskAppearance({ font: 'serif' })}
              >
                衬线
              </ChoiceBtn>
            </div>
          </div>
          <div className="settings-choice-group settings-choice-group-inline">
            <div className="settings-choice-heading">
              <strong>信息密度</strong>
              <span>任务行高与左右留白，只作用于任务页。</span>
            </div>
            <div className="settings-theme-choices" aria-label="任务页信息密度">
              <ChoiceBtn
                active={taskAppearance.density === 'compact'}
                onClick={() => updateTaskAppearance({ density: 'compact' })}
              >
                紧凑
              </ChoiceBtn>
              <ChoiceBtn
                active={taskAppearance.density === 'default'}
                onClick={() => updateTaskAppearance({ density: 'default' })}
              >
                标准
              </ChoiceBtn>
              <ChoiceBtn
                active={taskAppearance.density === 'relaxed'}
                onClick={() => updateTaskAppearance({ density: 'relaxed' })}
              >
                宽松
              </ChoiceBtn>
            </div>
          </div>
        </div>
      ),
    },
    {
      id: 'mini-window',
      tab: 'focus',
      title: '专注小窗',
      desc: '主题、透明度、显示策略和手动收纳控制',
      keywords:
        '小窗 悬浮窗 迷你 浮窗 透明度 不透明 自动显示 自动隐藏 托盘 mini window opacity float',
      render: () => (
        <>
          <Row label="跟随主界面主题">
            <Toggle
              label="跟随主界面主题"
              checked={settings.miniWindow.followMainTheme}
              onChange={(v) =>
                update({ miniWindow: { ...settings.miniWindow, followMainTheme: v } })
              }
            />
          </Row>
          {!settings.miniWindow.followMainTheme && (
            <Row label="小窗主题">
              <div className="flex gap-2">
                <ChoiceBtn
                  active={settings.miniWindow.themeMode === 'system'}
                  onClick={() =>
                    update({ miniWindow: { ...settings.miniWindow, themeMode: 'system' } })
                  }
                >
                  跟随系统
                </ChoiceBtn>
                <ChoiceBtn
                  active={settings.miniWindow.themeMode === 'dark'}
                  onClick={() =>
                    update({ miniWindow: { ...settings.miniWindow, themeMode: 'dark' } })
                  }
                >
                  深色
                </ChoiceBtn>
                <ChoiceBtn
                  active={settings.miniWindow.themeMode === 'light'}
                  onClick={() =>
                    update({ miniWindow: { ...settings.miniWindow, themeMode: 'light' } })
                  }
                >
                  浅色
                </ChoiceBtn>
              </div>
            </Row>
          )}
          <Row
            label="窗口层级"
            desc="小窗被其他窗口遮挡时，可在不改变位置与收纳状态的前提下重新置顶"
          >
            <button
              type="button"
              className="btn-outline text-[11px]"
              onClick={() => void bringMiniWindowToFront()}
            >
              置于最顶层
            </button>
          </Row>
          <Row label={`小窗透明度（${Math.round(settings.miniWindow.opacity * 100)}%）`}>
            <input
              type="range"
              min="0.6"
              max="1"
              step="0.02"
              value={settings.miniWindow.opacity}
              aria-label="小窗透明度"
              onChange={(e) => {
                const v = Number(e.target.value);
                window.focuslink.mini.setOpacity(v);
                update({ miniWindow: { ...settings.miniWindow, opacity: v } });
              }}
              className="settings-opacity-slider"
            />
          </Row>
          <Row
            label="主窗口不在前台时显示小窗"
            desc="切换到其他应用、最小化或隐藏时自动显示，不抢占焦点（默认开启）"
          >
            <Toggle
              label="主窗口不在前台时显示小窗"
              checked={settings.miniWindow.autoShowOnMainHide}
              onChange={(v) =>
                update({ miniWindow: { ...settings.miniWindow, autoShowOnMainHide: v } })
              }
            />
          </Row>
          <Row label="专注开始时自动显示小窗" desc="开始专注时若主窗口不在前台，自动显示小窗">
            <Toggle
              label="专注开始时自动显示小窗"
              checked={settings.miniWindow.autoShowOnFocusStart}
              onChange={(v) =>
                update({ miniWindow: { ...settings.miniWindow, autoShowOnFocusStart: v } })
              }
            />
          </Row>
          <Row label="专注结束后自动隐藏小窗" desc="专注结束时自动隐藏小窗（默认关）">
            <Toggle
              label="专注结束后自动隐藏小窗"
              checked={settings.miniWindow.autoHideOnFocusEnd}
              onChange={(v) =>
                update({ miniWindow: { ...settings.miniWindow, autoHideOnFocusEnd: v } })
              }
            />
          </Row>
        </>
      ),
    },
    {
      id: 'hotkeys',
      tab: 'hotkeys',
      title: '全局快捷键',
      desc: '点击捕获新组合键；冲突时会提示并保留旧快捷键',
      keywords:
        '快捷键 热键 组合键 全局 按键 开始 暂停 继续 结束 关联任务 显示小窗 恢复默认 ' +
        'hotkey shortcut accelerator keybinding',
      render: () => (
        <>
          {(Object.keys(HOTKEY_LABELS) as HotkeyKey[]).map((key) => {
            const status = getHotkeyBadgeState(key, settings.hotkeys[key], hotkeyStatus);
            const activeAccelerator = hotkeyStatus?.registered[key]?.accelerator ?? null;
            const activeDiffers =
              !!activeAccelerator && activeAccelerator !== settings.hotkeys[key];
            return (
              <Row key={key} label={HOTKEY_LABELS[key]}>
                <div className="flex min-w-[260px] flex-col items-end gap-1.5">
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    <button
                      className={`settings-hotkey-btn ${capturing === key ? 'capturing' : ''}`}
                      onClick={() => captureKey(key)}
                      title={settings.hotkeys[key]}
                    >
                      {capturing === key ? (
                        <span className="settings-hotkey-capturing">按下组合键…</span>
                      ) : (
                        <kbd>{formatHotkey(settings.hotkeys[key])}</kbd>
                      )}
                    </button>
                    <HotkeyStatusBadge state={status} />
                  </div>
                  <p
                    className={`max-w-[360px] text-right text-[11px] ${
                      status.tone === 'ok'
                        ? 'text-fg-subtle'
                        : status.tone === 'warn'
                          ? 'text-warning'
                          : status.tone === 'error'
                            ? 'text-danger'
                            : 'text-fg-subtle'
                    }`}
                  >
                    {status.tone === 'ok'
                      ? `当前生效：${formatHotkey(activeAccelerator ?? settings.hotkeys[key])}`
                      : activeDiffers
                        ? `当前实际生效：${formatHotkey(activeAccelerator)}，设置值尚未接管`
                        : (status.title ?? '当前快捷键尚未注册成功')}
                  </p>
                </div>
              </Row>
            );
          })}
          <div className="pt-1">
            <button className="btn-ghost text-xs" onClick={resetHotkeys}>
              恢复默认快捷键
            </button>
          </div>
        </>
      ),
    },
    // FocusLink is the task product. Provider adapters stay opt-in and out of the main workspace.
    {
      id: 'device-sync',
      tab: 'devices',
      title: '设备配对与同步',
      desc: '本机、配对、已配对设备和同步健康各自呈现；在线只按探针或最近活动推断，失败原因写人话。',
      keywords:
        '手机 平板 安卓 android 移动端 跨设备 配对码 二维码 在线 离线 设备名 版本 同步健康 重试 云端 device sync pairing',
      render: () => (
        <DesktopDevicesWorkspace
          status={deviceSyncStatus}
          devices={managedDevices}
          rosterUnavailable={deviceRosterError}
          localDeviceName={localDeviceName}
          localPresence={localDevicePresence}
          ledgerCount={ledgerCount}
          ledgerCountCapped={ledgerCountCapped}
          ledgerCountLoading={ledgerCountLoading}
          pairingOffer={devicePairingOffer}
          pairingRemaining={devicePairingRemaining}
          pairingBusy={deviceSyncBusyAction === 'pair-code'}
          pairingCopied={devicePairingCopied}
          pairingNotice={devicePairingNotice}
          health={deviceHealth}
          now={devicesNow}
          busy={deviceSyncSaving}
          syncing={deviceSyncRunning}
          syncEnabled={settings.deviceSync.enabled}
          syncNotice={deviceSyncNotice}
          onCreatePairingCode={() => void handleCreateDevicePairingCode()}
          onCopyPairingCode={() => {
            if (!devicePairingOffer) return;
            const copy = navigator.clipboard?.writeText(devicePairingOffer.code);
            if (!copy) return;
            void copy
              .then(() => {
                setDevicePairingCopied(true);
                window.setTimeout(() => setDevicePairingCopied(false), 1_500);
              })
              .catch(() => setDevicePairingCopied(false));
          }}
          onRefresh={() => void refreshDeviceSyncStatus()}
          onSyncNow={() => void handleRunDeviceSync()}
          onLogout={() => void handleDeviceSyncLogout()}
          onRevoke={handleRevokeDevice}
        />
      ),
    },
    {
      id: 'tomatodo',
      tab: 'integrations',
      title: '番茄 To-do 同步',
      desc: '本机写入、上传队列、桌面桥接和手机显示分别呈现，不混用确认状态。',
      keywords:
        '番茄 tomatodo to-do 待上传 上传 桥接 连接 学科 语文 数学 英语 物理 化学 生物 学习 ' +
        '数据库 路径 dbPath',
      render: () => (
        <>
          <Row label="启用番茄 To-do 同步" desc="自动匹配六大学科；未识别时固定归入学习">
            <Toggle
              label="启用番茄 To-do 同步"
              checked={settings.tomatodo.enabled}
              onChange={(v) => update({ tomatodo: { ...settings.tomatodo, enabled: v } })}
            />
          </Row>
          {settings.tomatodo.enabled && (
            <>
              <div className="settings-sync-overview settings-tomatodo-overview" aria-live="polite">
                <div className="settings-fact-grid settings-fact-grid-four">
                  <SettingsFact icon={<Icon.HardDrive size="sm" />} fact={tomatodoLocalFact} />
                  <SettingsFact icon={<Icon.Upload size="sm" />} fact={tomatodoQueue.queue} />
                  <SettingsFact icon={<Icon.Link size="sm" />} fact={tomatodoBridgeFact} />
                  <SettingsFact icon={<Icon.Cloud size="sm" />} fact={tomatodoPhoneFact} />
                </div>
                {tomatodoQueue.expiredHistory ? (
                  <div className="settings-tomatodo-expired" role="status">
                    <Icon.History size="sm" />
                    <div>
                      <strong>{tomatodoQueue.expiredHistory.value}</strong>
                      <span>{tomatodoQueue.expiredHistory.detail}</span>
                    </div>
                    <span className="settings-status-badge tone-neutral">保留本机</span>
                  </div>
                ) : null}
                <div className="settings-sync-actions">
                  <span>“上传已确认”只代表电脑端上传调用成功；手机显示需要在番茄 To-do 中核对</span>
                  <div>
                    <button
                      type="button"
                      className="btn-outline text-[11px]"
                      onClick={() => void handleRefreshTomatodoStatus()}
                      disabled={tomatodoRefreshing || tomatodoUploading}
                    >
                      {tomatodoRefreshing ? (
                        <Icon.Loader size="xs" spin />
                      ) : (
                        <Icon.Refresh size="xs" />
                      )}
                      检查状态
                    </button>
                    {!tomatodoPendingError && tomatodoPending > 0 && (
                      <button
                        type="button"
                        className="btn-accent text-[11px]"
                        onClick={handleUploadPending}
                        disabled={tomatodoActionDisabled}
                      >
                        {tomatodoUploading ? (
                          <Icon.Loader size="xs" spin />
                        ) : tomatodoBridge?.connected ? (
                          <Icon.Upload size="xs" />
                        ) : (
                          <Icon.Link size="xs" />
                        )}
                        {tomatodoUploading
                          ? tomatodoBridge?.connected
                            ? '正在上传'
                            : '正在连接'
                          : tomatodoActionLabel}
                      </button>
                    )}
                  </div>
                </div>
              </div>
              <Row
                label="未识别时归类"
                desc="语文、数学、英语、物理、化学、生物可在片段明细中直接调整"
              >
                <span className="settings-fixed-value">学习</span>
              </Row>
              <details className="settings-disclosure settings-tomatodo-advanced">
                <summary className="motion-press">高级：自定义数据库路径</summary>
                <div>
                  <input
                    className="input w-full font-mono text-xs"
                    value={settings.tomatodo.dbPath}
                    onChange={(e) =>
                      updateDebounced({
                        tomatodo: { ...settings.tomatodo, dbPath: e.target.value },
                      })
                    }
                    onBlur={() => void persistDebouncedSettings()}
                    placeholder="自动探测 AppData/Roaming/tomatodo/tomatodo_db.json"
                  />
                </div>
              </details>
            </>
          )}
        </>
      ),
    },
    {
      id: 'system',
      tab: 'system',
      title: '系统与后台运行',
      desc: '窗口关闭行为、托盘常驻与开机自启动。',
      keywords:
        '托盘 最小化 关闭 后台 常驻 隐藏 开机 自启动 开机启动 登录启动 tray minimize autostart startup',
      render: () => (
        <>
          <Row label="最小化到托盘">
            <Toggle
              label="最小化到托盘"
              checked={settings.minimizeToTray}
              onChange={(v) => update({ minimizeToTray: v })}
            />
          </Row>
          <Row label="关闭窗口时最小化到托盘">
            <Toggle
              label="关闭窗口时最小化到托盘"
              checked={settings.closeToTray}
              onChange={(v) => update({ closeToTray: v })}
            />
          </Row>
          <Row label="启动后最小化到托盘" desc="手动启动也隐藏主界面；开机自启动会自动进托盘">
            <Toggle
              label="启动后最小化到托盘"
              checked={settings.startMinimizedToTray}
              onChange={(v) => update({ startMinimizedToTray: v })}
            />
          </Row>
          <Row label="启动时显示专注小窗">
            <Toggle
              label="启动时显示专注小窗"
              checked={settings.showMiniOnStart}
              onChange={(v) => update({ showMiniOnStart: v })}
            />
          </Row>
          <Row label="开机自启动" desc="系统登录时带隐藏参数启动，不弹出主界面">
            <Toggle
              label="开机自启动"
              checked={settings.autoStart}
              onChange={(v) => update({ autoStart: v })}
            />
          </Row>
        </>
      ),
    },
    {
      id: 'about',
      tab: 'system',
      title: '关于 FocusLink',
      desc: 'FocusLink 自有任务、专注计时与多端账本工作台',
      keywords: '关于 版本 version about 更新',
      render: () => (
        <Row label="当前版本">
          <span className="settings-version-chip text-diag">v{APP_DISPLAY_VERSION}</span>
        </Row>
      ),
    },
  ];

  const query = search.trim().toLowerCase();
  const searching = query.length > 0;
  // 搜索横跨全部分组：设置项藏在哪个分组是我们的分类结果，不该要求用户先猜对。
  const visibleSections = searching
    ? sections.filter((section) => sectionMatches(section, query))
    : sections.filter((section) => section.tab === activeTab);

  return (
    <div className="settings-page">
      {/* 紧凑标题栏：当前分组 + 全局搜索；版本信息只保留在“关于”中。 */}
      <header className="settings-console view-console">
        <div className="console-identity">
          <span className="console-kicker">设置</span>
          <span className="settings-console-word">
            {searching ? `搜索「${search.trim()}」` : TAB_LABELS[activeTab]}
          </span>
        </div>
        <div className="console-readout">
          <div className={`settings-search ${searching ? 'active' : ''}`}>
            <Icon.Search size="sm" tone="subtle" />
            <input
              type="search"
              className="settings-search-input"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setSearch('');
              }}
              placeholder="搜索设置"
              aria-label="搜索设置"
            />
            {searching ? (
              <>
                <span className="settings-search-count">{visibleSections.length} 项</span>
                <button
                  type="button"
                  className="settings-search-clear motion-press"
                  onClick={() => setSearch('')}
                  aria-label="清除搜索"
                >
                  <Icon.X size="xs" />
                </button>
              </>
            ) : null}
          </div>
        </div>
        <div className="console-actions">
          <span className="settings-console-count">{visibleSections.length} 个分区</span>
        </div>
      </header>

      <div className="settings-body">
        {/* 左侧分组导航：域名切换 */}
        <aside className="settings-nav">
          <nav className="settings-nav-list" role="tablist" aria-label="设置分类">
            {TABS.map((tab) => {
              const TabIcon = tab.icon;
              // 搜索期间结果横跨所有分组，此时高亮任何一个分组都是在说谎。
              const isActive = !searching && activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => {
                    setSearch('');
                    setActiveTab(tab.id);
                  }}
                  className={`settings-tab ${isActive ? 'active' : ''}`}
                >
                  {isActive ? (
                    <motion.span
                      layoutId="settings-tab-indicator"
                      className="settings-tab-indicator"
                      aria-hidden="true"
                      transition={{ duration: 0.24, ease: [0.4, 0, 0.2, 1] }}
                    />
                  ) : null}
                  <TabIcon size="sm" />
                  {tab.label}
                </button>
              );
            })}
          </nav>
        </aside>

        {/* 分区规格表：标题栏在左、内容在右。 */}
        <div className="settings-scroll">
          <div className="settings-container settings-stack">
            {visibleSections.map((section) => (
              <Section
                key={section.id}
                title={section.title}
                desc={section.desc}
                group={searching ? TAB_LABELS[section.tab] : undefined}
              >
                {section.render()}
              </Section>
            ))}

            {searching && visibleSections.length === 0 ? (
              <div className="settings-empty">
                <Icon.Search size="md" tone="subtle" />
                <p className="settings-empty-title">没有匹配「{search.trim()}」的设置</p>
                <p className="settings-empty-desc">换一个更短的词，或直接在左侧分组里翻找。</p>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {/* 删除设备确认：原生 window.confirm 会阻塞打包后的 renderer，统一走应用内弹窗。 */}
      <ConfirmDialog
        open={revokeTarget !== null}
        danger
        title="删除设备"
        description={
          revokeTarget
            ? `删除“${revokeTarget.displayName}”？它将停止访问 FocusLink 同步。`
            : undefined
        }
        confirmLabel="删除"
        onCancel={() => setRevokeTarget(null)}
        onConfirm={() => {
          const target = revokeTarget;
          setRevokeTarget(null);
          if (target) void performRevokeDevice(target);
        }}
      />
    </div>
  );
}

function DesktopDevicesWorkspace({
  status,
  devices,
  rosterUnavailable,
  localDeviceName,
  localPresence,
  ledgerCount,
  ledgerCountCapped,
  ledgerCountLoading,
  pairingOffer,
  pairingRemaining,
  pairingBusy,
  pairingCopied,
  pairingNotice,
  health,
  now,
  busy,
  syncing,
  syncEnabled,
  syncNotice,
  onCreatePairingCode,
  onCopyPairingCode,
  onRefresh,
  onSyncNow,
  onLogout,
  onRevoke,
}: {
  status: DeviceSyncStatus | null;
  devices: DeviceSyncManagedDevice[];
  rosterUnavailable: boolean;
  localDeviceName: string;
  localPresence: DevicePresence;
  ledgerCount: number | null;
  ledgerCountCapped: boolean;
  ledgerCountLoading: boolean;
  pairingOffer: { code: string; expiresAt: number } | null;
  pairingRemaining: number;
  pairingBusy: boolean;
  pairingCopied: boolean;
  pairingNotice: string | null;
  health: DeviceSyncHealthPresentation;
  now: number;
  busy: boolean;
  syncing: boolean;
  syncEnabled: boolean;
  syncNotice: SettingsNotice | null;
  onCreatePairingCode: () => void;
  onCopyPairingCode: () => void;
  onRefresh: () => void;
  onSyncNow: () => void;
  onLogout: () => void;
  onRevoke: (device: DeviceSyncManagedDevice) => void;
}) {
  const groupedDevices = groupManagedDevices(devices, status?.deviceId ?? null);
  const orderedDevices = [
    ...(groupedDevices.current ? [groupedDevices.current] : []),
    ...groupedDevices.regular,
    ...groupedDevices.inactiveOrTest,
  ];
  const ledgerText =
    ledgerCount === null
      ? ledgerCountLoading
        ? '读取中'
        : '尚未读取'
      : ledgerCount + (ledgerCountCapped ? '+' : '') + ' 条';
  const signedIn = Boolean(status?.signedIn);
  return (
    <div className="settings-devices">
      <div className="settings-devices-grid">
        <section
          className="settings-device-card settings-device-card-self"
          aria-labelledby="settings-device-self-title"
        >
          <header className="settings-device-card-head">
            <h4 id="settings-device-self-title" className="settings-device-card-title">
              本机
            </h4>
            <DevicePresenceTag presence={localPresence} />
          </header>
          <div className="settings-device-identity">
            <strong className="settings-device-name">{localDeviceName}</strong>
            <span className="settings-device-meta">
              {signedIn ? '已加入同步空间' : '本机模式，尚未加入同步'}
            </span>
          </div>
          <dl className="settings-device-facts">
            <div>
              <dt>客户端版本</dt>
              <dd className="settings-device-number">{'v' + APP_DISPLAY_VERSION}</dd>
            </div>
            <div>
              <dt>账本条数</dt>
              <dd className="settings-device-number">{ledgerText}</dd>
            </div>
            <div>
              <dt>最后成功同步</dt>
              <dd className="settings-device-number">{health.lastSuccess.value}</dd>
            </div>
          </dl>
          <p className="settings-device-hint">{localPresence.detail}</p>
          <p className="settings-device-hint">
            本机功能不依赖账号；配对前所有专注与任务记录都只留在这台设备。
          </p>
          <div className="settings-device-card-foot">
            <button
              type="button"
              className="btn-outline"
              onClick={onLogout}
              disabled={busy || !signedIn}
            >
              <Icon.LogOut size="xs" />
              退出此设备同步
            </button>
          </div>
        </section>

        <section
          className="settings-device-card settings-device-card-pair"
          aria-labelledby="settings-device-pair-title"
        >
          <header className="settings-device-card-head">
            <h4 id="settings-device-pair-title" className="settings-device-card-title">
              配对
            </h4>
            <span className="settings-device-meta">10 分钟内有效</span>
          </header>
          <p className="settings-device-lead">用手机扫这个码</p>
          {pairingOffer ? (
            <>
              <div className="settings-pairing-qr">
                <PairingQr code={pairingOffer.code} />
              </div>
              <div className="settings-pairing-code-row">
                <strong
                  className="settings-pairing-code"
                  aria-label={'8 位设备配对码 ' + pairingOffer.code}
                >
                  {pairingOffer.code.slice(0, 4)} {pairingOffer.code.slice(4)}
                </strong>
                <button
                  type="button"
                  className="btn-ghost settings-pairing-copy"
                  onClick={onCopyPairingCode}
                >
                  {pairingCopied ? '已复制' : '复制'}
                </button>
              </div>
              <p className="settings-pairing-countdown">
                剩余{' '}
                <span className="settings-device-number">
                  {formatDeviceSyncCountdown(pairingRemaining)}
                </span>
              </p>
              <p className="settings-device-hint">
                手机扫码或直接输入上面这 8 位码；两台设备只需这一个方向即可配对。
              </p>
            </>
          ) : (
            <div className="settings-pairing-empty">
              <p className="settings-device-hint">
                {pairingBusy ? '正在生成配对码…' : '还没有可用的配对码。'}
              </p>
            </div>
          )}
          <div className="settings-device-card-foot">
            <button
              type="button"
              className="btn-outline"
              onClick={onCreatePairingCode}
              disabled={pairingBusy || busy}
              aria-busy={pairingBusy}
            >
              {pairingBusy ? <Icon.Loader size="xs" spin /> : <Icon.Refresh size="xs" />}
              {pairingOffer ? '刷新配对码' : '生成配对码'}
            </button>
            {pairingNotice ? (
              <p className="settings-device-notice tone-error" role="status">
                {pairingNotice}
              </p>
            ) : null}
          </div>
        </section>

        <section
          className="settings-device-card settings-device-card-roster"
          aria-labelledby="settings-device-roster-title"
        >
          <header className="settings-device-card-head">
            <h4 id="settings-device-roster-title" className="settings-device-card-title">
              设备
            </h4>
            <span className="settings-device-meta">
              {!signedIn
                ? '尚未配对'
                : rosterUnavailable && orderedDevices.length === 0
                  ? '未能读取'
                  : orderedDevices.length + ' 台'}
            </span>
          </header>
          {rosterUnavailable && orderedDevices.length === 0 ? (
            <p className="settings-device-empty">
              设备列表需要从云端读取；当前读取失败，本机账本与专注记录不受影响。
            </p>
          ) : orderedDevices.length === 0 ? (
            <p className="settings-device-empty">
              配对后，手机和平板会出现在这里；在线按最近 5 分钟活动推断。
            </p>
          ) : (
            <ul className="settings-device-list">
              {orderedDevices.map((device) => {
                const presence = presentManagedDevicePresence(
                  device,
                  status?.deviceId,
                  status,
                  now,
                );
                const isCurrent = status?.deviceId === device.deviceId;
                return (
                  <li className="settings-device-item" key={device.deviceId}>
                    <div className="settings-device-item-main">
                      <span className="settings-device-item-name">{device.displayName}</span>
                      <span className="settings-device-item-meta">
                        <span>{presentManagedDevicePlatform(device)}</span>
                        <span className="settings-device-separator" aria-hidden="true">
                          ·
                        </span>
                        <DevicePresenceTag presence={presence} />
                        <span className="settings-device-separator" aria-hidden="true">
                          ·
                        </span>
                        <span className="settings-device-number">
                          {presentManagedDeviceLastActive(device, now)}
                        </span>
                      </span>
                      {isCurrent ? (
                        <span
                          className="settings-device-current-note"
                          id="settings-device-current-reason"
                        >
                          当前设备不能删除；如需离开同步，请用「退出此设备同步」。
                        </span>
                      ) : null}
                    </div>
                    {isCurrent ? (
                      <button
                        type="button"
                        className="settings-device-remove"
                        disabled
                        aria-describedby="settings-device-current-reason"
                        title="当前设备不能删除"
                      >
                        <Icon.Lock size="sm" />
                        <span>不可删除</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="settings-device-remove"
                        onClick={() => onRevoke(device)}
                        disabled={busy}
                        aria-label={'删除 ' + device.displayName}
                        title="删除设备"
                      >
                        <Icon.Trash size="sm" />
                        <span>删除</span>
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <p className="settings-device-hint">
            在线只表示最近 5 分钟内有活动上报；已失效或凭据过期的设备标红。
          </p>
        </section>
      </div>

      <section className="settings-device-health" aria-label="同步健康">
        <header className="settings-device-health-head">
          <div>
            <h4 className="settings-device-card-title">同步健康</h4>
            <span className="settings-device-meta">
              最近成功、最近失败与自动重试互相独立，不合并成一句「同步失败」。
            </span>
          </div>
          <div className="settings-device-health-actions">
            <button type="button" className="btn-outline" onClick={onRefresh} disabled={busy}>
              <Icon.Refresh size="xs" />
              刷新状态
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={onSyncNow}
              disabled={syncing || busy || !syncEnabled || !signedIn}
            >
              {syncing ? <Icon.Loader size="xs" spin /> : <Icon.Refresh size="xs" />}
              立即同步
            </button>
          </div>
        </header>
        <div className="settings-device-health-facts">
          <DeviceHealthFact fact={health.lastSuccess} />
          <DeviceHealthFact fact={health.failure ?? EMPTY_FAILURE_FACT} />
          <DeviceHealthFact fact={health.nextRetry} />
          <DeviceHealthFact fact={health.retryCount} />
        </div>
        {syncNotice ? (
          <p className={'settings-device-notice tone-' + syncNotice.tone} role="status">
            {syncNotice.text}
          </p>
        ) : null}
      </section>
    </div>
  );
}

const EMPTY_FAILURE_FACT: SettingsStatusFact = {
  label: '最近失败',
  value: '最近一次尝试未失败',
  detail: '本机没有记录到失败的同步尝试',
  tone: 'neutral',
};

function DevicePresenceTag({ presence }: { presence: DevicePresence }) {
  return (
    <span className={'settings-device-presence is-' + presence.state} title={presence.detail}>
      <span className="settings-device-presence-dot" aria-hidden="true" />
      {presence.label}
    </span>
  );
}

function DeviceHealthFact({ fact }: { fact: SettingsStatusFact }) {
  return (
    <div className={'settings-device-health-fact tone-' + fact.tone}>
      <span className="settings-device-health-label">{fact.label}</span>
      <strong className="settings-device-health-value">{fact.value}</strong>
      <span className="settings-device-health-detail">{fact.detail}</span>
    </div>
  );
}

function PairingQr({ code }: { code: string }) {
  const matrix = useMemo(() => createPairingQrMatrix(code), [code]);
  if (!matrix) return <span className="settings-device-hint">配对码暂不可用</span>;
  const quietZone = 4;
  const dimension = matrix.size + quietZone * 2;
  const cells: string[] = [];
  for (let y = 0; y < matrix.size; y += 1) {
    for (let x = 0; x < matrix.size; x += 1) {
      if (matrix.modules[y * matrix.size + x]) {
        cells.push('M' + (x + quietZone) + ' ' + (y + quietZone) + 'h1v1h-1z');
      }
    }
  }
  return (
    <svg
      className="settings-pairing-qr-image"
      viewBox={'0 0 ' + dimension + ' ' + dimension}
      role="img"
      aria-label={'配对二维码 ' + code}
      shapeRendering="crispEdges"
    >
      <rect width={dimension} height={dimension} fill="#ffffff" />
      <path d={cells.join('')} fill="#111418" />
    </svg>
  );
}

function SettingsFact({ icon, fact }: { icon: React.ReactNode; fact: SettingsStatusFact }) {
  return (
    <div className={`settings-fact tone-${fact.tone}`}>
      <span className="settings-fact-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="settings-fact-copy">
        <span>{fact.label}</span>
        <strong>{fact.value}</strong>
        <small>{fact.detail}</small>
      </span>
    </div>
  );
}

const DEVICE_SYNC_HEALTH_STORAGE_KEY = 'focuslink.settings.deviceSyncHealth.v1';

interface StoredDeviceSyncHealth extends DeviceSyncHealthObservation {
  deviceId: string;
}

/**
 * 「重试次数」只能来自渲染层实际观察到的失败：主进程没有把重试轮次暴露给
 * renderer，就不能凭空编一个数字。按 deviceId 落盘，让用户关掉设置页再回来时
 * 仍看到同一段连续失败；换设备或退出同步后自动从头计。
 */
function readStoredDeviceSyncHealth(deviceId: string | null): DeviceSyncHealthObservation {
  if (!deviceId) return createDeviceSyncHealthObservation();
  try {
    const raw = window.localStorage.getItem(DEVICE_SYNC_HEALTH_STORAGE_KEY);
    if (!raw) return createDeviceSyncHealthObservation();
    const parsed = JSON.parse(raw) as Partial<StoredDeviceSyncHealth> | null;
    if (!parsed || parsed.deviceId !== deviceId) return createDeviceSyncHealthObservation();
    return {
      lastAttemptAt: typeof parsed.lastAttemptAt === 'number' ? parsed.lastAttemptAt : null,
      consecutiveFailures:
        typeof parsed.consecutiveFailures === 'number' &&
        Number.isFinite(parsed.consecutiveFailures)
          ? Math.max(0, Math.floor(parsed.consecutiveFailures))
          : 0,
      failureSignature:
        typeof parsed.failureSignature === 'string' ? parsed.failureSignature : null,
      lastSuccessAt: typeof parsed.lastSuccessAt === 'number' ? parsed.lastSuccessAt : null,
      wasRunning: parsed.wasRunning === true,
    };
  } catch {
    return createDeviceSyncHealthObservation();
  }
}

function writeStoredDeviceSyncHealth(
  deviceId: string,
  observation: DeviceSyncHealthObservation,
): void {
  try {
    const payload: StoredDeviceSyncHealth = { ...observation, deviceId };
    window.localStorage.setItem(DEVICE_SYNC_HEALTH_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // localStorage 不可用时重试次数退化为本次打开内的观察值，设置页不因此中断。
  }
}

const TAB_LABELS = Object.fromEntries(TABS.map((tab) => [tab.id, tab.label])) as Record<
  SettingsTabId,
  string
>;

/**
 * 多个词按「全部命中」处理：逐字缩小结果比逐字扩大更符合搜索直觉。
 * 匹配范围包含 keywords，因此「自启动」能搜到标题里没有这三个字的「系统与后台运行」。
 */
function sectionMatches(section: SettingsSection, query: string): boolean {
  const haystack =
    `${section.title} ${section.desc ?? ''} ${section.keywords} ${TAB_LABELS[section.tab]}`.toLowerCase();
  return query.split(/\s+/).every((term) => haystack.includes(term));
}

function getHotkeyBadgeState(
  key: HotkeyKey,
  accelerator: string,
  status: HotkeyRegistrationStatus | null,
): HotkeyBadgeState {
  if (!status) return { label: '检测中', tone: 'unknown' };
  const failed = status.failed.find((item) => item.key === key);
  if (failed) {
    return {
      label: '注册失败',
      tone: 'error',
      title: failed.error ?? '快捷键可能被系统或其他软件占用',
    };
  }
  const registered = status.registered[key];
  if (registered?.accelerator === accelerator) {
    return { label: '已生效', tone: 'ok' };
  }
  if (registered) {
    return {
      label: '已回退',
      tone: 'warn',
      title: `当前实际生效：${registered.accelerator}`,
    };
  }
  return { label: '未注册', tone: 'error', title: '当前组合键尚未注册为全局快捷键' };
}

function HotkeyStatusBadge({ state }: { state: HotkeyBadgeState }) {
  const tone =
    state.tone === 'ok'
      ? 'tone-success'
      : state.tone === 'warn'
        ? 'tone-warning'
        : state.tone === 'error'
          ? 'tone-danger'
          : 'tone-neutral';
  return (
    <span className={`settings-status-badge ${tone}`} title={state.title}>
      {state.tone === 'ok' ? <Icon.CheckCircleFilled size="xs" /> : <Icon.AlertCircle size="xs" />}
      {state.label}
    </span>
  );
}

function Section({
  title,
  desc,
  group,
  children,
}: {
  title: string;
  desc?: string;
  /** 搜索结果里标出该分区平时住在哪个分组，方便下次直接去那里找。 */
  group?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="settings-section">
      <div className="settings-section-heading">
        <h3>
          {title}
          {group ? <span className="settings-section-group">{group}</span> : null}
        </h3>
        {desc ? <p>{desc}</p> : null}
      </div>
      <div className="settings-section-content">{children}</div>
    </section>
  );
}

function Row({
  label,
  desc,
  children,
}: {
  label: string;
  desc?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="settings-row">
      <div className="settings-row-label">
        <span className="settings-row-title">{label}</span>
        {desc ? <span className="settings-row-desc">{desc}</span> : null}
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  );
}

function ChoiceBtn({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`motion-press choice-btn ${active ? 'active' : ''} ${
        active
          ? 'bg-accent text-accent-fg shadow-sm'
          : 'bg-bg-subtle/60 text-fg-muted hover:bg-bg-subtle hover:text-fg'
      }`}
    >
      {children}
    </button>
  );
}

/**
 * 42×24 开关：完全受控（checked 来自全局 settings，无本地状态），
 * 状态写入统一走 update() 乐观更新 + 服务端校正，因此不会出现
 * 「首次显示正常、后续状态失效」的受控失配；disabled 时停止一切动态。
 */
function Toggle({
  label,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-disabled={disabled || undefined}
      onClick={() => onChange(!checked)}
      className={`motion-press toggle-track ${checked ? 'checked' : ''}`}
      role="switch"
      aria-checked={checked}
      aria-label={`${label}：${checked ? '已开启，点击关闭' : '已关闭，点击开启'}`}
      title={`${label}：${checked ? '已开启' : '已关闭'}`}
    >
      <span className="toggle-thumb" />
    </button>
  );
}

function normalizeKey(key: string): string | null {
  if (key === ' ') return 'Space';
  if (key.length === 1) return key.toUpperCase();
  // F1-F12, Enter, Escape etc.
  if (/^F\d{1,2}$/.test(key)) return key;
  const map: Record<string, string> = {
    Enter: 'Return',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
  };
  return map[key] ?? null;
}

function formatHotkey(accelerator: string | null): string {
  if (!accelerator) return '未注册';
  return accelerator
    .split('+')
    .map((part) => (part === 'CommandOrControl' ? 'Ctrl' : part === 'Return' ? 'Enter' : part))
    .join(' + ');
}
