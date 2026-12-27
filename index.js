/**
 * dsh-dafeiyu-screen-watch 0.3.0 —— 实时陪伴模式（看屏 + 切程序好奇提问 + 实时通话统一开关）
 */
import { readConfig } from './lib/config.js'
import { runScreenWatchTick, createState } from './lib/loop.js'
import { startScreenMenu } from './lib/menu.js'
import { startAppWatch } from './lib/app-watch.js'
import { updateCompanionState } from './lib/companion-state.js'
import { registerCallRoutes } from './lib/call.js'
import { installNativeListenForProfile } from './scripts/install-native-listen.mjs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-dafeiyu-screen-watch'
export const inject = ['timer', 'webServer', 'llm', 'agentDefaultModel']

export const VERSION = '0.3.0'

// 启动后第一次看屏的等待：默认 15 秒；只有启动时实时陪伴开关本来就是开的，才缩短到 2 秒（重开后第一眼）
export const FIRST_DELAY_MS = 15_000
export const STARTUP_FIRST_LOOK_DELAY_MS = 2_000
export function firstLookDelayMs(enabledAtStart) {
  return enabledAtStart === true ? STARTUP_FIRST_LOOK_DELAY_MS : FIRST_DELAY_MS
}

export function apply(ctx) {
  const log = ctx && ctx.logger
  const conf0 = readConfig()
  try {
    updateCompanionState({ enabled: conf0.enabled === true })
  } catch {}

  if (log && typeof log.info === 'function') {
    log.info(
      '[dsh-dafeiyu-screen-watch] 已挂上 v' +
        VERSION +
        '：enabled=' +
        String(conf0.enabled) +
        ' sampleIntervalSec=' +
        conf0.sampleIntervalSec +
        ' speak=' +
        String(conf0.speak) +
        ' pet=' +
        conf0.petId +
        '（实时陪伴模式：切程序监测 + 看屏好奇提问 + 统一开关）',
    )
  }

  const state = createState()
  // 退出前一直开着（开关状态持久化在 config.json 的 enabled，重开后原样读回）：
  // 本次启动的第一眼要看屏幕内容并打招呼，而不是只当基线。启动时是关的则不设，之后手动打开仍按原来的基线逻辑。
  const startedEnabled = conf0.enabled === true
  if (startedEnabled) state.startupGreetingPending = true
  const tick = (trigger) => {
    runScreenWatchTick(ctx, log, state, trigger ? { trigger } : {}).catch((err) => {
      if (log && typeof log.warn === 'function') {
        log.warn('[dsh-dafeiyu-screen-watch] tick reject：' + (err && err.message ? err.message : err))
      }
    })
  }

  const periodMs = Math.max(conf0.minSampleIntervalSec, conf0.sampleIntervalSec) * 1000
  const firstDelay = setTimeout(() => tick(), firstLookDelayMs(startedEnabled))
  let beat = null
  if (ctx.timer && typeof ctx.timer.interval === 'function') {
    beat = ctx.timer.interval(() => {
      tick()
    }, periodMs)
  } else {
    const id = setInterval(() => {
      tick()
    }, periodMs)
    beat = { dispose: () => clearInterval(id) }
  }

  let stopMenu = null
  try {
    registerCallRoutes(ctx)
  } catch (err) {
    if (log && typeof log.warn === 'function') {
      log.warn('[dsh-dafeiyu-screen-watch] 语音路由没挂上：' + (err && err.message ? err.message : err))
    }
  }

  try {
    const pluginDir = path.dirname(fileURLToPath(import.meta.url))
    const marker = path.sep + 'profiles' + path.sep
    const at = pluginDir.indexOf(marker)
    let profileDir = ''
    if (at >= 0) {
      const rest = pluginDir.slice(at + marker.length)
      const name = rest.split(path.sep)[0]
      if (name) profileDir = pluginDir.slice(0, at + marker.length) + name
    } else {
      const guess = path.resolve(pluginDir, '..', '..')
      profileDir = guess
    }
    const results = profileDir ? installNativeListenForProfile(profileDir) : [{ ok: false, reason: 'profile not resolved' }]
    if (log && typeof log.info === 'function') {
      log.info('[dsh-dafeiyu-screen-watch] 桌宠原生收音安装检查：' + JSON.stringify(results))
    }
  } catch (err) {
    if (log && typeof log.warn === 'function') {
      log.warn('[dsh-dafeiyu-screen-watch] 桌宠原生收音没装上：' + (err && err.message ? err.message : err))
    }
  }

  try {
    stopMenu = startScreenMenu(ctx, log)
  } catch (err) {
    if (log && typeof log.warn === 'function') {
      log.warn('[dsh-dafeiyu-screen-watch] 实时陪伴菜单没挂上：' + (err && err.message ? err.message : err))
    }
  }

  let stopAppWatch = null
  try {
    stopAppWatch = startAppWatch(ctx, log, {
      readConfigFn: readConfig,
      onSwitch: (ev) => {
        tick({
          reason: 'app_switch',
          fromApp: ev.fromApp,
          fromWindowTitle: ev.fromWindowTitle,
          toApp: ev.toApp,
          toWindowTitle: ev.toWindowTitle,
        })
      },
    })
  } catch (err) {
    if (log && typeof log.warn === 'function') {
      log.warn('[dsh-dafeiyu-screen-watch] 前台程序监测没挂上：' + (err && err.message ? err.message : err))
    }
  }

  if (ctx.effect) {
    ctx.effect(() => () => {
      try { clearTimeout(firstDelay) } catch {}
      try { beat?.dispose?.() } catch {}
      try { stopMenu?.() } catch {}
      try { stopAppWatch?.() } catch {}
    })
  }
}
