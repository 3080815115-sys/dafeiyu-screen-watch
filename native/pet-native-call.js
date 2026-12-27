/**
 * 大肥鱼实时陪伴：桌宠 Electron 窗口原生收音与同窗播音协同模块。
 *
 * 职责：
 * - 轮询 /dafeiyu-call/status 的 micEnabled 开关：麦克风开着时直接在桌宠窗口内打开麦克风收音（与实时陪伴 enabled 无关），麦克风关闭时立即释放所有音轨。
 * - 同窗发声/收音协同：监听 shared-core 的语音播报起止（看屏说话等）与本模块播报通话回复，
 *   播音前立刻暂停收音并清空 pre/utter 缓冲，播完后冷却 1200ms 再恢复收音。
 * - 有效人声编码为 16kHz 单声道 16-bit PCM WAV，POST 到 /dafeiyu-call/turn，收到回复后在桌宠窗口内直接播报并弹气泡。
 *
 * 支持两种加载方式：
 * 1) 经典 <script src="./pet-native-call.js">（index.html 在 renderer.js 之后加载，自动启动）
 * 2) CommonJS require('./pet-native-call.js')（离线单元测试）
 * @module dsh-pet/runtime/electron-helper/pet-native-call
 */
(function initPetNativeCallModule(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (root) {
    root.__dshPetNativeCall = api;
    api.autoStartBrowser();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createModule() {
  'use strict';

  const COOLDOWN_MS = 1200;
  const POLL_MS = 400;
  const STATS_INTERVAL_MS = 15000;
  const TRIGGER_VOICED_MS = 100;
  const MIN_UTTER_MS = 200;
  const END_SILENCE_MS = 750;
  const MAX_UTTER_MS = 15000;
  const PRE_MAX_CHUNKS = 8;

  function rms(buf) {
    if (!buf || !buf.length) return 0;
    let s = 0;
    for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
    return Math.sqrt(s / buf.length);
  }

  function thresholdForNoise(noise) {
    return Math.max(0.0035, Math.min(noise, 0.008) * 2.2);
  }

  /** 将多段 Float32 音频重采样为 16kHz 单声道 16-bit PCM WAV 并转 base64。 */
  function encodeWav(chunks, srcRate) {
    let total = 0;
    for (const c of chunks) total += c.length;
    const merged = new Float32Array(total);
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.length;
    }
    const dstRate = 16000;
    const ratio = (Number(srcRate) || 48000) / dstRate;
    const outLen = Math.max(1, Math.floor(merged.length / ratio));
    const buf = new ArrayBuffer(44 + outLen * 2);
    const v = new DataView(buf);
    const ws = (o, s) => {
      for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
    };
    ws(0, 'RIFF');
    v.setUint32(4, 36 + outLen * 2, true);
    ws(8, 'WAVE');
    ws(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, dstRate, true);
    v.setUint32(28, dstRate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    ws(36, 'data');
    v.setUint32(40, outLen * 2, true);
    for (let i = 0; i < outLen; i++) {
      const idx = i * ratio;
      const i0 = Math.floor(idx);
      const i1 = Math.min(i0 + 1, merged.length - 1);
      const s = merged[i0] + (merged[i1] - merged[i0]) * (idx - i0);
      const x = Math.max(-1, Math.min(1, s));
      v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
    }
    const bytes = new Uint8Array(buf);
    if (typeof btoa === 'function') {
      let bin = '';
      for (let i = 0; i < bytes.length; i += 8192) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
      }
      return btoa(bin);
    }
    return Buffer.from(bytes).toString('base64');
  }

  /**
   * 优先挑选 MacBook 内建麦克风，避开容易断开或无声的手机连续互通麦/虚拟麦。
   * 找不到明确的内建麦时返回 ''（使用系统默认输入）。
   */
  function pickPreferredMicDeviceId(devices) {
    const inputs = (Array.isArray(devices) ? devices : []).filter(
      (d) => d && d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default',
    );
    const builtin = inputs.find((d) =>
      /MacBook.*(麦克风|Microphone)|Built-in|内建麦克风/i.test(String(d.label || '')),
    );
    return builtin ? builtin.deviceId : '';
  }

  /**
   * 创建可注入依赖的原生收音控制器（浏览器/Electron 与离线测试共用同一份状态机）。
   */
  function createNativeCallController(deps) {
    const callOrigin = String(deps.callOrigin || '').replace(/\/$/, '');
    const fetchFn = deps.fetch || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    const nowFn = deps.now || Date.now;
    const ensureMicPermission = deps.ensureMicPermission || (async () => ({ granted: true, status: 'granted' }));
    const mediaDevices = deps.mediaDevices || (typeof navigator !== 'undefined' ? navigator.mediaDevices : null);
    const AudioContextCtor =
      deps.AudioContext ||
      (typeof window !== 'undefined' ? window.AudioContext || window.webkitAudioContext : null);
    const playAudioB64 = deps.playAudioB64 || defaultPlayAudioB64;
    const showBubble = deps.showBubble || (() => {});
    const releaseBubble = deps.releaseBubble || (() => {});
    const subscribeVoiceState = deps.subscribeVoiceState || null;
    const subscribeVoiceUtterance = deps.subscribeVoiceUtterance || null;

    // companionEnabled 在本控制器里表示「此刻应该收音」= 独立麦克风开关开（2026-12-28 起不再要求实时陪伴开）
    let companionEnabled = false;
    let micOffBySwitch = false;
    let permFailedForThisEnable = false;
    let running = false;
    let starting = false;
    let busy = false;
    let petTtsPlaying = false;
    let callAudioPlaying = false;
    let resumeMicAt = 0;
    let turnSeq = 0;

    let stream = null;
    let ac = null;
    let srcNode = null;
    let proc = null;
    let silentDest = null;
    let currentTrack = null;
    let currentMicLabel = '';
    let activeCallStop = null;

    let frameMs = 21.33;
    let noise = 0.001;
    let speaking = false;
    let voicedMs = 0;
    let silenceMs = 0;
    let utter = [];
    let pre = [];
    let utterPeak = 0;
    let framesTotal = 0;
    let nonzeroTotal = 0;
    let winFrames = 0;
    let winNonzero = 0;
    let winMax = 0;

    let pollTimer = null;
    let statsTimer = null;
    let unsubVoiceState = null;
    let unsubVoiceUtt = null;
    let destroyed = false;

    function report(msg) {
      if (!fetchFn || !callOrigin) return;
      try {
        void fetchFn(callOrigin + '/dafeiyu-call/log', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event: 'pet-native: ' + String(msg || '') }),
        }).catch(() => {});
      } catch {}
    }

    function resetUtter() {
      speaking = false;
      voicedMs = 0;
      silenceMs = 0;
      utter = [];
      pre = [];
      utterPeak = 0;
    }

    function onPetAudioStart(source) {
      if (source === 'pet-tts') petTtsPlaying = true;
      else if (source === 'call-reply') callAudioPlaying = true;
      resetUtter();
    }

    function onPetAudioEnd(source) {
      let wasPlaying = false;
      if (source === 'pet-tts') {
        wasPlaying = petTtsPlaying;
        petTtsPlaying = false;
      } else if (source === 'call-reply') {
        wasPlaying = callAudioPlaying;
        callAudioPlaying = false;
      }
      if (wasPlaying) {
        resumeMicAt = Math.max(resumeMicAt, nowFn() + COOLDOWN_MS);
        resetUtter();
      }
    }

    function isMicPaused(now) {
      const t = now === undefined ? nowFn() : now;
      return petTtsPlaying || callAudioPlaying || busy || t < resumeMicAt;
    }

    function defaultPlayAudioB64(b64, contentType) {
      return new Promise((resolve) => {
        if (!b64 || typeof Audio !== 'function') {
          resolve();
          return;
        }
        try {
          const bin = atob(b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const url = URL.createObjectURL(new Blob([bytes], { type: contentType || 'audio/wav' }));
          const audio = new Audio(url);
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            activeCallStop = null;
            try {
              URL.revokeObjectURL(url);
            } catch {}
            resolve();
          };
          activeCallStop = () => {
            try {
              audio.pause();
            } catch {}
            finish();
          };
          audio.onended = finish;
          audio.onpause = finish;
          audio.onerror = finish;
          audio.play().catch(finish);
        } catch {
          resolve();
        }
      });
    }

    async function sendTurn(audioB64) {
      if (!fetchFn || !callOrigin) return null;
      busy = true;
      const seq = ++turnSeq;
      const t0 = nowFn();
      report(
        'turn send b64len=' +
          (audioB64 ? audioB64.length : 0) +
          ' rate=' +
          (ac ? ac.sampleRate : 0) +
          ' mic=' +
          currentMicLabel,
      );
      try {
        const res = await fetchFn(callOrigin + '/dafeiyu-call/turn', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ audio: audioB64 }),
        });
        const txt = await res.text();
        let j = null;
        try {
          j = JSON.parse(txt);
        } catch {
          j = null;
        }
        if (!j) {
          report('turn bad response status=' + res.status);
          return null;
        }
        if (seq !== turnSeq || !running) {
          report('turn reply ignored (stopped)');
          return j;
        }
        if (!j.ok) {
          report('turn failed stage=' + j.stage + ' msg=' + String(j.message || '').slice(0, 100));
          return j;
        }
        if (j.echoIgnored) {
          report('echo ignored');
          return j;
        }
        if (!j.heard) {
          report('turn ok empty heard ms=' + (nowFn() - t0));
          return j;
        }
        report(
          'turn ok heard=' +
            String(j.heard).length +
            ' reply=' +
            String(j.reply || '').length +
            ' audio=' +
            (j.audio ? j.audio.length : 0) +
            ' ms=' +
            (nowFn() - t0),
        );
        const replyText = String(j.reply || '').trim();
        if (replyText) showBubble(replyText, !!j.audio);
        if (j.audio) {
          // 防重复播：/dafeiyu-call/turn 内部调用桌宠 /chat，桌宠会把这句回复写成 say 并自己朗读
          // （voiceEnabled 开启时）。此时本模块不再播响应里的音频，只保留桌宠自己的那一次播音；
          // 播音起止由 subscribeVoiceState / subscribeVoiceUtterance 通知，照样暂停收音、清缓冲、播完冷却 1200ms。
          // 只有桌宠自己不会朗读（voiceEnabled 关闭）时，才由本模块播响应音频。
          const petSpeaks = await petSpeaksChatReply();
          if (petSpeaks) {
            report('reply playback by pet say; skip local replay');
          } else {
            onPetAudioStart('call-reply');
            try {
              await playAudioB64(j.audio, j.audioType || 'audio/wav');
            } finally {
              onPetAudioEnd('call-reply');
              if (replyText) releaseBubble(replyText);
            }
          }
        } else if (j.speakError) {
          report('speak error ' + String(j.speakError).slice(0, 100));
        }
        return j;
      } catch (err) {
        report('turn error ' + (err && err.message ? err.message : String(err)));
        return null;
      } finally {
        busy = false;
      }
    }

    /** 桌宠是否会自己朗读 /chat 的回复：桌宠配置 main.voiceEnabled === true 时会。读不到配置时按当前部署（开启）处理，避免重复播。 */
    async function petSpeaksChatReply() {
      if (!fetchFn || !callOrigin) return true;
      try {
        const res = await fetchFn(callOrigin + '/dsh-pet-7340/config', { cache: 'no-store' });
        if (!res || !res.ok) return true;
        const cfg = await res.json();
        if (!cfg || typeof cfg !== 'object' || !cfg.main || typeof cfg.main !== 'object') return true;
        return cfg.main.voiceEnabled === true;
      } catch {
        return true;
      }
    }

    function onFrame(frame) {
      if (!running) return null;
      const now = nowFn();
      const level = rms(frame);
      framesTotal++;
      winFrames++;
      for (let i = 0; i < frame.length; i += 4) {
        if (frame[i] !== 0) {
          nonzeroTotal++;
          winNonzero++;
          break;
        }
      }
      if (level > winMax) winMax = level;

      if (isMicPaused(now)) {
        resetUtter();
        return null;
      }

      const thr = thresholdForNoise(noise);
      if (!speaking) {
        noise = noise * 0.96 + Math.min(level, 0.02) * 0.04;
        pre.push(frame);
        if (pre.length > PRE_MAX_CHUNKS) pre.shift();
        if (level > thr) {
          voicedMs += frameMs;
          if (level > utterPeak) utterPeak = level;
          if (voicedMs >= TRIGGER_VOICED_MS) {
            speaking = true;
            utter = pre.slice();
            pre = [];
            silenceMs = 0;
          }
        } else {
          voicedMs = 0;
          utterPeak = 0;
        }
        return null;
      }

      utter.push(frame);
      if (level > utterPeak) utterPeak = level;
      if (level > thr * 0.72) {
        silenceMs = 0;
      } else {
        silenceMs += frameMs;
      }
      const totalMs = utter.length * frameMs;
      if (silenceMs >= END_SILENCE_MS || totalMs >= MAX_UTTER_MS) {
        const chunks = utter;
        const peak = utterPeak;
        resetUtter();
        if (totalMs >= MIN_UTTER_MS) {
          const b64 = encodeWav(chunks, ac ? ac.sampleRate : 48000);
          report(
            'utterance send ms=' +
              Math.round(totalMs) +
              ' peak=' +
              peak.toFixed(4) +
              ' thr=' +
              thr.toFixed(4),
          );
          return sendTurn(b64);
        }
      }
      return null;
    }

    function teardownAudio() {
      try {
        if (proc) proc.onaudioprocess = null;
      } catch {}
      try {
        if (proc) proc.disconnect();
      } catch {}
      try {
        if (srcNode) srcNode.disconnect();
      } catch {}
      try {
        if (silentDest) silentDest.disconnect();
      } catch {}
      try {
        if (stream && typeof stream.getTracks === 'function') {
          for (const t of stream.getTracks()) {
            try {
              t.stop();
            } catch {}
          }
        }
      } catch {}
      try {
        if (ac && typeof ac.close === 'function') void ac.close();
      } catch {}
      proc = null;
      srcNode = null;
      silentDest = null;
      stream = null;
      ac = null;
      currentTrack = null;
      currentMicLabel = '';
    }

    async function openMicStream() {
      const base = {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };
      let preferredId = '';
      try {
        if (mediaDevices && typeof mediaDevices.enumerateDevices === 'function') {
          const list = await mediaDevices.enumerateDevices();
          preferredId = pickPreferredMicDeviceId(list);
        }
      } catch {}
      if (preferredId) {
        try {
          return await mediaDevices.getUserMedia({
            audio: Object.assign({ deviceId: { exact: preferredId } }, base),
          });
        } catch (err) {
          report('preferred mic open failed, fallback default: ' + (err && err.message ? err.message : String(err)));
        }
      }
      return await mediaDevices.getUserMedia({ audio: base });
    }

    async function startMic() {
      if (running || starting || destroyed) return true;
      if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function' || !AudioContextCtor) {
        report('mic unavailable in renderer');
        permFailedForThisEnable = true;
        return false;
      }
      starting = true;
      try {
        const perm = await ensureMicPermission();
        if (!perm || !perm.granted) {
          report('mic permission denied status=' + (perm ? perm.status : 'unknown'));
          permFailedForThisEnable = true;
          return false;
        }
        stream = await openMicStream();
        if (!companionEnabled || destroyed) {
          teardownAudio();
          return false;
        }
        ac = new AudioContextCtor();
        if (ac.state === 'suspended' && typeof ac.resume === 'function') {
          try {
            await ac.resume();
          } catch {}
        }
        if (!companionEnabled || destroyed) {
          teardownAudio();
          return false;
        }
        currentTrack = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks()[0] || null : null;
        currentMicLabel = currentTrack ? currentTrack.label || '系统默认麦克风' : '未知麦克风';
        if (currentTrack) {
          currentTrack.onmute = () => report('mic track muted ' + currentMicLabel);
          currentTrack.onunmute = () => report('mic track unmuted ' + currentMicLabel);
          currentTrack.onended = () => report('mic track ended ' + currentMicLabel);
        }
        srcNode = ac.createMediaStreamSource(stream);
        proc = ac.createScriptProcessor(1024, 1, 1);
        frameMs = (1024 / (ac.sampleRate || 48000)) * 1000;
        proc.onaudioprocess = (e) => {
          onFrame(new Float32Array(e.inputBuffer.getChannelData(0)));
        };
        const mute = ac.createGain();
        mute.gain.value = 0;
        srcNode.connect(proc);
        proc.connect(mute);
        mute.connect(ac.destination);
        try {
          if (typeof ac.createMediaStreamDestination === 'function') {
            silentDest = ac.createMediaStreamDestination();
            proc.connect(silentDest);
          }
        } catch {
          silentDest = null;
        }
        running = true;
        noise = 0.001;
        framesTotal = 0;
        nonzeroTotal = 0;
        winFrames = 0;
        winNonzero = 0;
        winMax = 0;
        resetUtter();
        report(
          'started mic=' +
            currentMicLabel +
            ' rate=' +
            (ac.sampleRate || 0) +
            ' ac=' +
            (ac.state || '') +
            ' perm=' +
            (perm.status || 'granted'),
        );
        if (statsTimer) clearInterval(statsTimer);
        statsTimer = setInterval(() => {
          if (!running) return;
          report(
            'stats frames=' +
              winFrames +
              ' nonzero=' +
              winNonzero +
              ' maxRms=' +
              winMax.toFixed(4) +
              ' thr=' +
              thresholdForNoise(noise).toFixed(4) +
              ' paused=' +
              (isMicPaused() ? 1 : 0) +
              ' mic=' +
              currentMicLabel,
          );
          winFrames = 0;
          winNonzero = 0;
          winMax = 0;
        }, STATS_INTERVAL_MS);
        return true;
      } catch (err) {
        report('startMic failed ' + (err && err.name ? err.name + ' ' : '') + (err && err.message ? err.message : String(err)));
        teardownAudio();
        permFailedForThisEnable = true;
        return false;
      } finally {
        starting = false;
      }
    }

    function stopMic(reason) {
      turnSeq++;
      const wasActive = running || !!stream || !!ac || callAudioPlaying;
      running = false;
      busy = false;
      if (activeCallStop) {
        try {
          activeCallStop();
        } catch {}
        activeCallStop = null;
      }
      callAudioPlaying = false;
      if (statsTimer) {
        clearInterval(statsTimer);
        statsTimer = null;
      }
      resetUtter();
      teardownAudio();
      if (wasActive) {
        report('stopped reason=' + (reason || 'disabled') + ' frames=' + framesTotal + ' nonzero=' + nonzeroTotal);
      }
    }

    async function syncEnabled(nextEnabled, offReason) {
      const want = nextEnabled === true;
      if (want === companionEnabled) {
        if (want && !running && !starting && !permFailedForThisEnable) {
          await startMic();
        }
        return;
      }
      companionEnabled = want;
      if (want) {
        permFailedForThisEnable = false;
        await startMic();
      } else {
        permFailedForThisEnable = false;
        stopMic(offReason || 'companion-off');
      }
    }

    async function pollOnce() {
      if (destroyed || !fetchFn || !callOrigin) return;
      try {
        const res = await fetchFn(callOrigin + '/dafeiyu-call/status', { cache: 'no-store' });
        if (!res.ok) return;
        const j = await res.json();
        if (!j || j.ok !== true) return;
        // 2026-12-28：原生收音只跟独立麦克风开关走。实时陪伴关掉、但麦克风没关时继续听；只有麦克风关掉才释放音轨与 AudioContext。
        // j.enabled（实时陪伴 / 看屏）不再决定是否收音。
        const micOn = j.micEnabled !== false && !(j.state && typeof j.state === 'object' && j.state.micEnabled === false);
        micOffBySwitch = !micOn;
        await syncEnabled(micOn, 'mic-off');
      } catch {}
    }

    function attachVoiceHooks() {
      if (subscribeVoiceState && !unsubVoiceState) {
        unsubVoiceState = subscribeVoiceState((st) => {
          if (st === 'ready') {
            onPetAudioStart('pet-tts');
          } else if (petTtsPlaying && (st === 'idle' || st === 'failed')) {
            onPetAudioEnd('pet-tts');
          }
        });
      }
      if (subscribeVoiceUtterance && !unsubVoiceUtt) {
        unsubVoiceUtt = subscribeVoiceUtterance((ev) => {
          if (ev && ev.kind === 'end' && petTtsPlaying) {
            onPetAudioEnd('pet-tts');
          }
        });
      }
    }

    function startPolling() {
      attachVoiceHooks();
      void pollOnce();
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(() => {
        void pollOnce();
      }, POLL_MS);
    }

    function destroy() {
      destroyed = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (unsubVoiceState) {
        try {
          unsubVoiceState();
        } catch {}
        unsubVoiceState = null;
      }
      if (unsubVoiceUtt) {
        try {
          unsubVoiceUtt();
        } catch {}
        unsubVoiceUtt = null;
      }
      stopMic('destroy');
    }

    return {
      startPolling,
      pollOnce,
      syncEnabled,
      startMic,
      stopMic,
      onFrame,
      onPetAudioStart,
      onPetAudioEnd,
      isMicPaused,
      destroy,
      getState: () => ({
        companionEnabled,
        micOffBySwitch,
        running,
        busy,
        petTtsPlaying,
        callAudioPlaying,
        resumeMicAt,
        currentMicLabel,
        speaking,
        utterLen: utter.length,
        preLen: pre.length,
      }),
    };
  }

  function autoStartBrowser() {
    if (typeof window === 'undefined' || typeof CONFIG === 'undefined') return;
    // 只在主宠物窗口（petIndex === 0）启用原生收音，避免多宠窗口抢麦
    if (Number(CONFIG.petIndex || 0) !== 0) return;
    let callOrigin = '';
    try {
      callOrigin = new URL(CONFIG.configUrl).origin;
    } catch {
      return;
    }
    const shared = window.PetShared || null;
    const ctrl = createNativeCallController({
      callOrigin,
      ensureMicPermission: async () => {
        if (window.petBridge && typeof window.petBridge.ensureMicPermission === 'function') {
          return await window.petBridge.ensureMicPermission();
        }
        return { granted: true, status: 'unknown' };
      },
      subscribeVoiceState: shared && typeof shared.subscribeVoiceState === 'function' ? shared.subscribeVoiceState : null,
      subscribeVoiceUtterance:
        shared && typeof shared.subscribeVoiceUtterance === 'function' ? shared.subscribeVoiceUtterance : null,
      showBubble: (text, hasAudio) => {
        if (typeof sprites === 'undefined' || !Array.isArray(sprites)) return;
        const dur = Math.max(8000, Math.min(25000, String(text || '').length * 350));
        for (const s of sprites) {
          if (s && typeof s.showWhisper === 'function') {
            s.showWhisper(text, undefined, undefined, dur, true);
            if (hasAudio && typeof s.applyWhisperHold === 'function') s.applyWhisperHold('hold');
          }
        }
      },
      releaseBubble: (text) => {
        if (typeof sprites === 'undefined' || !Array.isArray(sprites)) return;
        for (const s of sprites) {
          if (s && s.whisperText === text && typeof s.applyWhisperHold === 'function') {
            s.applyWhisperHold('release');
          }
        }
      },
    });
    window.__dshPetNativeCallController = ctrl;
    window.addEventListener('beforeunload', () => ctrl.destroy());
    ctrl.startPolling();
  }

  return {
    COOLDOWN_MS,
    rms,
    thresholdForNoise,
    encodeWav,
    pickPreferredMicDeviceId,
    createNativeCallController,
    autoStartBrowser,
  };
});
