import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import cssInjectedByJsPlugin from 'vite-plugin-css-injected-by-js';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const rewritePattern = createRequire(import.meta.url)('regexpu-core') as (
  pattern: string,
  flags: string,
  options: { unicodePropertyEscapes: 'transform'; unicodeFlag: 'transform' },
) => string;

// Chromium 61–63 兼容：marked 使用 \p{L}/\p{N}/\p{P}/\p{S} Unicode 属性转义（Chrome 64+），
// Oxc/esbuild 的 target 降级不会重写正则字面量，这里在打包前改写成等价的 ES5 字符范围。
const MARKED_MODULE = /node_modules[\\/]marked[\\/]lib[\\/]marked\.esm\.js(?:$|\?)/;

function isEscaped(source: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && source[i] === '\\'; i--) slashes += 1;
  return slashes % 2 === 1;
}

function transformLegacyUnicodeRegex(source: string): string {
  const propertyEscape = /\\[pP]\{[A-Za-z0-9_]+\}/g;
  let output = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = propertyEscape.exec(source))) {
    if (match.index < cursor || isEscaped(source, match.index)) continue;
    const lineStart = source.lastIndexOf('\n', match.index) + 1;
    let start = -1;
    for (let i = match.index - 1; i >= lineStart; i--) {
      if (source[i] === '/' && !isEscaped(source, i)) {
        start = i;
        break;
      }
    }
    let end = -1;
    if (start >= 0) {
      for (let i = start + 1; i < source.length && source[i] !== '\n'; i++) {
        if (source[i] === '/' && !isEscaped(source, i)) {
          end = i;
          break;
        }
      }
    }
    if (start < 0 || end < 0 || end < match.index) {
      throw new Error(`[mao-legacy-unicode-regex] 无法定位含 Unicode 属性转义的正则字面量（offset ${match.index}）`);
    }
    let flagsEnd = end + 1;
    while (flagsEnd < source.length && /[a-z]/.test(source[flagsEnd])) flagsEnd += 1;
    const flags = source.slice(end + 1, flagsEnd);
    const pattern = source.slice(start + 1, end);
    if (!flags.includes('u') || !/\\[pP]\{/.test(pattern)) {
      throw new Error(`[mao-legacy-unicode-regex] 正则字面量格式不符合预期（offset ${match.index}）`);
    }
    const rewritten = rewritePattern(pattern, flags, {
      unicodePropertyEscapes: 'transform',
      unicodeFlag: 'transform',
    });
    output += `${source.slice(cursor, start)}/${rewritten}/${flags.replace(/u/g, '')}`;
    cursor = flagsEnd;
    propertyEscape.lastIndex = flagsEnd;
  }
  return output + source.slice(cursor);
}

function legacyUnicodeRegexPlugin(): Plugin {
  return {
    name: 'mao-legacy-unicode-regex',
    enforce: 'pre',
    transform(code, id) {
      if (!MARKED_MODULE.test(id) || !/\\[pP]\{/.test(code)) return null;
      return { code: transformLegacyUnicodeRegex(code), map: null };
    },
  };
}

// SDK 库构建：IIFE 单文件，样式由 css-injected-by-js 内联进 JS（运行时注入 Shadow DOM）。
// 产物部署到 https://mao.example.com/embed/mao-chat.js（见 desktop/public/embed 接线）。
const rootDir = import.meta.dirname;

export default defineConfig({
  plugins: [legacyUnicodeRegexPlugin(), vue(), cssInjectedByJsPlugin({ styleId: 'mao-chat-embed-style' })],
  // IIFE 浏览器产物：必须内联替换，否则 Vue 内部的 process.env.NODE_ENV 在浏览器顶层执行即崩溃
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  resolve: {
    alias: {
      '@mao/contracts': resolve(rootDir, '../../shared/contracts/src/index.ts'),
    },
  },
  build: {
    // 兼容旧内网电脑的 Chromium 61–63（默认 es2018 仍会保留 ?. / ?? 等现代语法）
    target: 'chrome61',
    lib: {
      entry: resolve(rootDir, 'src/index.ts'),
      name: 'MaoChat',
      formats: ['iife'],
      fileName: () => 'mao-chat.js',
    },
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    minify: 'esbuild',
    chunkSizeWarningLimit: 900,
  },
});
