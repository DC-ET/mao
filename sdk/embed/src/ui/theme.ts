/**
 * 主色派生：宿主可以传任意 theme.primary，包括白色、浅黄这类高亮度色。
 * 固定压白字会让用户气泡/按钮文字完全看不见，故按 WCAG 相对亮度算出：
 * - onPrimary：压在主色底上的文字色
 * - primaryInk：主色当文字/描边用时的可读版本（亮色过浅则压暗；暗色对暗面板不足则朝白提亮）
 * - primaryEdge：主色过浅（暗色下与面板过近）时补的一圈描边，避免气泡与面板没有边界
 */

import type { MaoChatTheme, MaoChatThemeMode } from '../types';

type Rgb = [number, number, number];

const DARK_INK = '#1d1d1f';
const WHITE_LUM = 1;
/** 文字对白底的目标对比度（WCAG AA 正文） */
const TEXT_CONTRAST_TARGET = 4.5;
/** 超过此亮度视为"接近白"，需要补描边 */
const EDGE_LUM_THRESHOLD = 0.75;
/** 暗色面板/主内容表面（#26262a），作为暗色派生对比度基准底 */
const DARK_SURFACE_RGB: Rgb = [38, 38, 42];
const DARK_SURFACE_LUM = luminance(DARK_SURFACE_RGB);
/** 暗色下主色与面板对比低于此值视为「融进背景」，补浅色描边 */
const DARK_EDGE_CONTRAST_THRESHOLD = 1.6;

export interface DerivedTheme {
  onPrimary: string;
  primaryInk: string;
  primaryEdge: string | null;
}

function clamp255(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function parseHex(hex: string): Rgb | null {
  const h = hex.slice(1);
  // #rgb / #rgba
  if (h.length === 3 || h.length === 4) {
    const [r, g, b] = [...h.slice(0, 3)].map((c) => parseInt(c + c, 16));
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
  }
  // #rrggbb / #rrggbbaa
  if (h.length === 6 || h.length === 8) {
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
  }
  return null;
}

function parseRgbFunc(input: string): Rgb | null {
  const m = /^rgba?\(([^)]+)\)$/i.exec(input);
  if (!m) return null;
  const parts = m[1].split(/[\s,/]+/).filter(Boolean).slice(0, 3);
  if (parts.length < 3) return null;
  const nums = parts.map((p) => (p.endsWith('%') ? (parseFloat(p) / 100) * 255 : parseFloat(p)));
  return nums.some((n) => Number.isNaN(n)) ? null : [clamp255(nums[0]), clamp255(nums[1]), clamp255(nums[2])];
}

/** 颜色关键字（white/tomato…）交给浏览器 CSSOM 归一化为 rgb() */
function normalizeViaCssom(input: string): string | null {
  if (typeof document === 'undefined') return null;
  const probe = document.createElement('span');
  probe.style.color = input;
  const v = probe.style.color;
  return v && v.toLowerCase() !== input.toLowerCase() ? v : null;
}

export function parseColor(input: string): Rgb | null {
  const s = input.trim();
  if (!s) return null;
  if (s.startsWith('#')) return parseHex(s);
  const fromFunc = parseRgbFunc(s);
  if (fromFunc) return fromFunc;
  const normalized = normalizeViaCssom(s);
  return normalized ? parseRgbFunc(normalized) : null;
}

