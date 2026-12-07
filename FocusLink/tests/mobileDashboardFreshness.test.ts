import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DashboardView } from '../src/mobile/DashboardView';
import type { CachedBundle } from '../src/mobile/cache';

/**
 * 移动端统计看板的数据来源透明度（v1.12.2）。
 *
 * 「移动端统计和 PC 端不同步」有两个独立成因：
 *
 *   ① 统计内核不同 —— 已在 statsCrossDeviceParity 统一到 buildSessionAnalytics。
 *   ② 数据来源不同 —— 手机读「云端已确认账本 + 本机待上传队列」，电脑读本机 SQLite。
 *      电脑上刚做完的那段还没传上去时，手机本来就不该有它。
 *
 * 第二点无法也不该靠"让两边数字强行相等"解决（那会显示不存在的数据），
 * 但必须**在页面上说清楚**：用户在看哪一份、截至什么时候、有几条只在本机。
 */
describe('移动端统计看板的数据来源透明度（v1.12.2）', () => {
  const source = readFileSync(resolve('src/mobile/DashboardView.tsx'), 'utf8');
  const css = readFileSync(resolve('src/mobile/dashboard-v2.css'), 'utf8');
  const now = new Date(2026, 6, 21, 12, 0, 0, 0).getTime();

  function render(options: { lastSyncAt: number | null; configured?: boolean }): string {
    return renderToStaticMarkup(
      createElement(DashboardView, {
        records: [makeRecord()],
        ready: true,
        configured: options.configured ?? true,
        lastSyncAt: options.lastSyncAt,
        cursor: 'cursor-1',
        tasks: [],
        referenceNow: now,
      }),
    );
  }

  it('云端已同步时写明账本截至时间', () => {
    const markup = render({ lastSyncAt: new Date(2026, 6, 21, 9, 30).getTime() });
    expect(markup).toContain('class="dashboard-freshness"');
    expect(markup).toContain('云端账本截至 09:30');
  });

  it('从未同步过时如实说明，不假装数据是最新的', () => {
    expect(render({ lastSyncAt: null })).toContain('云端账本尚未同步过');
  });

  it('未配置云同步时明说只统计这台手机', () => {
    expect(render({ lastSyncAt: null, configured: false })).toContain(
      '未连接云同步 · 只统计这台手机上的记录',
    );
  });

  it('今日次数和时间轴包含昨晚开始的会话，只显示今天的专注时长', () => {
    const record = makeRecord();
    const startedAt = new Date(2026, 6, 20, 23, 0).getTime();
    const endedAt = new Date(2026, 6, 21, 1, 20).getTime();
    const activeElapsedMs = endedAt - startedAt;
    Object.assign(record.bundle.session, {
      startedAt,
      endedAt,
      activeElapsedMs,
      wallElapsedMs: activeElapsedMs,
    });
    Object.assign(record.bundle.segments[0], { startedAt, endedAt, activeElapsedMs });
    const markup = renderToStaticMarkup(
      createElement(DashboardView, {
        records: [record],
        ready: true,
        configured: true,
        lastSyncAt: now,
        cursor: 'c1',
        tasks: [],
        referenceNow: now,
      }),
    );
    expect(markup).toContain('<dd>1 次</dd>');
    expect(markup).toContain('00:00–01:20');
  });

  it('新鲜度常驻在范围条内，切范围不会让它消失', () => {
    expect(source).toContain(
      "className={`dashboard-freshness${hasUnsyncedLocal ? ' has-local' : ''}`}",
    );
    // 必须落在 range-bar 内部，而不是只在 hero 区。
    const barStart = source.indexOf('className="dashboard-range-bar"');
    const freshnessAt = source.indexOf('dashboard-freshness');
    expect(barStart).toBeGreaterThan(-1);
    expect(freshnessAt).toBeGreaterThan(barStart);
  });

  it('本机有未上传记录时给出可访问的完整说明', () => {
    expect(source).toContain('role="status"');
    expect(source).toContain('aria-label={`数据来源：${freshnessLine}');
  });

  it('范围为空但账本里有更早记录时，写清最近一条的日期与天数', () => {
    const markup = renderToStaticMarkup(
      createElement(DashboardView, {
        records: [makeRecord()],
        ready: true,
        configured: true,
        lastSyncAt: new Date(2026, 6, 21, 9, 30).getTime(),
        cursor: 'cursor-1',
        tasks: [],
        referenceNow: new Date(2026, 7, 5, 12, 0, 0, 0).getTime(),
      }),
    );
    expect(markup).toContain('这个时间范围里没有结束的专注');
    expect(markup).toContain('最近一条记录是 7月21日（15 天前）');
  });

  it('空态提供「立即同步」入口，同步中禁用并改文案', () => {
    const idle = renderToStaticMarkup(
      createElement(DashboardView, {
        records: [],
        ready: true,
        configured: true,
        lastSyncAt: null,
        cursor: null,
        tasks: [],
        referenceNow: now,
        onRequestSync: () => undefined,
      }),
    );
    expect(idle).toContain('dashboard-sync-now');
    expect(idle).toContain('立即同步');
    const busy = renderToStaticMarkup(
      createElement(DashboardView, {
        records: [],
        ready: true,
        configured: true,
        lastSyncAt: null,
        cursor: null,
        tasks: [],
        referenceNow: now,
        onRequestSync: () => undefined,
        syncBusy: true,
      }),
    );
    expect(busy).toContain('正在同步…');
    expect(busy).toContain('disabled=""');
  });

  it('未连接云同步时空态不提供同步按钮，只说明原因', () => {
    const markup = renderToStaticMarkup(
      createElement(DashboardView, {
        records: [],
        ready: true,
        configured: false,
        lastSyncAt: null,
        cursor: null,
        tasks: [],
        referenceNow: now,
        onRequestSync: () => undefined,
      }),
    );
    expect(markup).not.toContain('dashboard-sync-now');
    expect(markup).toContain('还没连接云端账本');
  });

  it('样式只用既有移动端令牌，不引入阴影/渐变/动画', () => {
    expect(css).toContain('.dashboard-view .dashboard-freshness');
    expect(css).toContain('color: var(--m-text-tertiary);');
    expect(css).toContain('.dashboard-freshness.has-local');
    expect(css).not.toMatch(/\bbackdrop-filter\s*:/);
    expect(css).not.toMatch(/\bbox-shadow\s*:/);
  });
});

