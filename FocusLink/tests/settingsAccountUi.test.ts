import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const source = fs.readFileSync(
  path.join(process.cwd(), 'src', 'features', 'settings', 'SettingsPanel.tsx'),
  'utf8',
);
const preloadSource = fs.readFileSync(path.join(process.cwd(), 'electron', 'preload.ts'), 'utf8');
const ipcSource = fs.readFileSync(path.join(process.cwd(), 'electron', 'ipc.ts'), 'utf8');
const presentationSource = fs.readFileSync(
  path.join(process.cwd(), 'src', 'features', 'settings', 'deviceSyncStatusPresentation.ts'),
  'utf8',
);
const screenshotSource = fs.readFileSync(
  path.join(process.cwd(), 'scripts', 'regression', 'settings-screenshot.ts'),
  'utf8',
);

describe('desktop FocusLink account settings', () => {
  it('keeps service internals out of the normal settings surface', () => {
    expect(source).not.toContain('服务地址');
    expect(source).not.toContain('访问令牌');
    expect(source).not.toContain('编辑连接');
    expect(source).not.toContain('deviceSync.endpoint');
    expect(source).not.toContain('deviceSyncToken');
  });

  it('offers one-directional pairing with a QR code, an 8-digit code and logout', () => {
    expect(source).toContain('用手机扫这个码');
    expect(source).toContain('8 位设备配对码');
    expect(source).toContain('刷新配对码');
    expect(source).toContain('settings-pairing-qr');
    expect(source).toContain('createPairingQrMatrix');
    expect(source).toContain('formatDeviceSyncCountdown');
    expect(source).toContain('本机功能不依赖账号');
    expect(source).toContain('退出此设备同步');
    expect(source).toContain('当前设备不能删除');
    expect(source).toContain('删除设备');
    expect(source).toContain('立即同步');
    expect(source).toContain("deviceSyncBusyAction === 'pair-code'");
    expect(source).toContain('<Icon.Refresh size="xs" />');
    // 配对只保留「手机加入这台电脑」一个方向，不再并排两个输入框。
    expect(source).not.toContain('输入另一台设备显示的本机配对码');
    expect(source).not.toContain('focuslink-desktop-pairing-code');
    expect(source).not.toContain("deviceSyncBusyAction === 'redeem'");
    expect(source).not.toContain('handleRedeemDevicePairingCode');
    expect(source).not.toContain('首次授权（只需一次）');
  });

  it('offers eight distinct desktop interface-font previews', () => {
    for (const profile of [
      'noto',
      'noto-serif',
      'wenkai',
      'zhisong',
      'marker',
      'xihei',
      'smiley',
      'kuaile',
    ]) {
      expect(source).toContain(`id: '${profile}'`);
    }
    expect(source).toContain("label: '思源宋体'");
    expect(source).toContain("label: '站酷快乐体'");
  });

  it('no longer offers any third-party task adapter in the settings surface', () => {
    // L1（2026-09-27）：滴答清单/CLI/OAuth 已从 UI 退役，后端实现暂时保留但不暴露。
    expect(source).not.toContain('外部任务导入');
    expect(source).not.toContain('dida-sync');
    expect(source).not.toContain('dida-oauth');
    expect(source).not.toContain('dida-connection');
    expect(source).not.toContain('taskSource');
    expect(source).not.toContain('ticktickCli');
    expect(source).not.toContain('滴答');
    expect(source).not.toContain('TickTick');
    // 番茄 To-do 是独立链路，必须保留。
    expect(source).toContain("id: 'tomatodo'");
  });

  it('renders the three-column workspace and the bottom sync-health bar', () => {
    expect(source).toContain("} from './deviceSyncStatusPresentation';");
    expect(source).toContain('settings-devices-grid');
    expect(source).toContain('settings-device-card-self');
    expect(source).toContain('settings-device-card-pair');
    expect(source).toContain('settings-device-card-roster');
    expect(source).toContain('settings-device-health');
    expect(source).toContain('settings-device-health-facts');
    expect(source).toContain('presentLocalDevicePresence');
    expect(source).toContain('presentManagedDevicePresence');
    expect(source).toContain('客户端版本');
    expect(source).toContain('账本条数');
    expect(source).toContain('最后成功同步');
    expect(presentationSource).toContain("label: '最近成功'");
    expect(presentationSource).toContain("label: '最近失败'");
    expect(presentationSource).toContain("label: '下次重试'");
    expect(presentationSource).toContain("label: '重试次数'");
    // 旧的三张状态卡与右下角诊断标签不再出现。
    expect(source).not.toContain('settings-device-fact-grid');
    expect(source).not.toContain('settings-diagnostic-kind');
    expect(source).not.toContain('presentDeviceSyncOverview(deviceSyncStatus)');
    expect(source).not.toContain('deviceSyncTransportUnavailable');
    expect(source).not.toContain('deviceSyncConflictOnly');
    expect(source).not.toContain('无法连接跨设备同步服务|跨设备同步请求超时');
    expect(source).not.toContain('当前设备 · 正在同步');
  });

  it('drives sync health from the machine-code presentation instead of raw IPC text', () => {
    expect(source).toContain(
      'presentDeviceSyncHealth(deviceSyncStatus, deviceSyncHealth, devicesNow)',
    );
    expect(source).toContain('observeDeviceSyncHealth');
    expect(source).toContain('recordDeviceSyncAttempt');
    expect(source).toContain('health.lastSuccess');
    expect(source).toContain('health.failure');
    expect(source).toContain('health.nextRetry');
    expect(source).toContain('health.retryCount');
    // 失败原因只能来自 presentDeviceSyncError 的人话标题，不能在 JSX 里拼机器码。
    expect(source).not.toMatch(/settings-device-health-value[^<]*\{?\s*deviceSyncError/);
    expect(source).not.toContain('authentication_failed');
  });

  it('separates TomaToDo local, bridge, upload and phone-delivery facts', () => {
    expect(source).toContain("label: '本机写入'");
    expect(presentationSource).toContain("label: '上传队列'");
    expect(presentationSource).toContain('`${safeExpired} 条历史已停止重试`');
    expect(source).toContain("label: '手机端显示'");
    expect(source).toContain('presentTomatodoBridgeStatus(tomatodoBridge)');
    expect(source).toContain('presentTomatodoQueue(');
    expect(source).toContain('settings-tomatodo-expired');
    expect(source).toContain('上传确认不能代替手机投递确认');
    expect(source).toContain('检查状态');
    expect(source).not.toContain("return tomatodoBridge.error || '连接失败，可重新尝试'");
  });

  it('screenshots deterministic mixed sync states and checks preview clipping', () => {
    expect(screenshotSource).toContain("deviceFixtureMode: 'live' | 'offline-history'");
    expect(screenshotSource).toContain("lastError: 'network_error'");
    expect(screenshotSource).toContain("state: 'launch-failed'");
    expect(screenshotSource).toContain('uploadable: 2');
    expect(screenshotSource).toContain('expired: 223');
    expect(screenshotSource).toContain("captureMain('settings-devices-offline-history'");
    expect(screenshotSource).toContain("captureMain('settings-devices-roster-history'");
    expect(screenshotSource).toContain('assertDesktopAppearancePreviews');
    expect(screenshotSource).toContain('result.fontCount !== 8 || result.timerCount !== 9');
  });

  it('does not expose retired endpoint, token or pairing writes through renderer IPC', () => {
    expect(preloadSource).not.toContain('device-sync:configure');
    expect(preloadSource).not.toContain('device-sync:quick-setup');
    expect(preloadSource).not.toContain('device-sync:create-pairing-offer');
    expect(ipcSource).not.toContain("ipcMain.handle('device-sync:configure'");
    expect(ipcSource).not.toContain("ipcMain.handle('device-sync:quick-setup'");
    expect(ipcSource).not.toContain("ipcMain.handle('device-sync:create-pairing-offer'");
    expect(preloadSource).toContain('device-sync:create-pairing-code');
    expect(preloadSource).toContain('device-sync:poll-pairing-code');
    expect(preloadSource).toContain('device-sync:approve-pairing-code');
    expect(preloadSource).toContain('device-sync:redeem-pairing-code');
    expect(ipcSource).toContain("ipcMain.handle('device-sync:create-pairing-code'");
    expect(ipcSource).toContain("ipcMain.handle('device-sync:poll-pairing-code'");
    expect(ipcSource).toContain("ipcMain.handle('device-sync:approve-pairing-code'");
    expect(ipcSource).toContain("ipcMain.handle('device-sync:redeem-pairing-code'");
    expect(ipcSource).toContain('sanitizeRendererSettingsPatch(requested)');
  });
});
