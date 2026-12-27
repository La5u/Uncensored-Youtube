const assert = require("assert");
const fs = require("fs");
const vm = require("vm");

const source = fs.readFileSync(require.resolve("../src/audio-capture"), "utf8");

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function makeHarness(decode = () => Promise.resolve({ duration: 10 })) {
  const calls = [];
  const timers = new Map();
  const listeners = {};
  let nextTimer = 0;
  const video = {
    currentTime: 0,
    addEventListener(type, listener) { listeners[type] = listener; },
    removeEventListener(type) { delete listeners[type]; }
  };
  const context = {
    location: { href: "https://www.youtube.com/watch?v=test" },
    document: {
      querySelector(selector) { return selector === "video" ? video : null; },
      querySelectorAll() { return []; }
    },
    addEventListener(type, listener) { listeners[type] = listener; },
    requestAnimationFrame(callback) { callback(); },
    setTimeout(callback, delay) {
      const id = ++nextTimer;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    chrome: { runtime: { sendMessage(message, callback) { callback({ ready: true }); } } },
    AudioContext: class AudioContext {
      decodeAudioData(buffer) {
        calls.push(new Uint8Array(buffer)[0]);
        return decode(calls.length);
      }
      close() { return Promise.resolve(); }
    },
    URL, ArrayBuffer, Float32Array, console,
    UncensoredRules: {
      CENSORED_TOKEN_REGEX: /\[__\]/,
      ALLOWED_WORDS: [],
      applyDeterministicRules() { return { replacements: [] }; },
      formatWordCase(word) { return word; }
    }
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: "audio-capture.js" });
  const audio = context.UncensoredAudioInference;
  async function flush() {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  }
  async function runQueue() {
    for (let i = 0; i < 20; i += 1) {
      await flush();
      const due = Array.from(timers.entries()).find(([, timer]) => timer.delay === 0);
      if (!due) return;
      timers.delete(due[0]);
      due[1].callback();
    }
    throw new Error("Mock queue did not settle");
  }
  function send(startMs, id = 1) {
    return audio.setSabrAudioData({
      buffer: new Uint8Array([id]).buffer, startMs, durationMs: 10000
    });
  }
  function track(timeSeconds, trackId = "track-a", extra = {}) {
    audio.rememberTimedTextData({
      tokens: [Object.assign({ tokenIndex: 0, timeSeconds, context: "say [__] now" }, extra)],
      timeline: []
    }, trackId);
  }
  return { audio, context, calls, timers, listeners, video, flush, runQueue, send, track };
}

async function timeoutAndModeRecovery() {
  const h = makeHarness((count) => count === 1 ? new Promise(() => {}) : Promise.resolve({ duration: 10 }));
  h.track(5);
  const first = h.send(0);
  await h.flush();
  const timeout = Array.from(h.timers.values()).find((timer) => timer.delay === 15000);
  assert.ok(timeout);
  timeout.callback();
  await first;
  await h.send(0);
  assert.strictEqual(h.calls.length, 2, "failed decode must be replayable");
  h.audio.setOptions({ rulesEnabled: false, whisperEnabled: false });
  h.track(5);
  h.audio.setOptions({ rulesEnabled: false, whisperEnabled: true });
  await h.send(0);
  assert.strictEqual(h.calls.length, 3, "disabling audio releases retained dedup");
  await h.send(100000);
  assert.strictEqual(h.calls.length, 3, "unneeded encoded audio is ignored");
}

async function staleNavigationQueue() {
  const old = deferred();
  const fresh = deferred();
  const h = makeHarness((count) => count === 1 ? old.promise : fresh.promise);
  h.track(29);
  h.send(0, 1);
  await h.flush();
  h.send(10000, 2);
  h.send(20000, 3);
  const oldQueue = h.send(30000, 4);
  h.context.location.href = "https://www.youtube.com/watch?v=new";
  h.listeners["yt-navigate-finish"]();
  h.track(15);
  const newQueue = h.send(10000, 5);
  assert.deepStrictEqual(h.calls, [1], "decode remains serial across navigation");
  old.resolve({ duration: 10 });
  await oldQueue;
  await h.flush();
  assert.deepStrictEqual(h.calls, [1, 5], "queued old-video segments must not decode");
  assert.strictEqual(h.audio.mediaAudio.segments.length, 0, "old PCM is discarded");
  const duplicate = h.send(10000, 6);
  fresh.resolve({ duration: 10 });
  await newQueue;
  await duplicate;
  assert.deepStrictEqual(h.calls, [1, 5], "stale skips must not release new-video reservations");
  assert.strictEqual(h.audio.mediaAudio.segments.length, 1);
  assert.strictEqual(h.audio.mediaAudio.videoId, "new");
}

