import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

// 可用 DSH_SCREEN_WATCH_CONFIG_DIR 或 DSH_HOME 覆盖（仅离线测试用，避免写真实配置目录）
export function configDir() {
  if (process.env.DSH_SCREEN_WATCH_CONFIG_DIR) return process.env.DSH_SCREEN_WATCH_CONFIG_DIR
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'dsh-dafeiyu-screen-watch')
}
export const CONFIG_DIR = configDir()
export const CONFIG_PATH = path.join(configDir(), 'config.json')

const DEFAULTS = {
  enabled: false,
  sampleIntervalSec: 12,
  minSampleIntervalSec: 5,
  intervalSec: 90,
  minIntervalSec: 45,
  petId: 'main',
  surface: 'any',
  maxWidth: 1280,
  jpegQuality: 60,
  speak: true,
  durationMs: 8000,
  anim: true,
  retainDebugFrame: false,
  thumbWidth: 64,
  thumbHeight: 36,
  pixelDelta: 24,
  blockGrid: 8,
  bigChangeRatio: 0.18,
  bigChangeMean: 0.08,
  bigChangeBlock: 0.6,
  smallChangeRatio: 0.02,
  bigLookCooldownSec: 20,
  calmLookIntervalSec: 180,
  minSpeakGapBigSec: 25,
  minSpeakGapSmallSec: 240,
  // 0.3.0 实时陪伴：切程序监测与提问等待节奏
  appWatchIntervalMs: 2500,
  appSwitchStableMs: 1500,
  appSwitchCooldownSec: 12,
  appSwitchLookCooldownSec: 10,
  minSpeakGapSwitchSec: 12,
  awaitingReplyWindowSec: 45,
  // 画面连续无变化：前 N 次安静，第 N+1 次仍无变化才关心问一句
  idleUnchangedThreshold: 3,
  maxChars: 40,
  purgeAttachmentCopy: true,
  prompt:
    '你是用户桌面上的陪伴角色。默认不要假定自己和用户平时在 QQ 上聊天的角色已经是同一个人。称呼对方为用户。只看这一张屏幕画面本身，不读游戏内部数据，也不能操作电脑。',
}

function num(v, d, lo, hi) {
  let n = Number(v)
  if (!Number.isFinite(n)) n = d
  if (lo != null) n = Math.max(lo, n)
  if (hi != null) n = Math.min(hi, n)
  return n
}

export function normalizeConfig(parsed) {
  const out = { ...DEFAULTS, ...(parsed && typeof parsed === 'object' ? parsed : {}) }
  out.minSampleIntervalSec = num(out.minSampleIntervalSec, 5, 3, 60)
  out.sampleIntervalSec = num(out.sampleIntervalSec, 12, out.minSampleIntervalSec, 600)
  out.maxWidth = num(out.maxWidth, 1280, 320, 2560)
  out.jpegQuality = num(out.jpegQuality, 60, 30, 90)
  out.durationMs = num(out.durationMs, 8000, 0, 120000)
  out.thumbWidth = num(out.thumbWidth, 64, 16, 256)
  out.thumbHeight = num(out.thumbHeight, 36, 9, 144)
  out.pixelDelta = num(out.pixelDelta, 24, 4, 128)
  out.blockGrid = num(out.blockGrid, 8, 1, 32)
  out.bigChangeRatio = num(out.bigChangeRatio, 0.18, 0.01, 1)
  out.bigChangeMean = num(out.bigChangeMean, 0.08, 0.005, 1)
  out.bigChangeBlock = num(out.bigChangeBlock, 0.6, 0.05, 1)
  out.smallChangeRatio = num(out.smallChangeRatio, 0.02, 0.001, 1)
  out.bigLookCooldownSec = num(out.bigLookCooldownSec, 20, 5, 600)
  out.calmLookIntervalSec = num(out.calmLookIntervalSec, 180, 30, 3600)
  out.minSpeakGapBigSec = num(out.minSpeakGapBigSec, 25, 5, 3600)
  out.minSpeakGapSmallSec = num(out.minSpeakGapSmallSec, 240, 30, 7200)
  out.appWatchIntervalMs = num(out.appWatchIntervalMs, 2500, 1000, 15000)
  out.appSwitchStableMs = num(out.appSwitchStableMs, 1500, 500, 10000)
  out.appSwitchCooldownSec = num(out.appSwitchCooldownSec, 12, 3, 120)
  out.appSwitchLookCooldownSec = num(out.appSwitchLookCooldownSec, 10, 3, 120)
  out.minSpeakGapSwitchSec = num(out.minSpeakGapSwitchSec, 12, 3, 120)
  out.awaitingReplyWindowSec = num(out.awaitingReplyWindowSec, 45, 10, 300)
  out.idleUnchangedThreshold = Math.round(num(out.idleUnchangedThreshold, 3, 1, 50))
  out.maxChars = num(out.maxChars, 40, 8, 80)
  out.enabled = out.enabled === true
  out.speak = out.speak !== false
  out.anim = out.anim !== false
  out.retainDebugFrame = out.retainDebugFrame === true
  out.purgeAttachmentCopy = out.purgeAttachmentCopy !== false
  out.petId = String(out.petId || 'main')
  out.surface = String(out.surface || 'any')
  out.prompt = String(out.prompt || DEFAULTS.prompt)
  return out
}

export function readConfig() {
  try {
    const raw = fs.readFileSync(path.join(configDir(), 'config.json'), 'utf8')
    return normalizeConfig(JSON.parse(raw))
  } catch {
    return normalizeConfig({})
  }
}

export { DEFAULTS }
