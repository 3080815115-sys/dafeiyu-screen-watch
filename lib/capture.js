import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * 抓主屏一帧 JPEG，可选压到 maxWidth。默认用完即删临时文件。
 * 返回 { bytes: Buffer, widthHint?, path? }；失败抛错。
 */
export function captureScreenFrame(opts = {}) {
  const maxWidth = Number(opts.maxWidth) || 1280
  const jpegQuality = Number(opts.jpegQuality) || 60
  const keepPath = opts.keepPath || null
  const baseTmp = (() => {
  const cand = os.tmpdir()
  try {
    fs.accessSync(cand, fs.constants.W_OK)
    return cand
  } catch {
    return '/tmp'
  }
})()
  const tmpDir = fs.mkdtempSync(path.join(baseTmp, 'dsh-screen-watch-'))
  const rawPath = path.join(tmpDir, 'raw.jpg')
  const outPath = path.join(tmpDir, 'frame.jpg')

  try {
    const cap = spawnSync('/usr/sbin/screencapture', ['-x', '-t', 'jpg', rawPath], {
      encoding: 'utf8',
      timeout: 20_000,
    })
    if (cap.status !== 0 || !fs.existsSync(rawPath) || fs.statSync(rawPath).size < 100) {
      throw new Error('screencapture 失败：' + (cap.stderr || cap.stdout || 'status=' + cap.status))
    }

    // sips 缩放 + 重编码；失败则退回原图
    let finalPath = rawPath
    const sips = spawnSync(
      '/usr/bin/sips',
      ['-Z', String(maxWidth), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(jpegQuality), rawPath, '--out', outPath],
      { encoding: 'utf8', timeout: 20_000 },
    )
    if (sips.status === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 100) {
      finalPath = outPath
    }

    const bytes = fs.readFileSync(finalPath)
    if (keepPath) {
      fs.mkdirSync(path.dirname(keepPath), { recursive: true })
      fs.copyFileSync(finalPath, keepPath)
    }
    return { bytes, mediaType: 'image/jpeg', bytesLength: bytes.length, tmpDir }
  } catch (err) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
    throw err
  }
}

export function wipeCaptureTemp(result) {
  if (result && result.tmpDir) {
    try {
      fs.rmSync(result.tmpDir, { recursive: true, force: true })
    } catch {}
  }
}
