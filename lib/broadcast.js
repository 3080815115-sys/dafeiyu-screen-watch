/**
 * 经本机 dsh-pet /broadcast 开口。优先用 webServer 端口 + connection.authenticatedUrl。
 */

function resolveOrigin(ctx) {
  try {
    const port = ctx?.webServer?.port
    if (typeof port === 'number' && port > 0) return `http://127.0.0.1:${port}`
  } catch {}
  try {
    if (typeof ctx?.webServer?.getOrigin === 'function') return ctx.webServer.getOrigin()
  } catch {}
  return null
}

function resolveSiteUrl(ctx, origin) {
  try {
    if (typeof ctx?.connection?.authenticatedUrl === 'function') {
      return ctx.connection.authenticatedUrl(origin)
    }
  } catch {}
  return origin
}

export async function broadcastCompanion(ctx, { petId, surface, text, durationMs, anim, speak }) {
  const origin = resolveOrigin(ctx)
  if (!origin) return { ok: false, reason: 'webServer-port-missing' }
  const base = resolveSiteUrl(ctx, origin)
  // authenticatedUrl 可能带 path/query；broadcast 挂在同 origin 下
  let root = base
  try {
    const u = new URL(base)
    root = `${u.protocol}//${u.host}`
  } catch {
    root = origin
  }
  const url = `${root}/dsh-pet-7340/broadcast?pet=${encodeURIComponent(petId || 'main')}&surface=${encodeURIComponent(surface || 'any')}`
  const body = {
    text: String(text || '').trim(),
    duration: Number(durationMs) || 8000,
    anim: anim !== false,
    speak: speak === true,
  }
  if (!body.text) return { ok: false, reason: 'empty-text' }

  const headers = { 'Content-Type': 'application/json' }
  // 若 authenticatedUrl 含 token 查询，fetch 该 host 时仍可能要 Cookie；先直接打 origin（实测 loopback pet 路由可无 Cookie）
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
    const raw = await res.text()
    let json = null
    try {
      json = JSON.parse(raw)
    } catch {
      json = { raw }
    }
    if (json && json.ok === true) return { ok: true, json, url: root + '/dsh-pet-7340/broadcast' }
    return { ok: false, reason: (json && json.reason) || 'broadcast-failed', json, status: res.status }
  } catch (err) {
    return { ok: false, reason: 'fetch-error', message: err && err.message ? err.message : String(err) }
  }
}
