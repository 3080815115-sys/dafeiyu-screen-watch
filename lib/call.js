/**
 * 用户版实时陪伴语音：桌宠窗口原生收音，状态联动，一轮语音处理。不提供浏览器通话页。
 * 听：桌宠 /voice/hear（DSH 本机 SenseVoice，16k 单声道 wav）
 * 想：桌宠 /chat（带入本插件 companion-state 里的当前程序/画面/刚问的问题）。默认不接入别人的记忆。
 * 说：桌宠 /voice/speak，不指定音色，使用桌宠当前选中的声音；没有自选时由桌宠默认晓伊。
 * 桌宠右键菜单已统一到 dsh-dafeiyu-screen-watch 的「🎧 实时陪伴：关/开」，这里不再挂重复菜单项。
 */
import {
  readCompanionState,
  readScreenWatchEnabled,
  setCompanionEnabled,
  recordVoiceTurn,
  buildVoiceCompanionPromptPrefix,
} from './companion-state.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function logLine(msg) {
  try {
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    const dir = path.join(home, 'data', 'dafeiyu-screen-watch')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'call.log'), new Date().toISOString() + ' ' + String(msg) + '\n')
  } catch {}
}

const PREFIX = '/dafeiyu-call'

function originOf(ctx) {
  const port = ctx?.webServer?.port
  return typeof port === 'number' && port > 0 ? 'http://127.0.0.1:' + port : null
}

async function defaultPetJson(origin, route, body, timeoutMs) {
  const res = await fetch(origin + '/dsh-pet-7340/' + route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { json = { ok: false, raw: text.slice(0, 200) } }
  return { status: res.status, json }
}

async function defaultPetSpeak(origin, text) {
  const res = await fetch(origin + '/dsh-pet-7340/voice/speak', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(120000),
  })
  if (!res.ok) return { ok: false, status: res.status, message: (await res.text()).slice(0, 200) }
  const buf = new Uint8Array(await res.arrayBuffer())
  return { ok: true, bytes: buf, contentType: res.headers.get('content-type') || 'audio/wav' }
}


/**
 * 原生通话跑在桌宠 Electron 窗口里，页面是 file://。
 * 实测 file:// 向本机 http 发 POST 时 Origin 为 null、没有 Referer、Sec-Fetch-Site 为 cross-site。
 * 网页通话页由本服务以 http 提供，POST 时 Origin 是 http://127.0.0.1:端口，Referer 带 /dafeiyu-call。
 * 分不清来源时不当成原生，继续合成，避免网页页没声音。
 */
function isNativeCallClient(headers) {
  if (!headers || typeof headers !== 'object') return false
  const origin = String(headers.origin || '')
  const referer = String(headers.referer || headers.referrer || '')
  const site = String(headers['sec-fetch-site'] || '')
  if (referer.includes('/dafeiyu-call')) return false
  if (/^https?:\/\//i.test(origin)) return false
  if (origin === 'null') return true
  if (referer.startsWith('file:')) return true
  if (!origin && !referer && site === 'cross-site') return true
  return false
}

/** 桌宠会不会自己朗读 /chat 写下的 say。只有明确读到 main.voiceEnabled === true 才算会。读不到时不跳过合成。 */
async function defaultPetSpeaksChatReply(origin) {
  try {
    const res = await fetch(origin + '/dsh-pet-7340/config', {
      method: 'GET',
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    })
    if (!res.ok) return false
    const cfg = await res.json()
    return !!(cfg && cfg.main && cfg.main.voiceEnabled === true)
  } catch {
    return false
  }
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function send(res, status, type, body) {
  res.statusCode = status
  res.setHeader('Content-Type', type)
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.end(body)
}
const sendJson = (res, status, obj) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(obj))

// ---------- 自声回声过滤：防止麦克风把大肥鱼自己外放的话录回去，导致她自问自答 ----------
const ECHO_WINDOW_MS = 25000
const recentBotSpeech = [] // { text, at }

function rememberBotSpeech(text, at = Date.now()) {
  const t = String(text || '').trim()
  if (!t) return
  recentBotSpeech.push({ text: t, at })
  while (recentBotSpeech.length > 30) recentBotSpeech.shift()
}

function normalizeEchoText(s) {
  return String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()
}

function lcsLen(a, b) {
  if (!a || !b) return 0
  if (a.length > 400) a = a.slice(0, 400)
  if (b.length > 600) b = b.slice(0, 600)
  let prev = new Array(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0)
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1])
    }
    prev = cur
  }
  return prev[b.length]
}

function bigramOverlap(a, b) {
  if (a.length < 2 || b.length < 2) return 0
  const set = new Set()
  for (let j = 0; j < b.length - 1; j++) set.add(b.slice(j, j + 2))
  let hit = 0
  for (let i = 0; i < a.length - 1; i++) if (set.has(a.slice(i, i + 2))) hit++
  return hit / (a.length - 1)
}

