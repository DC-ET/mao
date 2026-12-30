import { onMounted, ref } from 'vue'
import { getLocalDeviceInfo } from '../utils/device-info'

/**
 * 当前 Electron 设备身份 id（技术方案 2026-11-05 §4.2）：仅桌面壳有值，浏览器 / 非桌面壳为 null。
 * device-info 模块级缓存 Promise，多处复用只取一次 IPC；onMounted 后异步回填。
 */
export function useCurrentDevice() {
  const deviceId = ref<string | null>(null)
  /**
   * 设备身份是否已解析完成（技术方案 2026-12-30 §4.4.1）：Electron 启动最初几毫秒 deviceId === null
   * 与浏览器无法区分，消费方（Git provider 选择）需等 resolved 后再定通道；浏览器 / 无 IPC 也在 onMounted 后置 true。
   */
  const resolved = ref(false)
  onMounted(async () => {
    try {
      const info = await getLocalDeviceInfo()
      deviceId.value = info?.id ?? null
    } finally {
      resolved.value = true
    }
  })
  return { deviceId, resolved }
}
