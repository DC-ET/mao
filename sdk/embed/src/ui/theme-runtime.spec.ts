import { afterEach, describe, expect, it, vi } from 'vitest';
import { createThemeRuntime } from './theme';

interface FakeMql {
  matches: boolean;
  media: string;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  addListener: ReturnType<typeof vi.fn>;
  removeListener: ReturnType<typeof vi.fn>;
}

/** 可控 matchMedia 桩：记录监听器，可改 matches 并手动派发 change */
function mockMatchMedia(initial: boolean) {
  const listeners = new Set<() => void>();
  const mql: FakeMql = {
    matches: initial,
    media: '(prefers-color-scheme: dark)',
    addEventListener: vi.fn((_ev: string, fn: () => void) => { listeners.add(fn); }),
    removeEventListener: vi.fn((_ev: string, fn: () => void) => { listeners.delete(fn); }),
    addListener: vi.fn((fn: () => void) => { listeners.add(fn); }),
    removeListener: vi.fn((fn: () => void) => { listeners.delete(fn); }),
  };
  const spy = vi.spyOn(window, 'matchMedia').mockImplementation(() => mql as unknown as MediaQueryList);
  return {
    mql,
    spy,
    count: () => listeners.size,
    setMatches(v: boolean) {
      mql.matches = v;
      for (const fn of [...listeners]) fn();
    },
  };
}

