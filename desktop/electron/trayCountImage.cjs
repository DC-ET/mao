'use strict'

/**
 * 把托盘图标右侧的空白裁掉，让菜单栏文字从羽毛边缘开始留白，
 * 间距就和系统状态栏图标到标题的间距一致。
 * 位图是 BGRA。
 */

function contentRight(src, width, height) {
  let maxX = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (src[(y * width + x) * 4 + 3] > 16) maxX = Math.max(maxX, x)
    }
  }
  return maxX
}

function cropColumns(src, width, height, newWidth) {
  if (!src || newWidth < 1 || newWidth > width || height < 1) return null
  if (src.length < width * height * 4) return null
  if (newWidth === width) return src
  const buffer = Buffer.alloc(newWidth * height * 4)
  for (let y = 0; y < height; y++) {
    src.copy(buffer, y * newWidth * 4, y * width * 4, (y * width + newWidth) * 4)
  }
  return buffer
}

module.exports = { contentRight, cropColumns }
