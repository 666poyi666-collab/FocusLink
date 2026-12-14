#!/usr/bin/env node
/**
 * FocusLink 发布记录校验（v1.6.6 起）
 *
 * 背景（用户 2026-10-17 拍板）：安装包永远不进入 Git，只作为 GitHub Release 附件分发；
 * Git 只保存源码与该版本可核对的发布记录（本脚本校验的版本源、README、CHANGELOG、
 * 设计基线、发布目录里的 RELEASE_NOTES.md）。因此本脚本**不**校验 exe/portable 是否被提交，
 * 也**不**要求发布产物是 tag 的直接子提交。
 *
 * 用法（FocusLink/ 或仓库根均可）：
 *   node scripts/release/verify-release-record.mjs
 *   node scripts/release/verify-release-record.mjs --version 1.6.6 --repo-root <dir>
 *
 * 退出码 0 = 全部通过；1 = 任一项失败（逐行打印 `OK|FAIL <检查名> <实际值>`）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const COMMIT = /^[0-9a-f]{7,40}$/i;
const SHA256 = /^[0-9a-f]{64}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function releaseDirectoryName(version) {
  return `release-v${String(version).replace(/\./g, '')}`;
}

function match1(text, regex) {
  if (typeof text !== 'string') return null;
  const match = text.match(regex);
  return match ? match[1] : null;
}

/** 纯函数：只吃文本，便于测试直接构造 fixture。 */
export function evaluateReleaseRecord(input) {
  const version = String(input.version ?? '');
  const files = input.files ?? {};
  const results = [];
  const check = (name, ok, actual) => {
    results.push({ name, ok: Boolean(ok), actual: actual === undefined || actual === null ? '' : String(actual) });
  };

  const [major, minor] = version.split('.');
  const baseline = `v${major}.${minor}`;
  const releaseDir = releaseDirectoryName(version);

  let packageJson = null;
  try {
    packageJson = JSON.parse(files.packageJson ?? '');
  } catch {
    packageJson = null;
  }
  check('package.json version', packageJson?.version === version, packageJson?.version ?? 'unparsable');

  let packageLock = null;
  try {
    packageLock = JSON.parse(files.packageLock ?? '');
  } catch {
    packageLock = null;
  }
  check(
    'package-lock.json version (top level + root package)',
    packageLock?.version === version && packageLock?.packages?.['']?.version === version,
    `${packageLock?.version ?? 'unparsable'} / ${packageLock?.packages?.['']?.version ?? 'n/a'}`,
  );

  const appVersion = match1(files.sharedVersion, /APP_VERSION\s*=\s*'([^']+)'/);
  const appReleaseDir = match1(files.sharedVersion, /APP_RELEASE_DIR\s*=\s*'([^']+)'/);
  check('shared/version.ts APP_VERSION', appVersion === version, appVersion ?? 'missing');
  check('shared/version.ts APP_RELEASE_DIR', appReleaseDir === releaseDir, appReleaseDir ?? 'missing');

  const builderOutput = match1(files.electronBuilder, /^\s*output:\s*\.\.\/(\S+)\s*$/m);
  check('electron-builder.yml output directory', builderOutput === releaseDir, builderOutput ?? 'missing');

  const gradleName = match1(files.gradle, /versionName\s+"([^"]+)"/);
  const gradleCode = match1(files.gradle, /versionCode\s+(\d+)/);
  check('android build.gradle versionName', gradleName === version, gradleName ?? 'missing');
  check(
    'android build.gradle versionCode',
    Number.isInteger(Number(gradleCode)) && Number(gradleCode) > 0,
    gradleCode ?? 'missing',
  );
  const gradleTestName = match1(
    files.gradleTest,
    /assertEquals\(\s*"([^"]+)"\s*,\s*BuildConfig\.VERSION_NAME\s*\)/,
  );
  check('FocusLinkConfigTest.java BuildConfig.VERSION_NAME assertion', gradleTestName === version, gradleTestName ?? 'missing');

  const readmeVersions = Array.isArray(files.readme)
    ? files.readme
    : String(files.readme ?? '')
        .split(/\r?\n/)
        .map((line) => line.match(/^>\s*当前版本：v(\d+\.\d+\.\d+)\s*$/))
        .filter(Boolean)
        .map((match) => match[1]);
  check(
    'README current version line (exactly one, matches package.json)',
    readmeVersions.length === 1 && readmeVersions[0] === version,
    readmeVersions.join(', ') || 'missing',
  );

  const changelogVersion = match1(files.changelog, /^##\s+v(\d+\.\d+\.\d+)\s+-\s+(\d{4}-\d{2}-\d{2})/m);
  const changelogVersionOnly = String(files.changelog ?? '').match(
    /^##\s+v(\d+\.\d+\.\d+)\s+-\s+(\d{4}-\d{2}-\d{2})/m,
  );
  check('CHANGELOG top version', changelogVersion === version, changelogVersion ?? changelogVersionOnly?.[1] ?? 'missing');
  check(
    'CHANGELOG top entry date',
    DATE.test(changelogVersionOnly?.[2] ?? ''),
    changelogVersionOnly?.[2] ?? 'missing',
  );

  check(
    'frontend-design baseline mention',
    String(files.frontendReadme ?? '').includes(baseline),
    String(files.frontendReadme ?? '').includes(baseline) ? baseline : 'missing',
  );
  check(
    'backend-design baseline mention',
    String(files.backendReadme ?? '').includes(baseline),
    String(files.backendReadme ?? '').includes(baseline) ? baseline : 'missing',
  );

  const notes = typeof files.notes === 'string' ? files.notes : null;
  check('release notes file exists', notes !== null, notes === null ? `${releaseDir}/RELEASE_NOTES.md missing` : 'present');
  const notesText = notes ?? '';
  const notesReleaseDate = match1(notesText, /^>\s*发布日期：(\d{4}-\d{2}-\d{2})\s*$/m);
  check('release notes 发布日期', DATE.test(notesReleaseDate ?? ''), notesReleaseDate ?? 'missing');
  const notesCommit = match1(notesText, /^>\s*对应提交：`?([0-9a-f]{7,40})`?\s*$/im);
  check('release notes 对应提交', COMMIT.test(notesCommit ?? ''), notesCommit ?? 'missing');
  const notesKind = match1(notesText, /^>\s*发布类型：(.+)$/m);
  check(
    'release notes 发布类型（正式版 或 候选补丁）',
    notesKind !== null && /^(正式版|候选补丁)/.test(notesKind.trim()),
    notesKind ?? 'missing',
  );
  const notesStatus = match1(notesText, /^>\s*验证状态：(.+)$/m);
  check('release notes 验证状态', Boolean(notesStatus && notesStatus.trim().length > 0), notesStatus ?? 'missing');

  for (const kind of ['x64', 'x64-portable']) {
    const row = String(notesText)
      .split(/\r?\n/)
      .find((line) => line.includes(`FocusLink-${version}-${kind}.exe`));
    const hash = row ? (row.match(/[0-9a-f]{64}/i) ?? [null])[0] : null;
    check(`release notes SHA256 row (${kind})`, SHA256.test(hash ?? ''), hash ?? 'missing');
  }

  if (Array.isArray(input.releaseDirEntries)) {
    const expected = [
      `FocusLink-${version}-x64.exe`,
      `FocusLink-${version}-x64-portable.exe`,
      'SHA256SUMS.txt',
      'RELEASE_NOTES.md',
    ].sort();
    const actual = [...input.releaseDirEntries].sort();
    check(
      `${releaseDir} local four-file set`,
      actual.length === expected.length && expected.every((name, index) => name === actual[index]),
      actual.join(', ') || 'empty',
    );
  }

  return { ok: results.every((result) => result.ok), results };
}

