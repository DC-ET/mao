'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { contentBoundsX, cropColumns } = require('./trayCountImage.cjs')

function solid(width, height, x0, x1) {
  const buf = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = x0; x <= x1; x++) {
      buf[(y * width + x) * 4 + 3] = 255
    }
  }
  return buf
}

test('左右空白都裁掉，只留内容列', () => {
  const src = solid(22, 22, 3, 16)
  assert.deepEqual(contentBoundsX(src, 22, 22), { left: 3, right: 16 })
  const cropped = cropColumns(src, 22, 22, 3, 14)
  assert.equal(cropped.length, 14 * 22 * 4)
  assert.equal(cropped[3], 255)
  assert.equal(contentBoundsX(cropped, 14, 22).right, 13)
})

test('没有可裁的空列时保持原图', () => {
  const src = solid(8, 4, 0, 7)
  assert.equal(cropColumns(src, 8, 4, 0, 8), src)
})
