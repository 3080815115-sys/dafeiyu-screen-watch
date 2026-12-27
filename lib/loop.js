/**
 * 0.3.0 实时陪伴看屏循环：
 *  - 支持定时采样 + 本机切程序立即触发（trigger.reason === 'app_switch'）
 *  - 读写共享认知状态 ~/.dsh/data/dafeiyu-screen-watch/companion-state.json
 *  - 开口与发问同步写入 companion-state.json 和 dialogue.jsonl，供实时通话页接话
 */
import fs from 'node:fs'
import path from 'node:path'
import { readConfig, configDir } from './config.js'
import { captureScreenFrame, wipeCaptureTemp } from './capture.js'
import { makeThumbFromBytes, compareThumbs } from './diff.js'
import { describeFrameForCompanion } from './vision.js'
import { purgeAttachmentCopy } from './attachments.js'
import { broadcastCompanion } from './broadcast.js'
import { parseModelReply, gateSpeech, shouldLook, buildPrompt } from './decide.js'
import { buildSharedContext } from './shared-context.js'
import { readCompanionState, recordScreenInteraction, readRecentDialogueLines, latestUserTurnAt } from './companion-state.js'

let busy = false

export function createState() {
  return {
    prevThumb: null,
    lastLookAt: 0,
    lastSpeakAt: 0,
    lastText: '',
    ticks: 0,
    // 连续无变化计数与「这一段静止是否已经关心问过」
    unchangedStreak: 0,
    idleAsked: false,
    // 静止关心问过之后，用户开口解释了：安静等他重新开始操作电脑，期间不再重复问
    waitingForWorkResume: false,
    // 用户最近一次说话 / 等待回答状态的观察值，用来发现用户新开口
    seenUserTurnAt: null,
    seenAwaiting: null,
    seenQuestionAt: null,
    // 启动时实时陪伴本来开着：第一眼看屏幕内容并打招呼一次（由 index.js 在启动时置 true）
    startupGreetingPending: false,
  }
}

const sharedState = createState()

function writeStatus(obj) {
  try {
    fs.mkdirSync(configDir(), { recursive: true })
    fs.writeFileSync(path.join(configDir(), 'last-status.json'), JSON.stringify(obj, null, 2))
  } catch {}
}

/**
 * 依赖可注入，便于离线测试：deps = { capture, thumb, vision, broadcast, purge, now, trigger, conf }
 */
