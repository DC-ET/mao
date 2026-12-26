// 桌面 Web / Capacitor Web 兼容 Chromium 61–63：补齐旧内核缺失、首屏与主要功能会用到的标准 API。
// 必须作为 main.ts 的第一个 import，保证在 Vue / Element Plus 等依赖求值前生效。
import 'core-js/actual/global-this'
import 'core-js/actual/queue-microtask'
import 'core-js/actual/promise/all-settled'
import 'core-js/actual/promise/finally'
import 'core-js/actual/promise/with-resolvers'
import 'core-js/actual/array/at'
import 'core-js/actual/array/flat'
import 'core-js/actual/array/flat-map'
import 'core-js/actual/object/from-entries'
import 'core-js/actual/object/has-own'
import 'core-js/actual/string/replace-all'
import 'core-js/actual/string/trim-start'
import 'core-js/actual/string/trim-end'
import 'core-js/actual/string/match-all'
import 'core-js/actual/structured-clone'
import 'abortcontroller-polyfill/dist/abortcontroller-polyfill-only.js'
import ResizeObserverPolyfill from 'resize-observer-polyfill'

if (typeof window !== 'undefined' && typeof window.ResizeObserver !== 'function') {
  ;(window as unknown as { ResizeObserver: typeof ResizeObserverPolyfill }).ResizeObserver = ResizeObserverPolyfill
}