/** 从磁盘读取校验输入；缺失文件读成 null/undefined，由纯函数判 FAIL。 */
export function readReleaseRecordInput(repoRoot, version) {
  const read = (relative) => {
    try {
      return fs.readFileSync(path.join(repoRoot, relative), 'utf8');
    } catch {
      return undefined;
    }
  };
  const releaseDir = path.join(repoRoot, releaseDirectoryName(version));
  let releaseDirEntries = null;
  try {
    releaseDirEntries = fs
      .readdirSync(releaseDir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch {
    releaseDirEntries = null;
  }
  return {
    version,
    files: {
      packageJson: read('FocusLink/package.json') ?? read('package.json'),
      packageLock: read('FocusLink/package-lock.json') ?? read('package-lock.json'),
      sharedVersion: read('FocusLink/shared/version.ts'),
      electronBuilder: read('FocusLink/electron-builder.yml'),
      gradle: read('FocusLink/android/app/build.gradle'),
      gradleTest: read(
        'FocusLink/android/app/src/test/java/app/focuslink/mobile/FocusLinkConfigTest.java',
      ),
      readme: read('README.md'),
      changelog: read('CHANGELOG.md'),
      frontendReadme: read('FocusLink/frontend-design/README.md'),
      backendReadme: read('FocusLink/backend-design/README.md'),
      notes: read(`${releaseDirectoryName(version)}/RELEASE_NOTES.md`),
    },
    releaseDirEntries,
  };
}

function parseArgs(argv) {
  const options = { version: null, repoRoot: null };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--version') {
      options.version = argv[index + 1];
      index += 1;
    } else if (argv[index] === '--repo-root') {
      options.repoRoot = argv[index + 1];
      index += 1;
    }
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(options.repoRoot ?? path.join(here, '..', '..', '..'));
  const version =
    options.version ??
    (() => {
      try {
        return JSON.parse(
          fs.readFileSync(path.join(repoRoot, 'FocusLink/package.json'), 'utf8'),
        ).version;
      } catch {
        return null;
      }
    })();
  if (!version) {
    console.error('FAIL package-version 无法确定版本（package.json 不可读，且未传 --version）');
    process.exit(1);
  }

  const { results } = evaluateReleaseRecord(readReleaseRecordInput(repoRoot, version));
  console.log(`[release-record] repo=${repoRoot} version=${version}`);
  for (const result of results) {
    console.log(`${result.ok ? 'OK  ' : 'FAIL'} ${result.name} = ${result.actual}`);
  }
  const failed = results.filter((result) => !result.ok);
  if (failed.length > 0) {
    console.error(`\n[release-record] ${failed.length}/${results.length} 项失败`);
    process.exit(1);
  }
  console.log(`\n[release-record] 全部 ${results.length} 项通过`);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main();
}