async function queuedNeedChanges() {
  for (const change of ["track", "seek", "mode"]) {
    const first = deferred();
    const h = makeHarness(() => first.promise);
    h.audio.setOptions({ rulesEnabled: false });
    h.track(12, "track-a", { deterministicWord: "fuck" });
    h.send(0);
    await h.flush();
    const queued = h.send(10000);
    if (change === "track") h.track(100, "track-b");
    if (change === "seek") {
      h.video.currentTime = 100;
      h.listeners.seeking();
    }
    if (change === "mode") h.audio.setOptions({ rulesEnabled: true });
    first.resolve({ duration: 10 });
    await queued;
    assert.strictEqual(h.calls.length, 1, `${change}: queued audio must recheck current need`);
    assert.strictEqual(h.audio.mediaAudio.segments.length, 0, `${change}: unneeded PCM is evicted`);
    h.video.currentTime = 0;
    h.track(12, "track-c");
    await h.send(10000);
    assert.strictEqual(h.calls.length, 2, `${change}: skipped reservation must be replayable`);
  }
}

async function contextTimeNeedChanges() {
  for (const change of ["navigation", "track"]) {
    const h = makeHarness();
    h.track(5);
    const AudioContext = h.context.AudioContext;
    h.context.AudioContext = class extends AudioContext {
      constructor() {
        super();
        if (change === "track") h.track(100, "track-b");
        else {
          h.context.location.href = "https://www.youtube.com/watch?v=new";
          h.listeners["yt-navigate-finish"]();
        }
      }
    };
    await h.send(0);
    assert.strictEqual(h.calls.length, 0, `${change}: recheck immediately before decodeAudioData`);
  }
}

async function retainedAndInflightDedup() {
  const decode = deferred();
  const h = makeHarness(() => decode.promise);
  h.track(5);
  const first = h.send(0);
  await h.flush();
  h.track(5);
  h.listeners.seeking();
  h.audio.setOptions({ whisperEnabled: false });
  h.audio.setOptions({ whisperEnabled: true });
  const duplicate = h.send(0);
  decode.resolve({ duration: 10 });
  await first;
  await duplicate;
  await h.send(0);
  assert.strictEqual(h.calls.length, 1, "in-flight and retained duplicates decode only once");
  h.track(5);
  h.listeners.seeking();
  await h.send(0);
  assert.strictEqual(h.calls.length, 1, "seek must not discard retained dedup ownership");
}

async function evictionReplay() {
  for (const change of ["track", "mode"]) {
    const h = makeHarness();
    h.track(5);
    await h.send(0);
    assert.strictEqual(h.audio.mediaAudio.segments.length, 1);
    if (change === "track") h.track(100);
    else h.audio.rememberTimedTextData({ tokens: [
      { tokenIndex: 0, timeSeconds: 5, context: "say [__] now", deterministicWord: "fuck" },
      { tokenIndex: 1, timeSeconds: 100, context: "later [__] now" }
    ], timeline: [] }, "track-a");
    await h.runQueue();
    assert.strictEqual(h.audio.mediaAudio.segments.length, 0, `${change}: old PCM must be evicted`);
    if (change === "track") h.track(5, "track-b");
    else h.audio.setOptions({ whisperFirst: true });
    assert.strictEqual(h.audio.pendingTokenValues().length, change === "track" ? 1 : 2);
    await h.send(0);
    assert.strictEqual(h.calls.length, 2, `${change}: newly eligible audio must decode again`);
    assert.strictEqual(h.audio.mediaAudio.segments.length, 1);
    await h.send(0);
    assert.strictEqual(h.calls.length, 2, `${change}: replayed PCM remains deduplicated`);
  }
}

