// Chromium 61–63 兼容：补齐 marked / SDK 运行期用到、但旧内核缺失的标准 API。
// 仅在缺失时定义，不覆盖宿主页面已有实现；必须作为入口文件的第一个 import。
type ArrayAt = (index: number) => unknown
const arrayProto = Array.prototype as unknown as { at?: ArrayAt }
if (typeof arrayProto.at !== 'function') {
  Object.defineProperty(Array.prototype, 'at', {
    configurable: true,
    writable: true,
    value(this: ArrayLike<unknown>, index: number) {
      const length = this.length >>> 0
      let position = Math.trunc(Number(index)) || 0
      if (position < 0) position += length
      if (position < 0 || position >= length) return undefined
      return this[position]
    },
  })
}

const objectCtor = Object as unknown as { hasOwn?: (target: object, property: PropertyKey) => boolean }
if (typeof objectCtor.hasOwn !== 'function') {
  Object.defineProperty(Object, 'hasOwn', {
    configurable: true,
    writable: true,
    value(target: object, property: PropertyKey) {
      if (target == null) throw new TypeError('Cannot convert undefined or null to object')
      return Object.prototype.hasOwnProperty.call(target, property)
    },
  })
}

type PromiseFinally = <T>(this: Promise<T>, onFinally?: (() => void) | null) => Promise<T>
const promiseProto = Promise.prototype as unknown as { finally?: PromiseFinally }
if (typeof promiseProto.finally !== 'function') {
  Object.defineProperty(Promise.prototype, 'finally', {
    configurable: true,
    writable: true,
    value<T>(this: Promise<T>, onFinally?: (() => void) | null): Promise<T> {
      const run = typeof onFinally === 'function' ? onFinally : () => {}
      return this.then(
        value => Promise.resolve(run()).then(() => value),
        reason => Promise.resolve(run()).then(() => { throw reason }),
      )
    },
  })
}
