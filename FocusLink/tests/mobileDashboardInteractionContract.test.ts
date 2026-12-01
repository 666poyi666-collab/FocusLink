import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss, { type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readProjectFile(...segments: string[]): string {
  return fs.readFileSync(path.join(projectRoot, ...segments), 'utf8');
}

const dashboardSource = readProjectFile('src', 'mobile', 'DashboardView.tsx');
const dashboardSourceFlat = dashboardSource.replace(/\s+/g, ' ');
const modelSource = readProjectFile('src', 'mobile', 'dashboardModel.ts');
const mobileCssRoot = postcss.parse(readProjectFile('src', 'mobile', 'mobile.css'));

function hasDeclaration(selectorPart: string, property: string, valuePart: string): boolean {
  let matched = false;
  mobileCssRoot.walkRules((rule: Rule) => {
    if (!rule.selectors.some((selector) => selector.includes(selectorPart))) return;
    for (const node of rule.nodes ?? []) {
      if (node.type !== 'decl') continue;
      if (node.prop === property && node.value.includes(valuePart)) matched = true;
    }
  });
  return matched;
}

describe('mobile dashboard range and selection contract', () => {
  it('keeps the default range at 7 days and exposes pressed state on every chip', () => {
    expect(dashboardSourceFlat).toContain("useState<DashboardRangeChoice>('7d')");
    expect(dashboardSourceFlat).toContain(
      '<div className="dashboard-tabs" role="group" aria-label="统计范围">',
    );
    expect(dashboardSourceFlat).toContain('aria-pressed={range === option.value}');
    expect(dashboardSourceFlat).toContain("aria-pressed={range === 'custom'}");
  });

  it('toggles a selected day from the trend without losing the range chips', () => {
    expect(dashboardSourceFlat).toContain(
      'onSelect={(date) => setSelectedDate((current) => (current === date ? null : date))}',
    );
    expect(dashboardSourceFlat).toContain(
      '<SelectedDaySummary ledger={selectedLedger} onClear={() => setSelectedDate(null)} />',
    );
    expect(dashboardSourceFlat).toContain("onClick={() => selectRange('custom')}");
  });

  it('keeps the detail drawers collapsed by default so the page stays short', () => {
    expect(dashboardSourceFlat).toContain(
      '<details id="dashboard-details" className="dashboard-more">',
    );
    expect(dashboardSourceFlat).not.toContain(
      '<details id="dashboard-details" className="dashboard-more" open>',
    );
    expect(dashboardSourceFlat).toContain('24 小时时间轴 / 逐条账本');
  });
});

describe('mobile dashboard timeline interaction contract', () => {
  it('derives timeline task state from the shared resolver, never from the session status', () => {
    expect(dashboardSourceFlat).toContain('resolveMobileTimelineTasks(interval, records, tasks)');
    expect(dashboardSourceFlat).toContain('专注记录结束不代表任务自动完成');
    expect(modelSource).toContain('export function resolveMobileTimelineTasks');
  });

  it('keeps the lane strip as a hidden pointer shortcut and the button list as the accessible control', () => {
    expect(dashboardSourceFlat).toContain(
      '<div className="mobile-day-map-scroll" tabIndex={0} aria-label="横向查看 24 小时">',
    );
    expect(dashboardSourceFlat).toContain('className="mobile-day-lane-track" aria-hidden="true"');
    expect(dashboardSourceFlat).toContain(
      "className={`ledger-interval ${interval.kind} ${selectedIntervalKey === key ? 'is-selected' : ''}`}",
    );
    expect(dashboardSourceFlat).toContain(
      '<div className="mobile-timeline-interval-list" role="group" aria-label="时间段明细入口">',
    );
    expect(dashboardSourceFlat).toContain(
      'className={`timeline-interval-choice ${interval.kind}`}',
    );
    expect(dashboardSourceFlat).toContain('aria-pressed={selectedIntervalKey === key}');
  });

  it('opens an interval detail with an explicit close control', () => {
    expect(dashboardSourceFlat).toContain(
      'className={`mobile-timeline-detail ${interval.kind}`} aria-label="时间段详情"',
    );
    expect(dashboardSourceFlat).toContain('aria-label="关闭时间段详情"');
    expect(dashboardSourceFlat).toContain('onClose={() => setSelectedIntervalKey(null)}');
  });

  it('keeps the timeline inside the details element instead of duplicating it above', () => {
    const detailsIndex = dashboardSource.indexOf('<details id="dashboard-details"');
    const timelineIndex = dashboardSource.indexOf('<DayLedgerTimeline');
    expect(detailsIndex).toBeGreaterThan(0);
    expect(timelineIndex).toBeGreaterThan(detailsIndex);
  });
});

describe('mobile dashboard shared stylesheet contract', () => {
  it('reuses the rounded band card used by the rest of the mobile page', () => {
    expect(hasDeclaration('.dashboard-band', 'border-radius', '16px')).toBe(true);
    expect(hasDeclaration('.dashboard-band', 'padding', '14px 14px 12px')).toBe(true);
  });

  it('keeps the 44px touch target in the legacy dashboard tabs', () => {
    expect(hasDeclaration('.dashboard-tabs > button', 'min-height', 'var(--m-seg)')).toBe(true);
  });

  it('loads dashboard-v2.css after the shared mobile stylesheet', () => {
    const importIndex = dashboardSource.indexOf("import './dashboard-v2.css';");
    const sessionLedgerImport = dashboardSource.indexOf("from './SessionLedger'");
    expect(importIndex).toBeGreaterThan(sessionLedgerImport);
    expect(importIndex).toBeGreaterThan(0);
  });
});
