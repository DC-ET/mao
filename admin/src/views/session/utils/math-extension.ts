import type { MarkedExtension, Tokens } from 'marked'
import katex from 'katex'

/** 单条公式源码上限；超过按原文展示，避免异常输入拖慢管理端。 */
export const MATH_SOURCE_CAP = 10 * 1024

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function renderMath(raw: string, text: string, displayMode: boolean): string {
  if (text.length > MATH_SOURCE_CAP) return escapeHtml(raw)
  try {
    return katex.renderToString(text, {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
      output: 'htmlAndMathml',
    })
  } catch {
    return escapeHtml(raw)
  }
}

function isValidInlineMath(inner: string): boolean {
  if (inner.length === 0) return false
  if (/\s/.test(inner[0]) || /\s/.test(inner[inner.length - 1])) return false
  // 价格语境（$2$）不渲染；真实公式很少是纯数字。
  return !/^\d+$/.test(inner)
}

/** 与桌面端同口径：收紧定界规则，代码块/行内代码不进入公式扩展。 */
export function mathExtension(): MarkedExtension {
  return {
    extensions: [
      {
        name: 'blockMath',
        level: 'block',
        tokenizer(src: string): Tokens.Generic | undefined {
          const multiline = /^\$\$[ \t]*\n([\s\S]+?)\n[ \t]*\$\$[ \t]*(?:\n|$)/.exec(src)
          const singleline = multiline ? null : /^\$\$([^$\n]+?)\$\$[ \t]*(?:\n|$)/.exec(src)
          const match = multiline ?? singleline
          if (!match) return undefined
          const inner = match[1].trim()
          if (inner.length === 0 || inner.length > MATH_SOURCE_CAP) return undefined
          return { type: 'blockMath', raw: match[0], text: inner } as Tokens.Generic
        },
        renderer(token: Tokens.Generic) {
          return renderMath(String(token.raw), String(token.text), true)
        },
      },
      {
        name: 'inlineMath',
        level: 'inline',
        start(src: string): number | undefined {
          const idx = src.indexOf('$')
          return idx === -1 ? undefined : idx
        },
        tokenizer(src: string): Tokens.Generic | undefined {
          const double = /^\$\$([^$\n]+?)\$\$/.exec(src)
          if (double) {
            if (!isValidInlineMath(double[1]) || double[1].length > MATH_SOURCE_CAP) return undefined
            return { type: 'inlineMath', raw: double[0], text: double[1], display: true } as Tokens.Generic
          }
          const single = /^\$([^$\n]+?)\$/.exec(src)
          if (single) {
            if (!isValidInlineMath(single[1]) || single[1].length > MATH_SOURCE_CAP) return undefined
            return { type: 'inlineMath', raw: single[0], text: single[1], display: false } as Tokens.Generic
          }
          return undefined
        },
        renderer(token: Tokens.Generic) {
          return renderMath(String(token.raw), String(token.text), token.display === true)
        },
      },
    ],
  }
}
