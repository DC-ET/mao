import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['src/**/*.spec.ts', 'src/**/*.test.ts'],
    // 全量并发时 git / 大文件 / 动态 import 偶发超过默认 5s；与 git 单测 20s 口径对齐。
    testTimeout: 15_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/main.ts', 'src/app.module.ts', 'src/create-app.ts', 'src/testing/**', 'src/**/*.spec.ts', 'src/**/*.test.ts'],
      thresholds: {
        lines: 70,
      },
    },
  },
});