/**
 * 判断听到的话是不是大肥鱼自己刚说过的（被麦克风录回去的回声）。
 * heard 去掉标点后 <= 3 字时，只有和她某句整句几乎完全一致才算回声，避免误杀「嗯」「听得到」这类短答。
 */
export function isSelfEcho(heard, recentBotTexts) {
  const h = normalizeEchoText(heard)
  if (!h) return false
  const list = Array.isArray(recentBotTexts) ? recentBotTexts : []
  for (const raw of list) {
    const b = normalizeEchoText(raw)
    if (!b) continue
    if (h.length <= 3) {
      if (h === b) return true
      if (Math.abs(h.length - b.length) <= 1 && lcsLen(h, b) / Math.max(h.length, b.length) >= 0.9) return true
      continue
    }
    if (b.includes(h)) return true
    if (lcsLen(h, b) / h.length >= 0.58) return true
    if (bigramOverlap(h, b) >= 0.45) return true
  }
  return false
}

/** 收集最近大肥鱼说过的话：本进程记录的通话回复 + companion-state 里的看屏/通话发言（说过之后约 25 秒内）。 */
export function collectRecentBotTexts(now = Date.now(), state = null) {
  const out = []
  const fresh = (at, extra = 0) => {
    const t = Number(at) || 0
    return t > 0 && now - t <= ECHO_WINDOW_MS + extra && now - t >= -5000
  }
  for (const item of recentBotSpeech) {
    // 回复生成后还要合成、播放，长句播放可能超过 25 秒，按字数多留一点时间
    if (fresh(item.at, Math.min(30000, item.text.length * 300))) out.push(item.text)
  }
  let st = state
  if (!st) { try { st = readCompanionState() } catch { st = null } }
  if (st) {
    const speakEnd = Number(st.speakingUntil) || 0
    const endedRecently = speakEnd > 0 && now >= speakEnd - 60000 && now - speakEnd <= ECHO_WINDOW_MS
    if (st.lastScreenText && (fresh(st.lastScreenAt, 20000) || endedRecently)) out.push(String(st.lastScreenText))
    if (st.lastQuestion && (fresh(st.lastQuestionAt, 20000) || endedRecently)) out.push(String(st.lastQuestion))
    for (const item of Array.isArray(st.recentInteractions) ? st.recentInteractions : []) {
      if (!item || item.role !== '大肥鱼' || !item.text) continue
      const extra = Math.min(30000, String(item.text).length * 300)
      if (fresh(item.at, extra)) out.push(String(item.text))
      else if (endedRecently && item.source === 'screen' && Number(item.at) >= (Number(st.lastScreenAt) || 0) - 1000) out.push(String(item.text))
    }
  }
  return out
}

/**
 * 处理用户的一轮语音输入。deps 可注入用于离线测试。
 */
