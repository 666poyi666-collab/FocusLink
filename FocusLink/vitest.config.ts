import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { realpathSync } from 'node:fs';

export default defineConfig({
  resolve: {
    // Windows 映射盘符下，入口和 HTML 内联样式必须沿用同一条路径。
    preserveSymlinks: path.parse(realpathSync.native(process.cwd())).root !== path.parse(process.cwd()).root,
    alias: {
      '@': path.resolve(__dirname, 'src'),
      '@shared': path.resolve(__dirname, 'shared'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'scripts/regression/manual-timer-regression.ts'],
    globals: true,
  },
});