async function beforeCaptions() {
  const h = makeHarness();
  for (let i = 0; i < 360; i++) {
    h.video.currentTime = i * 10;
    await h.send(i * 10000, i);
  }
  assert.strictEqual(h.calls.length, 0, "an hour without captions decodes nothing");
  assert.strictEqual(h.audio.mediaAudio.segments.length, 0);
  await h.send(3590000, 1);
  h.track(3591);
  await h.runQueue();
  assert.deepStrictEqual(h.calls, [358 % 256, 1], "keep the lead-in, deduplicate a repeated segment");

  for (const change of ["disable", "navigate", "clean"]) {
    const old = makeHarness();
    await old.send(0);
    if (change === "disable") {
      old.audio.setOptions({ audioEnabled: false });
      old.audio.setOptions({ audioEnabled: true });
    } else if (change === "navigate") {
      old.context.location.href = "https://www.youtube.com/watch?v=new";
      old.listeners["yt-navigate-finish"]();
    } else old.audio.rememberTimedTextData({ tokens: [], timeline: [] }, "track-b");
    old.track(5);
    await old.runQueue();
    assert.deepStrictEqual(old.calls, [], change + " discards pre-track audio");
    await old.send(0, 2);
    assert.deepStrictEqual(old.calls, [2], "eviction must allow replay");
  }
}

async function boundedPrefetch() {
  const duration = makeHarness();
  for (let i = 29; i >= 0; i--) await duration.send(i * 10000, i);
  duration.track(185);
  await duration.audio.setSabrAudioData(null);
  assert.deepStrictEqual(duration.calls, [15, 16, 17], "keep the nearest three minutes of prefetch");

  const bytes = makeHarness();
  for (let i = 0; i < 12; i++) {
    const buffer = new ArrayBuffer(1024 * 1024);
    new Uint8Array(buffer)[0] = i;
    await bytes.audio.setSabrAudioData({ buffer, startMs: i * 1000, durationMs: 1000 });
  }
  bytes.track(11);
  await bytes.audio.setSabrAudioData(null); // Wait for the entire serialized decode queue.
  assert.deepStrictEqual(bytes.calls, [0, 1, 2, 3, 4, 5, 6, 7], "cap prefetch at 8 MiB");

  const count = makeHarness();
  for (let i = 0; i < 200; i++) {
    await count.audio.setSabrAudioData({ buffer: new ArrayBuffer(1), startMs: i, durationMs: null });
  }
  count.track(1);
  await count.send(10000);
  assert.strictEqual(count.calls.length, 128, "unknown durations still have a hard segment cap");
}

async function adPlayback() {
  for (const captionsFirst of [true, false]) {
    const h = makeHarness();
    h.video.closest = selector => selector.includes(".ad-showing") ? {} : null;
    h.video.currentTime = 74;
    if (captionsFirst) h.track(2);
    await h.send(0, 5);
    if (!captionsFirst) h.track(2);
    await h.audio.setSabrAudioData(null);
    assert.deepStrictEqual(h.calls, [5], "a long pre-roll must not expire prefetched content");
  }

  const h = makeHarness();
  h.video.currentTime = 41;
  h.track(2);
  h.listeners.timeupdate({ type: "timeupdate" });
  await h.send(0, 1);
  h.video.closest = selector => selector.includes(".ad-showing") ? {} : null;
  h.video.currentTime = 1;
  h.video.duration = 2.5;
  await h.send(0, 2);
  assert.deepStrictEqual(h.calls, [], "an ad clock must not revive already passed content");
  h.context.location.href = "https://www.youtube.com/watch?v=another";
  h.track(2);
  await h.send(3000, 3);
  assert.deepStrictEqual(h.calls, [3], "reset the old playhead on navigation and ignore the ad duration");
  h.video.closest = () => null;
  h.video.currentTime = 10;
  h.listeners.playing();
  await h.send(0, 4);
  assert.deepStrictEqual(h.calls, [3], "content clock resumes when the ad ends");
}

