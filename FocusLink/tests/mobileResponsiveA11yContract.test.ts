import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import postcss, { type AtRule, type Node, type Root, type Rule } from 'postcss';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionSheet } from '../src/mobile/ConnectionSheet';
import {
  approveDeviceSyncPairingCode,
  DeviceSyncPairingError,
  initialMobilePairingState,
  presentMobilePairingFailure,
  reduceMobilePairingState,
} from '../src/mobile/syncClient';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readProjectFile(...segments: string[]): string {
  return fs.readFileSync(path.join(projectRoot, ...segments), 'utf8');
}

const mobileCss = readProjectFile('src', 'mobile', 'mobile.css');
const mobileAppSource = readProjectFile('src', 'mobile', 'MobileApp.tsx');
const mobileRoot = postcss.parse(mobileCss);
const legacyCss = readProjectFile('src', 'mobile', 'mobile-parity-base.css');
const mobile13Root = postcss.parse(readProjectFile('src', 'mobile', 'mobile-1-3.css'));
const focuslink2MobileRoot = postcss.parse(
  readProjectFile('src', 'mobile', 'focuslink-2-mobile.css'),
);

// 1.6.9 起旧样式总表整体搬到 mobile-parity-base.css（main.tsx 加载序第 1），新的设计语言层
// mobile.css 最后加载，且每条规则都以 html[data-runtime='mobile-focus'] 提权。因此这里分两层看：
//   - 新层已经接管的保证 → 断言 mobile.css（最终生效者）；
//   - 新层还没接管、仍由旧表兜底的保证 → 断言 mobile-parity-base.css 里的旧 Apple 层切片。
const legacyAppleMarker = '/* Apple platform surface';
const legacyAppleOffset = legacyCss.indexOf(legacyAppleMarker);

if (legacyAppleOffset < 0) {
  throw new Error('mobile-parity-base.css is missing the Apple platform surface marker');
}

const appleRoot = postcss.parse(legacyCss.slice(legacyAppleOffset));

const mobileScope = "html[data-runtime='mobile-focus']";
const scoped = (selector: string): string => `${mobileScope} ${selector}`;

type RuleContext = {
  media?: string | null;
  supports?: string;
};

function ancestorParams(rule: Rule, name: string): string[] {
  const params: string[] = [];
  let parent: Node | undefined = rule.parent;
  while (parent) {
    if (parent.type === 'atrule') {
      const atRule = parent as AtRule;
      if (atRule.name === name) params.push(atRule.params);
    }
    parent = parent.parent;
  }
  return params;
}

function declarations(rule: Rule): Record<string, string> {
  const values: Record<string, string> = {};
  for (const node of rule.nodes ?? []) {
    if (node.type === 'decl') {
      values[node.prop] = `${node.value}${node.important ? ' !important' : ''}`;
    }
  }
  return values;
}

// prettier 会把长选择器折成多行，postcss 的 rule.selectors 保留原始换行与缩进。
// 比较前把空白折叠成单个空格，让断言对源码排版免疫（语义完全相同）。
const normalizeSelector = (value: string): string => value.replace(/\s+/g, ' ').trim();

function findRule(
  root: Root,
  selector: string,
  expected: Record<string, string>,
  context: RuleContext = {},
): Rule | undefined {
  let match: Rule | undefined;
  const wanted = normalizeSelector(selector);
  root.walkRules((rule) => {
    if (match || !rule.selectors.map(normalizeSelector).includes(wanted)) return;

    const media = ancestorParams(rule, 'media');
    const supports = ancestorParams(rule, 'supports');
    if (context.media === null && media.length > 0) return;
    if (typeof context.media === 'string' && !media.includes(context.media)) return;
    if (typeof context.supports === 'string' && !supports.includes(context.supports)) return;

    const values = declarations(rule);
    if (Object.entries(expected).every(([property, value]) => values[property] === value)) {
      match = rule;
    }
  });
  return match;
}

function expectRule(
  root: Root,
  selector: string,
  expected: Record<string, string>,
  context: RuleContext = {},
): void {
  expect(
    findRule(root, selector, expected, context),
    `${selector} should declare ${JSON.stringify(expected)} in ${JSON.stringify(context)}`,
  ).toBeDefined();
}

