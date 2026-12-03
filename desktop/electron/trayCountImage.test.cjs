'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { contentRight, cropColumns } = require('./trayCountImage.cjs')

function solid(width, height, x0, x1) {
  const buf = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = x0; x <= x1; x++) {
      buf[(y * width + x) * 4 + 3] = 255
    }
  }
  return buf
}

test('内容右缘按不透明像素算，裁掉右边的空列', () => {
  const src = solid(22, 22, 2, 16)
  assert.equal(contentRight(src, 22, 22), 16)
  const cropped = cropColumns(src, 22, 22, 17)
  assert.equal(cropped.length, 17 * 22 * 4)
  assert.equal(cropped[(0 * 17 + 16) * 4 + 3], 255)
  assert.equal(contentRight(cropped, 17, 22), 16)
})

test('没有可裁的空列时保持原图', () => {
  const src = solid(8, 4, 0, 7)
  assert.equal(cropColumns(src, 8, 4, 8), src)
})
