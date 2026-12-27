/**
 * 重开后第一眼离线测试：退出前实时陪伴开着 → 启动后第一眼看屏幕内容并打招呼一次；关着 → 不采集不打招呼。
 * 不截屏：截图函数换成合成样例图；不碰真实数据：HOME、DSH_HOME、配置目录都指向临时目录。
 * 用法：node tests/startup-greeting.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-startup-'))
const fakeHome = path.join(tmp, 'home')
const dshHome = path.join(fakeHome, '.dsh')
const cfgDir = path.join(dshHome, 'dsh-dafeiyu-screen-watch')
fs.mkdirSync(path.join(dshHome, 'data', 'dafeiyu-screen-watch'), { recursive: true })
fs.mkdirSync(cfgDir, { recursive: true })
process.env.HOME = fakeHome
process.env.DSH_HOME = dshHome
process.env.DSH_SCREEN_WATCH_CONFIG_DIR = cfgDir
assert.equal(os.homedir(), fakeHome, 'HOME 必须已隔离')

const { normalizeConfig, readConfig, configDir } = await import('../lib/config.js')
const { runScreenWatchTick, createState } = await import('../lib/loop.js')
const { buildPrompt } = await import('../lib/decide.js')
const entry = await import('../index.js')
assert.equal(configDir(), cfgDir, '配置目录必须已隔离')

const out = []
const log = (s) => { out.push(s); console.log(s) }

function bmp(w, h, paint) {
  const stride = Math.floor((24 * w + 31) / 32) * 4
  const buf = Buffer.alloc(54 + stride * h)
  buf.write('BM', 0); buf.writeUInt32LE(buf.length, 2); buf.writeUInt32LE(54, 10); buf.writeUInt32LE(40, 14)
  buf.writeInt32LE(w, 18); buf.writeInt32LE(h, 22); buf.writeUInt16LE(1, 26); buf.writeUInt16LE(24, 28)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [r, g, b] = paint(x, y); const p = 54 + (h - 1 - y) * stride + x * 3
    buf[p] = b; buf[p + 1] = g; buf[p + 2] = r
  }
  return buf
}
const base = (x, y) => [30 + ((x * 7) % 40), 60 + ((y * 5) % 50), 90]
function jpegOf(kind) {
  const b = path.join(tmp, kind + '.bmp'), j = path.join(tmp, kind + '.jpg')
  fs.writeFileSync(b, bmp(1280, 720, (x, y) => (kind === 'big' ? [210, 190 + ((x * 3) % 60), 40 + ((y * 9) % 40)] : base(x, y))))
  const r = spawnSync('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '60', b, '--out', j], { encoding: 'utf8' })
  assert.equal(r.status, 0, 'sips jpeg')
  return fs.readFileSync(j)
}
const imgs = { base: jpegOf('base'), big: jpegOf('big') }

function writeCfg(obj) { fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify(obj, null, 2)) }
const LIVE_LIKE = { enabled: true, sampleIntervalSec: 18, minSampleIntervalSec: 5 }

let captures = 0
let nextImg = imgs.base
const fakeCapture = () => { captures++; return { bytes: nextImg, mediaType: 'image/jpeg', bytesLength: nextImg.length } }
const broadcasts = []
const fakeBroadcast = async (_c, o) => { broadcasts.push(o); return { ok: true } }
let visionReply = ''
const prompts = []
const fakeVision = async (_c, o) => { prompts.push(o.prompt); return { ok: true, text: visionReply, model: null, attachment: null } }
let t = 2_000_000_000
const logger = { info() {}, warn() {} }
const HELLO = '{"scene":"写东西","event":"work","speak":true,"isQuestion":false,"text":"用户我回来啦，你在写东西呀"}'
const CHAT = '{"scene":"写东西","event":"work","speak":true,"isQuestion":false,"text":"用户这页写得挺快嘛"}'

async function tick(st, img, dt, extra = {}) {
  nextImg = img
  t += dt
  return runScreenWatchTick({}, logger, st, { capture: fakeCapture, vision: fakeVision, broadcast: fakeBroadcast, now: () => t, ...extra })
}

/** 模拟 index.js 启动：读配置，按启动时开关决定是否挂上「重开第一眼」 */
function simulateStart() {
  const conf0 = readConfig()
  const st = createState()
  const startedEnabled = conf0.enabled === true
  if (startedEnabled) st.startupGreetingPending = true
  return { st, startedEnabled, delay: entry.firstLookDelayMs(startedEnabled), periodMs: Math.max(conf0.minSampleIntervalSec, conf0.sampleIntervalSec) * 1000 }
}

