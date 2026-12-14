import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

// 便携版的启动 PID 属于解压器，必须在它退出前记录整个子树。
export function descendants(rootPid, rows) {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0 || !rows.trim())
    throw new Error('无法确认测试进程树');
  const tree = new Set([rootPid]);
  const pairs = rows
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      if (!/^\d+\|\d+$/.test(line)) throw new Error('进程树格式无效');
      return line.split('|').map(Number);
    });
  let size;
  do {
    size = tree.size;
    for (const [pid, parent] of pairs) if (pid > 0 && tree.has(parent)) tree.add(pid);
  } while (size !== tree.size);
  return [...tree];
}

function powershell(command) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 15000,
  }).trim();
}

export async function stopIsolatedTree(rootPid) {
  const rows = powershell(
    '$ErrorActionPreference="Stop"; Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)|$($_.ParentProcessId)" }',
  );
  const pids = descendants(rootPid, rows);
  const ids = pids.join(',');
  // 先停应用再让解压器自行回收临时目录。仍存活的进程按本轮记录的 PID 回收。
  const targets = pids.length > 1 ? pids.slice(1).join(',') : ids;
  powershell('Stop-Process -Id ' + targets + ' -Force -ErrorAction SilentlyContinue; exit 0');
  await delay(600);
  const remaining = () =>
    powershell(
      '$ids=@(' +
        ids +
        '); Get-Process -ErrorAction Stop | Where-Object { $ids -contains $_.Id } | ForEach-Object { $_.Id }',
    );
  if (remaining()) {
    powershell('Stop-Process -Id ' + ids + ' -Force -ErrorAction SilentlyContinue; exit 0');
    await delay(600);
    if (remaining()) throw new Error('测试进程未退出 ' + ids);
  }
  console.log('[cleanup] 已确认 PID 全部退出 ' + ids);
  return pids;
}
