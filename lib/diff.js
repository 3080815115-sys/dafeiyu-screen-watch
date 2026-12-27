/**
 * 帧差比较（0.2.0）：把一帧缩成很小的 BMP（默认 64x36，24 位），只在内存里和上一张比。
 * 用 macOS 自带 sips 转 BMP，不引入额外依赖。比较用的小图临时文件在 /tmp 下，读完即删。
 * 不保存用户的屏幕内容。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function tmpBase() {
  const cand = os.tmpdir()
  try {
    fs.accessSync(cand, fs.constants.W_OK)
    return cand
  } catch {
    return '/tmp'
  }
}

/** 解析未压缩 24/32 位 BMP，返回 { width, height, gray: Uint8Array }。 */
export function parseBmp(buf) {
  if (!buf || buf.length < 54 || buf[0] !== 0x42 || buf[1] !== 0x4d) throw new Error('not-bmp')
  const offset = buf.readUInt32LE(10)
  const width = buf.readInt32LE(18)
  const rawHeight = buf.readInt32LE(22)
  const bpp = buf.readUInt16LE(28)
  const compression = buf.readUInt32LE(30)
  if (compression !== 0 || (bpp !== 24 && bpp !== 32)) throw new Error('unsupported-bmp')
  const height = Math.abs(rawHeight)
  const topDown = rawHeight < 0
  const bytesPP = bpp / 8
  const stride = Math.floor((bpp * width + 31) / 32) * 4
  const gray = new Uint8Array(width * height)
  for (let y = 0; y < height; y++) {
    const srcRow = topDown ? y : height - 1 - y
    const base = offset + srcRow * stride
    for (let x = 0; x < width; x++) {
      const p = base + x * bytesPP
      const b = buf[p]
      const g = buf[p + 1]
      const r = buf[p + 2]
      gray[y * width + x] = (r * 299 + g * 587 + b * 114) / 1000
    }
  }
  return { width, height, gray }
}

/**
 * 从 JPEG/PNG 字节生成比较用小图。临时目录用完即删。
 * @returns {{ width, height, gray, tmpGone: boolean }}
 */
export function makeThumbFromBytes(bytes, opts = {}) {
  const w = Number(opts.thumbWidth) || 64
  const h = Number(opts.thumbHeight) || 36
  const dir = fs.mkdtempSync(path.join(tmpBase(), 'dsh-screen-watch-diff-'))
  try {
    const src = path.join(dir, 'in.jpg')
    const dst = path.join(dir, 'thumb.bmp')
    fs.writeFileSync(src, bytes)
    const r = spawnSync('/usr/bin/sips', ['-z', String(h), String(w), '-s', 'format', 'bmp', src, '--out', dst], {
      encoding: 'utf8',
      timeout: 15_000,
    })
    if (r.status !== 0 || !fs.existsSync(dst)) throw new Error('sips-thumb-failed')
    return parseBmp(fs.readFileSync(dst))
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
}

/**
 * 比较两张小图。
 * @returns {{ meanDiff:number, changedRatio:number, blockMax:number, level:'first'|'none'|'small'|'big' }}
 *  - meanDiff：全图平均亮度差（0~1）
 *  - changedRatio：亮度变化超过 pixelDelta 的像素占比
 *  - blockMax：把小图分成 blockGrid x blockGrid 块，块内变化像素占比的最大值（捕捉局部画面变化）
 */
export function compareThumbs(prev, cur, conf = {}) {
  if (!prev || !cur) return { meanDiff: 1, changedRatio: 1, blockMax: 1, level: 'first' }
  if (prev.width !== cur.width || prev.height !== cur.height) {
    return { meanDiff: 1, changedRatio: 1, blockMax: 1, level: 'big' }
  }
  const n = cur.gray.length
  const delta = Number(conf.pixelDelta) || 24
  const grid = Math.max(1, Number(conf.blockGrid) || 8)
  const bw = Math.ceil(cur.width / grid)
  const bh = Math.ceil(cur.height / grid)
  const blockChanged = new Float64Array(grid * grid)
  const blockCount = new Float64Array(grid * grid)
  let sum = 0
  let changed = 0
  for (let y = 0; y < cur.height; y++) {
    for (let x = 0; x < cur.width; x++) {
      const i = y * cur.width + x
      const d = Math.abs(cur.gray[i] - prev.gray[i])
      sum += d
      const bi = Math.floor(y / bh) * grid + Math.floor(x / bw)
      blockCount[bi]++
      if (d > delta) {
        changed++
        blockChanged[bi]++
      }
    }
  }
  let blockMax = 0
  for (let b = 0; b < blockChanged.length; b++) {
    if (blockCount[b] > 0) blockMax = Math.max(blockMax, blockChanged[b] / blockCount[b])
  }
  const meanDiff = sum / n / 255
  const changedRatio = changed / n
  const big =
    changedRatio >= (Number(conf.bigChangeRatio) || 0.18) ||
    meanDiff >= (Number(conf.bigChangeMean) || 0.08) ||
    blockMax >= (Number(conf.bigChangeBlock) || 0.6)
  const small = !big && (changedRatio >= (Number(conf.smallChangeRatio) || 0.02) || meanDiff >= 0.01)
  return {
    meanDiff: Number(meanDiff.toFixed(4)),
    changedRatio: Number(changedRatio.toFixed(4)),
    blockMax: Number(blockMax.toFixed(4)),
    level: big ? 'big' : small ? 'small' : 'none',
  }
}
