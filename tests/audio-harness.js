const fs = require("fs");
const vm = require("vm");

const source = fs.readFileSync(require.resolve("../src/audio-capture"), "utf8");

function makeHarness(responses, browser = false) {
  let now = 0;
  let nextTimer = 1;
  const timers = new Map();
  const messages = [];
  const posted = [];
  const listeners = {};
  const video = { currentTime: 1, paused: false,
    addEventListener(type, listener) { listeners[type] = listener; }, removeEventListener() {} };
  const segments = [];
  const player = {};
  let captionMutation;
  let playerMutation;
  const context = {
    location: { href: "https://www.youtube.com/watch?v=video-a" },
    document: { querySelector(selector) { return selector === "video" ? video : player; }, querySelectorAll() { return segments; } },
    addEventListener(type, listener) { listeners[type] = listener; },
    requestAnimationFrame(callback) { callback(); },
    MutationObserver: class MutationObserver {
      constructor(callback) { this.callback = callback; }
      disconnect() {
        if (captionMutation === this.callback) captionMutation = null;
        if (playerMutation === this.callback) playerMutation = null;
      }
      observe(target, options) {
        if (options.attributeFilter) playerMutation = this.callback;
        else captionMutation = this.callback;
      }
    },
    URL,
    Float32Array,
    ArrayBuffer,
    Promise,
    console,
    postMessage(message) { posted.push(message); },
    setTimeout(callback, delay) {
      const id = nextTimer++;
      timers.set(id, { at: now + (delay || 0), callback });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    UncensoredTimedText: require("../src/timedtext"),
    UncensoredRules: {
      CENSORED_TOKEN: "[__]",
      CENSORED_TOKEN_REGEX: /\[\s*__\s*\]/,
      ALLOWED_WORDS: ["fuck", "shit"],
      applyDeterministicRules() { return { replacements: [] }; },
      formatWordCase(word) { return word; }
    }
  };
  let scoreText;
  function textWorker(score) {
    context.UncensoredTextModel = require("../src/text-model");
    scoreText = score;
  }
  context.chrome = { runtime: {
    sendMessage(message, callback) {
      messages.push(message);
      if (message.type === "loadTextModel") return callback({ ok: true, win: 12, models: 2 });
      if (message.type === "scoreText") return scoreText(message.data, callback);
      if (message.type === "recordSpeed") { callback({ ok: true }); return; }
      if (message.type === "preload") {
        callback({ ok: true, ready: true, acousticHead: "loaded" });
        return;
      }
      if (typeof responses === "function") return responses(message.data, callback);
      const response = responses.shift();
      if (response) response(callback, context);
    }
  } };
  if (browser) context.browser = { runtime: {
    sendMessage(message) { return new Promise((resolve) => context.chrome.runtime.sendMessage(message, resolve)); }
  } };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: "audio-capture.js" });

  async function flush() {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  }
  function runDue() {
    let ran = false;
    for (;;) {
      const due = Array.from(timers.entries())
        .filter(([, timer]) => timer.at <= now)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      due[1].callback();
      ran = true;
    }
    return ran;
  }
  async function settle() {
    for (let i = 0; i < 12; i += 1) {
      await flush();
      if (!runDue()) break;
    }
    await flush();
  }
  async function advance(ms) {
    now += ms;
    await settle();
  }
  function addAudio(duration = 3) {
    context.UncensoredAudioInference.mediaAudio.segments.push({
      startTime: 0, endTime: duration,
      buffer: {
        sampleRate: 16000, length: duration * 16000, numberOfChannels: 1, duration,
        getChannelData() { return new Float32Array(duration * 16000); }
      }
    });
  }
  function token(index, eventIndex = index, timeSeconds = 1) {
    return { tokenIndex: index, eventIndex, eventTokenIndex: index, timeSeconds,
      context: "say [__] now", candidates: ["fuck"] };
  }
  function start(tokens, trackId = "track-a", videoId = "video-a", rulesEnabled = false, duration = 3, extra = {}) {
    context.UncensoredAudioInference.setOptions(Object.assign({
      rulesEnabled, whisperEnabled: true, audioEnabled: true, videoId
    }, extra));
    addAudio(duration);
    context.UncensoredAudioInference.rememberTimedTextData(
      { tokens, timeline: [] }, trackId, videoId
    );
  }
  function notifyCaptionMutation() {
    if (captionMutation) captionMutation([{ target: { nodeType: 1, closest: () => true } }]);
  }
  function renderCaption(textContent) {
    segments.splice(0, segments.length, { textContent });
    notifyCaptionMutation();
    return segments[0].textContent;
  }
  return { context, messages, posted, listeners, advance, start, token, addAudio, video, segments, textWorker,
    renderCaption, notifyCaptionMutation, notifyPlayerClass() { playerMutation?.(); },
    audio: context.UncensoredAudioInference };
}

module.exports = { makeHarness };
