import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const installerScript = readFileSync(resolve('build/installer.nsh'), 'utf8');
const builderConfig = readFileSync(resolve('electron-builder.yml'), 'utf8');
const packageManifest = readFileSync(resolve('package.json'), 'utf8');
const builderPatchScript = readFileSync(
  resolve('scripts/build/patch-electron-builder-nsis.cjs'),
  'utf8',
);

describe('Windows installer process policy', () => {
  it('keeps the smoke bypass and closes current-user instances without enumeration', () => {
    expect(builderConfig).toContain('include: build/installer.nsh');
    expect(packageManifest).toContain('node scripts/build/patch-electron-builder-nsis.cjs');
    expect(packageManifest).toMatch(
      /"dist": "node scripts\/build\/patch-electron-builder-nsis\.cjs && npm run build/,
    );
    expect(packageManifest).toMatch(
      /"dist:win": "node scripts\/build\/patch-electron-builder-nsis\.cjs && npm run build/,
    );
    expect(builderPatchScript).toContain('customUninstallRetryExhausted');
    expect(builderPatchScript).toContain('retry hook anchor was not found');
    expect(installerScript).toContain('FOCUSLINK_INSTALLER_SKIP_CLOSE');
    expect(installerScript).toContain('/fi "USERNAME eq %USERDOMAIN%\\%USERNAME%"');
    expect(installerScript).not.toContain('/fi "USERNAME eq %USERNAME%"');
    expect(installerScript).toContain("Get-Process -Name 'FocusLink'");
    expect(installerScript).toContain("TrimEnd('\\')+'\\'");
    expect(installerScript).toContain('StartsWith($$profileRoot');
    expect(installerScript).toContain('Stop-Process -Force');
    expect(installerScript).toContain('/f /im "${APP_EXECUTABLE_FILENAME}"');
    expect(
      installerScript.match(/\/f \/im "\$\{APP_EXECUTABLE_FILENAME\}"/g)?.length,
    ).toBeGreaterThanOrEqual(2);
    expect(installerScript).toContain('$$attempt -lt 8');
    expect(installerScript).toContain('Start-Sleep -Milliseconds 400');
    expect(installerScript).toContain('$SYSDIR\\cmd.exe');
    expect(installerScript).not.toContain('%SYSTEMROOT%');
    expect(installerScript).toContain('!macro customInit');
    expect(installerScript).toContain('Kernel32::SetEnvironmentVariable');
    expect(installerScript).toContain('!macro customUninstallRetryExhausted');
    expect(installerScript).toContain('!macro customUnInstallCheck');
    expect(installerScript).not.toContain('${if} $R0 == 2');
    expect(installerScript).toContain('${if} $installationDir != ""');
    expect(installerScript).not.toContain('${andIf} $installationDir == $INSTDIR');
    expect(installerScript).not.toContain('RMDir /r "$installationDir"');
    expect(installerScript).toContain('overwrite the registry-derived installation path');
    expect(installerScript).toContain('IfErrors focuslink_uninstall_launch_failed 0');
    expect(installerScript).not.toContain('ReadRegStr $R7 SHELL_CONTEXT');
    expect(installerScript).not.toContain('StrCpy $R7 "$INSTDIR"');
  });

  it('bounds shutdown and preserves unknown uninstall failures in silent upgrades', () => {
    expect(installerScript).not.toMatch(/nsExec::Exec (?!\/TIMEOUT=)/);
    expect(installerScript).toContain('IfSilent');
    expect(installerScript).toContain(
      'ReadRegStr $R8 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"',
    );
    expect(installerScript).toContain('StrCmp $R8 "${VERSION}"');
    expect(installerScript).toContain('SetErrorLevel 3');
    expect(installerScript).toContain('StrCmp $R0 "2"');
    expect(installerScript).toContain('IfFileExists "$installationDir\\resources\\app.asar"');
    expect(installerScript).toContain(
      'IfFileExists "$installationDir\\${APP_EXECUTABLE_FILENAME}"',
    );
    expect(installerScript).toContain('focuslink_no_processes');
  });

  it('cleans the portable wrapper and its descendants without touching unrelated instances', async () => {
    const modulePath = '../scripts/verify/isolated-process-tree.mjs';
    const { descendants } = await import(modulePath);
    expect(descendants(50, '81|62\r\n62|50\r\n71|1\r\n50|1\r\n72|71')).toEqual([50, 62, 81]);
    expect(() => descendants(0, '1|0')).toThrow();
    expect(() => descendants(50, '')).toThrow();
    for (const file of ['perf-budget', 'packaged-startup']) {
      expect(readFileSync(resolve('scripts/verify/' + file + '.mjs'), 'utf8')).toContain(
        'await stopIsolatedTree(',
      );
    }
  });

  it('never scans other accounts or walks the Chromium process tree', () => {
    expect(installerScript).not.toMatch(/nsProcess::/);
    expect(installerScript).not.toMatch(/\btasklist\b/i);
    expect(installerScript).not.toMatch(/taskkill[^\r\n]*\/t\b/i);
    expect(installerScript).not.toContain('FileOpen');
    expect(installerScript).not.toContain('NSIS_HOOK_PREINSTALL');
  });
});
