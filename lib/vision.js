/**
 * 用 DSH llm + attachments（若有）看图。0.2.0：返回模型原文（最多 800 字，供 JSON 解析），
 * 并返回附件引用，供调用方在看完后删除本帧在附件库里的副本。
 * 不打印密钥；失败返回 ok:false + reason。
 */
import fs from 'node:fs'
import path from 'node:path'
import { objectPathFor, attachmentsRoot } from './attachments.js'

function unwrapText(value) {
  if (value == null) return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value.text === 'string') return value.text.trim()
  if (typeof value.content === 'string') return value.content.trim()
  if (Array.isArray(value.content)) {
    return value.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('').trim()
  }
  if (typeof value.message?.content === 'string') return value.message.content.trim()
  return ''
}

function pickModel(ctx) {
  try {
    const cur = ctx?.agentDefaultModel?.current?.() || ctx?.agent?.model?.current?.()
    if (cur && cur.provider && cur.model) return { provider: cur.provider, model: cur.model }
  } catch {}
  // 官方看图默认偏好；若当前模型不能看图，调用会失败并由上层记日志
  return { provider: 'deepseek-official', model: 'deepseek-flash' }
}

/**
 * 软取可选服务。0.2.1 修复：DSH 的 ctx 是严格 getter，直接读没写进 inject 的服务（如 attachments）
 * 会抛异常，被 catch 后变成 undefined，于是一直报 attachments-missing。
 * 正确做法与 dsh-pet 一致：用 ctx.get(name, false)，缺失时返回 undefined 而不抛。
 */
function softGet(ctx, name) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const v = ctx.get(name, false)
      if (v) return v
    }
  } catch {}
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

async function saveAttachment(ctx, bytes, mediaType) {
  const sink = softGet(ctx, 'attachments')
  if (!sink || typeof sink.saveImages !== 'function') return null
  const refs = await sink.saveImages([{ data: bytes, mediaType }])
  return refs && refs[0] ? refs[0] : null
}

const RAW_LIMIT = 800

export async function describeFrameForCompanion(ctx, { bytes, mediaType, prompt }) {
  const llm = ctx?.llm
  if (!llm) return { ok: false, reason: 'llm-missing' }

  const before = snapshotObjects()
  const attachment = await saveAttachment(ctx, bytes, mediaType || 'image/jpeg')
  if (!attachment) {
    return { ok: false, reason: 'attachments-missing' }
  }
  // 记录这次附件对象路径，交给调用方在 finally 里清理
  const p = objectPathFor(attachment)
  const attachInfo = { ref: attachment, path: p, preexisting: p ? before.has(p) : true }

  const sel = pickModel(ctx)
  const userContent = [
    { type: 'text', text: String(prompt || '') },
    { type: 'image', attachment },
  ]

  const done = (r) => ({ ...r, attachment: attachInfo })

  // 优先 prepareCall + stream（与 dafeiyu-screen-watch 同口径）
  if (typeof llm.prepareCall === 'function') {
    try {
      const proposed = {
        provider: sel.provider,
        model: sel.model,
        messages: [{ role: 'user', content: userContent }],
        purpose: 'dafeiyu-screen-watch',
      }
      const prepared = await llm.prepareCall(proposed, new AbortController().signal)
      if (!prepared || typeof prepared.stream !== 'function') return done({ ok: false, reason: 'prepareCall-no-stream' })
      let text = ''
      for await (const chunk of prepared.stream({ ...prepared.config, messages: proposed.messages })) {
        if (!chunk) continue
        if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && typeof chunk.text === 'string') {
          if (chunk.type === 'text-delta') text += chunk.text
          continue
        }
        if (typeof chunk.text === 'string') text += chunk.text
        if (typeof chunk.delta === 'string') text += chunk.delta
      }
      text = text.trim()
      if (!text) return done({ ok: false, reason: 'empty-model-text' })
      return done({ ok: true, text: text.slice(0, RAW_LIMIT), model: sel })
    } catch (err) {
      return done({ ok: false, reason: 'prepareCall-error', message: err && err.message ? err.message : String(err) })
    }
  }

  // 退化：chat/complete
  for (const method of ['chat', 'complete', 'generate', 'request']) {
    if (typeof llm[method] !== 'function') continue
    try {
      const value = await llm[method]({
        provider: sel.provider,
        model: sel.model,
        messages: [{ role: 'user', content: userContent }],
        prompt: prompt,
      })
      const text = unwrapText(value)
      if (text) return done({ ok: true, text: text.slice(0, RAW_LIMIT), model: sel })
    } catch (err) {
      return done({ ok: false, reason: method + '-error', message: err && err.message ? err.message : String(err) })
    }
  }
  return done({ ok: false, reason: 'llm-no-method' })
}

/** 调用前已存在的附件对象路径集合（用于判断本帧是否新建了副本）。 */
export function snapshotObjects(root = attachmentsRoot()) {
  const set = new Set()
  try {
    for (const d of fs.readdirSync(root)) {
      const sub = path.join(root, d)
      let st
      try { st = fs.statSync(sub) } catch { continue }
      if (!st.isDirectory()) continue
      for (const f of fs.readdirSync(sub)) set.add(path.join(sub, f))
    }
  } catch {}
  return set
}
