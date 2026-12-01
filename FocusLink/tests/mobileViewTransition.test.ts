import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readProjectFile(...segments: string[]): string {
  return fs.readFileSync(path.join(projectRoot, ...segments), 'utf8');
}

const mobileAppSource = readProjectFile('src', 'mobile', 'MobileApp.tsx');
const shellStatusSource = readProjectFile('src', 'mobile', 'MobileShellStatus.tsx');
const cssRoot = postcss.parse(readProjectFile('src', 'mobile', 'mobile.css'));

/**
 * v1.11.7 起切页契约反转：不再用 View Transitions 做整页快照交叉淡入。
 * 实测 412×915 下每次切页 finished 266–303ms，整屏被栅格化两次，手机读起来是
 * 「卡一下 + 像在重新加载」。标签栏切页应当瞬时完成，所以这里守的是「没有整页快照、
 * 没有同步 flushSync、1Hz 秒表不在根组件」这三条，防止旧实现被重新引入。
 */
describe('mobile view switch', () => {
  it('switches views synchronously without the View Transitions snapshot', () => {
    expect(mobileAppSource).not.toContain('startViewTransition');
    expect(mobileAppSource).not.toContain('flushSync');
    expect(mobileAppSource).not.toContain('useViewTransition');
    expect(fs.existsSync(path.join(projectRoot, 'src', 'mobile', 'useViewTransition.ts'))).toBe(
      false,
    );
    // 切换函数必须是同一次提交里的 setState，而不是包在动画回调里。
    expect(mobileAppSource).toContain(
      'setActiveView((current) => (current === next ? current : next))',
    );
  });

  it('routes every bottom navigation change through the instant switch', () => {
    expect(mobileAppSource).toContain('const changeView = useCallback(');
    expect(mobileAppSource).toContain('onChange={changeView}');
    expect(mobileAppSource).not.toContain('onChange={setActiveView}');
  });

  it('resets the real scroll container when the view changes', () => {
    // 真正的滚动容器是 .mobile-main；只 window.scrollTo 会沿用上一页的滚动位置。
    expect(mobileAppSource).toContain('ref={mainRef}');
    expect(mobileAppSource).toContain('mainRef.current.scrollTop = 0');
  });

  it('keeps the 1Hz session clock out of the root component', () => {
    // 秒表留在根组件里时，每次跳秒都会重渲染常驻的任务页列表。
    expect(mobileAppSource).not.toContain('activityNow');
    expect(shellStatusSource).toContain('window.setInterval(() => setNow(Date.now()), 1_000)');
    expect(mobileAppSource).toContain('MobileSessionChip');
    expect(mobileAppSource).toContain('MobileLiveActivityBar');
  });

  it('leaves no view-transition snapshot rules behind in the stylesheet', () => {
    // 只断言声明与选择器，注释里说明历史不算违规。
    const declarations: string[] = [];
    const selectors: string[] = [];
    cssRoot.walkDecls((decl) => {
      declarations.push(`${decl.prop}:${decl.value}`);
    });
    cssRoot.walkRules((rule) => {
      selectors.push(rule.selector);
    });
    cssRoot.walkAtRules((atRule) => {
      selectors.push(`@${atRule.name} ${atRule.params}`);
    });
    expect(declarations.filter((entry) => entry.startsWith('view-transition-name'))).toEqual([]);
    expect(selectors.filter((entry) => entry.includes('::view-transition'))).toEqual([]);
    expect(selectors.filter((entry) => /fl-vt-in|fl-vt-out/.test(entry))).toEqual([]);
  });
});
