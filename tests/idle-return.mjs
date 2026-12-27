/**
 * 实时陪伴「静止解释 → 安静等待 → 回来啦」闭环离线测试。
 * 不截屏：合成样例图；不碰真实数据：DSH_HOME 与配置目录都指向临时目录。
 * 用法：node tests/idle-return.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-idle-return-'))
const home = path.join(tmp, 'dsh-home')
process.env.DSH_HOME = home
process.env.DSH_SCREEN_WATCH_CONFIG_DIR = path.join(tmp, 'cfg')
const memDir = path.join(home, 'data', 'dafeiyu-screen-watch')
fs.mkdirSync(memDir, { recursive: true })

const { normalizeConfig } = await import('../lib/config.js')
const { runScreenWatchTick, createState } = await import('../lib/loop.js')
const { buildPrompt, shouldLook, gateSpeech } = await import('../lib/decide.js')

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
function scene(kind) {
  return bmp(1280, 720, (x, y) => {
    if (kind === 'small') return base(x, y).map((v) => Math.min(255, v + 5)) // 轻微变化 → small
    if (kind === 'big') return [210, 190 + ((x * 3) % 60), 40 + ((y * 9) % 40)] // 整体换场景 → big
    if (kind === 'big2') return [40, 80 + ((x * 5) % 60), 200]
    return base(x, y)
  })
}
function jpegOf(kind) {
  const b = path.join(tmp, kind + '.bmp'), j = path.join(tmp, kind + '.jpg')
  fs.writeFileSync(b, scene(kind))
  const r = spawnSync('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '60', b, '--out', j], { encoding: 'utf8' })
  assert.equal(r.status, 0, 'sips jpeg')
  return fs.readFileSync(j)
}
const imgs = { base: jpegOf('base'), small: jpegOf('small'), big: jpegOf('big'), big2: jpegOf('big2') }

// 用户说话：往临时 dialogue.jsonl 追加一条
let dadClock = 1_000
function dadSays(text) {
  dadClock += 1000
  fs.appendFileSync(path.join(memDir, 'dialogue.jsonl'), JSON.stringify({ at: dadClock, channel: 'companion', role: '用户', text }) + '\n')
}
function writeCompanion(patch) {
  const f = path.join(memDir, 'companion-state.json')
  let cur = {}
  try { cur = JSON.parse(fs.readFileSync(f, 'utf8')) } catch {}
  fs.writeFileSync(f, JSON.stringify({ ...cur, ...patch }))
}

const conf = normalizeConfig({ enabled: true })
let nextImg = imgs.base
const capDirs = []
const fakeCapture = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-screen-watch-'))
  fs.writeFileSync(path.join(dir, 'frame.jpg'), nextImg)
  capDirs.push(dir)
  return { bytes: nextImg, mediaType: 'image/jpeg', bytesLength: nextImg.length, tmpDir: dir }
}
const broadcasts = []
const fakeBroadcast = async (_c, o) => { broadcasts.push(o); return { ok: true } }
let visionReply = ''
const prompts = []
const fakeVision = async (_c, o) => { prompts.push(o.prompt); return { ok: true, text: visionReply, model: null, attachment: null } }
let t = 2_000_000_000
const deps = { conf, capture: fakeCapture, vision: fakeVision, broadcast: fakeBroadcast, now: () => t }
const logger = { info() {}, warn() {} }
const IDLE_Q = '{"scene":"桌面","event":"work","speak":true,"isQuestion":true,"text":"用户干嘛去啦？咋没动静了呢"}'
const BACK = '{"scene":"写代码","event":"work","speak":true,"isQuestion":false,"text":"回来啦用户，接着弄吧"}'

async function tick(st, img, dt = 18_000, extra = {}) {
  nextImg = img
  t += dt
  return runScreenWatchTick({}, logger, st, { ...deps, ...extra })
}

/** 走到「静止关心已问过」：基线 + 若干静止拍 */
async function reachIdleAsked(st) {
  let res = await tick(st, imgs.base)
  assert.equal(res.reason, 'baseline')
  let asked = null
  for (let i = 0; i < 8 && !asked; i++) {
    visionReply = IDLE_Q
    res = await tick(st, imgs.base)
    if (st.idleAsked) asked = res
  }
  assert.ok(asked, '应触发静止关心发问')
  assert.equal(st.idleAsked, true)
  assert.equal(asked.spoke, true, '静止关心应开口')
  return asked
}