function makeRoot(): HTMLElement {
  const root = document.createElement('div');
  root.className = 'mao-root';
  document.body.appendChild(root);
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('createThemeRuntime 模式解析', () => {
  it('缺省（不传 theme）按 auto：跟随系统 matches', () => {
    const mm = mockMatchMedia(true);
    const root = makeRoot();
    const rt = createThemeRuntime(root);
    expect(root.dataset.theme).toBe('dark');
    mm.setMatches(false);
    expect(root.dataset.theme).toBe('light');
    rt.destroy();
  });

  it('不传 theme 且系统浅色 → light', () => {
    mockMatchMedia(false);
    const root = makeRoot();
    const rt = createThemeRuntime(root);
    expect(root.dataset.theme).toBe('light');
    rt.destroy();
  });

  it('light / dark 固定模式不挂系统监听', () => {
    const mm = mockMatchMedia(true);
    const root = makeRoot();
    const light = createThemeRuntime(root, { mode: 'light' });
    expect(root.dataset.theme).toBe('light');
    expect(mm.count()).toBe(0);
    expect(mm.mql.addEventListener).not.toHaveBeenCalled();
    light.destroy();

    const dark = createThemeRuntime(root, { mode: 'dark' });
    expect(root.dataset.theme).toBe('dark');
    expect(mm.count()).toBe(0);
    dark.destroy();
  });

  it('auto 挂一个监听，系统切换时实时改 data-theme', () => {
    const mm = mockMatchMedia(false);
    const root = makeRoot();
    const rt = createThemeRuntime(root, { mode: 'auto' });
    expect(mm.count()).toBe(1);
    expect(root.dataset.theme).toBe('light');
    mm.setMatches(true);
    expect(root.dataset.theme).toBe('dark');
    mm.setMatches(false);
    expect(root.dataset.theme).toBe('light');
    rt.destroy();
  });

  it('运行期非法 mode 按 auto 处理（挂系统监听），不抛错', () => {
    const mm = mockMatchMedia(true);
    const root = makeRoot();
    const rt = createThemeRuntime(root, { mode: 'sepia' as never });
    expect(root.dataset.theme).toBe('dark');
    expect(mm.count()).toBe(1);
    mm.setMatches(false);
    expect(root.dataset.theme).toBe('light');
    rt.destroy();
  });

  it('matchMedia 缺失时 auto 解析为 light、不抛错、不挂监听', () => {
    const original = window.matchMedia;
    // 明确模拟「matchMedia 不是函数」的宿主环境
    Object.defineProperty(window, 'matchMedia', { value: undefined, configurable: true, writable: true });
    try {
      const root = makeRoot();
      const rt = createThemeRuntime(root, { mode: 'auto' });
      expect(root.dataset.theme).toBe('light');
      rt.setMode('dark');
      expect(root.dataset.theme).toBe('dark');
      rt.setMode('auto');
      expect(root.dataset.theme).toBe('light');
      rt.destroy();
    } finally {
      Object.defineProperty(window, 'matchMedia', { value: original, configurable: true, writable: true });
    }
  });
});

describe('createThemeRuntime setMode', () => {
  it('切到 light：移除监听，系统变化不再影响属性；切回 auto 重新挂接并同步', () => {
    const mm = mockMatchMedia(true);
    const root = makeRoot();
    const rt = createThemeRuntime(root);
    expect(mm.count()).toBe(1);
    expect(root.dataset.theme).toBe('dark');

    rt.setMode('light');
    expect(root.dataset.theme).toBe('light');
    expect(mm.count()).toBe(0);
    mm.setMatches(false);
    mm.setMatches(true);
    expect(root.dataset.theme).toBe('light');

    rt.setMode('auto');
    expect(root.dataset.theme).toBe('dark');
    expect(mm.count()).toBe(1);
    mm.setMatches(false);
    expect(root.dataset.theme).toBe('light');
    rt.destroy();
  });

  it('与当前模式相同、非法值均为 no-op', () => {
    const mm = mockMatchMedia(false);
    const root = makeRoot();
    const rt = createThemeRuntime(root, { mode: 'light' });
    rt.setMode('light');
    expect(root.dataset.theme).toBe('light');
    expect(mm.count()).toBe(0);

    rt.setMode('bogus' as never);
    expect(root.dataset.theme).toBe('light');
    expect(mm.count()).toBe(0);

    rt.setMode('dark');
    expect(root.dataset.theme).toBe('dark');
    rt.setMode(undefined as never);
    expect(root.dataset.theme).toBe('dark');
    rt.destroy();
  });

  it('destroy 幂等、移除监听；销毁后 setMode 不生效', () => {
    const mm = mockMatchMedia(true);
    const root = makeRoot();
    const rt = createThemeRuntime(root, { mode: 'auto' });
    expect(mm.count()).toBe(1);
    rt.destroy();
    expect(mm.count()).toBe(0);
    expect(mm.mql.removeEventListener).toHaveBeenCalledTimes(1);
    rt.destroy();
    expect(mm.mql.removeEventListener).toHaveBeenCalledTimes(1);

    rt.setMode('light');
    expect(root.dataset.theme).toBe('dark');
    mm.setMatches(false);
    expect(root.dataset.theme).toBe('dark');
  });
});

describe('createThemeRuntime 与主色派生', () => {
  it('传 primary 时模式切换重算内联派生变量，dark→light 清回 transparent', () => {
    mockMatchMedia(true);
    const root = makeRoot();
    const rt = createThemeRuntime(root, { primary: '#ffffff', mode: 'auto' });
    expect(root.dataset.theme).toBe('dark');
    expect(root.style.getPropertyValue('--mao-primary')).toBe('#ffffff');
    expect(root.style.getPropertyValue('--mao-primary-ink')).toBe('rgb(255, 255, 255)');
    expect(root.style.getPropertyValue('--mao-primary-edge')).toBe('transparent');

    rt.setMode('light');
    expect(root.dataset.theme).toBe('light');
    // 亮色下白色主色必须被压暗，且补描边
    expect(root.style.getPropertyValue('--mao-primary-ink')).not.toBe('rgb(255, 255, 255)');
    expect(root.style.getPropertyValue('--mao-primary-edge')).toBe('rgba(0, 0, 0, 0.14)');

    rt.setMode('dark');
    expect(root.style.getPropertyValue('--mao-primary-edge')).toBe('transparent');
    rt.destroy();
  });

  it('模式切换时 primary 为空场景不写内联派生变量', () => {
    mockMatchMedia(true);
    const root = makeRoot();
    const rt = createThemeRuntime(root, { mode: 'auto' });
    expect(root.dataset.theme).toBe('dark');
    expect(root.style.getPropertyValue('--mao-primary')).toBe('');
    expect(root.style.getPropertyValue('--mao-primary-ink')).toBe('');
    expect(root.style.getPropertyValue('--mao-primary-edge')).toBe('');
    rt.setMode('light');
    expect(root.style.getPropertyValue('--mao-primary-ink')).toBe('');
    rt.destroy();
  });

  it('不写宿主 document.documentElement 的 data-theme / 样式', () => {
    mockMatchMedia(true);
    const html = document.documentElement;
    html.removeAttribute('data-theme');
    const styleBefore = html.getAttribute('style');
    const root = makeRoot();
    const rt = createThemeRuntime(root, { primary: '#0066cc', mode: 'auto' });
    expect(html.hasAttribute('data-theme')).toBe(false);
    expect(html.getAttribute('style')).toBe(styleBefore);
    expect(html.className).toBe('');
    rt.destroy();
  });
});
