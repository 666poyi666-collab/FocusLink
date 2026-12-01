import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readProjectFile(...segments: string[]): string {
  return fs.readFileSync(path.join(projectRoot, ...segments), 'utf8');
}

const entrySource = readProjectFile('src', 'mobile', 'main.tsx');
const quietSource = readProjectFile('src', 'mobile', 'perf-quiet.css');
const quietRoot = postcss.parse(quietSource);

/**
 * v1.11.8：切页本身已经不再做整页快照，但旧设计层仍挂着入场动画
 * （view-enter 220ms、mobile-ledger-reveal 300ms、section-reveal 160ms、
 * dashboard-detail-enter 180ms）和无限脉冲（status-pulse 1.2s、skeleton 1.4s、
 * m-focus-dot 2.4s）。每切到统计页都会重放一遍 180–300ms 的位移淡入，
 * 用户读成「动画还在卡」。这层必须最后加载，并且只压在移动运行时上。
 */
describe('mobile perf quiet layer', () => {
  it('loads after every legacy layer', () => {
    const legacy = [
      'mobile-parity-base.css',
      'focuslink-2-mobile.css',
      'mobile-instruments.css',
      'mobile-confirm.css',
      'mobile-1-3.css',
      'mobile-2-0.css',
      'mobile.css',
    ];
    const quietIndex = entrySource.indexOf("import './perf-quiet.css'");
    expect(quietIndex).toBeGreaterThan(-1);
    for (const file of legacy) {
      const index = entrySource.indexOf(`import './${file}'`);
      expect(index, `${file} 必须在静默层之前导入`).toBeGreaterThan(-1);
      expect(quietIndex, `静默层必须排在 ${file} 之后`).toBeGreaterThan(index);
    }
  });

  it('limits every animation and transition to a single 1ms pass on mobile', () => {
    const universal = quietRoot.nodes.filter(
      (node): node is postcss.Rule =>
        node.type === 'rule' && node.selector.includes("html[data-runtime='mobile-focus'] *"),
    );
    expect(universal.length).toBeGreaterThan(0);
    const declared = new Map<string, { value: string; important: boolean }>();
    for (const rule of universal) {
      rule.walkDecls((decl) => {
        declared.set(decl.prop, { value: decl.value, important: decl.important });
      });
    }
    const expectImportant = (prop: string, value: string) => {
      expect(declared.get(prop)?.value, prop).toBe(value);
      expect(declared.get(prop)?.important, `${prop} 必须 !important`).toBe(true);
    };
    expectImportant('animation-duration', '1ms');
    expectImportant('animation-delay', '0ms');
    expectImportant('animation-iteration-count', '1');
    expectImportant('transition-duration', '1ms');
    expectImportant('transition-delay', '0ms');
  });

  it('drops the expensive glass surfaces instead of animating them', () => {
    const selectors = quietRoot.nodes
      .filter((node): node is postcss.Rule => node.type === 'rule')
      .map((rule) => rule.selector)
      .join('\n');
    for (const surface of ['mobile-topbar', 'live-activity-bar', 'app-navigation', 'tt-sheet']) {
      expect(selectors).toContain(surface);
    }
    expect(quietSource).toMatch(/backdrop-filter:\s*none\s*!important/);
    // 这一层自己不能再引入动画，否则静默层就成了新的抖动源。
    expect(quietSource).not.toMatch(/animation:\s*[A-Za-z]/);
    expect(quietSource).not.toMatch(/@keyframes/);
  });

  it('never targets the desktop runtime', () => {
    const selectors = quietRoot.nodes
      .filter((node): node is postcss.Rule => node.type === 'rule')
      .map((rule) => rule.selector);
    expect(selectors.length).toBeGreaterThan(0);
    for (const selector of selectors) {
      expect(selector).toContain("html[data-runtime='mobile-focus']");
    }
  });
});
