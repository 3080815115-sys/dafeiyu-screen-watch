/**
 * 实时陪伴认知状态（~/.dsh/data/dafeiyu-screen-watch/companion-state.json）
 * 看屏（dsh-dafeiyu-screen-watch）和实时通话（dsh-dafeiyu-link/call.js）共同读写同一份文件。
 * 看屏开口写入本插件自己的 dialogue.jsonl。默认不读取、不写入用户平时的记忆，也不假定桌宠和 QQ 上的角色是同一个人。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = () => process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
export const COMPANION_STATE_FILE = () => path.join(home(), 'data', 'dafeiyu-screen-watch', 'companion-state.json')
export const DIALOGUE_FILE = () => path.join(home(), 'data', 'dafeiyu-screen-watch', 'dialogue.jsonl')

export function defaultCompanionState() {
  return {
    enabled: false,
    updatedAt: 0,
    lastApp: '',
    lastWindowTitle: '',
    lastAppChangedAt: 0,
    currentActivity: '',
    lastActivityUpdatedAt: 0,
    lastScene: '',
    lastSceneAt: 0,
    lastScreenText: '',
    lastScreenAt: 0,
    awaitingReply: false,
    lastQuestion: '',
    lastQuestionAt: 0,
    lastSpeakingAt: 0,
    speakingUntil: 0,
    recentInteractions: [],
    micEnabled: true,
  }
}

export function readCompanionState() {
  const base = defaultCompanionState()
  try {
    const raw = fs.readFileSync(COMPANION_STATE_FILE(), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const merged = { ...base, ...parsed }
      if (!Array.isArray(merged.recentInteractions)) merged.recentInteractions = []
      // 独立麦克风开关：旧文件没有该字段时默认开
      merged.micEnabled = merged.micEnabled !== false
      return merged
    }
  } catch {}
  return base
}

export function writeCompanionState(state) {
  const file = COMPANION_STATE_FILE()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8)
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n')
  fs.renameSync(tmp, file)
  return state
}

export function updateCompanionState(patchOrFn) {
  const cur = readCompanionState()
  const next = typeof patchOrFn === 'function' ? patchOrFn(cur) || cur : { ...cur, ...patchOrFn }
  next.updatedAt = Date.now()
  if (!Array.isArray(next.recentInteractions)) next.recentInteractions = []
  if (next.recentInteractions.length > 16) next.recentInteractions = next.recentInteractions.slice(-16)
  return writeCompanionState(next)
}

/** 独立麦克风开关：只改 micEnabled，不动 enabled（看屏 / 实时陪伴总开关）。 */
export function readMicEnabled() {
  return readCompanionState().micEnabled !== false
}

export function setMicEnabled(enabled) {
  const val = enabled === true
  const state = updateCompanionState((cur) => {
    cur.micEnabled = val
    return cur
  })
  return { micEnabled: state.micEnabled !== false, state }
}

export function toggleMicEnabled() {
  return setMicEnabled(!readMicEnabled())
}

export function appendCompanionDialogue({ at, role, text, channel = 'companion', source = 'screen-watch' }) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  if (!clean) return false
  const ts = Number(at) || Date.now()
  const entry = {
    id: 'companion:' + source + ':' + ts + ':' + role + ':' + Math.random().toString(36).slice(2, 6),
    at: ts,
    channel,
    role,
    text: clean,
    source,
  }
  try {
    const file = DIALOGUE_FILE()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, JSON.stringify(entry) + '\n')
    return true
  } catch {
    return false
  }
}

