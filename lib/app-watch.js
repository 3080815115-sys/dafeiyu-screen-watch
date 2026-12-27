/**
 * 本机前台应用/窗口切换监测（零模型额度）。
 * 陪伴模式开启时，每 2~3 秒用 osascript 查一次前台程序名与窗口标题；
 * 过滤掉切到通话页/桌宠自身以及 <1.5 秒的闪切，带防抖和冷却，确认切程序后立刻触发看屏。
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { updateCompanionState } from './companion-state.js'

const execFileAsync = promisify(execFile)

const OSA_SCRIPT = `tell application "System Events"
  set frontApp to first application process whose frontmost is true
  set appName to name of frontApp
  set winTitle to ""
  try
    set winTitle to name of front window of frontApp
  end try
  return appName & tab & winTitle
end tell`

const IGNORED_APPS = new Set([
  'DeepSeek Harness',
  'ScreenSaverEngine',
  'loginwindow',
  'ControlCenter',
  'NotificationCenter',
  'UserNotificationCenter',
  'SecurityAgent',
])

const CALL_PAGE_RE = /大肥鱼实时陪伴|和大肥鱼打电话|dafeiyu-call/i

export function isIgnoredTarget(app, windowTitle) {
  const a = String(app || '').trim()
  const w = String(windowTitle || '').trim()
  if (!a) return true
  if (IGNORED_APPS.has(a)) return true
  if (w && CALL_PAGE_RE.test(w)) return true
  return false
}

export async function getFrontmostApp() {
  try {
    const { stdout } = await execFileAsync('osascript', ['-e', OSA_SCRIPT], { timeout: 2500 })
    const raw = String(stdout || '').replace(/\r?\n$/, '')
    if (!raw) return null
    const tab = raw.indexOf('\t')
    const app = (tab >= 0 ? raw.slice(0, tab) : raw).trim()
    const windowTitle = (tab >= 0 ? raw.slice(tab + 1) : '').trim()
    return { app, windowTitle }
  } catch {
    return null
  }
}

/**
 * 纯状态机：便于离线单元测试。
 * - stableMs：新程序至少停留多久才算真正切换（过滤 <1.5s 闪切）
 * - cooldownMs：两次 app_switch 触发之间的最小间隔
 */
export function createAppSwitchTracker({ stableMs = 1500, cooldownMs = 12000 } = {}) {
  let stableApp = ''
  let stableTitle = ''
  let pending = null
  let lastTriggerAt = 0

  function reset() {
    stableApp = ''
    stableTitle = ''
    pending = null
    lastTriggerAt = 0
  }

  function observe({ app, windowTitle = '', now = Date.now() }) {
    const a = String(app || '').trim()
    const w = String(windowTitle || '').trim()
    if (isIgnoredTarget(a, w)) {
      return { switched: false, reason: 'ignored' }
    }
    if (!stableApp) {
      stableApp = a
      stableTitle = w
      pending = null
      return { switched: false, reason: 'baseline', app: a, windowTitle: w }
    }

    const appChanged = a !== stableApp
    const titleChanged = !appChanged && w && stableTitle && w !== stableTitle
    if (!appChanged && !titleChanged) {
      pending = null
      return { switched: false, reason: 'same' }
    }

    if (!pending || pending.app !== a || pending.windowTitle !== w) {
      pending = { app: a, windowTitle: w, firstSeenAt: now }
      return { switched: false, reason: 'debouncing', pending }
    }

    if (now - pending.firstSeenAt < stableMs) {
      return { switched: false, reason: 'debouncing', pending }
    }

    const fromApp = stableApp
    const fromWindowTitle = stableTitle
    stableApp = a
    stableTitle = w
    pending = null

    if (lastTriggerAt && now - lastTriggerAt < cooldownMs) {
      return { switched: false, reason: 'cooldown', fromApp, toApp: a, toWindowTitle: w }
    }

    lastTriggerAt = now
    return {
      switched: true,
      reason: appChanged ? 'app_switch' : 'window_switch',
      fromApp,
      fromWindowTitle,
      toApp: a,
      toWindowTitle: w,
      at: now,
    }
  }

  return { observe, reset, getStable: () => ({ app: stableApp, windowTitle: stableTitle }) }
}

export function startAppWatch(ctx, log, { readConfigFn, onSwitch, probeFn = getFrontmostApp } = {}) {
  let stopped = false
  let wasEnabled = false
  let polling = false
  const conf0 = readConfigFn()
  const tracker = createAppSwitchTracker({
    stableMs: conf0.appSwitchStableMs || 1500,
    cooldownMs: (conf0.appSwitchCooldownSec || 12) * 1000,
  })

  const tick = async () => {
    if (stopped || polling) return
    const conf = readConfigFn()
    if (!conf.enabled) {
      if (wasEnabled) {
        tracker.reset()
        wasEnabled = false
      }
      return
    }
    wasEnabled = true
    polling = true
    try {
      const cur = await probeFn()
      if (!cur || !cur.app) return
      const res = tracker.observe({ app: cur.app, windowTitle: cur.windowTitle, now: Date.now() })
      if (res.reason === 'baseline') {
        try {
          updateCompanionState({ lastApp: res.app, lastWindowTitle: res.windowTitle, lastAppChangedAt: Date.now() })
        } catch {}
      } else if (res.switched) {
        try {
          updateCompanionState({ lastApp: res.toApp, lastWindowTitle: res.toWindowTitle, lastAppChangedAt: res.at })
        } catch {}
        if (log?.info) {
          log.info(
            '[dsh-dafeiyu-screen-watch] 检测到切程序：' +
              res.fromApp +
              ' -> ' +
              res.toApp +
              (res.toWindowTitle ? '（' + res.toWindowTitle.slice(0, 40) + '）' : ''),
          )
        }
        if (typeof onSwitch === 'function') {
          onSwitch(res)
        }
      }
    } catch {}
    finally {
      polling = false
    }
  }

  const intervalMs = Math.max(1000, Number(conf0.appWatchIntervalMs) || 2500)
  const id = setInterval(() => {
    void tick()
  }, intervalMs)
  id.unref?.()
  return () => {
    stopped = true
    clearInterval(id)
  }
}
