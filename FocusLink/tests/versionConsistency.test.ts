import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// 版本号漂移是本项目踩过的坑：1.11.8 打包时 APP_VERSION 升了、APP_DISPLAY_VERSION 忘改，
// 设置页会一直显示旧版本。这里把四处必须一致的值钉死。
const root = join(__dirname, '..');
const versionSource = readFileSync(join(root, 'shared/version.ts'), 'utf8');
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  version: string;
};
const builderYml = readFileSync(join(root, 'electron-builder.yml'), 'utf8');
const gradle = readFileSync(join(root, 'android/app/build.gradle'), 'utf8');
const gradleTest = readFileSync(
  join(root, 'android/app/src/test/java/app/focuslink/mobile/FocusLinkConfigTest.java'),
  'utf8',
);

const version = /export const APP_VERSION = '([^']+)'/.exec(versionSource)?.[1] ?? '';
const display = /export const APP_DISPLAY_VERSION = '([^']+)'/.exec(versionSource)?.[1] ?? '';
const releaseDir = /export const APP_RELEASE_DIR = '([^']+)'/.exec(versionSource)?.[1] ?? '';

describe('版本号一致性', () => {
  it('APP_VERSION、APP_DISPLAY_VERSION、package.json 三处相同', () => {
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(display).toBe(version);
    expect(packageJson.version).toBe(version);
  });

  it('APP_RELEASE_DIR 指向与版本号匹配的目录', () => {
    const [major, minor, patch] = version.split('.');
    expect(releaseDir).toBe(`release-v${major}${minor}${patch}`);
  });

  it('electron-builder 输出目录与 APP_RELEASE_DIR 相同', () => {
    expect(builderYml).toContain(`output: ../${releaseDir}`);
  });

  it('Android versionName 与 versionCode 跟版本号同步', () => {
    expect(gradle).toContain(`versionName "${version}"`);
    const versionCode = Number(/versionCode (\d+)/.exec(gradle)?.[1] ?? '0');
    expect(versionCode).toBeGreaterThan(0);
    expect(gradleTest).toContain(`assertEquals("${version}", BuildConfig.VERSION_NAME)`);
  });
});