export async function runScreenWatchTick(ctx, log, state = sharedState, deps = {}) {
  if (busy) return { skipped: true, reason: 'busy' }
  const conf = deps.conf || readConfig()
  if (!conf.enabled) {
    // 实时陪伴关掉：清掉这一段静止/等待回归的记忆，重新打开时从干净状态开始
    state.unchangedStreak = 0
    state.idleAsked = false
    state.waitingForWorkResume = false
    state.prevThumb = null
    // 启动后、第一眼之前就被关掉：取消重开招呼；之后再手动打开也不补打招呼
    state.startupGreetingPending = false
    return { skipped: true, reason: 'disabled' }
  }

  const trigger = deps.trigger || { reason: 'periodic' }
  let triggerReason = trigger.reason || 'periodic'
  let triggerForPrompt = trigger
  const capture = deps.capture || captureScreenFrame
  const thumb = deps.thumb || makeThumbFromBytes
  const vision = deps.vision || describeFrameForCompanion
  const broadcast = deps.broadcast || broadcastCompanion
  const purge = deps.purge || purgeAttachmentCopy
  const nowFn = deps.now || Date.now

  busy = true
  state.ticks++
  const now = nowFn()
  let shot = null
  let attach = null
  const status = { at: new Date(now).toISOString(), tick: state.ticks, triggerReason }
  try {
    const companionState = readCompanionState()
    const keepPath = conf.retainDebugFrame ? path.join(configDir(), 'last-frame.jpg') : null
    shot = capture({ maxWidth: conf.maxWidth, jpegQuality: conf.jpegQuality, keepPath })
    const cur = thumb(shot.bytes, { thumbWidth: conf.thumbWidth, thumbHeight: conf.thumbHeight })
    const cmp = compareThumbs(state.prevThumb, cur, conf)
    state.prevThumb = cur
    status.change = cmp

    // ---- 用户有没有新开口（语音口述、桌宠/QQ 说话），或等待回答状态有变化 ----
    let userTurnAt = latestUserTurnAt()
    for (const it of Array.isArray(companionState.recentInteractions) ? companionState.recentInteractions : []) {
      if (it && it.role === '用户' && Number(it.at) > userTurnAt) userTurnAt = Number(it.at)
    }
    if (Number(companionState.lastUserTurnAt) > userTurnAt) userTurnAt = Number(companionState.lastUserTurnAt)
    const awaitingNow = !!companionState.awaitingReply
    const questionAtNow = Number(companionState.lastQuestionAt) || 0
    let userSpoke = false
    if (state.seenUserTurnAt == null) {
      // 第一次只记下现状，不把以前的话当成新开口
    } else {
      if (userTurnAt > state.seenUserTurnAt) userSpoke = true
      // 只有「在等回答」变成「不等了」才算用户回了；她自己发问把 awaitingReply 置为 true 不算
      if (state.seenAwaiting === true && awaitingNow === false) userSpoke = true
      if (questionAtNow !== state.seenQuestionAt && !awaitingNow) userSpoke = true
    }
    state.seenUserTurnAt = Math.max(state.seenUserTurnAt || 0, userTurnAt)
    state.seenAwaiting = awaitingNow
    state.seenQuestionAt = questionAtNow
    if (userSpoke) {
      if (state.idleAsked || state.waitingForWorkResume) {
        // 已经关心问过、用户开口解释了：不重置 idleAsked，进入「已解释、安静等用户重新工作」
        state.waitingForWorkResume = true
        state.idleAsked = true
      } else {
        // 没问过时用户正常说话：照旧重新数静止
        state.unchangedStreak = 0
        state.idleAsked = false
      }
    }

    // ---- 重开后的第一眼：退出前一直开着时，第一拍就看屏幕内容并打招呼，不当基线跳过 ----
    let startupGreeting = false
    if (state.startupGreetingPending) {
      // 一次性：本拍立刻清掉，后面无论说没说出口，都不会再触发第二次
      state.startupGreetingPending = false
      startupGreeting = true
      triggerReason = 'startup_greeting'
      triggerForPrompt = { reason: 'startup_greeting' }
      status.triggerReason = triggerReason
    }

    if (!startupGreeting && triggerReason !== 'app_switch' && (cmp.level === 'first' || !state.lastLookAt)) {
      state.lastLookAt = now
      status.look = { look: false, reason: 'baseline' }
      wipeCaptureTemp(shot)
      shot = null
      writeStatus(status)
      return { ok: true, looked: false, spoke: false, change: cmp, reason: 'baseline' }
    }

    // ---- 已解释、在等用户重新工作：画面动了（small/big）或切了程序，才算回来 ----
    let workResumed = false
    if (state.waitingForWorkResume && !startupGreeting) {
      const moved = cmp.level === 'small' || cmp.level === 'big'
      if (triggerReason === 'app_switch' || moved) {
        // 一次性：本拍立刻清掉等待状态，后面无论说没说出口，下一拍都不会再触发
        workResumed = true
        state.waitingForWorkResume = false
        state.idleAsked = false
        state.unchangedStreak = 0
        triggerReason = 'work_resumed'
        triggerForPrompt = { ...trigger, reason: 'work_resumed', resumedBy: trigger.reason === 'app_switch' ? 'app_switch' : cmp.level }
        status.triggerReason = triggerReason
      } else if (cmp.level !== 'first') {
        // 屏幕仍静止：保持安静，绝不重复问「干嘛去了」
        status.idle = {
          unchangedStreak: state.unchangedStreak,
          idleAsked: !!state.idleAsked,
          waitingForWorkResume: true,
          userSpoke,
        }
        status.look = { look: false, reason: 'waiting-work-resume' }
        wipeCaptureTemp(shot)
        shot = null
        writeStatus(status)
        return { ok: true, looked: false, spoke: false, change: cmp, reason: 'waiting-work-resume', unchangedStreak: state.unchangedStreak }
      }
    }

    // ---- 画面没变化就安静；连续超过 N 次（默认 3，即第 4 次）仍没变化，关心问一次 ----
    let idleAsk = false
    if (!startupGreeting && triggerReason !== 'app_switch' && triggerReason !== 'work_resumed' && cmp.level === 'none') {
      if (!userSpoke && !state.waitingForWorkResume) state.unchangedStreak = (state.unchangedStreak || 0) + 1
      const idleThreshold = Number(conf.idleUnchangedThreshold) || 3
      const awaitingWindowMs = (Number(conf.awaitingReplyWindowSec) || 45) * 1000
      const awaiting = awaitingNow && questionAtNow && now - questionAtNow < awaitingWindowMs
      status.idle = { unchangedStreak: state.unchangedStreak, threshold: idleThreshold, idleAsked: !!state.idleAsked, userSpoke }
      if (
        state.unchangedStreak > idleThreshold &&
        !state.idleAsked &&
        !state.waitingForWorkResume &&
        !awaiting &&
        !userSpoke
      ) {
        idleAsk = true
        triggerReason = 'idle_unchanged'
        triggerForPrompt = { reason: 'idle_unchanged', unchangedStreak: state.unchangedStreak }
        status.triggerReason = triggerReason
      } else {
        const reason = state.idleAsked && state.unchangedStreak > idleThreshold ? 'idle-already-asked' : awaiting ? 'awaiting-reply' : 'unchanged-silent'
        status.look = { look: false, reason }
        wipeCaptureTemp(shot)
        shot = null
        writeStatus(status)
        return { ok: true, looked: false, spoke: false, change: cmp, reason, unchangedStreak: state.unchangedStreak }
      }
    } else {
      // 画面有变化（small/big）、切了程序：重新开始数
      state.unchangedStreak = 0
      state.idleAsked = false
    }

    const decisionLook = startupGreeting
      ? { look: true, reason: 'startup-greeting' }
      : idleAsk
      ? { look: true, reason: 'idle-unchanged' }
      : workResumed
        ? { look: true, reason: 'work-resumed' }
        : shouldLook({
      level: cmp.level,
      now,
      lastLookAt: state.lastLookAt,
      conf,
      triggerReason,
      companionState,
    })
    status.look = decisionLook
    if (!decisionLook.look) {
      wipeCaptureTemp(shot)
      shot = null
      writeStatus(status)
      return { ok: true, looked: false, spoke: false, change: cmp, reason: decisionLook.reason }
    }

    state.lastLookAt = now
    const recentDialogue = readRecentDialogueLines(8)
    let prompt = buildPrompt(conf.prompt, {
      level: cmp.level,
      secondsSinceSpeak: state.lastSpeakAt ? (now - state.lastSpeakAt) / 1000 : null,
      lastText: state.lastText,
      trigger: triggerForPrompt,
      companionState,
      recentDialogue,
    })
    try {
      const shared = await buildSharedContext(ctx, { lastText: state.lastText })
      prompt += shared.text
      status.shared = {
        personaChars: shared.personaChars,
        memorySource: shared.memorySource,
        memoryCount: shared.memoryCount,
        relatedCount: shared.relatedCount,
      }
    } catch (err) {
      status.shared = { error: String(err && err.message ? err.message : err).slice(0, 120) }
    }
    let v
    try {
      v = await vision(ctx, { bytes: shot.bytes, mediaType: shot.mediaType, prompt })
    } finally {
      wipeCaptureTemp(shot)
      shot = null
    }
    attach = v && v.attachment ? v.attachment : null
    if (!v || !v.ok) {
      status.vision = {
        ok: false,
        reason: v?.reason,
        message: v?.message ? String(v.message).replace(/(sk-|Bearer )[A-Za-z0-9._-]+/g, '[redacted]').slice(0, 300) : undefined,
      }
      if (log?.warn) log.warn('[dsh-dafeiyu-screen-watch] 视觉失败：' + (v?.reason || 'unknown'))
      writeStatus(status)
      return { ok: false, stage: 'vision', looked: true, spoke: false, vision: v }
    }

    const decision = parseModelReply(v.text, { maxChars: conf.maxChars })
    status.vision = {
      ok: true,
      model: v.model ? v.model.provider + '/' + v.model.model : null,
      parsed: decision.reason !== 'nonjson' && decision.reason !== 'empty',
      activity: decision.private ? 'private' : decision.event,
    }
    status.decision = {
      private: decision.private,
      speak: decision.speak,
      isQuestion: decision.isQuestion,
      event: decision.event,
      reason: decision.reason,
    }
    if (idleAsk && !decision.private) {
      // 这一段静止只关心一次：看过之后就记下，模型这次没说也不每 12 秒再追问
      state.idleAsked = true
    }
    if (decision.private) {
      if (idleAsk) state.idleAsked = true
      if (log?.info) log.info('[dsh-dafeiyu-screen-watch] 隐私画面，不开口')
      writeStatus(status)
      return { ok: true, looked: true, spoke: false, reason: 'private', change: cmp }
    }
    const gate = gateSpeech(decision, {
      level: cmp.level,
      now,
      lastSpeakAt: state.lastSpeakAt,
      lastText: state.lastText,
      conf,
      triggerReason,
      companionState,
    })
    status.gate = gate
    if (!gate.speak) {
      writeStatus(status)
      return { ok: true, looked: true, spoke: false, reason: gate.reason, change: cmp, decision }
    }

    if (idleAsk) decision.isQuestion = true

    const spoke = await broadcast(ctx, {
      petId: conf.petId,
      surface: conf.surface,
      text: decision.text,
      durationMs: conf.durationMs,
      anim: conf.anim,
      speak: conf.speak,
    })
    if (!spoke || !spoke.ok) {
      status.broadcast = { ok: false, reason: spoke?.reason }
      if (log?.warn) log.warn('[dsh-dafeiyu-screen-watch] broadcast 失败：' + (spoke?.reason || 'unknown'))
      writeStatus(status)
      return { ok: false, stage: 'broadcast', looked: true, spoke: false, decision, broadcast: spoke }
    }

    state.lastSpeakAt = now
    state.lastText = decision.text
    status.spoke = { text: decision.text, voice: conf.speak, event: decision.event, isQuestion: decision.isQuestion }

    try {
      recordScreenInteraction({
        at: now,
        text: decision.text,
        scene: decision.scene,
        activity: decision.activity,
        event: decision.event,
        app: trigger.toApp || companionState.lastApp || '',
        windowTitle: trigger.toWindowTitle != null ? trigger.toWindowTitle : companionState.lastWindowTitle || '',
        isQuestion: decision.isQuestion,
        speakingMs: conf.speak ? Number(conf.durationMs) || 8000 : 0,
      })
    } catch {}

    if (log?.info) {
      log.info(
        '[dsh-dafeiyu-screen-watch] 已开口（' +
          triggerReason +
          '/' +
          decision.event +
          (decision.isQuestion ? '/发问' : '') +
          (conf.speak ? '/朗读' : '/仅气泡') +
          '）：' +
          decision.text,
      )
    }
    try {
      fs.mkdirSync(configDir(), { recursive: true })
      const saidFile = path.join(configDir(), 'said-log.jsonl')
      fs.appendFileSync(
        saidFile,
        JSON.stringify({ at: new Date(now).toISOString(), text: decision.text, event: decision.event, isQuestion: decision.isQuestion }) + '\n',
      )
      const lines = fs.readFileSync(saidFile, 'utf8').split('\n').filter(Boolean)
      if (lines.length > 50) fs.writeFileSync(saidFile, lines.slice(-50).join('\n') + '\n')
    } catch {}
    try {
      fs.mkdirSync(configDir(), { recursive: true })
      fs.writeFileSync(
        path.join(configDir(), 'last-ok.json'),
        JSON.stringify(
          { at: new Date(now).toISOString(), text: decision.text, event: decision.event, change: cmp.level, triggerReason, model: v.model || null },
          null,
          2,
        ),
      )
    } catch {}
    writeStatus(status)
    return { ok: true, looked: true, spoke: true, text: decision.text, isQuestion: decision.isQuestion, change: cmp, decision, broadcast: spoke }
  } catch (err) {
    if (shot) wipeCaptureTemp(shot)
    if (log?.warn) log.warn('[dsh-dafeiyu-screen-watch] tick 异常：' + (err && err.message ? err.message : err))
    return { ok: false, stage: 'exception', message: err && err.message ? err.message : String(err) }
  } finally {
    if (shot) wipeCaptureTemp(shot)
    if (attach && conf.purgeAttachmentCopy) {
      const r = purge(attach.ref, attach.preexisting)
      if (log?.info && (r === 'error' || r === 'unknown-ref')) {
        log.info('[dsh-dafeiyu-screen-watch] 附件副本清理：' + r)
      }
    }
    busy = false
  }
}

export function _resetBusyForTest() {
  busy = false
}