async function interruptedClocks() {
  const idle = makeHarness();
  idle.video.currentTime = 500;
  idle.video.currentSrc = "blob:old";
  idle.audio.rememberTimedTextData({ tokens: [], timeline: [] }, "no-blanks");
  idle.context.location.href = "https://www.youtube.com/watch?v=another";
  await idle.send(0, 1);
  idle.video.closest = () => ({});
  idle.track(12);
  await idle.send(10000, 2);
  assert.deepStrictEqual(idle.calls, [1, 2], "navigation from a track without listeners preserves the first packet");

  const paused = makeHarness();
  paused.video.currentSrc = "blob:ad";
  paused.video.currentTime = 74;
  paused.video.closest = () => ({});
  paused.track(12);
  paused.listeners.playing({ type: "playing" });
  paused.video.closest = () => null;
  for (let i = 0; i < 3; i++) paused.listeners.timeupdate({ type: "timeupdate" });
  await paused.send(0, 1);
  assert.deepStrictEqual(paused.calls, [1], "repeated samples of the ad end time do not confirm playback");

  for (const gap of ["navigation", "between ads", "after ads"]) {
    const h = makeHarness();
    let ad = true;
    h.video.closest = () => ad ? {} : null;
    h.video.currentSrc = "blob:old";
    if (gap === "navigation") {
      ad = false;
      h.video.currentTime = 500;
      h.track(501);
      h.listeners.timeupdate({ type: "timeupdate" });
      h.context.location.href = "https://www.youtube.com/watch?v=another";
      await h.send(500000, 99); // Last packet sampled on the previous clock.
      ad = true;
    }
    for (let i = 0; i < 12; i++) {
      h.video.currentTime = 74;
      if (i === 6 && gap !== "navigation") ad = false;
      if (i === 7 && gap === "between ads") ad = true;
      await h.send(i * 10000, i);
    }
    h.audio.rememberTimedTextData({
      tokens: Array.from({ length: 12 }, (_, i) => ({
        tokenIndex: i, timeSeconds: 5 + i * 10, context: "say [__] now"
      })),
      timeline: []
    }, "new-track");
    await h.audio.setSabrAudioData(null);
    assert.deepStrictEqual(h.calls, Array.from({ length: 12 }, (_, i) => i), gap);
  }

  const seek = makeHarness();
  seek.video.currentTime = 600;
  seek.track(12);
  seek.listeners.timeupdate({ type: "timeupdate" });
  seek.video.currentTime = 5;
  seek.listeners.seeking();
  seek.listeners.seeked();
  seek.video.closest = () => ({});
  seek.video.currentTime = 74;
  await seek.send(10000, 5);
  assert.deepStrictEqual(seek.calls, [5], "a seek into an ad must not keep the old playhead");

  const midroll = makeHarness();
  midroll.video.currentSrc = "blob:content";
  midroll.video.currentTime = 600;
  midroll.track(12);
  midroll.listeners.timeupdate({ type: "timeupdate" });
  midroll.video.currentSrc = "blob:ad";
  midroll.video.currentTime = 3;
  midroll.video.closest = () => ({});
  midroll.listeners.seeking();
  midroll.listeners.seeked();
  await midroll.send(0, 1);
  assert.deepStrictEqual(midroll.calls, [], "seeking inside a separate ad must not revive passed content");
}

async function delayedCaptionsAfterInterruption() {
  for (const transition of ["same source", "already swapped"]) {
    const h = makeHarness();
    if (transition === "already swapped") {
      h.video.currentSrc = "blob:old";
      h.audio.rememberTimedTextData({ tokens: [], timeline: [] }, "no-blanks");
      h.context.location.href = "https://www.youtube.com/watch?v=another";
    } else {
      h.video.closest = () => ({});
      h.video.currentTime = 74;
    }
    h.video.currentSrc = "blob:main";
    await h.send(0, 0);
    h.video.closest = () => null;
    // Captions are off. No video listeners or caption events are needed.
    for (let i = 1; i <= 30; i++) {
      h.video.currentTime = i * 10;
      await h.send(i * 10000, i);
    }
    assert.deepStrictEqual(h.calls, [], transition + ": no speculative decoding");
    h.track(301);
    await h.audio.setSabrAudioData(null);
    assert.deepStrictEqual(h.calls, [29, 30], transition + ": retain the current lead-in after five minutes");
  }

  const burst = makeHarness();
  burst.video.currentSrc = "blob:ad";
  burst.video.closest = () => ({});
  burst.video.currentTime = 74;
  await burst.send(0, 1);
  burst.video.closest = () => null;
  for (let i = 7; i <= 10; i++) {
    burst.video.currentTime += 0.01;
    await burst.send(i * 10000, i);
  }
  burst.video.closest = () => ({});
  burst.track(2);
  await burst.audio.setSabrAudioData(null);
  assert.deepStrictEqual(burst.calls, [1], "a single burst of prefetch cannot confirm an advancing ad clock");
}

