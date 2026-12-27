// 0.1.0 的 smoke 会真的截一次主屏。为避免截到用户正在用的屏幕，默认测试已改为 tests/offline.mjs（合成样例图）。
// 只有明确需要实机抓屏自测时才手动运行本文件。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { readConfig } from '../lib/config.js'
import { captureScreenFrame, wipeCaptureTemp } from '../lib/capture.js'

const conf = readConfig()
assert.equal(typeof conf.enabled, 'boolean')

const shot = captureScreenFrame({ maxWidth: 640, jpegQuality: 50 })
assert.ok(shot.bytes.length > 500, 'frame too small')
assert.equal(shot.mediaType, 'image/jpeg')
wipeCaptureTemp(shot)
assert.ok(!fs.existsSync(shot.tmpDir), 'tmp should be wiped')

console.log('smoke ok: config + capture + wipe; bytes~', shot.bytesLength)
