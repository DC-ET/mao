import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deriveTheme, luminance, parseColor } from './theme';

/** 暗色派生基准底：--mao-panel #26262a */
const DARK_PANEL_RGB: [number, number, number] = [38, 38, 42];

function contrastToDarkPanel(rgb: [number, number, number]): number {
  const a = luminance(rgb);
  const b = luminance(DARK_PANEL_RGB);
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

describe('parseColor', () => {
  it('解析 #rgb 与 #rrggbb', () => {
    expect(parseColor('#fff')).toEqual([255, 255, 255]);
    expect(parseColor('#0066cc')).toEqual([0, 102, 204]);
  });

  it('忽略 alpha 通道', () => {
    expect(parseColor('#0066ccff')).toEqual([0, 102, 204]);
    expect(parseColor('#fff8')).toEqual([255, 255, 255]);
  });

  it('解析 rgb()/rgba()', () => {
    expect(parseColor('rgb(0, 102, 204)')).toEqual([0, 102, 204]);
    expect(parseColor('rgba(255,255,255,0.5)')).toEqual([255, 255, 255]);
  });

  it('非法值返回 null', () => {
    expect(parseColor('')).toBeNull();
    expect(parseColor('#12')).toBeNull();
    expect(parseColor('not-a-color')).toBeNull();
  });
});

describe('deriveTheme', () => {
  it('深色主色：白字 + 主色本身可作文字色 + 不补描边', () => {
    const t = deriveTheme('#0066cc')!;
    expect(t.onPrimary).toBe('#fff');
    expect(t.primaryInk).toBe('rgb(0, 102, 204)');
    expect(t.primaryEdge).toBeNull();
  });

  it('白色主色：改用深墨前景色，并补描边（否则气泡与面板同色）', () => {
    const t = deriveTheme('#ffffff')!;
    expect(t.onPrimary).toBe('#1d1d1f');
    expect(t.primaryEdge).not.toBeNull();
  });

  it('白色主色：primaryInk 被压暗到对白底可读', () => {
    const t = deriveTheme('#ffffff')!;
    const rgb = parseColor(t.primaryInk)!;
    const lum = luminance(rgb);
    // 对白底对比度 >= 4.5（WCAG AA 正文）
    expect((1 + 0.05) / (lum + 0.05)).toBeGreaterThanOrEqual(4.5);
  });

  it('浅黄主色：前景色取深墨，文字色压暗', () => {
    const t = deriveTheme('#ffe680')!;
    expect(t.onPrimary).toBe('#1d1d1f');
    expect(t.primaryInk).not.toBe('rgb(255, 230, 128)');
  });

  it('中等亮度主色不补描边', () => {
    expect(deriveTheme('#888888')!.primaryEdge).toBeNull();
  });

  it('非法主色返回 null（调用方保持默认 token）', () => {
    expect(deriveTheme('nope')).toBeNull();
  });
});

describe('deriveTheme dark', () => {
  it('默认蓝 #0066cc：白字 + 提亮到暗面板可读的 ink + 不补描边', () => {
    const t = deriveTheme('#0066cc', true)!;
    expect(t.onPrimary).toBe('#fff');
    expect(t.primaryInk).toBe('rgb(82, 150, 220)');
    expect(t.primaryEdge).toBeNull();
  });

  it('#ffffff：深墨前景 + 白 ink 原样（对暗面板 15:1）+ 无描边', () => {
    const t = deriveTheme('#ffffff', true)!;
    expect(t.onPrimary).toBe('#1d1d1f');
    expect(t.primaryInk).toBe('rgb(255, 255, 255)');
    expect(t.primaryEdge).toBeNull();
  });

  it('#000000：白字 + 提亮到可读 + 补浅色描边', () => {
    const t = deriveTheme('#000000', true)!;
    expect(t.onPrimary).toBe('#fff');
    expect(t.primaryInk).toBe('rgb(151, 151, 151)');
    expect(t.primaryEdge).toBe('rgba(255, 255, 255, 0.18)');
  });

  it('#ffe680：深墨前景 + ink 原样 + 无描边', () => {
    const t = deriveTheme('#ffe680', true)!;
    expect(t.onPrimary).toBe('#1d1d1f');
    expect(t.primaryInk).toBe('rgb(255, 230, 128)');
    expect(t.primaryEdge).toBeNull();
  });

  it('非法主色 dark 仍返回 null', () => {
    expect(deriveTheme('nope', true)).toBeNull();
  });

  it('不变量：任意可解析主色在 dark 下 primaryInk 对 #26262a 对比度 ≥ 4.5', () => {
    const samples = [
      '#000000', '#111111', '#222222', '#333333', '#0066cc', '#4f6ef7', '#123456',
      '#ff0000', '#00aa00', '#ffff00', '#ffe680', '#888888', '#cccccc', '#ffffff',
      'rgb(0, 102, 204)', 'rgb(12, 200, 90)',
    ];
    for (const primary of samples) {
      const t = deriveTheme(primary, true)!;
      const ink = parseColor(t.primaryInk);
      expect(ink, primary).not.toBeNull();
      expect(contrastToDarkPanel(ink!), primary).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('暗色令牌与 JS 派生对齐', () => {
  // happy-dom 环境下 import.meta.url 不是 file: scheme，不能直接 readFileSync(new URL(...))；
  // 从 cwd（sdk/embed 或仓库根）两处候选定位 style.css，避免个别调用方式下路径漂移。
  const styleCssPath = [
    resolve(process.cwd(), 'src/ui/style.css'),
    resolve(process.cwd(), 'sdk/embed/src/ui/style.css'),
  ].find((p) => existsSync(p));
  if (!styleCssPath) throw new Error('style.css not found from cwd ' + process.cwd());
  const css = readFileSync(styleCssPath, 'utf8');
  const darkBlock = /\.mao-root\[data-theme='dark'\]\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  const token = (name: string): string | undefined => {
    const m = new RegExp(`${name}\\s*:\\s*([^;]+);`).exec(darkBlock);
    return m?.[1].trim();
  };

  it('暗色块提供默认主色的派生回退，且与 deriveTheme(#0066cc, true) 一致', () => {
    const derived = deriveTheme('#0066cc', true)!;
    expect(parseColor(token('--mao-primary-ink')!)).toEqual(parseColor(derived.primaryInk));
    expect(parseColor(token('--mao-primary-soft')!)).toEqual(parseColor(derived.primaryInk));
    expect(parseColor(token('--mao-focus-ring')!)).toEqual(parseColor(derived.primaryInk));
    // alpha 也须与配套不透明度一致（0.09 / 0.18 / 0.22），防止只比对 RGB 漏掉漂移
    expect(token('--mao-primary-soft')).toContain('0.09)');
    expect(token('--mao-primary-soft-strong')).toContain('0.18)');
    expect(token('--mao-focus-ring')).toContain('0.22)');
    expect(parseColor(token('--mao-on-primary')!)).toEqual(parseColor(derived.onPrimary));
    expect(token('--mao-primary-edge')).toBe('transparent');
  });

  it('暗色块包含危险底前景令牌 --mao-on-danger（暗色取深墨）', () => {
    expect(token('--mao-on-danger')).toBe('#1d1d1f');
  });

  it('亮色块定义 --mao-on-danger 为白色，保持停止按钮现状', () => {
    const lightBlock = /^\.mao-root\s*\{([^}]*)\}/m.exec(css)?.[1] ?? '';
    const m = /--mao-on-danger\s*:\s*([^;]+);/.exec(lightBlock);
    expect(m?.[1].trim()).toBe('#ffffff');
  });
});