describe('mobile responsive and accessibility review contract', () => {
  it('keeps every width below 1040 on bottom tabs and only opens the 1040 sidebar', () => {
    const sidebarMedia = '(min-width: 1040px)';

    // <1040（360 / 412 / 640×1024 / 760×1024 / 915×412 短横屏）：单列 + 底部四项导航。
    expectRule(
      mobileRoot,
      scoped('.app-frame'),
      { display: 'flex', 'flex-direction': 'column' },
      { media: null },
    );
    expectRule(
      mobileRoot,
      scoped('.app-navigation'),
      {
        position: 'fixed',
        right: '0',
        bottom: '0',
        left: '0',
        display: 'grid',
        'grid-template-columns': 'repeat(4, 1fr)',
        height: 'var(--m-nav-space)',
        'border-radius': '0',
        'box-shadow': 'none',
      },
      { media: null },
    );
    // 页面内容始终预留「导航高度 + 安全区 + 16px」，主操作不会被导航压住。
    expectRule(
      mobileRoot,
      scoped('.mobile-main'),
      { padding: '0 0 calc(var(--m-nav-space) + var(--m-4))' },
      { media: null },
    );

    // ≥1040 才切侧栏：240px 导航列 + 主区网格。
    expectRule(
      mobileRoot,
      scoped('.app-frame'),
      {
        display: 'grid',
        'grid-template-columns': '240px minmax(0, 1fr)',
        'grid-template-areas': "'nav main'",
      },
      { media: sidebarMedia },
    );
    expectRule(
      mobileRoot,
      scoped('.app-navigation'),
      { position: 'sticky', 'grid-area': 'nav', 'grid-template-columns': '1fr', bottom: 'auto' },
      { media: sidebarMedia },
    );
    expectRule(
      mobileRoot,
      scoped('.app-navigation button'),
      { 'flex-direction': 'row' },
      { media: sidebarMedia },
    );

    // 侧栏只能由 ≥1040 的断点建立：更窄的断点不得改写 .app-frame 布局或让导航变 sticky。
    const sidebarLayouts: string[] = [];
    const stickyNav: string[] = [];
    mobileRoot.walkRules((rule) => {
      const values = declarations(rule);
      const media = ancestorParams(rule, 'media');
      if (rule.selectors.includes(scoped('.app-frame')) && values.display === 'grid') {
        sidebarLayouts.push(media.length > 0 ? media.join(' and ') : '(no media)');
      }
      if (rule.selectors.includes(scoped('.app-navigation')) && values.position === 'sticky') {
        stickyNav.push(media.length > 0 ? media.join(' and ') : '(no media)');
      }
    });
    expect(sidebarLayouts).toEqual([sidebarMedia]);
    expect(stickyNav).toEqual([sidebarMedia]);

    const modeAt = (width: number) => (width >= 1040 ? 'sidebar' : 'bottom-tabs');
    expect([modeAt(360), modeAt(412), modeAt(640), modeAt(760), modeAt(915), modeAt(1040)]).toEqual(
      ['bottom-tabs', 'bottom-tabs', 'bottom-tabs', 'bottom-tabs', 'bottom-tabs', 'sidebar'],
    );
  });

  it('keeps primary navigation, focus and settings targets at least 44 CSS pixels', () => {
    // 新设计语言把命中尺寸收进 CORE token：48px 命中 / 56px 控件 / 72px 行 / 44px 分段。
    expect(mobileCss).toMatch(/--m-hit:\s*48px;/);
    expect(mobileCss).toMatch(/--m-control:\s*56px;/);
    expect(mobileCss).toMatch(/--m-row:\s*72px;/);
    expect(mobileCss).toMatch(/--m-seg:\s*44px;/);
    expect(mobileCss).toMatch(/--m-search:\s*48px;/);

    expectRule(mobileRoot, scoped('.mobile-topbar .icon-button'), {
      width: 'var(--m-hit)',
      height: 'var(--m-hit)',
      'min-width': 'var(--m-hit)',
      'min-height': 'var(--m-hit)',
    });
    expectRule(mobileRoot, scoped('.m-text-action'), { 'min-height': 'var(--m-hit)' });
    expectRule(mobileRoot, scoped('.m-row'), { 'min-height': 'var(--m-row)' });
    expectRule(mobileRoot, scoped('.m-segmented'), { height: 'var(--m-seg)' });
    expectRule(mobileRoot, scoped('.m-button-primary'), { 'min-height': 'var(--m-control)' });
    expectRule(mobileRoot, scoped('.m-button-secondary'), { 'min-height': 'var(--m-control)' });
    expectRule(mobileRoot, scoped('.focus-console .focus-actions > .focus-action'), {
      'min-height': 'var(--m-control)',
    });
    expectRule(mobileRoot, scoped('.focus-console .focus-task-row'), {
      'min-height': 'var(--m-row)',
    });
    expectRule(mobileRoot, scoped('.focus-console .focus-title-details > summary'), {
      'min-height': 'var(--m-hit)',
    });
    expectRule(mobileRoot, scoped('.focus-console .focus-sync-panel > summary'), {
      'min-height': 'var(--m-hit)',
    });
    expectRule(mobileRoot, scoped('.focus-console .focus-system-tool-actions > button'), {
      'min-height': 'var(--m-hit)',
    });
    expectRule(mobileRoot, scoped('.focus-console .focus-task-clear'), {
      'min-height': 'var(--m-hit)',
    });
    expectRule(mobileRoot, scoped("input[type='search']"), { 'min-height': 'var(--m-search)' });
    // 底部导航按钮占满 72px 导航条高度（72 − 8 的上下留白 = 64px 可点）。
    expectRule(mobileRoot, scoped('.app-navigation button'), {
      height: 'calc(var(--m-nav) - var(--m-2))',
    });

    // 旧层仍在兜底的历史目标（新层未重新声明，运行时依旧生效）。
    expectRule(appleRoot, '.focus-action', { 'min-width': '44px', 'min-height': '48px' });
    expectRule(appleRoot, '.sheet-close', { 'min-width': '44px', 'min-height': '44px' });
    expectRule(appleRoot, '.dashboard-range button', { 'min-height': '44px' });
    expectRule(appleRoot, '.focus-task-clear', { 'min-height': '44px' });
    expectRule(appleRoot, '.task-project-toggle', { 'min-height': '52px' });
    expectRule(appleRoot, '.task-row-main', { 'min-height': '60px' });
    expectRule(appleRoot, '.sync-button', { 'min-width': '44px', 'min-height': '44px' });
    expectRule(mobile13Root, '.appearance-segmented-option', { 'min-height': '46px' });
    expectRule(mobile13Root, '.appearance-font-choice', { 'min-height': '92px' });
    expectRule(mobile13Root, '.native-permission-action', { 'min-height': '46px' });
    expectRule(mobile13Root, '.focus-instrument > .temporal-ribbon .ribbon-view-switch button', {
      'min-height': '44px',
    });
    expectRule(mobile13Root, '.task-add-destination select', { 'min-height': '44px' });
    expectRule(focuslink2MobileRoot, '.mobile-sync-pill', {
      'min-width': '44px',
      'min-height': '44px',
    });
    expectRule(focuslink2MobileRoot, '.mobile-topbar .icon-button', {
      width: '44px',
      'min-width': '44px',
    });
    expectRule(
      focuslink2MobileRoot,
      '.mobile-sync-pill',
      { width: '44px', 'min-width': '44px' },
      { media: '(max-width: 380px)' },
    );
  });

  it('uses the full tablet width for all eight live font previews', () => {
    expectRule(
      mobile13Root,
      "html[data-device-tier='tablet'] body .appearance-font-controls",
      { display: 'block', 'margin-top': '14px' },
      { media: '(min-width: 620px)' },
    );
    expectRule(
      mobile13Root,
      '.appearance-font-choices',
      { 'grid-template-columns': 'repeat(4, minmax(0, 1fr))' },
      { media: '(min-width: 620px)' },
    );
  });

  it('keeps editable text at 16px and the flattened timer stage on the canvas surface', () => {
    // 新设计语言：所有可编辑文本统一 16px（聚焦不放大），主读数以 52–80px clamp 直接画在画布上。
    expect(mobileCss).toMatch(/--m-body-size:\s*16px;/);
    expectRule(mobileRoot, scoped('input'), { 'font-size': 'var(--m-body-size)' }, { media: null });
    expectRule(
      mobileRoot,
      scoped('textarea'),
      { 'font-size': 'var(--m-body-size)' },
      { media: null },
    );
    expectRule(
      mobileRoot,
      scoped('select'),
      { 'font-size': 'var(--m-body-size)' },
      { media: null },
    );
    expectRule(mobileRoot, scoped("input[type='text']"), {
      'min-height': 'var(--m-search)',
      'font-size': 'var(--m-body-size)',
    });
    expectRule(mobileRoot, scoped('textarea'), { 'min-height': 'var(--m-search)' });

    // 计时阶段不再是一张卡：读数、chronograph、instrument 都无边框/无底色/无投影。
    expectRule(mobileRoot, scoped('.focus-console .focus-readout'), {
      border: '0',
      background: 'transparent',
      padding: '0',
    });
    expectRule(mobileRoot, scoped('.focus-console .mobile-chronograph'), {
      margin: '0',
      padding: '0',
    });
    expectRule(mobileRoot, scoped('.focus-console .focus-instrument'), {
      border: '0',
      background: 'transparent',
      'box-shadow': 'none',
    });
    expectRule(mobileRoot, scoped('.focus-console .mobile-chronograph-readout'), {
      'font-size': 'clamp(52px, 19vw, 80px)',
      'font-weight': '600',
    });
    expectRule(
      mobileRoot,
      scoped(".focus-console .mobile-chronograph[data-long='true'] .mobile-chronograph-readout"),
      { 'font-size': 'clamp(52px, 15vw, 72px)' },
    );

    // 旧层仍在兜底的输入字号（新层已用全局规则覆盖，这里保留历史下限）。
    expectRule(appleRoot, '.task-search input', { 'min-height': '44px', 'font-size': '16px' });
    expectRule(appleRoot, '.form-field input', { 'font-size': '16px' });
  });

  it('keeps content opaque and bans glass and blur on the new design layer', () => {
    // 规范：内容面不用 blur / 发光 / 装饰渐变；新层唯一半透明面是 sheet 背后的 scrim。
    // 例外只留一种：用 --m-border 画的 1px 网格线（每日柱状背景），它不是装饰渐变。
    const gated: string[] = [];
    mobileRoot.walkDecls((decl) => {
      if (decl.prop === 'backdrop-filter' || decl.prop === '-webkit-backdrop-filter') {
        if (decl.value.trim() !== 'none') gated.push(`${decl.prop}: ${decl.value}`);
        return;
      }
      if (decl.prop === 'filter' && /blur\(/.test(decl.value)) gated.push(`filter: ${decl.value}`);
      if (decl.prop === 'background-image' && decl.value.trim() !== 'none') {
        const hairlineGrid = /var\(--m-border\)/.test(decl.value) && /1px/.test(decl.value);
        if (!hairlineGrid || /(?:radial|conic)-gradient/.test(decl.value)) {
          gated.push(`background-image: ${decl.value}`);
        }
      }
    });
    expect(gated, '新设计层不得出现玻璃/模糊/装饰渐变').toEqual([]);

    expectRule(
      mobileRoot,
      scoped('.m-card'),
      { background: 'var(--m-surface)', 'box-shadow': 'none' },
      { media: null },
    );
    expectRule(
      mobileRoot,
      scoped('.m-sheet'),
      { background: 'var(--m-surface)', 'box-shadow': 'none' },
      { media: null },
    );
    expectRule(
      mobileRoot,
      scoped('.app-navigation'),
      { background: 'var(--m-surface)', 'box-shadow': 'none' },
      { media: null },
    );
    // 半透明只允许出现在 scrim，且它不是毛玻璃。
    expectRule(
      mobileRoot,
      scoped('.m-sheet-scrim'),
      { background: 'rgb(var(--app-scrim) / 0.32)' },
      { media: null },
    );
    // 专注操作条不得回退成玻璃悬浮条。
    expectRule(mobileRoot, scoped('.focus-console .focus-instrument > .focus-actions'), {
      '-webkit-backdrop-filter': 'none',
      'backdrop-filter': 'none',
    });

    const confirmCss = readProjectFile('src', 'mobile', 'mobile-confirm.css');
    expect(confirmCss).not.toMatch(/backdrop-filter:\s*blur/);
  });

  it('removes continuous and interaction motion when reduced motion is requested', () => {
    const reducedMotion = '(prefers-reduced-motion: reduce)';

    expectRule(
      mobileRoot,
      `${mobileScope} *`,
      {
        'animation-duration': '1ms !important',
        'animation-delay': '0ms !important',
        'transition-duration': '1ms !important',
      },
      { media: reducedMotion },
    );

    // 新层的全部 @keyframes 只允许 opacity / transform，降动效时才能瞬时结束。
    const animatedProps = new Set<string>();
    mobileRoot.walkAtRules('keyframes', (keyframes) => {
      keyframes.walkDecls((decl) => {
        animatedProps.add(decl.prop);
      });
    });
    expect([...animatedProps].sort()).toEqual(['opacity', 'transform']);

    // 旧层交互元素仍保留 transition/transform 归零兜底。
    expectRule(
      appleRoot,
      '.app-navigation button',
      { transition: 'none !important', transform: 'none !important' },
      { media: reducedMotion },
    );
    expectRule(
      appleRoot,
      '.focus-action',
      { transition: 'none !important', transform: 'none !important' },
      { media: reducedMotion },
    );
  });

  it('fades only the entering pane for 120ms after the layout frame', () => {
    expect(mobileAppSource).toContain('useLayoutEffect');
    expect(mobileAppSource).toContain('requestAnimationFrame');
    expect(mobileAppSource).toContain('pane.animate([{ opacity: 0 }, { opacity: 1 }]');
    expect(mobileAppSource).toContain('duration: 120');
    expect(mobileAppSource).toContain("pane.style.opacity = '0'");
    expect(mobileAppSource).toContain('pane.getBoundingClientRect()');
    expect(mobileAppSource).toContain('.mobile-view-pane[data-view=');
    // 动画只落在进入的 pane 上：header 与底部导航不在选择器里。
    expect(mobileAppSource).not.toContain("querySelector<HTMLElement>('.mobile-topbar");
    expect(mobileAppSource).not.toContain("querySelector<HTMLElement>('.app-navigation");
  });

  it('slides the navigation indicator with a transform-only 120ms animation', () => {
    expect(mobileAppSource).toContain('app-navigation-indicator');
    expect(mobileAppSource).toContain('indicator.animate(');
    expect(mobileAppSource).toContain('translate3d(');
    expect(mobileAppSource).toContain('duration: 120');
    expectRule(mobileRoot, scoped('.app-navigation-indicator-track'), {
      position: 'fixed',
      height: '2px',
      'pointer-events': 'none',
    });
    expectRule(mobileRoot, scoped('.app-navigation-indicator'), {
      display: 'block',
      width: '25%',
      height: '100%',
    });
    // 侧栏导航没有底部轨道，滑块必须隐藏。
    expectRule(
      mobileRoot,
      scoped('.app-navigation-indicator-track'),
      { display: 'none' },
      { media: '(min-width: 1040px)' },
    );
    // 滑块不得靠 left/width 过渡（两者都会触发布局）。
    const indicatorMotion: string[] = [];
    mobileRoot.walkRules((rule) => {
      if (!rule.selectors.some((selector) => selector.includes('app-navigation-indicator'))) return;
      const values = declarations(rule);
      if (values.transition || values['transition-property']) {
        indicatorMotion.push(values.transition ?? values['transition-property']);
      }
    });
    expect(indicatorMotion).toEqual([]);
  });

  it('uses tabular numerals everywhere and one converged mobile type ladder', () => {
    expectRule(
      mobileRoot,
      scoped('body'),
      { 'font-variant-numeric': 'tabular-nums' },
      { media: null },
    );
    // 仪表的 font 简写会重置 font-variant-numeric，子树必须显式补回。
    expectRule(
      mobileRoot,
      scoped('.focus-console .mobile-timer-stage .timer-dial *'),
      { 'font-variant-numeric': 'tabular-nums' },
      { media: null },
    );
    for (const [token, value] of [
      ['--m-caption-size', '11px'],
      ['--m-label-size', '13px'],
      ['--m-body-size', '16px'],
      ['--m-section-size', '18px'],
      ['--m-heading-size', '22px'],
      ['--m-title-size', '28px'],
      ['--m-figure-size', '32px'],
      ['--m-display-size', '44px'],
      ['--m-readout-size', '80px'],
    ] as const) {
      expect(mobileCss, `${token} 必须是 ${value}`).toMatch(new RegExp(`${token}:\\s*${value};`));
    }
    const literalSizes: string[] = [];
    mobileRoot.walkDecls('font-size', (decl) => {
      if (/^\d+(?:\.\d+)?px$/.test(decl.value.trim())) literalSizes.push(decl.value.trim());
    });
    expect(literalSizes, '移动端字号必须走 token 或 clamp，不再写 px 字面量').toEqual([]);
  });

  it('keeps navigation, focus console and modal controls named for assistive technology', () => {
    const navigation = readProjectFile('src', 'mobile', 'AppNavigation.tsx');
    const consoleSource = readProjectFile('src', 'mobile', 'FocusConsole.tsx');
    const appSource = readProjectFile('src', 'mobile', 'MobileApp.tsx');
    const connectionSheet = readProjectFile('src', 'mobile', 'ConnectionSheet.tsx');

    expect(navigation).toContain('<nav className="app-navigation" aria-label="主要功能">');
    expect(navigation).toContain("aria-current={activeView === item.id ? 'page' : undefined}");
    expect(navigation).toContain('<Icon aria-hidden="true" />');
    expect(appSource).toContain('className="mobile-main"');
    expect(appSource).toContain('ref={mainRef}');
    expect(consoleSource).toContain('aria-labelledby="focus-console-title"');
    expect(consoleSource).toContain('aria-label="本轮三时间"');
    expect(consoleSource).toContain('aria-label="多端状态"');
    expect(connectionSheet).toContain('role="dialog"');
    expect(connectionSheet).toContain('aria-modal="true"');
    expect(connectionSheet).toContain('aria-labelledby="connection-title"');
    expect(connectionSheet).toContain("'关闭设备同步，返回本机模式'");
    expect(connectionSheet).toContain('aria-label={authenticated');
  });
});

describe('mobile pairing approval contract', () => {
  const pairingEndpoint = 'https://foxlink-mcp.focuslink-poyi-6465e9.workers.dev';
  const pairingToken = `fl2_acc123_dev123_${'a'.repeat(32)}`;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('moves idle → submitting → waiting → success and returns to idle', () => {
    let state = initialMobilePairingState();
    expect(state.phase).toBe('idle');

    state = reduceMobilePairingState(state, { type: 'edit', code: '1234 5678' });
    expect(state.code).toBe('12345678');

    state = reduceMobilePairingState(state, { type: 'submit', code: ' 1234 5678 ' });
    expect(state).toMatchObject({ phase: 'submitting', code: '12345678', failure: null });

    state = reduceMobilePairingState(state, {
      type: 'approved',
      displayName: 'FocusLink Windows',
      expiresAt: Date.now() + 30_000,
    });
    expect(state).toMatchObject({
      phase: 'waiting',
      approvedDisplayName: 'FocusLink Windows',
    });

    state = reduceMobilePairingState(state, { type: 'confirmed' });
    expect(state.phase).toBe('success');

    state = reduceMobilePairingState(state, { type: 'reset' });
    expect(state).toEqual(initialMobilePairingState());
  });

  it('rejects malformed codes locally and recovers when edited again', () => {
    let state = reduceMobilePairingState(initialMobilePairingState(), {
      type: 'submit',
      code: '1234',
    });
    expect(state.phase).toBe('error');
    expect(state.failure?.kind).toBe('invalid_pairing_code');
    expect(state.failure?.title).toBe('配对码不对');

    state = reduceMobilePairingState(state, { type: 'edit', code: '24681357' });
    expect(state).toMatchObject({ phase: 'idle', failure: null, code: '24681357' });

    const offline = reduceMobilePairingState(
      reduceMobilePairingState(state, { type: 'submit', code: '24681357' }),
      { type: 'fail', error: new TypeError('Failed to fetch'), online: false },
    );
    expect(offline).toMatchObject({
      phase: 'error',
      failure: { kind: 'offline', title: '设备未连接网络' },
    });
  });

  it('maps invalid, expired, offline, unreachable and auth failures to human copy', () => {
    const invalid = presentMobilePairingFailure(
      new DeviceSyncPairingError('invalid_pairing_code', 'invalid_pairing_code', 400),
    );
    expect(invalid).toMatchObject({ kind: 'invalid_pairing_code', title: '配对码不对' });

    const expired = presentMobilePairingFailure(
      new DeviceSyncPairingError('pairing_expired', 'pairing_expired', 410),
    );
    expect(expired).toMatchObject({ kind: 'pairing_expired', title: '配对码已过期' });

    const unreachable = presentMobilePairingFailure(new TypeError('Failed to fetch'), true);
    expect(unreachable).toMatchObject({
      kind: 'network_unreachable',
      title: '连不上配对服务',
    });

    const offline = presentMobilePairingFailure(new TypeError('Failed to fetch'), false);
    expect(offline).toMatchObject({ kind: 'offline', title: '设备未连接网络' });

    const auth = presentMobilePairingFailure(
      new DeviceSyncPairingError('authentication_failed', 'authentication_failed', 401),
    );
    expect(auth).toMatchObject({ kind: 'authentication_required' });

    const service = presentMobilePairingFailure(
      new DeviceSyncPairingError('pairing_unavailable', 'pairing_unavailable', 503),
    );
    expect(service).toMatchObject({ kind: 'service_unavailable' });

    for (const failure of [invalid, expired, unreachable, offline, auth, service]) {
      expect(failure.detail).not.toMatch(/invalid_pairing_code|pairing_expired|network_error/);
      expect(failure.detail.length).toBeGreaterThan(0);
    }
  });

  it('approves the desktop code with the enrolled token and only the digits', async () => {
    const expiresAt = Date.now() + 5 * 60_000;
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        status: 'approved',
        displayName: 'FocusLink Windows',
        expiresAt,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      approveDeviceSyncPairingCode({
        endpoint: pairingEndpoint,
        token: pairingToken,
        code: ' 2468 1357 ',
      }),
    ).resolves.toEqual({
      status: 'approved',
      displayName: 'FocusLink Windows',
      expiresAt,
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).pathname).toBe('/sync/v1/pair/approve');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${pairingToken}`);
    expect(init.body).toBe(JSON.stringify({ code: '24681357' }));
  });

  it('routes sheet submissions through the shared approve path, not a second state machine', () => {
    const mobileApp = readProjectFile('src', 'mobile', 'MobileApp.tsx');
    const connectionSheet = readProjectFile('src', 'mobile', 'ConnectionSheet.tsx');

    expect(mobileApp).toContain('approveDeviceSyncPairingCode({');
    expect(mobileApp).toContain('listDeviceSyncDevices({ endpoint, token, signal })');
    expect(mobileApp).toContain('reduceMobilePairingState');
    // 手动输入与扫码都必须落到 submitCode → onPair，不允许扫码自建一套批准逻辑。
    expect(connectionSheet).toContain('submitCode(next)');
    expect(connectionSheet).toContain('submitCode(digits)');
    expect(connectionSheet).toContain('onPair(pairingCode)');
    expect(connectionSheet).toContain('onPair(normalized)');
  });

  it('opens the rear camera, decodes QR only, and always stops the stream', () => {
    const connectionSheet = readProjectFile('src', 'mobile', 'ConnectionSheet.tsx');

    expect(connectionSheet).toContain('navigator.mediaDevices.getUserMedia');
    expect(connectionSheet).toContain("facingMode: { ideal: 'environment' }");
    expect(connectionSheet).toContain("formats: ['qr_code']");
    expect(connectionSheet).toContain('.detect(element)');
    expect(connectionSheet).toContain('track.stop()');
    expect(connectionSheet).toContain('video.srcObject = null');
    expect(connectionSheet).toContain('此设备不支持扫码，请手动输入');
    expect(connectionSheet).toContain('相机权限被拒绝');
    expect(connectionSheet).toContain('改用手动输入');
    expect(connectionSheet).toContain('connection-scan-corner');
    expect(connectionSheet).toContain('connection-scan-stage');
  });

  it('renders the waiting/error copy without raw transport codes', () => {
    const markup = renderToStaticMarkup(
      createElement(ConnectionSheet, {
        authenticated: true,
        connection: 'live',
        online: true,
        lastSyncAt: Date.now() - 60_000,
        accountLabel: 'Poyi',
        busy: false,
        notice: null,
        pairingCode: '24681357',
        pairingOffer: null,
        pairingPhase: 'error',
        pairingFailure: presentMobilePairingFailure(
          new DeviceSyncPairingError('pairing_expired', 'pairing_expired', 410),
        ),
        devices: [],
        onClose: () => undefined,
        onPairingCodeChange: () => undefined,
        onPair: () => undefined,
        onCreatePairingCode: () => undefined,
        onRevokeDevice: () => undefined,
        onLogout: () => undefined,
        onClearCache: () => undefined,
      }),
    );

    expect(markup).toContain('扫码 / 输入码');
    expect(markup).toContain('value="2468 1357"');
    expect(markup).toContain('配对码已过期');
    expect(markup).toContain('重试');
    expect(markup).not.toContain('pairing_expired');
    expect(markup).toContain('本机身份');
    expect(markup).toContain('账本最后成功');
  });

  it('keeps the pairing sheet on the 8pt grid, 16 radius and 22/15/14/12 ladder', () => {
    expect(mobileCss).toMatch(/--m-pairing-space:\s*8px;/);
    expect(mobileCss).toMatch(/--m-pairing-pad:\s*16px;/);
    expect(mobileCss).toMatch(/--m-pairing-radius:\s*16px;/);
    expect(mobileCss).toMatch(/--m-pairing-title-size:\s*22px;/);
    expect(mobileCss).toMatch(/--m-pairing-copy-size:\s*15px;/);
    expect(mobileCss).toMatch(/--m-pairing-meta-size:\s*14px;/);
    expect(mobileCss).toMatch(/--m-pairing-caption-size:\s*12px;/);

    expect(mobileCss).toMatch(
      /padding:\s*var\(--m-pairing-pad\)\s+var\(--m-pairing-pad\)\s+calc\(\s*var\(--m-pairing-pad\)\s*\+\s*var\(--fl-edge-bottom\)\s*\)/,
    );
    expectRule(mobileRoot, scoped('.connection-sheet.account-sheet'), {
      'border-radius': 'var(--m-pairing-radius)',
      'box-shadow': 'none',
    });
    expectRule(mobileRoot, scoped('.connection-sheet .connection-pairing-submit'), {
      'min-height': 'var(--m-control)',
      'border-radius': 'var(--m-pairing-radius)',
    });
    expectRule(mobileRoot, scoped('.connection-pairing-scan'), {
      'min-height': 'var(--m-control)',
      'border-radius': 'var(--m-pairing-radius)',
    });
    expectRule(mobileRoot, scoped('.connection-sheet .account-device-actions button'), {
      width: 'var(--m-hit)',
      'min-height': 'var(--m-hit)',
    });
    // 392px 宽实测：auto 网格轨道曾按 input 的 20 字符固有宽度撑到 432px，
    // 整张 sheet scrollWidth 465 > clientWidth 384。这里锁死可收缩轨道与 0 基准 flex。
    expectRule(mobileRoot, scoped('.connection-pairing'), {
      'grid-template-columns': 'minmax(0, 1fr)',
      'min-width': '0',
    });
    expectRule(mobileRoot, scoped('.connection-sheet .account-pairing-entry'), {
      'grid-template-columns': 'minmax(0, 1fr)',
      'min-width': '0',
    });
    expectRule(mobileRoot, scoped('.connection-sheet .account-pairing-entry input'), {
      width: '0',
      'max-width': '100%',
      'min-width': '0',
      flex: '1 1 0',
    });
    expectRule(mobileRoot, scoped('.connection-pairing-input-row'), {
      width: '100%',
      'min-width': '0',
    });
    expectRule(mobileRoot, scoped('.connection-scan-stage'), {
      width: '100%',
      'max-width': '100%',
      'aspect-ratio': '1 / 1',
      overflow: 'hidden',
    });
    expectRule(mobileRoot, scoped('.connection-scan-actions button'), {
      'min-height': 'var(--m-hit)',
    });

    const deviceName = findRule(
      mobileRoot,
      scoped('.connection-sheet .account-device-copy strong'),
      {
        'white-space': 'normal',
        'text-overflow': 'clip',
        'overflow-wrap': 'anywhere',
      },
    );
    expect(deviceName, '设备名不能被省略号截断').toBeDefined();

    // 只允许 color / opacity 120ms；perf-quiet 的全局 1ms 在 sheet 内被显式恢复。
    expect(mobileCss).toMatch(/transition-duration:\s*120ms !important;/);
  });

  it('keeps the pairing sheet free of blur, shadows and decorative gradients', () => {
    const violations: string[] = [];
    mobileRoot.walkRules((rule) => {
      if (
        !rule.selectors.some(
          (selector) => selector.includes('connection-sheet') || selector.includes('connection-'),
        )
      ) {
        return;
      }
      for (const node of rule.nodes ?? []) {
        if (node.type !== 'decl') continue;
        if (node.prop === 'box-shadow' && node.value.trim() !== 'none') {
          violations.push(`${rule.selector} box-shadow: ${node.value}`);
        }
        if (
          (node.prop === 'backdrop-filter' || node.prop === '-webkit-backdrop-filter') &&
          node.value.trim() !== 'none'
        ) {
          violations.push(`${rule.selector} ${node.prop}: ${node.value}`);
        }
        if (node.prop === 'background-image' && node.value.trim() !== 'none') {
          violations.push(`${rule.selector} background-image: ${node.value}`);
        }
      }
    });
    expect(violations).toEqual([]);
  });
});