try {
  // 0. 启动等待与平时节奏
  writeCfg(LIVE_LIKE)
  let s = simulateStart()
  assert.equal(s.startedEnabled, true)
  assert.equal(s.st.startupGreetingPending, true)
  assert.equal(s.delay, 2000, '开着时启动后 2 秒第一眼')
  assert.equal(s.periodMs, 18000, '平时仍 18 秒一拍')
  assert.equal(readConfig().sampleIntervalSec, 18)
  log('PASS 0 退出前开着：启动后第一次看屏等待 2 秒（原来 15 秒），平时节拍仍 ' + s.periodMs / 1000 + ' 秒')

  // 1. 退出前开着：第一眼看内容并打招呼一次
  captures = 0; broadcasts.length = 0; prompts.length = 0
  visionReply = HELLO
  let res = await tick(s.st, imgs.base, s.delay)
  assert.equal(captures, 1, '第一眼应截屏')
  assert.equal(res.looked, true, '第一眼应把画面交给看图，不当基线')
  assert.notEqual(res.reason, 'baseline')
  assert.equal(prompts.length, 1)
  assert.ok(prompts[0].includes('startup_greeting'), 'prompt 应是重开招呼')
  assert.equal(res.spoke, true, '第一眼应打招呼')
  assert.equal(broadcasts.length, 1)
  assert.equal(s.st.startupGreetingPending, false)
  log('PASS 1 退出前开着：启动后第一眼截屏并看懂内容（looked=true，非 baseline），打招呼一次「' + broadcasts[0].text + '」')

  // 2. 紧接着的几拍：不再打招呼、不再问
  const follow = []
  for (let i = 0; i < 6; i++) {
    visionReply = CHAT
    res = await tick(s.st, imgs.base, 18000)
    follow.push(res)
    if (i < 3) assert.equal(res.spoke, false, '第 ' + (i + 1) + ' 个后续拍不应再开口：' + JSON.stringify(res.reason))
  }
  res = await tick(s.st, imgs.big, 18000)
  assert.ok(!prompts.slice(1).some((p) => p.includes('startup_greeting')), '后续拍不应再带重开招呼')
  const later = follow.slice(3).filter((x) => x.spoke)
  assert.ok(later.every((x) => x.decision && x.decision.text === '用户这页写得挺快嘛'), '后面若开口只能是原有静止关心，不是第二次招呼')
  assert.equal(broadcasts.filter((b) => b.text === '用户我回来啦，你在写东西呀').length, 1, '招呼只出现一次')
  log('PASS 2 打招呼只一次：随后 3 拍（约 54 秒）安静、没有第二句；之后若开口是原有的「静止关心」（连续无变化第 4 拍），不是重复招呼；重开招呼 prompt 未再出现')

  // 3. 第一拍若是切程序触发，也只算这一次重开招呼
  s = simulateStart()
  broadcasts.length = 0; prompts.length = 0
  visionReply = HELLO
  res = await tick(s.st, imgs.base, 1500, { trigger: { reason: 'app_switch', fromApp: 'A', toApp: 'B' } })
  assert.equal(res.spoke, true)
  assert.ok(prompts.at(-1).includes('startup_greeting') && !prompts.at(-1).includes('用户刚切换了程序'))
  visionReply = CHAT
  res = await tick(s.st, imgs.base, 500)
  assert.equal(broadcasts.length, 1)
  log('PASS 3 启动后先遇到切程序：这一拍当作重开招呼，只说一次，不叠一句切程序提问')

  // 4. 退出前关着：不自动采集、不打招呼，等待仍 15 秒
  writeCfg({ ...LIVE_LIKE, enabled: false })
  s = simulateStart()
  assert.equal(s.startedEnabled, false)
  assert.equal(s.st.startupGreetingPending, false)
  assert.equal(s.delay, 15000, '关着时启动等待保持 15 秒')
  assert.equal(s.periodMs, 18000)
  captures = 0; broadcasts.length = 0; prompts.length = 0
  for (let i = 0; i < 5; i++) {
    res = await tick(s.st, imgs.base, i === 0 ? s.delay : 18000)
    assert.equal(res.skipped, true)
    assert.equal(res.reason, 'disabled')
  }
  res = await tick(s.st, imgs.base, 1000, { trigger: { reason: 'app_switch', fromApp: 'A', toApp: 'B' } })
  assert.equal(res.reason, 'disabled')
  assert.equal(captures, 0, '关着时不应截屏')
  assert.equal(broadcasts.length, 0, '关着时不应说话')
  assert.equal(prompts.length, 0)
  log('PASS 4 退出前关着：重开后 5 拍 + 1 次切程序触发，截屏 0 次、看图 0 次、开口 0 次；启动等待仍 15 秒')

  // 5. 关着启动，之后手动打开：仍按原来的基线逻辑，不补重开招呼
  writeCfg(LIVE_LIKE)
  res = await tick(s.st, imgs.base, 18000)
  assert.equal(res.reason, 'baseline', '手动打开后的第一拍仍是基线')
  assert.equal(broadcasts.length, 0)
  log('PASS 5 关着启动后手动打开：第一拍仍是基线，不触发重开招呼')

  // 6. 开着启动，但第一眼之前被关掉，之后再打开：不补打招呼
  s = simulateStart()
  assert.equal(s.st.startupGreetingPending, true)
  writeCfg({ ...LIVE_LIKE, enabled: false })
  res = await tick(s.st, imgs.base, 1000)
  assert.equal(res.reason, 'disabled')
  assert.equal(s.st.startupGreetingPending, false)
  writeCfg(LIVE_LIKE)
  captures = 0; broadcasts.length = 0
  res = await tick(s.st, imgs.base, 18000)
  assert.equal(res.reason, 'baseline')
  assert.equal(broadcasts.length, 0)
  log('PASS 6 开着启动但第一眼前被关掉、再打开：不补重开招呼，回到原来的基线')

  // 7. 隐私画面：看了但不打招呼
  s = simulateStart()
  broadcasts.length = 0
  visionReply = '{"scene":"登录框","event":"private","private":true,"speak":false,"text":""}'
  res = await tick(s.st, imgs.base, 2000)
  assert.equal(res.looked, true)
  assert.equal(res.spoke, false)
  assert.equal(res.reason, 'private')
  assert.equal(broadcasts.length, 0)
  log('PASS 7 第一眼是隐私画面：看了但不开口')

  // 8. 普通 prompt 不含 startup_greeting
  assert.ok(!buildPrompt('x', { level: 'small', trigger: { reason: 'periodic' } }).includes('startup_greeting'))
  log('PASS 8 平时巡看 prompt 不含重开招呼')

  log('ALL PASS (' + out.filter((x) => x.startsWith('PASS')).length + ' PASS)')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