function makeRecord(): CachedBundle {
  const startedAt = new Date(2026, 6, 21, 9, 0, 0, 0).getTime();
  const activeElapsedMs = 25 * 60_000;
  return {
    entityId: 'session-1',
    revision: 1,
    changeSeq: 1,
    sourceDeviceId: 'desktop-1',
    bundle: {
      session: {
        id: 'session-1',
        title: '函数复习',
        status: 'finished',
        startedAt,
        endedAt: startedAt + activeElapsedMs,
        activeElapsedMs,
        pauseElapsedMs: 0,
        wallElapsedMs: activeElapsedMs,
        defaultTaskId: 'task-1',
        defaultTaskSource: 'local',
        defaultTaskTitle: '函数复习',
        note: null,
        createdAt: startedAt,
        updatedAt: startedAt + activeElapsedMs,
      },
      segments: [
        {
          id: 'segment-1',
          sessionId: 'session-1',
          taskId: 'task-1',
          taskSource: 'local',
          title: '函数复习',
          startedAt,
          endedAt: startedAt + activeElapsedMs,
          activeElapsedMs,
          note: null,
          tomatodoSubject: null,
          createdAt: startedAt,
          updatedAt: startedAt + activeElapsedMs,
        },
      ],
      pauses: [],
    },
  };
}
