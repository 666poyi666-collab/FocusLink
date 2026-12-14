import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import electron from 'vite-plugin-electron/simple';
import path from 'node:path';
import { realpathSync } from 'node:fs';

const buildMetadata = process.env.FOCUSLINK_BUILD_METADATA_FILE;
const sharedResolve = {
  // Windows 映射盘符下，入口和 HTML 内联样式必须沿用同一条路径。
  preserveSymlinks: path.parse(realpathSync.native(process.cwd())).root !== path.parse(process.cwd()).root,
  alias: {
    '@': path.resolve(__dirname, 'src'),
    '@shared': path.resolve(__dirname, 'shared'),
    ...(buildMetadata ? { './version.generated': path.resolve(buildMetadata) } : {}),
  },
};

export default defineConfig({
  resolve: sharedResolve,
  plugins: [
    react(),
    electron({
      main: {
        entry: 'electron/main.ts',
        vite: {
          resolve: sharedResolve,
          build: {
            outDir: 'dist-electron',
            rollupOptions: {
              // 这三项都必须保留为运行时依赖。把 ws 内联会让 Rollup 将其可选的
              // bufferutil/utf-8-validate require 改造成硬失败，Electron 启动即崩溃。
              // undici 提供 ProxyAgent（跟随系统代理），内联会把它的 node: 内置依赖与
              // 惰性 require 一起打包，同样有启动即崩的风险。
              external: ['better-sqlite3', 'ws', 'undici'],
            },
          },
        },
      },
      preload: {
        input: 'electron/preload.ts',
        vite: {
          resolve: sharedResolve,
          build: {
            outDir: 'dist-electron',
          },
        },
      },
      renderer: {},
    }),
  ],
  server: {
    port: 5174,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        mini: path.resolve(__dirname, 'mini.html'),
      },
    },
  },
});
