/**
 * 视觉模型回复的解析、隐私拦截、实时陪伴好奇提问策略与开口节奏判断（纯函数，无副作用）。
 */
import { formatCompanionContextForScreen } from './companion-state.js'

const PRIVATE_RE =
  /PRIVATE|密码|口令|验证码|登录框|登录|sign[ -]?in|log[ -]?in|password|passcode|otp|2fa|银行|网银|支付宝|微信支付|转账|付款|支付|信用卡|卡号|私聊|聊天记录|身份证|证件号/i

const SECRET_TEXT_RE = /验证码|\b\d{6}\b|密码|sk-[A-Za-z0-9]{10,}|Bearer\s+[A-Za-z0-9._-]{10,}/i
const REFUSAL_RE = /无法识别|不能看|抱歉我无法|隐私画面|不方便|我先闭嘴/i
const QUESTION_RE = /[？?]|干嘛|干啥|做什么|弄啥|玩啥|看啥|怎么换|切到|准备.*吗|在聊啥|这是啥|怎么了/

export function looksLikeQuestion(text) {
  return QUESTION_RE.test(String(text || ''))
}

function cleanText(s, maxChars) {
  let t = String(s || '')
    .replace(/\s+/g, ' ')
    .replace(/^[「『"'`]+|[」』"'`]+$/g, '')
    .trim()
  if (t.length > maxChars) t = t.slice(0, maxChars)
  return t
}

function extractJson(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const cand = fence ? fence[1].trim() : s
  const a = cand.indexOf('{')
  const b = cand.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  try {
    return JSON.parse(cand.slice(a, b + 1))
  } catch {
    return null
  }
}

export function parseModelReply(raw, { maxChars = 40 } = {}) {
  const s = String(raw || '').trim()
  if (!s) return { private: false, speak: false, isQuestion: false, activity: '', event: 'other', scene: '', text: '', reason: 'empty' }
  const o = extractJson(s)
  if (!o) {
    if (PRIVATE_RE.test(s) || REFUSAL_RE.test(s)) {
      return { private: true, speak: false, isQuestion: false, activity: '', event: 'private', scene: '', text: '', reason: 'private-nonjson' }
    }
    return { private: false, speak: false, isQuestion: false, activity: '', event: 'other', scene: '', text: '', reason: 'nonjson' }
  }
  const scene = String(o.scene || '').trim()
  const activity = String(o.activity || '').trim().slice(0, 60)
  const event = String(o.event || 'other').toLowerCase()
  const text = cleanText(o.text, maxChars)
  const isPrivate = o.private === true || event === 'private' || PRIVATE_RE.test(scene)
  if (isPrivate) return { private: true, speak: false, isQuestion: false, activity: '', event: 'private', scene: '', text: '', reason: 'private' }
  const wantsSpeak = o.speak === true || o.speak === 'true'
  if (!wantsSpeak || !text) {
    return { private: false, speak: false, isQuestion: false, activity, event, scene, text: '', reason: wantsSpeak ? 'empty-text' : 'model-silent' }
  }
  if (SECRET_TEXT_RE.test(text) || REFUSAL_RE.test(text)) {
    return { private: false, speak: false, isQuestion: false, activity, event, scene, text: '', reason: 'text-filtered' }
  }
  const isQuestion = o.isQuestion === true || o.isQuestion === 'true' || looksLikeQuestion(text)
  return { private: false, speak: true, isQuestion, activity, event, scene, text, reason: 'ok' }
}

/** 这一拍要不要把当前帧交给看图模型。 */
export function shouldLook({ level, now, lastLookAt, conf, triggerReason = 'periodic', companionState = null }) {
  const since = now - (lastLookAt || 0)
  const awaitingWindowMs = (Number(conf.awaitingReplyWindowSec) || 45) * 1000
  const awaiting = !!(
    companionState &&
    companionState.awaitingReply &&
    companionState.lastQuestionAt &&
    now - companionState.lastQuestionAt < awaitingWindowMs
  )

  // 用户解释后重新开始操作：回归问候不受大变化冷却 / 平静巡看间隔 / 等待回答限制
  if (triggerReason === 'work_resumed') return { look: true, reason: 'work-resumed' }
  // 重开后的第一眼：不受基线 / 冷却 / 等待回答限制
  if (triggerReason === 'startup_greeting') return { look: true, reason: 'startup-greeting' }

  if (triggerReason === 'app_switch') {
    if (awaiting && now - companionState.lastQuestionAt < 15_000) {
      return { look: false, reason: 'awaiting-reply-fresh' }
    }
    const cd = (Number(conf.appSwitchLookCooldownSec) || 10) * 1000
    if (lastLookAt && since < cd) return { look: false, reason: 'switch-cooldown' }
    return { look: true, reason: 'app-switch' }
  }

  if (level === 'first') return { look: false, reason: 'baseline' }
  if (awaiting) return { look: false, reason: 'awaiting-reply' }

  if (level === 'big') {
    if (lastLookAt && since < (Number(conf.bigLookCooldownSec) || 20) * 1000) return { look: false, reason: 'big-cooldown' }
    return { look: true, reason: 'big-change' }
  }
  if (lastLookAt && since < (Number(conf.calmLookIntervalSec) || 180) * 1000) return { look: false, reason: 'calm-wait' }
  return { look: true, reason: 'calm-periodic' }
}

/** 结合画面变化、切程序触发、提问等待期与节奏限制决定最终是否开口。 */
export function gateSpeech(decision, { level, now, lastSpeakAt, lastText, conf, triggerReason = 'periodic', companionState = null }) {
  if (!decision || decision.private) return { speak: false, reason: decision?.private ? 'private' : 'no-decision' }
  if (!decision.speak) return { speak: false, reason: decision.reason || 'model-silent' }

  const awaitingWindowMs = (Number(conf.awaitingReplyWindowSec) || 45) * 1000
  const awaiting = !!(
    companionState &&
    companionState.awaitingReply &&
    companionState.lastQuestionAt &&
    now - companionState.lastQuestionAt < awaitingWindowMs
  )
  if (awaiting && triggerReason !== 'app_switch' && triggerReason !== 'work_resumed' && triggerReason !== 'startup_greeting') {
    return { speak: false, reason: 'awaiting-reply' }
  }

  const since = now - (lastSpeakAt || 0)
  if (triggerReason === 'app_switch') {
    const gapSwitch = (Number(conf.minSpeakGapSwitchSec) || 12) * 1000
    if (lastSpeakAt && since < gapSwitch) return { speak: false, reason: 'gap-switch' }
  } else if (triggerReason === 'idle_unchanged') {
    // 连续无变化的关心：前面已经保证这一段静止只问一次，不再受平静开口 240s 间隔限制
  } else if (triggerReason === 'work_resumed') {
    // 回归问候：一次性触发，不受普通开口间隔（大变化 / 平静）限制；重复同一句仍由下面的 dup-text 拦
  } else if (triggerReason === 'startup_greeting') {
    // 重开后的第一声招呼：一次性触发，不受普通开口间隔限制；重复同一句仍由下面的 dup-text 拦
  } else if (level === 'big') {
    const gapBig = (Number(conf.minSpeakGapBigSec) || 25) * 1000
    if (lastSpeakAt && since < gapBig) return { speak: false, reason: 'gap-big' }
  } else {
    const gapSmall = (Number(conf.minSpeakGapSmallSec) || 240) * 1000
    if (lastSpeakAt && since < gapSmall) return { speak: false, reason: 'gap-small' }
  }

  if (lastText && decision.text === lastText) return { speak: false, reason: 'dup-text' }
  return { speak: true, reason: 'ok' }
}

/** 组装给看图模型的提示词。 */
export function buildPrompt(basePrompt, { level, secondsSinceSpeak, lastText, trigger = null, companionState = null, recentDialogue = [] } = {}) {
  const isSwitch = trigger && trigger.reason === 'app_switch'
  let triggerBlock = ''
  if (isSwitch) {
    const fromLabel = trigger.fromApp || '上一个程序'
    const toLabel = (trigger.toApp || '新程序') + (trigger.toWindowTitle ? '（窗口：' + trigger.toWindowTitle + '）' : '')
    triggerBlock =
      '【触发原因：用户刚切换了程序】用户刚从「' +
      fromLabel +
      '」切到了「' +
      toLabel +
      '」。就像真坐在他旁边陪他工作/打游戏一样，如果你好奇他准备干嘛、换这个干什么，或者看不懂新画面，就自然好奇地开口问他一句（比如「咦怎么切到这个啦」「准备玩这个吗」「在弄啥呢」），口语短句、称呼用户、别机械报幕；他可以直接张嘴回你。'
  } else if (trigger && trigger.reason === 'idle_unchanged') {
    const n = Number(trigger.unchangedStreak) || 4
    triggerBlock =
      '【触发原因：屏幕已经连续 ' +
      n +
      ' 次截屏完全没动静了（idle_unchanged）】画面和之前好几张一模一样，一直没有变化。用户可能走开了、发呆了，或者忙别的去了。请用大肥鱼平时跟用户说话的口吻，自然、轻松、带点好奇或小撒娇地关心问一句，比如「用户干嘛去啦？咋没动静了呢」「人呢～屏幕半天没动啦」，简短口语、称呼用户。每次换个说法，不要机械复读同一句，也不要催他做事。这一句要把 speak 设为 true、isQuestion 设为 true。只有画面是隐私内容时才不开口。'
  } else if (trigger && trigger.reason === 'work_resumed') {
    triggerBlock =
      '【触发原因：用户重新开始操作电脑了（work_resumed）】刚才屏幕一直没动静，你关心问过用户，用户已经开口解释了原因，之后你一直安静等他。现在画面又有动静了' +
      (trigger.resumedBy === 'app_switch' ? '，他还切换了窗口' : '') +
      '，说明他回来继续干活或玩了。请用大肥鱼平时跟用户说话的口吻，称呼用户，自然顺口地接一句回归问候，比如「回来啦」「忙完回来啦，继续干活呀」「回来啦用户，接着弄吧」，要结合眼前画面和刚才的对话来说，每次换个说法，不要机械复读，也不要再问「干嘛去了」「去哪了」。这句只说一次。这一句要把 speak 设为 true、isQuestion 设为 false。只有画面是隐私内容时才不开口。'
  } else if (trigger && trigger.reason === 'startup_greeting') {
    triggerBlock =
      '【触发原因：用户刚刚重新打开了 DeepSeek Harness，实时陪伴在他退出前一直开着（startup_greeting）】你刚重新启动，第一眼看到用户的屏幕。请先看懂用户现在屏幕上在做什么，再用大肥鱼平时跟用户说话的口吻，称呼用户，自然地跟用户打一声招呼，可以结合眼前画面顺口接一句，比如「用户我回来啦，你在弄这个呀」「回来咯～用户在忙什么呢」。简短口语，每次换个说法，不要机械复读，也不要问「干嘛去了」「去哪了」。这句只说一次。这一句要把 speak 设为 true、isQuestion 设为 false。只有画面是隐私内容时才不开口。'
  } else if (level === 'big') {
    triggerBlock =
      '【触发原因：画面明显变化】和上一张相比画面变化很大。先看懂现在在干嘛；如果你还不清楚用户在做什么、或者画面跳去了和刚才不一样的新内容，可以自然好奇地问一句。'
  } else {
    triggerBlock =
      '【触发原因：定时巡看】画面和上一张差不多。如果用户已经告诉你他在做什么，就安静陪着（speak=false），不要重复傻问「在干嘛」；只有确实看不懂他在干嘛、或者有值得自然接一句的话时才开口。'
  }

  const companionText = formatCompanionContextForScreen(companionState)
  const dialogueBlock =
    Array.isArray(recentDialogue) && recentDialogue.length
      ? '\n\n【最近共用对话（桌宠/语音/QQ）】\n' + recentDialogue.map((l) => '- ' + l).join('\n')
      : ''

  const since = secondsSinceSpeak == null ? '还没有开过口' : '距上次开口约 ' + Math.round(secondsSinceSpeak) + ' 秒'

  return (
    String(basePrompt || '') +
    '\n\n' +
    triggerBlock +
    (companionText ? '\n\n【实时陪伴当前认知】\n' + companionText : '') +
    dialogueBlock +
    '\n\n陪伴规则：\n' +
    '1. 用户开着实时语音陪伴，你问完他会直接张嘴回答你，所以好奇的时候就自然问出来，像真人在旁边陪他。\n' +
    '2. 如果「当前认知」里用户已经口述告诉你他在做什么，而且画面还是同一件事，不要重复傻问「在干嘛」，保持安静或顺着话题轻松聊一句。\n' +
    '3. 如果他刚切了新程序/新游戏，或者画面出现你没见过、还不理解的新东西，优先好奇地问一句，并把 isQuestion 设为 true。\n' +
    since +
    (lastText ? '。上次说的是：「' + lastText + '」，不要重复同样的话' : '') +
    '\n只输出一行 JSON，不要 markdown，不要解释，格式：' +
    '{"scene":"画面是什么，简短","activity":"你判断用户现在在做什么，简短","event":"game|work|video|browse|chat|private|other","private":false,"speak":true或false,"isQuestion":true或false,"text":"要说的一句话，不超过40字；不说时留空"}' +
    '\n隐私规则：画面里出现登录框、密码、验证码、银行、支付、转账，或明显的私人聊天内容时，private=true，speak=false，text 留空，scene 和 activity 也不要描述这些内容。任何情况下都不要在 text 里写出密码、验证码或聊天原文。'
  )
}
