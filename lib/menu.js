/**
 * 2026-12-25：桌宠右键统一「实时陪伴」开关（看屏 + 实时通话合二为一）。
 * 默认关（config.json enabled=false）。
 * 点开：开启看屏。收音由桌宠窗口原生模块负责，不打开浏览器。
 * 点关：关闭看屏。麦克风是否继续听，只看旁边的麦克风开关。
 */
import fs from 'node:fs'
import path from 'node:path'
import { readConfig, configDir } from './config.js'
import { updateCompanionState, readMicEnabled, toggleMicEnabled } from './companion-state.js'

export const MENU_OWNER = 'dafeiyu-screen-watch'
export const LABEL_ON = '🎧 实时陪伴：开（点一下关）'
export const LABEL_OFF = '🎧 实时陪伴：关（点一下开）'
// 独立麦克风开关。只关桌宠原生收音，看屏继续运行。关掉实时陪伴但麦克风仍开时，继续听。
export const MIC_LABEL_ON = '🎙️ 麦克风：开（点一下关，保留看屏）'
export const MIC_LABEL_OFF = '🎙️ 麦克风：关（点一下开，保留看屏）'

export function micLabelFor(micEnabled) {
  return micEnabled ? MIC_LABEL_ON : MIC_LABEL_OFF
}

export function labelFor(enabled) {
  return enabled ? LABEL_ON : LABEL_OFF
}

function configPath() {
  return path.join(configDir(), 'config.json')
}

function readRaw() {
  let text
  try {
    text = fs.readFileSync(configPath(), 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') return {}
    throw err
  }
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 同步改 config.json 的 enabled 和 companion-state.json 的 enabled。 */
export function writeEnabled(enabled) {
  const raw = readRaw()
  if (raw === null) throw new Error('config.json 不是合法 JSON，未改动')
  const val = enabled === true
  raw.enabled = val
  fs.mkdirSync(configDir(), { recursive: true })
  const tmp = configPath() + '.tmp-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n')
  fs.renameSync(tmp, configPath())
  try {
    updateCompanionState((cur) => {
      cur.enabled = val
      if (!val) cur.awaitingReply = false
      return cur
    })
  } catch {}
  return val
}

export function toggleEnabled() {
  const next = !readConfig().enabled
  writeEnabled(next)
  return readConfig().enabled
}

function originOf(ctx) {
  const port = ctx?.webServer?.port
  return typeof port === 'number' && port > 0 ? 'http://127.0.0.1:' + port : null
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function startScreenMenu(ctx, log) {
  let stopped = false
  const say = (msg) => {
    if (log && typeof log.info === 'function') log.info('[dsh-dafeiyu-screen-watch] ' + msg)
  }
  const petBase = () => {
    const o = originOf(ctx)
    return o ? o + '/dsh-pet-7340' : null
  }
  let shownLabel = null
  let shownMicLabel = null
  const register = async (label, micLabel) => {
    const base = petBase()
    if (!base) return false
    try {
      const r = await fetch(base + '/menu/item', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ owner: MENU_OWNER, labels: [label, micLabel], target: 'desktop' }),
        signal: AbortSignal.timeout(5000),
      })
      const j = await r.json().catch(() => null)
      if (j && j.ok) {
        shownLabel = label
        shownMicLabel = micLabel
        return true
      }
      return false
    } catch {
      return false
    }
  }
  const loop = async () => {
    let registered = false
    while (!stopped) {
      const want = labelFor(readConfig().enabled)
      const wantMic = micLabelFor(readMicEnabled())
      if (!registered || shownLabel !== want || shownMicLabel !== wantMic) {
        registered = await register(want, wantMic)
        if (registered) say('桌宠菜单已挂上 ' + want)
        else {
          await sleep(5000)
          continue
        }
      }
      const base = petBase()
      try {
        const r = await fetch(base + '/menu/events?owner=' + encodeURIComponent(MENU_OWNER) + '&wait=10000', {
          signal: AbortSignal.timeout(20000),
        })
        const j = await r.json().catch(() => null)
        if (!j || j.ok !== true) {
          registered = false
          await sleep(3000)
          continue
        }
        const ev = j.events || {}
        const labels = Object.keys(ev)
        if (shownLabel && !labels.includes(shownLabel) && !labels.includes(LABEL_ON) && !labels.includes(LABEL_OFF)) {
          registered = false
          continue
        }
        const micClicked = [MIC_LABEL_ON, MIC_LABEL_OFF].some((l) => typeof ev[l] === 'string' && ev[l])
        if (micClicked) {
          try {
            const r2 = toggleMicEnabled()
            say('麦克风开关被点：麦克风现在' + (r2.micEnabled ? '开' : '关') + '（看屏开关保持' + (readConfig().enabled ? '开' : '关') + '）')
          } catch (err) {
            say('麦克风开关写入失败：' + (err && err.message ? err.message : err))
          }
          registered = await register(labelFor(readConfig().enabled), micLabelFor(readMicEnabled()))
          continue
        }
        const clicked = [LABEL_ON, LABEL_OFF].some((l) => typeof ev[l] === 'string' && ev[l])
        if (clicked) {
          try {
            const now = toggleEnabled()
            say('实时陪伴开关被点：现在' + (now ? '开' : '关'))
            // 收音在桌宠窗口内完成，不打开浏览器通话页。
            if (now) say('实时陪伴已开启：桌宠窗口将原生接管麦克风收音，不再弹出浏览器')
          } catch (err) {
            say('实时陪伴开关写入失败：' + (err && err.message ? err.message : err))
          }
          registered = await register(labelFor(readConfig().enabled), micLabelFor(readMicEnabled()))
        }
      } catch {
        await sleep(3000)
      }
    }
  }
  const t = setTimeout(() => {
    void loop()
  }, 8000)
  t.unref?.()
  return () => {
    stopped = true
    clearTimeout(t)
  }
}