export async function handleTurn(ctx, input, deps = {}) {
  const origin = deps.origin || originOf(ctx)
  const petJson = deps.petJson || defaultPetJson
  const petSpeak = deps.petSpeak || defaultPetSpeak
  const petSpeaksChatReply = deps.petSpeaksChatReply || defaultPetSpeaksChatReply
  const nowFn = deps.now || Date.now
  if (!origin) return { ok: false, stage: 'origin', message: 'webServer 端口未知' }

  const t0 = nowFn()
  let heard = typeof input?.text === 'string' ? input.text.trim() : ''
  let asrMs = 0
  if (!heard) {
    const audio = typeof input?.audio === 'string' ? input.audio : ''
    if (!audio) return { ok: false, stage: 'input', message: '没有录音' }
    const r = await petJson(origin, 'voice/hear', { audio, provider: 'dsh' }, 60000)
    asrMs = nowFn() - t0
    if (!r.json || r.json.ok !== true) {
      logLine('call hear failed ' + JSON.stringify(r.json).slice(0, 200))
      return { ok: false, stage: 'hear', message: r.json?.message || r.json?.reason || '识别失败' }
    }
    heard = String(r.json.text || '').trim()
  }
  if (!heard) return { ok: true, heard: '', reply: '', empty: true }

  // 回声兜底：听到的内容如果是大肥鱼最近自己说过的话，直接忽略，不回复、不出声、不写记录
  if (input?.ignoreEcho !== true) {
    let recentTexts = []
    try { recentTexts = deps.recentBotTexts ? deps.recentBotTexts(nowFn()) : collectRecentBotTexts(nowFn()) } catch { recentTexts = [] }
    if (isSelfEcho(heard, recentTexts)) {
      logLine('call echo ignored heard=' + heard.slice(0, 80))
      return { ok: true, echoIgnored: true, heard, reply: '' }
    }
  }

  const compBefore = readCompanionState()
  const t1 = nowFn()
  const prefix = buildVoiceCompanionPromptPrefix(compBefore, t1)
  const chatText = prefix + heard
  const c = await petJson(origin, 'chat?pet=main&surface=desktop', { text: chatText }, 120000)
  const chatMs = nowFn() - t1
  if (!c.json || c.json.ok !== true) {
    logLine('call chat failed ' + JSON.stringify(c.json).slice(0, 200))
    return { ok: false, stage: 'chat', heard, message: c.json?.message || c.json?.reason || '回复失败' }
  }
  const reply = String(c.json.text || '').trim()
  if (reply) rememberBotSpeech(reply, nowFn())
  const t2 = nowFn()
  let audioB64 = ''
  let audioType = ''
  let speakError = ''
  let skipSpeak = false
  if (reply && input?.speak !== false && isNativeCallClient(deps.requestHeaders)) {
    // 原生通话在桌宠会自己朗读时会丢掉这段返回音频。再合成一次会和桌宠 say 抢队列，同一句被克隆两遍。
    try { skipSpeak = (await petSpeaksChatReply(origin)) === true } catch { skipSpeak = false }
    if (skipSpeak) logLine('call skip speak: native call, pet will speak reply')
  }
  if (reply && input?.speak !== false && !skipSpeak) {
    try {
      const s = await petSpeak(origin, reply.replace(/\[[^\]]{1,12}\]/g, '').trim() || reply)
      if (s.ok) { audioB64 = Buffer.from(s.bytes).toString('base64'); audioType = s.contentType }
      else speakError = 'speak ' + s.status + ' ' + s.message
    } catch (err) { speakError = 'speak ' + (err && err.message ? err.message : err) }
  }
  const ttsMs = nowFn() - t2

  // 更新共享认知状态（记住用户在干嘛、清除 awaitingReply）并写入本插件自己的 dialogue.jsonl
  let compAfter = compBefore
  try {
    compAfter = recordVoiceTurn({ at: t1, heard, reply })
  } catch {}

  logLine(
    'call turn heard=' + heard.length + ' reply=' + reply.length + ' audio=' + audioB64.length +
    ' asrMs=' + asrMs + ' chatMs=' + chatMs + ' ttsMs=' + ttsMs + (speakError ? ' ' + speakError : ''),
  )
  return {
    ok: true,
    heard,
    reply,
    audio: audioB64,
    audioType,
    speakError,
    companionState: compAfter,
    timing: { asrMs, chatMs, ttsMs },
  }
}

export function registerCallRoutes(ctx) {
  if (!ctx?.webServer?.register) { logLine('call routes skipped: no webServer'); return }
  const dispose = ctx.webServer.register({
    kind: 'prefix',
    path: PREFIX,
    handler: async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://localhost')
        const rest = url.pathname.slice(PREFIX.length).replace(/^\//, '')
        const method = (req.method || 'GET').toUpperCase()
        if (method === 'OPTIONS') return send(res, 204, 'text/plain; charset=utf-8', '')
        if ((rest === '' || rest === 'index.html') && method === 'GET') return send(res, 200, 'text/plain; charset=utf-8', '实时陪伴的收音和出声都在桌宠窗口里，不使用浏览器通话页。')
        if (rest === 'status' && method === 'GET') {
          const enabled = readScreenWatchEnabled()
          const state = readCompanionState()
          state.enabled = enabled
          // micEnabled：独立麦克风开关（缺省 true）。单关麦克风不影响 enabled（看屏照常）
          const micEnabled = state.micEnabled !== false
          state.micEnabled = micEnabled
          return sendJson(res, 200, { ok: true, enabled, micEnabled, state, now: Date.now() })
        }
        if (rest === 'companion' && method === 'POST') {
          const body = JSON.parse((await readBody(req, 64 * 1024)) || '{}')
          const resState = setCompanionEnabled(body?.enabled === true)
          logLine('companion toggled via page enabled=' + resState.enabled)
          return sendJson(res, 200, { ok: true, enabled: resState.enabled, state: resState.state })
        }
        if (rest === 'turn' && method === 'POST') {
          const body = JSON.parse((await readBody(req)) || '{}')
          return sendJson(res, 200, await handleTurn(ctx, body, { requestHeaders: req.headers }))
        }
        if (rest === 'log' && method === 'POST') {
          const body = JSON.parse((await readBody(req, 64 * 1024)) || '{}')
          logLine('page ' + String(body?.event || '').slice(0, 300))
          return sendJson(res, 200, { ok: true })
        }
        return sendJson(res, 404, { ok: false, message: 'not found' })
      } catch (err) {
        if (!res.writableEnded) sendJson(res, 500, { ok: false, message: err && err.message ? err.message : String(err) })
      }
    },
  })
  if (ctx.effect && typeof dispose === 'function') ctx.effect(() => dispose)
  logLine('call routes registered ' + PREFIX)
}

export function startMenu() {
  logLine('pet menu unified under dsh-dafeiyu-screen-watch (🎧 实时陪伴)')
  return () => {}
}
