import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 时间之带的运动契约（v1.12.0）。
 *
 * 背景：这条带子在 165Hz 屏上原本每秒重绘约 154 次，而近景镜头每秒只移动约 8px，
 * 等于每帧 0.05px——像素级没有新信息，却把主线程整段占住。同时总览刻度默认走
 * 'ladder'，820ms 变焦里整层刻度会被成批换掉，读起来是一下一下地抖。
 *
 * 这里锁死两条：①连续镜头按位移预算重绘，变焦/离子/退场仍然满帧；
 * ②总览刻度默认连续映射，诊断开关只允许显式切回旧模式。
 */
describe('temporal ribbon motion budget', () => {
  const source = readFileSync(resolve('src/features/focus/TemporalRibbon.tsx'), 'utf8');

  it('skips redundant repaints by camera displacement instead of redrawing every frame', () => {
    expect(source).toContain('const MIN_CAMERA_STEP_PX = 0.12;');
    expect(source).toContain('const movedPx =');
    expect(source).toContain('(cameraScale * (wallNowMs - lastDrawWallMs)) / 1000');
    expect(source).toContain('movedPx < MIN_CAMERA_STEP_PX');
    expect(source).toContain('lastDrawWallMs = wallNowMs;');
  });

  it('keeps zoom, dissolve ions and exit fade at full frame rate', () => {
    expect(source).toContain('engineRef.current.zoom === null');
    expect(source).toContain('!lastFrameWasBusy');
    expect(source).toContain('lastFrameWasBusy = needsNextFrame;');
  });

  it('runs the overview ruler on continuous step mapping by default', () => {
    expect(source).toMatch(/__flTickMode === 'ladder'[\s\S]*?: 'continuous';/);
    expect(source).toContain('__flTickMode');
    // 诊断注入不能留在生产路径上：它会让每帧多写一个全局对象。
    expect(source).not.toContain('__flRibbonFrame');
  });
});