export function recordScreenInteraction({ at, text, scene, activity, event, app, windowTitle, isQuestion, speakingMs }) {
  const ts = Number(at) || Date.now()
  const cleanText = String(text || '').replace(/\s+/g, ' ').trim()
  const cleanScene = String(scene || '').replace(/\s+/g, ' ').trim().slice(0, 120)
  const cleanActivity = String(activity || '').replace(/\s+/g, ' ').trim().slice(0, 80)

  const state = updateCompanionState((cur) => {
    cur.lastScene = cleanScene || cur.lastScene
    cur.lastSceneAt = ts
    cur.lastScreenText = cleanText
    cur.lastScreenAt = ts
    if (app) cur.lastApp = app
    if (windowTitle !== undefined && windowTitle !== null) cur.lastWindowTitle = String(windowTitle)
    if (speakingMs && speakingMs > 0) {
      cur.lastSpeakingAt = ts
      cur.speakingUntil = ts + speakingMs
    }
    if (isQuestion) {
      cur.awaitingReply = true
      cur.lastQuestion = cleanText
      cur.lastQuestionAt = ts
    }
    const activityStale = !cur.currentActivity || ts - (cur.lastActivityUpdatedAt || 0) > 10 * 60 * 1000
    if (cleanActivity && activityStale) {
      cur.currentActivity = cleanActivity
      cur.lastActivityUpdatedAt = ts
    }
    cur.recentInteractions.push({
      at: ts,
      source: 'screen',
      role: '大肥鱼',
      text: cleanText,
      app: cur.lastApp || '',
      windowTitle: cur.lastWindowTitle || '',
      scene: cleanScene,
      event: event || '',
      isQuestion: !!isQuestion,
    })
    return cur
  })

  appendCompanionDialogue({ at: ts, role: '大肥鱼', text: cleanText, channel: 'companion', source: 'screen-watch' })
  return state
}

/** 共用对话里用户最近一次说话的时间（桌宠打字、QQ、实时通话口述都算）。没有则返回 0。 */
export function latestUserTurnAt() {
  let latest = 0
  try {
    const raw = fs.readFileSync(DIALOGUE_FILE(), 'utf8')
    for (const ln of raw.split('\n')) {
      if (!ln.trim()) continue
      try {
        const o = JSON.parse(ln)
        if (o && o.role === '用户' && Number(o.at) > latest) latest = Number(o.at)
      } catch {}
    }
  } catch {}
  return latest
}

export function readRecentDialogueLines(limit = 8) {
  try {
    const raw = fs.readFileSync(DIALOGUE_FILE(), 'utf8')
    const rows = []
    for (const ln of raw.split('\n')) {
      if (!ln.trim()) continue
      try {
        const o = JSON.parse(ln)
        if (o && typeof o.text === 'string' && Number.isFinite(Number(o.at))) rows.push(o)
      } catch {}
    }
    rows.sort((a, b) => a.at - b.at)
    const labelMap = { pet: '桌宠', qq: 'QQ', companion: '实时陪伴' }
    return rows.slice(-limit).map((r) => '[' + (labelMap[r.channel] || r.channel || '对话') + '] ' + r.role + '：' + String(r.text).slice(0, 120))
  } catch {
    return []
  }
}

export function formatCompanionContextForScreen(state, now = Date.now()) {
  if (!state) return ''
  const lines = []
  if (state.lastApp) {
    lines.push('当前前台程序：' + state.lastApp + (state.lastWindowTitle ? '（窗口：' + state.lastWindowTitle + '）' : ''))
  }
  if (state.currentActivity) {
    const minsAgo = state.lastActivityUpdatedAt ? Math.max(0, Math.round((now - state.lastActivityUpdatedAt) / 60000)) : null
    lines.push('你目前认为用户在做什么：' + state.currentActivity + (minsAgo != null ? '（约 ' + minsAgo + ' 分钟前更新）' : ''))
  } else {
    lines.push('你目前还不清楚用户在做什么（用户还没告诉你）。')
  }
  if (state.awaitingReply && state.lastQuestion) {
    const secAgo = state.lastQuestionAt ? Math.max(0, Math.round((now - state.lastQuestionAt) / 1000)) : 0
    lines.push('你约 ' + secAgo + ' 秒前刚问过用户：「' + state.lastQuestion + '」，正在等他开口回答。')
  }
  const recent = Array.isArray(state.recentInteractions) ? state.recentInteractions.slice(-6) : []
  if (recent.length) {
    lines.push('刚才的实时陪伴互动：')
    for (const r of recent) {
      const tag = r.source === 'screen' ? '看屏' : '语音'
      lines.push('- [' + tag + '] ' + r.role + '：' + String(r.text || '').slice(0, 100))
    }
  }
  return lines.join('\n')
}

export const SCREEN_CONFIG_DIR = () =>
  process.env.DSH_SCREEN_WATCH_CONFIG_DIR || path.join(home(), 'dsh-dafeiyu-screen-watch')
