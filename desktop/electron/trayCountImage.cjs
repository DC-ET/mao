'use strict'

/**
 * 按不透明像素找出图标内容的左右缘，裁掉两侧空白。
 * 位图是 BGRA。
 */

function contentBoundsX(src, width, height) {
  let minX = width
  let maxX = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (src[(y * width + x) * 4 + 3] <= 16) continue
      if (x < minX) minX = x
      if (x > maxX) maxX = x
    }
  }
  if (maxX < 0) return null
  return { left: minX, right: maxX }
}

function cropColumns(src, width, height, x0, newWidth) {
  if (!src || x0 < 0 || newWidth < 1 || x0 + newWidth > width || height < 1) return null
  if (src.length < width * height * 4) return null
  if (x0 === 0 && newWidth === width) return src
  const buffer = Buffer.alloc(newWidth * height * 4)
  for (let y = 0; y < height; y++) {
    src.copy(buffer, y * newWidth * 4, (y * width + x0) * 4, (y * width + x0 + newWidth) * 4)
  }
  return buffer
}

module.exports = { contentBoundsX, cropColumns }
