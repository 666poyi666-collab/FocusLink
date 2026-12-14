import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { ChevronDown, QrCode, Trash2 } from 'lucide-react';
import { normalizeFocusLinkPairingCode } from '@shared/sync/pairingProtocol';
import type { DeviceSyncManagedDevice } from '@shared/ipc/api';
import { groupManagedDevices, managedDeviceKindLabel } from '@shared/deviceRosterPolicy';
import {
  presentManagedDeviceActivity,
  presentObservedTime,
} from '../features/settings/deviceSyncStatusPresentation';
import { MobileConfirmDialog } from './MobileConfirmDialog';
import type { LiveConnectionState } from './runtimeModel';
import {
  MOBILE_PAIRING_PHASE_COPY,
  type MobilePairingFailure,
  type MobilePairingPhase,
} from './syncClient';
import {
  presentMobileSettingsConnection,
  type MobileSettingsFact,
} from './settingsStatusPresentation';

export interface ConnectionSheetProps {
  authenticated: boolean;
  connection?: LiveConnectionState;
  online?: boolean;
  lastSyncAt?: number | null;
  accountLabel: string | null;
  busy: boolean;
  notice: string | null;
  pairingCode: string;
  pairingOffer: { code: string; expiresAt: number; requestToken?: string } | null;
  /** State machine mirrors the dispatcher in MobileApp; defaults keep the sheet usable alone. */
  pairingPhase?: MobilePairingPhase;
  pairingFailure?: MobilePairingFailure | null;
  pairingApprovedName?: string | null;
  pairingExpiresAt?: number | null;
  /** Name of the phone/tablet running this UI, used before the roster catches up. */
  localDeviceName?: string;
  devices: DeviceSyncManagedDevice[];
  currentDeviceId?: string;
  onClose: () => void;
  onPairingCodeChange: (value: string) => void;
  onPair: (value?: string) => void;
  onPairReset?: () => void;
  onCreatePairingCode: () => void;
  onRevokeDevice: (deviceId: string) => void;
  onLogout: () => void;
  onClearCache: () => void;
}

interface PairingBarcodeResult {
  rawValue?: string;
}

interface PairingBarcodeDetector {
  detect(source: ImageBitmapSource): Promise<PairingBarcodeResult[]>;
}

type PairingBarcodeDetectorCtor = new (options?: { formats?: string[] }) => PairingBarcodeDetector;

/** The field stores raw digits; the label only inserts the 4+4 presentation space. */
function formatPairingCodeInput(value: string): string {
  const digits = normalizeFocusLinkPairingCode(value);
  return digits.length > 4 ? `${digits.slice(0, 4)} ${digits.slice(4)}` : digits;
}

