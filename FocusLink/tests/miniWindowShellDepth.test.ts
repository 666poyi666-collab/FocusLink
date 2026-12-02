import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';
import { MINI_WINDOW_COLLAPSED_SIZE, MINI_WINDOW_EXPANDED_SIZE } from '../shared/miniWindowLayout';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readProjectFile(...segments: string[]): string {
  return fs.readFileSync(path.join(projectRoot, ...segments), 'utf8');
}

const miniSource = readProjectFile('src', 'features', 'mini', 'MiniWindow.tsx');
const miniCssSource = readProjectFile('src', 'styles', 'temporal-mini.css');
const miniCssRoot = postcss.parse(miniCssSource);

interface RuleShape {
  selector: string;
  decls: Map<string, string>;
}

const rules: RuleShape[] = [];
miniCssRoot.walkRules((rule) => {
  const decls = new Map<string, string>();
  rule.walkDecls((decl) => {
    decls.set(decl.prop, decl.value.trim());
  });
  rules.push({ selector: rule.selector.replace(/\s+/g, ' ').trim(), decls });
});

/**
 * 取顶层同选择器规则的合并结果：后写的覆盖先写的。
 * 必须跳过 @media 里的同名规则（prefers-reduced-motion 段只改 transition），
 * 否则会拿到一条没有任何几何属性的空壳。
 */
function lastRule(selector: string): RuleShape | undefined {
  const decls = new Map<string, string>();
  let found = false;
  for (const node of miniCssRoot.nodes) {
    if (node.type !== 'rule') continue;
    if (node.selector.replace(/\s+/g, ' ').trim() !== selector) continue;
    found = true;
    node.walkDecls((decl) => {
      decls.set(decl.prop, decl.value.trim());
    });
  }
  return found ? { selector, decls } : undefined;
}

/**
 * v1.12.1：小窗的窗口尺寸就等于胶囊尺寸（184×44 / 256×70），窗口本体透明。
 * 因此任何绘制在盒子外侧的阴影都会被窗口边界裁掉——旧版写的
 * `0 8px 24px rgb(0 0 0 / 0.4)` 从来没在屏幕上出现过一个像素。
 * 立体感只能在窗内做：上亮下暗的倒角、能看见的秒轨、能看见的游标。
 */
describe('mini window shell depth', () => {
  it('keeps every shell shadow inside the window', () => {
    const shell = lastRule('.mini-window-shell');
    expect(shell, '.mini-window-shell 必须存在').toBeTruthy();
    const shadow = shell?.decls.get('box-shadow');
    expect(shadow, '外壳必须声明 box-shadow').toBeTruthy();

    const layers = (shadow ?? '')
      .split(/,(?![^(]*\))/)
      .map((layer) => layer.trim())
      .filter(Boolean);
    expect(layers.length).toBeGreaterThan(0);
    for (const layer of layers) {
      expect(layer.startsWith('inset '), `外阴影会被窗口裁掉：${layer}`).toBe(true);
    }
    expect(shadow).not.toContain('drop-shadow');
  });

  it('separates the pill with a softer rim than the old 0.85 border', () => {
    const shell = lastRule('.mini-window-shell');
    const border = shell?.decls.get('border') ?? '';
    expect(border).toContain('--app-border-strong');
    const alpha = Number(/\/\s*(0?\.\d+)\)/.exec(border)?.[1] ?? 'NaN');
    expect(Number.isFinite(alpha)).toBe(true);
    expect(alpha).toBeLessThan(0.6);
    expect(shell?.decls.get('background')).toContain('--app-highlight');
  });

  it('draws the collapsed second rail as a visible 4px track with a 2px playhead', () => {
    const rail = lastRule('.mini-edge-progress');
    expect(rail?.decls.get('height')).toBe('4px');
    expect(rail?.decls.get('border-radius')).toContain('--radius-pill');
    expect(rail?.decls.get('background')).toContain('--app-border');

    const playhead = lastRule('.mini-edge-progress .mini-second-front');
    expect(playhead, '收起态游标必须单独声明').toBeTruthy();
    expect(playhead?.decls.get('width')).toBe('2px');
    expect(playhead?.decls.get('left')).toBe('calc(var(--mini-progress) - 2px)');
    expect(playhead?.decls.get('top')).toBe('0');
    expect(playhead?.decls.get('bottom')).toBe('0');
  });

  it('aligns digits so the ticking numbers do not jitter', () => {
    expect(lastRule('.mini-collapsed-time')?.decls.get('font-variant-numeric')).toBe(
      'tabular-nums',
    );
    expect(lastRule('.mini-expanded-time')?.decls.get('font-variant-numeric')).toBe('tabular-nums');
    expect(lastRule('.mini-metric strong')?.decls.get('font-variant-numeric')).toBe('tabular-nums');
  });

  it('leaves the two locked window sizes untouched', () => {
    expect(MINI_WINDOW_COLLAPSED_SIZE).toEqual({ width: 184, height: 44 });
    expect(MINI_WINDOW_EXPANDED_SIZE).toEqual({ width: 256, height: 70 });
    // 秒轨的百分比游标必须仍由组件下发，样式不能自己算一份。
    expect(miniSource).toContain("style={{ '--mini-progress': `${progress}%` }");
    expect(miniCssSource).toContain('left: calc(var(--mini-progress) - 2px)');
  });
});
