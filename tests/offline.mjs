/**
 * 0.2.0 离线测试：不截用户的屏幕。样例图由测试自己生成（合成画面），或用参数给的图片文件。
 * 覆盖：语法/配置默认值、帧差比较（不变/小变/大变/局部横幅）、开口决策、隐私画面不开口、
 *       截图临时文件删除、附件库副本删除、节奏限制。
 * 用法：node tests/offline.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { normalizeConfig, DEFAULTS } from '../lib/config.js'
import { makeThumbFromBytes, compareThumbs, parseBmp } from '../lib/diff.js'
import { parseModelReply, gateSpeech, shouldLook, buildPrompt } from '../lib/decide.js'
import { runScreenWatchTick, createState } from '../lib/loop.js'
import { purgeAttachmentCopy, objectPathFor } from '../lib/attachments.js'
import { wipeCaptureTemp } from '../lib/capture.js'

const out = []
const log = (s) => { out.push(s); console.log(s) }

// ---- 生成合成样例图（BMP 24 位，交给 sips 转 JPEG）----
function bmp(w, h, paint) {
  const stride = Math.floor((24 * w + 31) / 32) * 4
  const buf = Buffer.alloc(54 + stride * h)
  buf.write('BM', 0)
  buf.writeUInt32LE(buf.length, 2)
  buf.writeUInt32LE(54, 10)
  buf.writeUInt32LE(40, 14)
  buf.writeInt32LE(w, 18)
  buf.writeInt32LE(h, 22)
  buf.writeUInt16LE(1, 26)
  buf.writeUInt16LE(24, 28)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [r, g, b] = paint(x, y)
    const p = 54 + (h - 1 - y) * stride + x * 3
    buf[p] = b; buf[p + 1] = g; buf[p + 2] = r
  }
  return buf
}
const W = 1280, H = 720
const base = (x, y) => [30 + ((x * 7) % 40), 60 + ((y * 5) % 50), 90]
function scene(kind) {
  return bmp(W, H, (x, y) => {
    if (kind === 'game2') return [210, 190 + ((x * 3) % 60), 40 + ((y * 9) % 40)] // 整体换场景
    const c = base(x, y)
    if (kind === 'tiny' && x > 20 && x < 32 && y > 20 && y < 40) return [230, 230, 230] // 光标/时钟小变化
    if (kind === 'banner' && x > 470 && x < 810 && y > 90 && y < 170) return [250, 210, 40] // 局部画面变化
    if (kind === 'login') return y > 200 && y < 520 && x > 400 && x < 880 ? [245, 245, 245] : c
    return c
  })
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-offline-'))
process.env.DSH_SCREEN_WATCH_CONFIG_DIR = path.join(tmp, 'cfg')  // 状态文件写到测试临时目录，不碰真实配置目录
function jpegOf(kind) {
  const b = path.join(tmp, kind + '.bmp')
  const j = path.join(tmp, kind + '.jpg')
  fs.writeFileSync(b, scene(kind))
  const r = spawnSync('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '60', b, '--out', j], { encoding: 'utf8' })
  assert.equal(r.status, 0, 'sips jpeg')
  return fs.readFileSync(j)
}

try {
  // 1. 配置默认
  const d = normalizeConfig({})
  assert.equal(d.enabled, false)
  assert.equal(normalizeConfig({ enabled: true }).speak, true, 'speak 缺省应为 true')
  assert.equal(normalizeConfig({ speak: false }).speak, false, '显式 false 可关闭')
  assert.equal(d.sampleIntervalSec, 12)
  assert.equal(d.retainDebugFrame, false)
  log('PASS 配置默认：speak 缺省 true，显式 false 可关；sampleIntervalSec=12；retainDebugFrame=false')

  // 2. 帧差
  const conf = normalizeConfig({ enabled: true })
  const imgs = {}
  for (const k of ['base', 'tiny', 'banner', 'game2', 'login']) imgs[k] = jpegOf(k)
  const th = {}
  for (const k of Object.keys(imgs)) th[k] = makeThumbFromBytes(imgs[k], conf)
  assert.equal(th.base.width, 64); assert.equal(th.base.height, 36)
  const cases = [
    ['同一画面', 'base', 'base'],
    ['微小变化(光标)', 'base', 'tiny'],
    ['局部画面变化', 'base', 'banner'],
    ['整体换场景', 'base', 'game2'],
  ]
  const levels = {}
  for (const [name, a, b] of cases) {
    const c = compareThumbs(th[a], th[b], conf)
    levels[name] = c.level
    log(`INFO 帧差 ${name}: level=${c.level} meanDiff=${c.meanDiff} changedRatio=${c.changedRatio} blockMax=${c.blockMax}`)
  }
  assert.equal(levels['同一画面'], 'none')
  assert.notEqual(levels['微小变化(光标)'], 'big')
  assert.equal(levels['局部画面变化'], 'big')
  assert.equal(levels['整体换场景'], 'big')
  assert.equal(compareThumbs(null, th.base, conf).level, 'first')
  log('PASS 帧差：同一画面=none，微小变化≠big，局部画面变化=big，整体换场景=big，首帧=first')
  const leftovers = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('dsh-screen-watch-diff-'))
  assert.equal(leftovers.length, 0, 'diff tmp leftover')
  log('PASS 比较用小图临时目录已删除（/tmp 下无 dsh-screen-watch-diff-* 残留）')

  // 3. 决策解析
  let r = parseModelReply('{"scene":"游戏画面","event":"game","private":false,"speak":true,"text":"这局看着挺有意思的。"}')
  assert.equal(r.speak, true); assert.equal(r.event, 'game')
  r = parseModelReply('```json\n{"scene":"写文档","event":"work","speak":false,"text":""}\n```')
  assert.equal(r.speak, false)
  r = parseModelReply('SILENT')
  assert.equal(r.speak, false)
  r = parseModelReply('{"scene":"登录页面","event":"other","speak":true,"text":"在登录呀"}')
  assert.equal(r.private, true); assert.equal(r.speak, false)
  r = parseModelReply('{"scene":"银行转账","event":"private","speak":true,"text":"转账顺利"}')
  assert.equal(r.private, true); assert.equal(r.speak, false)
  r = parseModelReply('{"scene":"验证码","private":true,"speak":true,"text":"验证码是多少"}')
  assert.equal(r.speak, false)
  r = parseModelReply('PRIVATE')
  assert.equal(r.private, true)
  r = parseModelReply('你好像在处理私事，我先闭嘴')
  assert.equal(r.private, true); assert.equal(r.speak, false)
  r = parseModelReply('{"scene":"游戏","event":"game","speak":true,"text":"验证码 483920 搞定"}')
  assert.equal(r.speak, false); assert.equal(r.reason, 'text-filtered')
  r = parseModelReply('随便一句不是 JSON 的话')
  assert.equal(r.speak, false); assert.equal(r.reason, 'nonjson')
  r = parseModelReply('{"scene":"游戏","event":"win","speak":true,"text":"' + '好'.repeat(60) + '"}')
  assert.equal(r.text.length, 40)
  log('PASS 决策解析：看懂画面后模型想说则可说；模型说不说则安静；登录/银行/验证码/PRIVATE/旧「我先闭嘴」→ 隐私不开口；含验证码或数字串的话被过滤；非 JSON 不开口；超 40 字截断')

  // 4. 节奏
  const now = 1_000_000_000
  assert.equal(shouldLook({ level: 'first', now, lastLookAt: 0, conf }).look, false)
  assert.equal(shouldLook({ level: 'big', now, lastLookAt: now - 30_000, conf }).look, true)
  assert.equal(shouldLook({ level: 'big', now, lastLookAt: now - 5_000, conf }).look, false)
  assert.equal(shouldLook({ level: 'none', now, lastLookAt: now - 60_000, conf }).look, false)
  assert.equal(shouldLook({ level: 'small', now, lastLookAt: now - 200_000, conf }).look, true)
  const line = { speak: true, text: '这局看着挺有意思的。', private: false }
  assert.equal(gateSpeech(line, { level: 'big', now, lastSpeakAt: now - 30_000, lastText: '', conf }).speak, true)
  assert.equal(gateSpeech(line, { level: 'big', now, lastSpeakAt: now - 10_000, lastText: '', conf }).speak, false)
  assert.equal(gateSpeech(line, { level: 'none', now, lastSpeakAt: now - 100_000, lastText: '', conf }).speak, false)
  assert.equal(gateSpeech(line, { level: 'none', now, lastSpeakAt: now - 300_000, lastText: '', conf }).speak, true)
  assert.equal(gateSpeech(line, { level: 'big', now, lastSpeakAt: now - 300_000, lastText: '这局看着挺有意思的。', conf }).reason, 'repeat')
  assert.ok(buildPrompt('x', { level: 'small', secondsSinceSpeak: null, lastText: '' }).includes('JSON'))
  log('PASS 节奏：首帧只做基线；大变化 20s 冷却后马上看；平静时 180s 才偶尔看；大变化开口间隔 25s，平静开口间隔 240s；不重复上一句')

  // 5. 整条循环（假截图=合成样例，假看图，假开口），检查删除与隐私
  const capDirs = []
  let nextImg = imgs.base
  const fakeCapture = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-screen-watch-'))
    fs.writeFileSync(path.join(dir, 'frame.jpg'), nextImg)
    capDirs.push(dir)
    return { bytes: nextImg, mediaType: 'image/jpeg', bytesLength: nextImg.length, tmpDir: dir }
  }
  const broadcasts = []
  const fakeBroadcast = async (_ctx, o) => { broadcasts.push(o); return { ok: true } }
  let visionReply = ''
  let visionCalls = 0
  const fakeVision = async (_ctx, o) => { visionCalls++; assert.ok(o.bytes.length > 100); return { ok: true, text: visionReply, model: null, attachment: null } }
  let t = now
  const deps = { conf, capture: fakeCapture, vision: fakeVision, broadcast: fakeBroadcast, now: () => t }
  const st = createState()
  const logger = { info() {}, warn() {} }

  let res = await runScreenWatchTick({}, logger, st, deps)
  assert.equal(res.reason, 'baseline'); assert.equal(visionCalls, 0)

  // 平静：12s 后画面不变 → 不看
  t += 12_000
  res = await runScreenWatchTick({}, logger, st, deps)
  assert.equal(res.looked, false); assert.equal(visionCalls, 0)

  // 大变化：出现局部画面变化 → 马上看 → 按画面决定说不说
  nextImg = imgs.banner; t += 12_000
  visionReply = '{"scene":"切换到了游戏画面","event":"game","speak":true,"text":"换到游戏啦，我陪你看着。"}'
  res = await runScreenWatchTick({}, logger, st, deps)
  assert.equal(res.change.level, 'big'); assert.equal(res.spoke, true)
  assert.equal(broadcasts.length, 1); assert.equal(broadcasts[0].speak, true)

  // 大变化：切到登录页 → 看了但不开口
  nextImg = imgs.login; t += 30_000
  visionReply = '{"scene":"登录框","event":"private","private":true,"speak":false,"text":""}'
  res = await runScreenWatchTick({}, logger, st, deps)
  assert.equal(res.looked, true); assert.equal(res.reason, 'private'); assert.equal(broadcasts.length, 1)

  // 大变化：模型即使误说隐私内容，也被拦
  nextImg = imgs.game2; t += 30_000
  visionReply = '{"scene":"游戏画面","event":"win","speak":true,"text":"你密码框旁边那个真棒"}'
  // 上面这句不含关键词，应能说；改为含验证码测试过滤
  visionReply = '{"scene":"游戏画面","event":"win","speak":true,"text":"验证码都挡不住你赢"}'
  res = await runScreenWatchTick({}, logger, st, deps)
  assert.equal(res.spoke, false); assert.equal(broadcasts.length, 1)

  // 平静很久：偶尔看一次，模型说可以聊一句
  t += 200_000
  visionReply = '{"scene":"游戏画面","event":"win","speak":true,"text":"这局看着挺投入的，歇会儿？"}'
  res = await runScreenWatchTick({}, logger, st, deps)
  assert.equal(res.looked, true); assert.equal(res.spoke, true); assert.equal(broadcasts.length, 2)

  // 关闭
  res = await runScreenWatchTick({}, logger, st, { ...deps, conf: normalizeConfig({ enabled: false }) })
  assert.equal(res.reason, 'disabled')

  for (const d of capDirs) assert.ok(!fs.existsSync(d), 'capture tmp should be wiped: ' + d)
  log(`PASS 循环：基线不看；画面不变不看；局部画面变化(大变化)马上看并开口(speak=${broadcasts[0].speak})；登录画面看了不开口；含敏感词的话被拦；平静 200s 后偶尔接一句；enabled:false 停止`)
  log(`PASS 截图临时目录全部删除（${capDirs.length} 次截图，0 残留）`)

  // 6. 附件库副本删除
  const root = path.join(tmp, 'objects')
  const hex = 'a'.repeat(64)
  const ref = { attachmentId: 'sha256:' + hex }
  const p = objectPathFor(ref, root)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, 'fake')
  assert.equal(purgeAttachmentCopy(ref, false, root), 'deleted')
  assert.ok(!fs.existsSync(p))
  fs.writeFileSync(p, 'fake')
  assert.equal(purgeAttachmentCopy(ref, true, root), 'kept-preexisting')
  assert.ok(fs.existsSync(p))
  assert.equal(purgeAttachmentCopy({ attachmentId: 'bad' }, false, root), 'unknown-ref')
  log('PASS 附件库副本：本帧新建的删除；调用前已存在的（与别处重复）保留；非法引用不动')

  // 7. attachments 软取：模拟 DSH 严格 ctx（未 inject 的属性读取会抛错），必须经 ctx.get 拿到
  {
    const { describeFrameForCompanion } = await import('../lib/vision.js')
    let saved = 0
    const store = { async saveImages(list) { saved++; return [{ attachmentId: 'sha256:' + 'b'.repeat(64) }] } }
    const strictCtx = {
      llm: { async prepareCall() { return { config: {}, async *stream() { yield { type: 'text-delta', text: '{"scene":"x","event":"work","speak":false,"text":""}' } } } } },
      get(name, req) { return name === 'attachments' ? store : undefined },
    }
    Object.defineProperty(strictCtx, 'attachments', { get() { throw new Error('cannot get property attachments without inject') } })
    process.env.DSH_HOME = path.join(tmp, 'dsh-home')
    const v = await describeFrameForCompanion(strictCtx, { bytes: imgs.base, mediaType: 'image/jpeg', prompt: 'p' })
    assert.equal(saved, 1, 'saveImages should be called via ctx.get')
    assert.equal(v.ok, true, 'vision should succeed: ' + v.reason)
    const noGet = { llm: strictCtx.llm }
    Object.defineProperty(noGet, 'attachments', { get() { throw new Error('strict') } })
    const v2 = await describeFrameForCompanion(noGet, { bytes: imgs.base, mediaType: 'image/jpeg', prompt: 'p' })
    assert.equal(v2.ok, false); assert.equal(v2.reason, 'attachments-missing')
    log('PASS attachments 软取：严格 ctx 下经 ctx.get 拿到附件服务并完成看图；没有附件服务时仍报 attachments-missing')
  }
  log('ALL PASS')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