export function ConnectionSheet({
  authenticated,
  connection,
  online,
  lastSyncAt,
  accountLabel,
  busy,
  notice,
  pairingCode,
  pairingOffer,
  pairingPhase,
  pairingFailure,
  pairingApprovedName,
  pairingExpiresAt,
  localDeviceName,
  devices,
  currentDeviceId,
  onClose,
  onPairingCodeChange,
  onPair,
  onPairReset,
  onCreatePairingCode,
  onRevokeDevice,
  onLogout,
  onClearCache,
}: ConnectionSheetProps) {
  const dialogRef = useRef<HTMLElement>(null);
  const pairingInputRef = useRef<HTMLInputElement>(null);
  const scanVideoRef = useRef<HTMLVideoElement>(null);
  const scanStreamRef = useRef<MediaStream | null>(null);
  const scanTimerRef = useRef<number | null>(null);
  const scanActiveRef = useRef(false);
  const scanStartingRef = useRef(false);
  const scanSessionRef = useRef(0);
  const autoSubmittedCodeRef = useRef('');
  const reduceMotion = useReducedMotion();
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  const [waitRemainingSeconds, setWaitRemainingSeconds] = useState(0);
  const [copied, setCopied] = useState(false);
  const [scanNotice, setScanNotice] = useState<string | null>(null);
  const [scanOpen, setScanOpen] = useState(false);
  const [scanBusy, setScanBusy] = useState(false);
  const [scanReady, setScanReady] = useState(false);
  const [scanProblem, setScanProblem] = useState<string | null>(null);
  const [scanSupported] = useState(
    () =>
      typeof window !== 'undefined' &&
      'BarcodeDetector' in window &&
      typeof navigator !== 'undefined' &&
      typeof navigator.mediaDevices?.getUserMedia === 'function',
  );
  const phase: MobilePairingPhase = pairingPhase ?? 'idle';
  const failure = pairingFailure ?? null;
  const phaseCopy = MOBILE_PAIRING_PHASE_COPY[phase];
  const currentConnection = presentMobileSettingsConnection({
    authenticated,
    online: online ?? true,
    connection: connection ?? (authenticated ? 'offline' : 'unconfigured'),
    accountLabel,
  });
  const currentDevice = currentDeviceId
    ? devices.find((device) => device.deviceId === currentDeviceId)
    : undefined;
  const currentLedger = presentObservedTime(lastSyncAt ?? null);
  const codeComplete = pairingCode.length === 8;
  const primaryBusy = phase === 'submitting' || phase === 'waiting';
  const primaryDisabled = busy || primaryBusy || phase === 'success' || !codeComplete;
  const primaryLabel =
    phase === 'error'
      ? '重试'
      : phase === 'submitting'
        ? '正在核对…'
        : phase === 'waiting'
          ? '等待桌面确认…'
          : phase === 'success'
            ? '已连接'
            : authenticated
              ? '批准并连接'
              : '加入同步';

  useEffect(() => {
    if (!pairingOffer) {
      setRemainingSeconds(0);
      setCopied(false);
      return;
    }
    const update = () =>
      setRemainingSeconds(Math.max(0, Math.ceil((pairingOffer.expiresAt - Date.now()) / 1_000)));
    update();
    const timer = window.setInterval(update, 1_000);
    return () => window.clearInterval(timer);
  }, [pairingOffer]);

  useEffect(() => {
    if (phase !== 'waiting' || !pairingExpiresAt) {
      setWaitRemainingSeconds(0);
      return;
    }
    const update = () =>
      setWaitRemainingSeconds(Math.max(0, Math.ceil((pairingExpiresAt - Date.now()) / 1_000)));
    update();
    const timer = window.setInterval(update, 1_000);
    return () => window.clearInterval(timer);
  }, [pairingExpiresAt, phase]);

  useEffect(() => {
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.documentElement.classList.add('connection-sheet-open');
    pairingInputRef.current?.focus();
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      window.removeEventListener('keydown', closeOnEscape);
      document.documentElement.classList.remove('connection-sheet-open');
      previousFocus?.focus();
    };
  }, [authenticated, onClose]);

  const keepFocusInside = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Tab') return;
    const focusable = Array.from(
      dialogRef.current?.querySelectorAll<HTMLElement>(
        'input:not(:disabled), button:not(:disabled)',
      ) ?? [],
    ).filter((element) => element.getClientRects().length > 0);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const submitCode = (value: string) => {
    const normalized = normalizeFocusLinkPairingCode(value);
    if (normalized.length !== 8) return;
    autoSubmittedCodeRef.current = normalized;
    setScanNotice(null);
    onPair(normalized);
  };

  const handleCodeChange = (event: ChangeEvent<HTMLInputElement>) => {
    setScanNotice(null);
    const raw = normalizeFocusLinkPairingCode(event.target.value);
    // The field is 8 digits; a longer paste is kept visible but never auto-submitted,
    // so a typo cannot approve the wrong desktop code.
    const next = raw.slice(0, 8);
    onPairingCodeChange(next);
    if (next.length < 8) autoSubmittedCodeRef.current = '';
    if (
      raw.length === 8 &&
      next.length === 8 &&
      autoSubmittedCodeRef.current !== next &&
      phase !== 'submitting' &&
      phase !== 'waiting' &&
      phase !== 'success'
    ) {
      submitCode(next);
    }
  };

  const stopCamera = useCallback(() => {
    scanSessionRef.current += 1;
    scanActiveRef.current = false;
    if (scanTimerRef.current !== null) {
      window.clearInterval(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    const stream = scanStreamRef.current;
    scanStreamRef.current = null;
    stream?.getTracks().forEach((track) => track.stop());
    const video = scanVideoRef.current;
    if (video) {
      video.pause();
      video.srcObject = null;
    }
    setScanReady(false);
  }, []);

  useEffect(() => () => stopCamera(), [stopCamera]);

  // 取景框在 sheet 内可能落到首屏下方；打开扫码后把它滚进可见区，避免黑屏假象。
  useEffect(() => {
    if (!scanOpen) return;
    scanVideoRef.current?.scrollIntoView({ block: 'center' });
    scanVideoRef.current?.focus({ preventScroll: true });
  }, [scanOpen]);

  const useManualPairing = () => {
    stopCamera();
    setScanOpen(false);
    setScanProblem(null);
    setScanBusy(false);
    pairingInputRef.current?.focus();
  };

  const startScan = async () => {
    if (scanStartingRef.current) return;
    scanStartingRef.current = true;
    setScanProblem(null);
    setScanNotice(null);
    if (!scanSupported) {
      setScanOpen(false);
      setScanNotice('此设备不支持扫码，请手动输入');
      pairingInputRef.current?.focus();
      return;
    }
    stopCamera();
    const scanSession = ++scanSessionRef.current;
    setScanOpen(true);
    setScanBusy(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      if (scanSession !== scanSessionRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      scanStreamRef.current = stream;
      const video = scanVideoRef.current;
      if (!video) {
        stopCamera();
        return;
      }
      video.srcObject = stream;
      video.muted = true;
      try {
        await video.play();
      } catch {
        // Some WebViews keep the frame paused until metadata arrives; detection
        // below still gates on readyState, so this is not fatal on its own.
      }
      if (scanSession !== scanSessionRef.current) {
        stopCamera();
        return;
      }
      const Detector = (window as unknown as { BarcodeDetector?: PairingBarcodeDetectorCtor })
        .BarcodeDetector;
      if (!Detector) {
        stopCamera();
        setScanProblem('此设备不支持扫码，请手动输入');
        return;
      }
      let detector: PairingBarcodeDetector;
      try {
        detector = new Detector({ formats: ['qr_code'] });
      } catch {
        stopCamera();
        setScanProblem('此设备不支持扫码，请手动输入');
        return;
      }
      scanActiveRef.current = true;
      setScanReady(true);
      let detecting = false;
      scanTimerRef.current = window.setInterval(() => {
        const element = scanVideoRef.current;
        if (!scanActiveRef.current || !element || detecting || element.readyState < 2) return;
        detecting = true;
        void detector
          .detect(element)
          .then((results) => {
            if (!scanActiveRef.current) return;
            const raw = results[0]?.rawValue ?? '';
            if (!raw) return;
            const digits = raw.replace(/\D/g, '');
            if (digits.length !== 8) return;
            // Stop the camera before leaving the scan surface; the stream must not
            // keep the Android camera indicator on while the sheet waits for claim.
            stopCamera();
            setScanOpen(false);
            onPairingCodeChange(digits);
            submitCode(digits);
            pairingInputRef.current?.focus();
          })
          .catch((error: unknown) => {
            if (error instanceof DOMException && error.name === 'NotSupportedError') {
              stopCamera();
              setScanProblem('此设备不支持扫码，请手动输入');
            }
          })
          .finally(() => {
            detecting = false;
          });
      }, 300);
    } catch (error) {
      stopCamera();
      const name = error instanceof DOMException ? error.name : '';
      if (
        name === 'NotAllowedError' ||
        name === 'PermissionDeniedError' ||
        name === 'SecurityError'
      ) {
        setScanProblem('相机权限被拒绝。请到系统设置里允许 FocusLink 使用相机，或改用手动输入。');
      } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
        setScanProblem('没有找到可用的后置摄像头，请改用手动输入。');
      } else if (name === 'NotReadableError') {
        setScanProblem('摄像头正被其他应用占用，请关闭后重试，或改用手动输入。');
      } else {
        setScanProblem('摄像头没有启动，请重试或改用手动输入。');
      }
    } finally {
      scanStartingRef.current = false;
      setScanBusy(false);
    }
  };

  const stateTitle = failure ? failure.title : phaseCopy.title;
  const stateDetail = failure
    ? failure.detail
    : phase === 'waiting'
      ? `${phaseCopy.detail} 剩余 ${Math.floor(waitRemainingSeconds / 60)}:${String(
          waitRemainingSeconds % 60,
        ).padStart(2, '0')}。`
      : phase === 'success'
        ? pairingApprovedName
          ? `${pairingApprovedName} 已加入同一同步空间。`
          : phaseCopy.detail
        : phaseCopy.detail;
  const showPairingState = phase !== 'idle';
  const stateBox = (
    <div
      id="focuslink-pairing-code-status"
      className={`connection-pairing-state tone-${failure ? 'danger' : phase}`}
      role="status"
      aria-live="polite"
    >
      <strong>{stateTitle}</strong>
      <span>{stateDetail}</span>
      {phase === 'success' && onPairReset && (
        <button
          type="button"
          className="connection-pairing-again"
          onClick={() => {
            autoSubmittedCodeRef.current = '';
            setScanNotice(null);
            onPairReset();
          }}
        >
          再配对一台
        </button>
      )}
    </div>
  );

  return (
    <motion.div
      className="sheet-backdrop connection-sheet-scrim"
      role="presentation"
      onMouseDown={onClose}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.12, ease: 'linear' }}
    >
      <motion.section
        ref={dialogRef}
        className={`connection-sheet account-sheet${scanOpen ? ' is-scanning' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="connection-title"
        onKeyDown={keepFocusInside}
        onMouseDown={(event) => event.stopPropagation()}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: reduceMotion ? 0 : 0.12, ease: 'linear' }}
      >
        <div className="sheet-handle" aria-hidden="true" />
        <header>
          <div>
            <p className="eyebrow">DEVICE SYNC</p>
            <h2 id="connection-title">多端同步</h2>
          </div>
          <button
            className="sheet-close"
            type="button"
            onClick={onClose}
            aria-label={authenticated ? '关闭设备同步' : '关闭设备同步，返回本机模式'}
          >
            ×
          </button>
        </header>

        {authenticated && (
          <section className="connection-status" aria-label="同步状态">
            <div className="connection-status-head">
              <span
                className={`connection-status-dot tone-${currentConnection.tone}`}
                aria-hidden="true"
              />
              <strong>{currentConnection.value}</strong>
              <span className="connection-status-space">
                {accountLabel ?? 'FocusLink'} · 已加入同步
              </span>
            </div>
            {currentConnection.tone !== 'ok' && <p>{currentConnection.detail}</p>}
            <div className="connection-identity">
              <div className="connection-identity-line">
                <span>本机身份</span>
                <strong>{currentDevice?.displayName ?? localDeviceName ?? '这台设备'}</strong>
              </div>
              <small>
                {currentDevice
                  ? managedDeviceKindLabel(currentDevice.deviceKind)
                  : '等待设备列表确认本机名称'}
                {' · '}
                {lastSyncAt
                  ? `账本最后成功 ${currentLedger.relative} · ${currentLedger.exact}`
                  : '账本尚无成功同步时间'}
              </small>
            </div>
          </section>
        )}

        {notice && (
          <p className="account-sheet-notice" role="status">
            {notice}
          </p>
        )}

        <section className="connection-pairing" aria-labelledby="connection-pairing-title">
          <div className="connection-pairing-heading">
            <p className="connection-pairing-eyebrow">连接另一台设备</p>
            <h3 id="connection-pairing-title">扫码 / 输入码</h3>
          </div>
          <p className="connection-pairing-copy">
            {authenticated
              ? '在桌面上打开「设置 → 多端同步」并读出 8 位码；输入或扫码后，这台手机会批准桌面加入。'
              : '每台设备都有自己的配对码；在桌面上读出 8 位码，输入一次就会把两台设备连到同一同步空间。'}
          </p>

          <form
            className="account-pairing-entry"
            onSubmit={(event) => {
              event.preventDefault();
              onPair(pairingCode);
            }}
          >
            <label htmlFor="focuslink-pairing-code">输入另一台设备显示的本机配对码</label>
            <div className="connection-pairing-input-row">
              <input
                ref={pairingInputRef}
                id="focuslink-pairing-code"
                value={formatPairingCodeInput(pairingCode)}
                onChange={handleCodeChange}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={9}
                placeholder="0000 0000"
                aria-label="8 位设备配对码"
                aria-describedby={
                  showPairingState ? 'focuslink-pairing-code-status' : 'focuslink-pairing-hint'
                }
                disabled={primaryBusy || phase === 'success'}
              />
              <button
                type="button"
                className="connection-pairing-scan"
                onClick={scanOpen ? useManualPairing : () => void startScan()}
                disabled={busy || primaryBusy || phase === 'success'}
                aria-label={scanOpen ? '收起扫码改用手动输入' : '扫码输入 8 位配对码'}
              >
                <QrCode aria-hidden="true" />
                <span>{scanOpen ? '收起' : '扫码'}</span>
              </button>
            </div>

            {scanOpen && (
              <div className="connection-scan" aria-label="扫码取景">
                <div className="connection-scan-heading">
                  <p className="connection-pairing-eyebrow">扫码配对</p>
                  <h3>对准桌面上的二维码</h3>
                </div>
                <p className="connection-pairing-copy">
                  摄像头只用于读取桌面上的 8 位配对码，识别后立即关闭。
                </p>
                <div className="connection-scan-stage">
                  <video
                    ref={scanVideoRef}
                    className="connection-scan-video"
                    muted
                    playsInline
                    tabIndex={-1}
                    aria-label="后置摄像头扫码取景"
                  />
                  <span className="connection-scan-corner is-tl" aria-hidden="true" />
                  <span className="connection-scan-corner is-tr" aria-hidden="true" />
                  <span className="connection-scan-corner is-bl" aria-hidden="true" />
                  <span className="connection-scan-corner is-br" aria-hidden="true" />
                  {!scanReady && (
                    <div className="connection-scan-overlay" role="status">
                      {scanBusy ? '正在打开摄像头…' : scanProblem ? '摄像头不可用' : '准备摄像头…'}
                    </div>
                  )}
                </div>
                {scanProblem ? (
                  <p className="connection-scan-problem" role="status">
                    {scanProblem}
                  </p>
                ) : (
                  <p className="connection-scan-hint" role="status">
                    把桌面上的二维码放进取景框，识别成功后会自动批准。
                  </p>
                )}
                <div className="connection-scan-actions">
                  {scanProblem && (
                    <button type="button" onClick={() => void startScan()}>
                      重试扫码
                    </button>
                  )}
                  <button type="button" onClick={useManualPairing}>
                    改用手动输入
                  </button>
                </div>
              </div>
            )}
            {showPairingState && stateBox}
            <button
              className="primary-button connection-pairing-submit"
              type="submit"
              disabled={primaryDisabled}
            >
              {primaryLabel}
            </button>
            {(!showPairingState || scanNotice) && (
              <p
                id="focuslink-pairing-hint"
                className={`account-pairing-hint${scanNotice ? ' is-problem' : ''}`}
                role="status"
              >
                {scanNotice ?? '桌面上的码 10 分钟内有效；输入或扫描后这台手机会自动批准。'}
              </p>
            )}
          </form>
        </section>

        {authenticated && (
          <MobileDeviceRoster
            devices={devices}
            currentDeviceId={currentDeviceId}
            currentConnection={currentConnection}
            lastSyncAt={lastSyncAt ?? null}
            busy={busy}
            onRevokeDevice={onRevokeDevice}
          />
        )}

        {pairingOffer && (
          <div className="account-pairing-offer" role="status">
            <span>本机配对码 · 请在另一台设备输入</span>
            <strong>
              {pairingOffer.code.slice(0, 4)} {pairingOffer.code.slice(4)}
            </strong>
            <small>
              有效期内输错可重试 · 剩余 {Math.floor(remainingSeconds / 60)}:
              {String(remainingSeconds % 60).padStart(2, '0')}
            </small>
            <button
              type="button"
              onClick={() => {
                const copy = navigator.clipboard?.writeText(pairingOffer.code);
                if (!copy) return;
                void copy
                  .then(() => {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1_500);
                  })
                  .catch(() => setCopied(false));
              }}
            >
              {copied ? '已复制' : '复制配对码'}
            </button>
          </div>
        )}

        <button
          type="button"
          className="account-refresh-pairing"
          onClick={onCreatePairingCode}
          disabled={busy || primaryBusy}
        >
          {pairingOffer ? '刷新本机配对码' : '显示本机配对码'}
        </button>

        {authenticated && (
          <div className="sheet-secondary-actions account-sheet-actions">
            <button type="button" onClick={onClearCache} disabled={busy}>
              清除本机缓存
            </button>
            <button type="button" onClick={onLogout} disabled={busy}>
              退出此设备同步
            </button>
          </div>
        )}
        {!authenticated && (
          <button className="account-sheet-local" type="button" onClick={onClose}>
            暂不配对，继续本机使用
          </button>
        )}
      </motion.section>
    </motion.div>
  );
}

function MobileDeviceRoster({
  devices,
  currentDeviceId,
  currentConnection,
  lastSyncAt,
  busy,
  onRevokeDevice,
}: {
  devices: DeviceSyncManagedDevice[];
  currentDeviceId?: string;
  currentConnection: MobileSettingsFact;
  lastSyncAt: number | null;
  busy: boolean;
  onRevokeDevice: (deviceId: string) => void;
}) {
  const groups = groupManagedDevices(devices, currentDeviceId);
  const currentLedger = presentObservedTime(lastSyncAt);
  // WebView 里 window.confirm 不落地，回调一次都不会跑；删除确认必须走应用内弹窗。
  const [pendingRevoke, setPendingRevoke] = useState<DeviceSyncManagedDevice | null>(null);
  const renderRow = (device: DeviceSyncManagedDevice, isCurrent = false) => {
    const activity = presentManagedDeviceActivity(device);
    return (
      <div
        className={`account-device-row ${isCurrent ? 'is-current' : ''} tone-${
          isCurrent ? currentConnection.tone : activity.tone
        }`}
        key={device.deviceId}
      >
        <div className="account-device-copy">
          <strong>{device.displayName}</strong>
          <span>
            {managedDeviceKindLabel(device.deviceKind)} ·{' '}
            {isCurrent ? currentConnection.value : activity.value}
          </span>
          <small>
            {isCurrent
              ? lastSyncAt
                ? `账本最后成功 ${currentLedger.relative} · ${currentLedger.exact}`
                : '账本尚无成功同步时间'
              : activity.detail}
          </small>
        </div>
        {isCurrent ? (
          <div className="account-device-actions">
            <span className="account-device-current">当前设备</span>
            <button
              type="button"
              disabled
              aria-label={`当前设备不能删除：${device.displayName}`}
              title="当前设备不能删除，请在另一台已配对设备上操作"
            >
              <Trash2 aria-hidden="true" />
              <span className="sr-only">删除设备</span>
            </button>
          </div>
        ) : (
          <div className="account-device-actions">
            <button
              type="button"
              onClick={() => setPendingRevoke(device)}
              disabled={busy}
              aria-label={`删除 ${device.displayName}`}
              title="删除设备"
            >
              <Trash2 aria-hidden="true" />
              <span className="sr-only">删除设备</span>
            </button>
          </div>
        )}
        {isCurrent && (
          <p className="account-device-reason">
            当前设备不能在这里删除；要移除本机，请用另一台已配对设备操作。
          </p>
        )}
      </div>
    );
  };
  return (
    <section className="account-device-roster" aria-label="已配对设备">
      <header className="account-device-roster-heading">
        <strong>已配对设备</strong>
        <span>{devices.length} 台</span>
      </header>
      {groups.current ? renderRow(groups.current, true) : null}
      {groups.regular.length > 0 && (
        <details className="account-device-more">
          <summary>
            <span>其他设备</span>
            <span>{groups.regular.length} 台</span>
            <ChevronDown aria-hidden="true" />
          </summary>
          <div>{groups.regular.map((device) => renderRow(device))}</div>
        </details>
      )}
      {groups.inactiveOrTest.length > 0 && (
        <details className="account-device-more is-inactive">
          <summary>
            <span>无效与测试设备</span>
            <span>{groups.inactiveOrTest.length} 台</span>
            <ChevronDown aria-hidden="true" />
          </summary>
          <div>{groups.inactiveOrTest.map((device) => renderRow(device))}</div>
        </details>
      )}
      <MobileConfirmDialog
        open={pendingRevoke !== null}
        title={`删除“${pendingRevoke?.displayName ?? ''}”？`}
        description="删除后这台设备立即失去同步凭据，需要重新配对才能恢复；本机记录和云端账本都不会被删。"
        confirmLabel="删除设备"
        danger
        onCancel={() => setPendingRevoke(null)}
        onConfirm={() => {
          const target = pendingRevoke;
          setPendingRevoke(null);
          if (target) onRevokeDevice(target.deviceId);
        }}
      />
    </section>
  );
}