export const SCREEN_CONFIG_FILE = () => path.join(SCREEN_CONFIG_DIR(), 'config.json')

export function readScreenWatchEnabled() {
  try {
    const raw = JSON.parse(fs.readFileSync(SCREEN_CONFIG_FILE(), 'utf8'))
    return raw && raw.enabled === true
  } catch {
    return false
  }
}

/** 同步切换看屏 config.json 和 companion-state.json 的 enabled。不改 micEnabled。 */
export function setCompanionEnabled(enabled) {
  const val = enabled === true
  const file = SCREEN_CONFIG_FILE()
  let raw = {}
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw new Error('config.json 无法解析，未改动')
  }
  raw.enabled = val
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n')
  fs.renameSync(tmp, file)
  const state = updateCompanionState((cur) => {
    cur.enabled = val
    if (!val) cur.awaitingReply = false
    return cur
  })
  return { enabled: val, state }
}

const FILLER_RE = /^(嗯+|哦+|噢+|好|好的|行|没事|没有|哈哈+|呵呵+|是的|对|嗯呐|知道了|拜拜|再见)[。！!？?~～]*$/

export function recordVoiceTurn({ at, heard, reply, speakingMs = 0 }) {
  const ts = Number(at) || Date.now()
  const cleanHeard = String(heard || '').replace(/\s+/g, ' ').trim()
  const cleanReply = String(reply || '').replace(/\s+/g, ' ').trim()

  const state = updateCompanionState((cur) => {
    const wasAwaiting = !!cur.awaitingReply
    cur.awaitingReply = false

    const substantive = cleanHeard.length >= 2 && !FILLER_RE.test(cleanHeard)
    if (substantive && (wasAwaiting || cleanHeard.length >= 4)) {
      const appTag = cur.lastApp ? '在「' + cur.lastApp + '」：' : ''
      cur.currentActivity = (appTag + cleanHeard).slice(0, 90)
      cur.lastActivityUpdatedAt = ts
    }

    if (speakingMs > 0) {
      cur.lastSpeakingAt = ts
      cur.speakingUntil = ts + speakingMs
    }

    if (cleanHeard) {
      cur.recentInteractions.push({
        at: ts,
        source: 'voice',
        role: '用户',
        text: cleanHeard,
        app: cur.lastApp || '',
        windowTitle: cur.lastWindowTitle || '',
      })
    }
    if (cleanReply) {
      cur.recentInteractions.push({
        at: ts + 1,
        source: 'voice',
        role: '大肥鱼',
        text: cleanReply,
        app: cur.lastApp || '',
        windowTitle: cur.lastWindowTitle || '',
      })
    }
    return cur
  })

  if (cleanHeard) appendCompanionDialogue({ at: ts, role: '用户', text: cleanHeard, channel: 'companion', source: 'voice-call' })
  if (cleanReply) appendCompanionDialogue({ at: ts + 1, role: '大肥鱼', text: cleanReply, channel: 'companion', source: 'voice-call' })
  return state
}

export function buildVoiceCompanionPromptPrefix(state, now = Date.now()) {
  const bits = ['实时陪伴语音对话中，用户正在直接开口和你说话。']
  if (state) {
    if (state.lastApp) {
      bits.push('他现在电脑前台程序是「' + state.lastApp + (state.lastWindowTitle ? ' - ' + state.lastWindowTitle : '') + '」。')
    }
    if (state.lastScene && state.lastSceneAt && now - state.lastSceneAt < 10 * 60 * 1000) {
      bits.push('你刚才看到的画面是：' + state.lastScene + '。')
    }
    if (state.lastQuestion && state.lastQuestionAt && now - state.lastQuestionAt < 5 * 60 * 1000) {
      bits.push('你刚才看屏时问了他一句：「' + state.lastQuestion + '」，他现在很可能是在回答你这句。')
    }
    if (state.currentActivity) {
      bits.push('你之前记着他在做：' + state.currentActivity + '。')
    }
  }
  bits.push('请像真坐在旁边陪他一样自然、口语、简短地接话，一两句就好，不要用表情标记。不要假定自己和用户在 QQ 上聊天的角色已经是同一个人。')
  return '（' + bits.join('') + '）'
}
