import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 时间之带的重绘质量契约（v1.12.2「去噪点」）。
 *
 * 用户反馈这条带子「有噪点、不够精美」。逐帧比对后确认噪点不是粒子数量问题，
 * 而是三类**像素级**缺陷：
 *
 *   ① 线条整数吸附。刻度线、指针、断口断面、蒸发区边界全部 `Math.round(x)`，
 *      而镜头随墙钟连续滑动（约 8px/s）。一根线从 x=10.4 走到 10.6 会整根跳到 11，
 *      整层刻度一起闪 —— 这是「一直在抖」的真正来源。
 *   ② 材料边缘爬行。材料左右缘取整后，生长中的右缘每跨一个整数像素跳 1px。
 *   ③ 离子是亚像素方块。0.35–2.2px 的 `fillRect` 在 2x/3x 屏上每帧落在不同的
 *      物理像素组合里，边缘一会儿硬一会儿糊，读起来就是噪点。
 *
 * 修法统一为「按物理像素覆盖率分配」而不是「吸附到整数像素」：
 * 线条总亮度守恒，移动时是连续过渡；静止且落在像素中心时与整数吸附一样锐利。
 */
describe('时间之带重绘质量（去噪点）', () => {
  const source = readFileSync(resolve('src/features/focus/TemporalRibbon.tsx'), 'utf8');

  it('提供亚像素线条内核，按物理像素覆盖率分配而不是整数吸附', () => {
    expect(source).toContain('function crispVerticalLine(');
    expect(source).toContain('function crispRect(');
    expect(source).toContain('function snapLength(');
    // 覆盖率必须来自「线条实际盖住该物理像素多少」，不是把位置取整。
    expect(source).toContain(
      'const coverage = Math.min(cell + 1, start + span) - Math.max(cell, start);',
    );
    expect(source).toContain('ctx.fillRect(cell / dpr, topPx, 1 / dpr, heightPx);');
  });

  it('刻度线不再整数吸附，位置保持浮点交给覆盖率分配', () => {
    // 近景逐秒刻度与总览刻度两处循环都不能再 Math.round(toX(...))。
    expect(source).not.toContain('const x = Math.round(input.toX(second * 1000));');
    expect(source).toContain('const x = input.toX(second * 1000);');
    // 主刻线不再用「实线 + 0.7px 错位伴线」：那个偏移在 1x 屏上正好是一条灰边。
    expect(source).not.toContain(
      'ctx.fillRect(x + 0.7, channelTop, 1, channelBottom - channelTop);',
    );
  });

  it('材料边缘不再取整，生长中的右缘不会逐像素爬', () => {
    expect(source).not.toContain('const left = Math.round(rawLeft);');
    expect(source).not.toContain('const right = Math.round(rawRight);');
    expect(source).toContain('const left = rawLeft;');
    expect(source).toContain('const right = rawRight;');
    // 主体与前缘高光都走亚像素通道。
    expect(source).toContain('crispRect(ctx, left, right, top, height, glass, dpr);');
  });

  it('断口断面与蒸发区边界同样不做整数吸附', () => {
    expect(source).not.toContain('const tail = Math.max(0, Math.round(left));');
    expect(source).not.toContain('const right = Math.round(input.frontierX);');
    expect(source).toContain('const tail = Math.max(0, left);');
    expect(source).toContain('const right = input.frontierX;');
  });

  it('离子改成抗锯齿圆点，并保证至少覆盖一个物理像素', () => {
    expect(source).toContain('ctx.arc(x, y, radius, 0, Math.PI * 2);');
    expect(source).toContain('const minRadius = 0.5 / dpr;');
    expect(source).toContain('const radius = Math.max(minRadius, ion.size / 2);');
    // 亚像素方块是噪点本身，不能回退。
    expect(source).not.toContain('ctx.fillRect(x - size / 2, y - size / 2, size, size);');
  });

  it('设备像素比上限提到 3x，高分屏上线条才有中间档可分配', () => {
    expect(source).toContain('const dpr = Math.min(3, window.devicePixelRatio || 1);');
    expect(source).not.toContain('const dpr = Math.min(2, window.devicePixelRatio || 1);');
    // dpr 必须真的传到渲染内核，而不是只用于 canvas 尺寸。
    expect(source).toContain('dpr: input.viewport.dpr,');
    expect(source).toContain('viewport: { width: number; height: number; dpr: number };');
  });

  it('叠加绘制不覆盖外层退场淡出的 globalAlpha', () => {
    // crispRect 逐像素乘覆盖率，必须乘在外层 alpha 上，否则结束退场会突然变实。
    expect(source).toContain('const baseAlpha = ctx.globalAlpha;');
    expect(source).toContain('ctx.globalAlpha = baseAlpha * Math.min(1, coverage);');
    expect(source).toContain('ctx.globalAlpha = baseAlpha;');
  });

  it('保留 v1.12.0 的运动预算，不因重绘升级退回逐帧重绘', () => {
    expect(source).toContain('const MIN_CAMERA_STEP_PX = 0.12;');
    expect(source).toContain('movedPx < MIN_CAMERA_STEP_PX');
    expect(source).toContain('lastFrameWasBusy = needsNextFrame;');
  });
});
