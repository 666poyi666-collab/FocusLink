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
const mobileAppSource = readProjectFile('src', 'mobile', 'MobileApp.tsx');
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

describe('mobile dashboard range contract', () => {
  it('defaults to today and exposes pressed state on the scroll and pinned ranges', () => {
    expect(dashboardSourceFlat).toContain('useState<DashboardRangeChoice>(initialRange)');
    expect(dashboardSourceFlat).toContain("initialRange = 'today'");
    expect(dashboardSourceFlat).toContain(
      '<div className="dashboard-tabs" role="group" aria-label="统计范围">',
    );
    expect(dashboardSourceFlat).toContain(
      '<div className="dashboard-range-pinned" role="group" aria-label="单日范围">',
    );
    expect(dashboardSourceFlat).toContain('aria-pressed={range === option.value}');
    expect(dashboardSourceFlat).toContain("aria-pressed={range === 'custom'}");
    expect(dashboardSourceFlat).toContain('aria-haspopup="dialog"');
  });

  it('keeps the range bar as the only sticky element and does not select a day from the trend', () => {
    expect(dashboardSourceFlat).toContain('className="dashboard-range-bar"');
    expect(dashboardSourceFlat).not.toContain('selectedDate');
    expect(dashboardSourceFlat).not.toContain('onSelect={(date)');
  });
});

describe('mobile dashboard fold contract', () => {
  it('collapses 更多 by default behind an aria-expanded button', () => {
    expect(dashboardSourceFlat).toContain('const [expanded, setExpanded] = useState(false);');
    expect(dashboardSourceFlat).toContain('aria-expanded={expanded}');
    expect(dashboardSourceFlat).toContain('aria-controls="dashboard-fold-panel"');
    expect(dashboardSourceFlat).toContain(
      '<div id="dashboard-fold-panel" className="dashboard-fold-panel" hidden={!expanded}>',
    );
    expect(dashboardSourceFlat).not.toContain('aria-expanded="true"');
  });

  it('puts the raw ledger drawer after the fold so all summaries stay above it', () => {
    const foldIndex = dashboardSourceFlat.indexOf('className="dashboard-fold"');
    const ledgerIndex = dashboardSourceFlat.indexOf('className="dashboard-ledger-drawer"');
    expect(foldIndex).toBeGreaterThan(0);
    expect(ledgerIndex).toBeGreaterThan(foldIndex);
  });
});

describe('mobile dashboard timeline contract', () => {
  it('renders a vertical list instead of the old 24-hour horizontal strip', () => {
    expect(dashboardSourceFlat).toContain('className="dashboard-timeline-list"');
    expect(dashboardSourceFlat).toContain('className="dashboard-timeline-row"');
    expect(dashboardSourceFlat).toContain('className="dashboard-timeline-marker"');
    expect(dashboardSourceFlat).not.toContain('mobile-day-map-scroll');
    expect(dashboardSourceFlat).not.toContain('HOUR_RULES');
  });

  it('labels local sync state without ever calling it synced', () => {
    expect(dashboardSourceFlat).toContain('mobileDashboardRecordSyncLabel(record)');
    expect(dashboardSourceFlat).toContain('data-sync={row.syncTone}');
    expect(dashboardSourceFlat).toContain('本机 ${syncSummary.local} 段');
    expect(dashboardSourceFlat).not.toContain('可同步');
  });

  it('keeps the shared task resolver and its completion note available to the model', () => {
    expect(dashboardSourceFlat).not.toContain(
      'resolveMobileTimelineTasks(interval, records, tasks)',
    );
    expect(modelSource).toContain('export function resolveMobileTimelineTasks');
    expect(modelSource).toContain('does not imply that its linked task is complete');
  });

  it('derives the timeline title from the record and falls back to 自由专注', () => {
    expect(dashboardSourceFlat).toContain('function sessionTaskTitle');
    expect(dashboardSourceFlat).toContain("if (!hasLinkedTask) return '自由专注';");
  });
});

describe('mobile dashboard lens interaction contract', () => {
  const dashboardCss = readProjectFile('src', 'mobile', 'dashboard-v2.css');

  it('switches only the middle pane and remembers scroll offset per lens', () => {
    expect(dashboardSourceFlat).toContain(
      'const [lens, setLens] = useState<MobileDashboardLensView>',
    );
    expect(dashboardSourceFlat).toContain('lensScrollTops.current[lens] = body.scrollTop');
    expect(dashboardSourceFlat).toContain('body.scrollTop = lensScrollTops.current[lens] ?? 0');
    expect(dashboardSourceFlat).toContain('className="dashboard-lens-body"');
    expect(dashboardSourceFlat).toContain('key={lens}');
    expect(dashboardSourceFlat).toContain('aria-pressed={lens === option.value}');
    expect(dashboardCss).toContain('height: 320px');
    expect(dashboardCss).toContain('overflow-y: auto');
  });

  it('fades the entering lens for 120ms with opacity only', () => {
    expect(dashboardCss).toContain('@keyframes dashboard-lens-fade-in');
    expect(dashboardCss).toContain('animation: dashboard-lens-fade-in 120ms ease-out');
    const fadeKeyframes = dashboardCss.slice(
      dashboardCss.indexOf('@keyframes dashboard-lens-fade-in'),
    );
    expect(fadeKeyframes.slice(0, 240)).toContain('opacity: 0');
    expect(fadeKeyframes.slice(0, 240)).toContain('opacity: 1');
  });
});

describe('mobile dashboard shared context contract', () => {
  it('keeps the MobileApp wiring and existing 44px legacy tab target', () => {
    expect(mobileAppSource).toContain('tasks={taskSnapshot?.snapshot?.tasks ?? null}');
    expect(hasDeclaration('.dashboard-tabs > button', 'min-height', 'var(--m-seg)')).toBe(true);
  });

  it('loads dashboard-v2.css after the shared mobile stylesheet', () => {
    const importIndex = dashboardSource.indexOf("import './dashboard-v2.css';");
    const sessionLedgerImport = dashboardSource.indexOf("from './SessionLedger'");
    expect(importIndex).toBeGreaterThan(sessionLedgerImport);
    expect(sessionLedgerImport).toBeGreaterThan(0);
  });
});