async function navigationWithOldMedia() {
  for (const route of ["home", "mid-roll"]) {
    const h = makeHarness();
    h.video.currentTime = 500;
    h.video.currentSrc = "blob:old";
    if (route === "home") {
      h.audio.rememberTimedTextData({ tokens: [], timeline: [] }, "no-blanks");
      h.context.location.href = "https://www.youtube.com/";
      h.listeners["yt-navigate-finish"]();
    } else {
      h.track(501);
      h.listeners.timeupdate({ type: "timeupdate" });
      h.video.currentSrc = "blob:ad";
      h.video.closest = () => ({});
      h.video.currentTime = 74;
      h.listeners.timeupdate({ type: "timeupdate" });
      h.video.closest = () => null;
    }
    h.context.location.href = "https://www.youtube.com/watch?v=another";
    await h.send(0, 1);
    h.video.currentTime += 0.1;
    await h.send(10000, 2);
    h.video.currentSrc = "blob:next";
    h.video.currentTime = 0;
    h.track(12);
    await h.audio.setSabrAudioData(null);
    assert.deepStrictEqual(h.calls, [1, 2], route + ": preserve opening packets while the old video still advances");
  }
}

async function sparsePrefetch() {
  const expired = makeHarness();
  expired.video.currentTime = 8;
  await expired.send(0, 1);
  await expired.audio.setSabrAudioData({ buffer: new Uint8Array([2]).buffer, startMs: 0, durationMs: 500 });
  expired.track(8);
  await expired.audio.setSabrAudioData(null);
  assert.deepStrictEqual(expired.calls, [1], "rejected duplicate must not evict usable audio");

  const limited = makeHarness();
  await limited.send(0, 1);
  await limited.send(10000, 2);
  await limited.audio.setSabrAudioData({ buffer: new ArrayBuffer(8 * 1024 * 1024), startMs: 10000, durationMs: 10000 });
  limited.track(12);
  await limited.audio.setSabrAudioData(null);
  assert.deepStrictEqual(limited.calls, [1, 2], "over-budget duplicate must leave the original intact");

  for (const fields of [{}, { durationMs: 0 }, { startMs: 0 }, { startMs: 0, durationMs: 0 }]) {
    const h = makeHarness();
    await h.audio.setSabrAudioData({ buffer: new Uint8Array([1]).buffer, ...fields });
    h.video.currentTime = 200;
    await h.send(200000, 2);
    h.track(201);
    await h.audio.setSabrAudioData(null);
    assert.deepStrictEqual(h.calls, [2], "expire stale segments with missing timing");
  }

  const delayed = makeHarness();
  await delayed.audio.setSabrAudioData({ buffer: new Uint8Array([1]).buffer, startMs: 0 });
  delayed.video.currentTime = 200;
  delayed.track(201);
  await delayed.audio.setSabrAudioData(null);
  assert.deepStrictEqual(delayed.calls, [], "recheck age when captions arrive after the last audio packet");

  const partial = makeHarness();
  for (let i = 0; i < 128; i++) {
    await partial.audio.setSabrAudioData({ buffer: new Uint8Array([1]).buffer, startMs: i, durationMs: 0 });
  }
  partial.video.currentTime = 20;
  await partial.send(20000, 2);
  partial.track(21);
  await partial.audio.setSabrAudioData(null);
  assert.strictEqual(partial.calls[0], 2, "current segment takes precedence over uncertain old coverage");

  const missing = makeHarness();
  for (let i = 0; i < 128; i++) {
    await missing.audio.setSabrAudioData({ buffer: new Uint8Array([1]).buffer });
  }
  await missing.send(10000, 2);
  missing.track(11);
  await missing.audio.setSabrAudioData(null);
  assert.strictEqual(missing.calls[0], 2, "timestamped current audio outranks unknown segments");
  assert.strictEqual(missing.calls.length, 128);
}

(async function main() {
  await delayedCaptionsAfterInterruption();
  await navigationWithOldMedia();
  await interruptedClocks();
  await adPlayback();
  await sparsePrefetch();
  await beforeCaptions();
  await boundedPrefetch();
  await timeoutAndModeRecovery();
  await staleNavigationQueue();
  await queuedNeedChanges();
  await contextTimeNeedChanges();
  await retainedAndInflightDedup();
  await evictionReplay();
  console.log("audio-decode.test.js passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
