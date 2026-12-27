/**
 * 宿主附件库清理（0.2.0）。
 * DSH 的 attachments.saveImages 会把图片按 sha256 存到 <DSH_HOME>/attachments/v1/objects/<前2位>/<sha256>，
 * 且「never deleted automatically」。为满足「截图看完就删」，看图结束后删除本帧新建的那一份副本。
 * 只删：本次调用返回的 attachmentId 对应、且调用前不存在的对象；调用前已存在的（与别处重复）不动。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function attachmentsRoot() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() ? process.env.DSH_HOME.trim() : path.join(os.homedir(), '.dsh')
  return path.join(home, 'attachments', 'v1', 'objects')
}

export function objectPathFor(ref, root = attachmentsRoot()) {
  const id = String(ref?.attachmentId ?? ref?.id ?? '')
  const m = /^sha256:([a-f0-9]{64})$/.exec(id)
  if (!m) return null
  return path.join(root, m[1].slice(0, 2), m[1])
}

export function existedBefore(p) {
  if (!p) return true
  try {
    return fs.existsSync(p)
  } catch {
    return true
  }
}

/** @returns {'deleted'|'kept-preexisting'|'absent'|'unknown-ref'|'error'} */
export function purgeAttachmentCopy(ref, preexisting, root = attachmentsRoot()) {
  const p = objectPathFor(ref, root)
  if (!p) return 'unknown-ref'
  if (preexisting) return 'kept-preexisting'
  try {
    if (!fs.existsSync(p)) return 'absent'
    fs.rmSync(p, { force: true })
    return fs.existsSync(p) ? 'error' : 'deleted'
  } catch {
    return 'error'
  }
}