try {
  // ---------- 场景 A：完整闭环（small 变化回归） ----------
  {
    const st = createState()
    assert.equal(st.waitingForWorkResume, false, 'createState 初始 waitingForWorkResume=false')
    dadSays('之前的旧话') // 首拍前已有的话不算新开口
    await reachIdleAsked(st)
    const bcAfterAsk = broadcasts.length
    const promptsAfterAsk = prompts.length
    assert.ok(prompts.at(-1).includes('idle_unchanged'), '静止关心 prompt 含 idle_unchanged')
    log('PASS A1 静止触发关心发问：idleAsked=true，开口「' + broadcasts.at(-1).text + '」')

    // 用户解释
    dadSays('我去倒了杯水')
    let res = await tick(st, imgs.base)
    assert.equal(st.waitingForWorkResume, true, '解释后进入 waitingForWorkResume')
    assert.equal(st.idleAsked, true, '解释后不重置 idleAsked')
    assert.equal(res.reason, 'waiting-work-resume')
    assert.equal(res.spoke, false)
    log('PASS A2 用户开口解释 → waitingForWorkResume=true，idleAsked 保持 true，本拍安静')

    // 持续静止多拍，期间用户又说了两句
    for (let i = 0; i < 10; i++) {
      if (i === 3) dadSays('水倒好了，马上回来')
      if (i === 6) dadSays('等我一下下')
      res = await tick(st, imgs.base)
      assert.equal(res.reason, 'waiting-work-resume', '第 ' + i + ' 拍应保持等待')
      assert.equal(res.spoke, false)
      assert.equal(st.waitingForWorkResume, true, '再说话但屏幕静止，保持等待')
      assert.equal(st.idleAsked, true)
    }
    assert.equal(broadcasts.length, bcAfterAsk, '等待期间不再开口')
    assert.equal(prompts.length, promptsAfterAsk, '等待期间不再调用看图')
    log('PASS A3 持续静止 10 拍（含用户期间再说话 2 次）→ 始终 waiting-work-resume，0 次重复发问，0 次看图')

    // 冷却很近：刚看过、刚说过，回归问候也不该被普通冷却吞掉
    st.lastLookAt = t + 18_000 - 2_000
    st.lastSpeakAt = t + 18_000 - 2_000
    visionReply = BACK
    res = await tick(st, imgs.small)
    assert.equal(res.change.level, 'small', '样例应为 small，实际 ' + res.change.level)
    assert.equal(st.waitingForWorkResume, false)
    assert.equal(st.idleAsked, false)
    assert.equal(st.unchangedStreak, 0)
    assert.equal(res.looked, true, '回归这拍应看图（不受冷却限制）')
    assert.equal(res.spoke, true, '回归问候应开口（不受开口间隔限制）')
    assert.equal(broadcasts.length, bcAfterAsk + 1)
    const p = prompts.at(-1)
    assert.ok(p.includes('work_resumed'), 'prompt 含 work_resumed')
    assert.ok(p.includes('回来啦') && p.includes('用户'), 'prompt 含回归问候引导并称呼用户')
    log('PASS A4 small 变化 → 清除 waitingForWorkResume/idleAsked，触发一次 work_resumed 回归问候「' + broadcasts.at(-1).text + '」（距上次看/说仅 2s，未被冷却吞掉）；prompt 含 work_resumed 回归引导')

    // 后续：继续有动静，不再重复 work_resumed
    const promptsBefore = prompts.length
    for (let i = 0; i < 4; i++) {
      visionReply = BACK
      res = await tick(st, i % 2 ? imgs.big : imgs.small, 40_000)
      assert.notEqual(res.reason, 'waiting-work-resume')
    }
    for (const pr of prompts.slice(promptsBefore)) assert.ok(!pr.includes('work_resumed'), '后续不再出现 work_resumed')
    assert.equal(st.waitingForWorkResume, false)
    log('PASS A5 回归后恢复正常陪伴节奏，后续 ' + (prompts.length - promptsBefore) + ' 次看图均无 work_resumed，不连说两遍')
  }

  // ---------- 场景 B：big 变化回归，模型这次选择不开口，也不重复 ----------
  {
    const st = createState()
    await reachIdleAsked(st)
    dadSays('接了个电话')
    await tick(st, imgs.base)
    assert.equal(st.waitingForWorkResume, true)
    const before = prompts.length
    visionReply = '{"scene":"写代码","event":"work","speak":false,"text":""}'
    let res = await tick(st, imgs.big)
    assert.equal(res.change.level, 'big')
    assert.equal(res.looked, true)
    assert.equal(res.spoke, false)
    assert.ok(prompts.at(-1).includes('work_resumed'))
    assert.equal(st.waitingForWorkResume, false)
    assert.equal(st.idleAsked, false)
    res = await tick(st, imgs.big2, 40_000)
    for (const pr of prompts.slice(before + 1)) assert.ok(!pr.includes('work_resumed'), '静默后下一拍不重复 work_resumed')
    assert.equal(prompts.length - before >= 1, true)
    log('PASS B big 变化 → 触发一次 work_resumed；模型静默时也已消费，下一拍不重复触发')
  }

  // ---------- 场景 C：app_switch 回归（画面不变也算回来） ----------
  {
    const st = createState()
    await reachIdleAsked(st)
    dadSays('去拿个快递')
    await tick(st, imgs.base)
    assert.equal(st.waitingForWorkResume, true)
    // 等待中切程序以外的静止拍仍安静
    let res = await tick(st, imgs.base)
    assert.equal(res.reason, 'waiting-work-resume')
    visionReply = '{"scene":"浏览器","event":"browse","speak":true,"text":"忙完回来啦，继续干活呀"}'
    res = await tick(st, imgs.base, 3_000, { trigger: { reason: 'app_switch', fromApp: 'Finder', toApp: 'Safari' } })
    assert.equal(st.waitingForWorkResume, false)
    assert.equal(st.idleAsked, false)
    assert.equal(res.spoke, true)
    assert.ok(prompts.at(-1).includes('work_resumed'))
    assert.ok(prompts.at(-1).includes('切换了窗口'))
    const n = prompts.length
    res = await tick(st, imgs.base, 3_000, { trigger: { reason: 'app_switch', fromApp: 'Safari', toApp: 'Finder' } })
    for (const pr of prompts.slice(n)) assert.ok(!pr.includes('work_resumed'))
    log('PASS C 等待中 app_switch → 触发一次 work_resumed 回归问候「' + '忙完回来啦，继续干活呀' + '」，随后再切程序不重复')
  }

  // ---------- 场景 D：没问过时用户正常说话，不误进等待 ----------
  {
    const st = createState()
    await tick(st, imgs.base)
    await tick(st, imgs.base)
    await tick(st, imgs.base)
    assert.equal(st.idleAsked, false)
    dadSays('我在写东西呢')
    const res = await tick(st, imgs.base)
    assert.equal(st.waitingForWorkResume, false, '未触发 idleAsked 时说话不进入等待')
    assert.equal(st.unchangedStreak, 0, '正常说话照旧清零静止计数')
    assert.notEqual(res.reason, 'waiting-work-resume')
    // 之后继续静止，仍能正常关心问一次
    let asked = false
    for (let i = 0; i < 8 && !asked; i++) {
      visionReply = IDLE_Q
      await tick(st, imgs.base)
      asked = st.idleAsked
    }
    assert.ok(asked, '正常说话后静止仍可关心问一次')
    log('PASS D 未静止发问时用户正常说话 → 不进入 waitingForWorkResume，清零 unchangedStreak；之后静止仍正常关心一次')
  }

  // ---------- 场景 E：等待中关闭再打开实时陪伴，状态干净 ----------
  {
    const st = createState()
    await reachIdleAsked(st)
    dadSays('去洗个脸')
    await tick(st, imgs.base)
    assert.equal(st.waitingForWorkResume, true)
    let res = await tick(st, imgs.base, 18_000, { conf: normalizeConfig({ enabled: false }) })
    assert.equal(res.reason, 'disabled')
    assert.equal(st.waitingForWorkResume, false)
    assert.equal(st.idleAsked, false)
    assert.equal(st.unchangedStreak, 0)
    res = await tick(st, imgs.big)
    assert.equal(res.reason, 'baseline', '重新打开后先做基线')
    const n = prompts.length
    visionReply = BACK
    res = await tick(st, imgs.big2, 40_000)
    for (const pr of prompts.slice(n)) assert.ok(!pr.includes('work_resumed'), '重开后不残留回归触发')
    assert.equal(st.waitingForWorkResume, false)
    log('PASS E 等待中关闭实时陪伴 → 清掉 waitingForWorkResume/idleAsked/unchangedStreak；重开后基线开始，无残留回归问候')
  }

  // ---------- 场景 F：decide.js 门控 ----------
  {
    const now = 5_000_000
    const awaitingCs = { awaitingReply: true, lastQuestionAt: now - 5_000 }
    assert.equal(shouldLook({ level: 'small', now, lastLookAt: now - 1_000, conf, triggerReason: 'work_resumed', companionState: awaitingCs }).look, true)
    assert.equal(shouldLook({ level: 'big', now, lastLookAt: now - 1_000, conf, triggerReason: 'periodic' }).look, false)
    const line = { speak: true, text: '回来啦用户', private: false }
    assert.equal(gateSpeech(line, { level: 'small', now, lastSpeakAt: now - 1_000, lastText: '', conf, triggerReason: 'work_resumed', companionState: awaitingCs }).speak, true)
    assert.equal(gateSpeech(line, { level: 'small', now, lastSpeakAt: now - 1_000, lastText: '', conf, triggerReason: 'periodic' }).speak, false)
    assert.equal(gateSpeech(line, { level: 'small', now, lastSpeakAt: now - 1_000, lastText: '回来啦用户', conf, triggerReason: 'work_resumed' }).reason, 'dup-text')
    assert.equal(gateSpeech({ ...line, speak: false, reason: 'model-silent' }, { level: 'small', now, lastSpeakAt: 0, lastText: '', conf, triggerReason: 'work_resumed' }).speak, false)
    assert.equal(gateSpeech({ ...line, private: true }, { level: 'small', now, lastSpeakAt: 0, lastText: '', conf, triggerReason: 'work_resumed' }).speak, false)
    const pr = buildPrompt('x', { level: 'small', trigger: { reason: 'work_resumed' } })
    assert.ok(pr.includes('work_resumed') && pr.includes('回来啦'))
    assert.ok(!buildPrompt('x', { level: 'small', trigger: { reason: 'periodic' } }).includes('work_resumed'))
    log('PASS F 门控：work_resumed 绕过看图冷却/开口间隔/等待回答；仍遵守重复句、模型静默、隐私不开口；普通触发 prompt 不含 work_resumed')
  }

  for (const d of capDirs) assert.ok(!fs.existsSync(d), 'capture tmp wiped')
  log('PASS 截图临时目录全部删除（' + capDirs.length + ' 次）')
  log('ALL PASS (' + out.filter((s) => s.startsWith('PASS')).length + ' PASS)')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