/** WCAG 相对亮度 */
export function luminance([r, g, b]: Rgb): number {
  const f = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrast(a: number, b: number): number {
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

/** 逐步压暗直到对白底达到目标对比度（迭代上限兜底纯白等极端值） */
function darkenForText(rgb: Rgb): Rgb {
  let cur = rgb;
  for (let i = 0; i < 24 && contrast(luminance(cur), WHITE_LUM) < TEXT_CONTRAST_TARGET; i++) {
    cur = [clamp255(cur[0] * 0.85), clamp255(cur[1] * 0.85), clamp255(cur[2] * 0.85)];
    // 纯白/近白按比例缩放收敛慢，直接线性下拉
    if (cur[0] === rgb[0] && cur[1] === rgb[1] && cur[2] === rgb[2]) {
      cur = [clamp255(cur[0] - 32), clamp255(cur[1] - 32), clamp255(cur[2] - 32)];
    }
    rgb = cur;
  }
  return cur;
}

/** 逐步向白提亮直到对暗面板达到目标对比度（迭代上限兜底极端值） */
function lightenForText(rgb: Rgb): Rgb {
  let cur = rgb;
  for (let i = 0; i < 24 && contrast(luminance(cur), DARK_SURFACE_LUM) < TEXT_CONTRAST_TARGET; i++) {
    cur = [
      clamp255(cur[0] + (255 - cur[0]) * 0.12),
      clamp255(cur[1] + (255 - cur[1]) * 0.12),
      clamp255(cur[2] + (255 - cur[2]) * 0.12),
    ];
  }
  return cur;
}

function toCss([r, g, b]: Rgb): string {
  return `rgb(${r}, ${g}, ${b})`;
}

export function deriveTheme(primary: string, dark = false): DerivedTheme | null {
  const rgb = parseColor(primary);
  if (!rgb) return null;
  const lum = luminance(rgb);
  const onPrimary = contrast(lum, WHITE_LUM) >= contrast(lum, luminance([29, 29, 31])) ? '#fff' : DARK_INK;
  const ink = dark
    ? (contrast(lum, DARK_SURFACE_LUM) >= TEXT_CONTRAST_TARGET ? toCss(rgb) : toCss(lightenForText(rgb)))
    : (contrast(lum, WHITE_LUM) >= TEXT_CONTRAST_TARGET ? toCss(rgb) : toCss(darkenForText(rgb)));
  const primaryEdge = dark
    ? (contrast(lum, DARK_SURFACE_LUM) < DARK_EDGE_CONTRAST_THRESHOLD ? 'rgba(255, 255, 255, 0.18)' : null)
    : (lum > EDGE_LUM_THRESHOLD ? 'rgba(0, 0, 0, 0.14)' : null);
  return { onPrimary, primaryInk: ink, primaryEdge };
}

/** 写入 Shadow DOM 根节点的内联自定义属性（优先级高于 style.css 里的默认值） */
export function applyTheme(root: HTMLElement, primary: string, dark = false): void {
  root.style.setProperty('--mao-primary', primary);
  const derived = deriveTheme(primary, dark);
  if (!derived) return;
  root.style.setProperty('--mao-on-primary', derived.onPrimary);
  root.style.setProperty('--mao-primary-ink', derived.primaryInk);
  // primaryEdge 为空时显式写 transparent：清掉上一次（另一种明暗）内联写入的描边，避免跨模式残留
  root.style.setProperty('--mao-primary-edge', derived.primaryEdge ?? 'transparent');
}

const THEME_MODES: readonly string[] = ['light', 'dark', 'auto'];

function isThemeMode(value: unknown): value is MaoChatThemeMode {
  return typeof value === 'string' && THEME_MODES.includes(value);
}

function normalizeMode(value: unknown): MaoChatThemeMode {
  return isThemeMode(value) ? value : 'auto';
}

export interface ThemeRuntime {
  setMode(mode: MaoChatThemeMode): void;
  destroy(): void;
}

/**
 * 主题运行时：解析明暗模式、写 .mao-root 的 data-theme、按明暗重算主色派生变量。
 * - auto 只在 MediaQueryList 上挂 change 监听，固定模式不挂；destroy / setMode 时按需摘挂
 * - 只写 Shadow DOM 内的 .mao-root，不碰宿主 document
 */
export function createThemeRuntime(root: HTMLElement, theme?: MaoChatTheme): ThemeRuntime {
  let mode: MaoChatThemeMode = normalizeMode(theme?.mode);
  let destroyed = false;
  let listening = false;
  const mq =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;

  function isDark(): boolean {
    return mode === 'dark' || (mode === 'auto' && !!mq?.matches);
  }

  function sync(): void {
    if (destroyed) return;
    const dark = isDark();
    root.dataset.theme = dark ? 'dark' : 'light';
    if (theme?.primary) applyTheme(root, theme.primary, dark);
  }

  const onChange = () => sync();

  function attach(): void {
    if (!mq || listening) return;
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
    else mq.addListener(onChange); // Safari < 14
    listening = true;
  }

  function detach(): void {
    if (!mq || !listening) return;
    if (typeof mq.removeEventListener === 'function') mq.removeEventListener('change', onChange);
    else mq.removeListener(onChange);
    listening = false;
  }

  function updateListener(): void {
    if (mode === 'auto' && mq && !destroyed) attach();
    else detach();
  }

  // 创建时立即挂监听并同步一次：首帧就是正确的 data-theme，不出现先亮后暗的闪烁
  updateListener();
  sync();

  return {
    setMode(next: MaoChatThemeMode): void {
      if (destroyed || !isThemeMode(next) || next === mode) return;
      mode = next;
      updateListener();
      sync();
    },
    destroy(): void {
      if (destroyed) return;
      detach();
      destroyed = true;
    },
  };
}
