"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const textModel = require("../src/text-model");

const ROOT = path.resolve(__dirname, "..");
const SHIPPED_BIN = path.join(ROOT, "src/models/text-model.bin");
const RUN_DIR = path.join(ROOT, "tmp/text-model-20261126/runs/v2-final-xformer");

test("tokenizeStream preserves blanks, punctuation, contractions and strips non-speech tags", () => {
  assert.deepEqual(
    textModel.tokenizeStream("[music] What the [__], don't [laughter] [__]! >> yeah"),
    ["What", "the", "[__]", ",", "don't", "[__]", "!", ">>", "yeah"]
  );
  assert.deepEqual(textModel.tokenizeStream("I\u2019m [ __ ] done."), ["I'm", "[__]", "done", "."]);
});

test("decision helpers enforce standalone and rule-agreement thresholds", () => {
  assert.deepEqual(textModel.decideRulesOnly({ word: "fuck", p: 0.88 }, "", false),
    { word: "fuck", evidence: "text-model" });
  assert.equal(textModel.decideRulesOnly({ word: "fuck", p: 0.86 }, "", false), null);
  assert.deepEqual(textModel.decideRulesOnly({ word: "fuck", p: 0.62 }, "Fuck.", false),
    { word: "fuck", evidence: "text-model-rule" });
  assert.equal(textModel.decideRulesOnly({ word: "fuck", p: 0.58 }, "Fuck.", false), null);
  assert.equal(textModel.decideRulesOnly({ word: "fuck", p: 0.62 }, "shit", false), null);
  assert.equal(textModel.decideRulesOnly({ word: "fuck", p: 0.62 }, "fuck", true), null);

  assert.deepEqual(textModel.decideRulesFirstSkip({ word: "shit", p: 0.95 }, "", false),
    { word: "shit", evidence: "text-model" });
  assert.equal(textModel.decideRulesFirstSkip({ word: "shit", p: 0.93 }, "", false), null);
  assert.deepEqual(textModel.decideRulesFirstSkip({ word: "shit", p: 0.89 }, "shit", false),
    { word: "shit", evidence: "text-model-rule" });
  assert.equal(textModel.decideRulesFirstSkip({ word: "shit", p: 0.87 }, "shit", false), null);
});

test("parse rejects truncated or out-of-bounds text-model binaries", () => {
  assert.throws(() => textModel.parse(new ArrayBuffer(4)), /Truncated/);
  const bad = new ArrayBuffer(16);
  new DataView(bad).setUint32(0, 1000, true);
  assert.throws(() => textModel.parse(bad), /Out-of-bounds/);
});

test("shipped text-model.bin loads, scores track slots, and agrees with prepareTrack/scoreAt", () => {
  const model = textModel.parse(fs.readFileSync(SHIPPED_BIN));
  assert.equal(model.models.length, 2);
  const events = ["oh my god what the [__] are you doing", "are you [__] kidding me right now"];
  const all = textModel.scoreTrack(model, events);
  const prepared = textModel.prepareTrack(events);
  assert.equal(all.length, 2);
  assert.equal(all[0].word, "fuck");
  assert.ok(all[0].p > 0.90, `expected high confidence for "what the [__]", got ${all[0].p}`);
  assert.equal(all[1].word, "fucking");
  assert.ok(all[1].p > 0.90, `expected high confidence for "are you [__] kidding me", got ${all[1].p}`);
  const single = textModel.scoreAt(model, prepared, 1);
  assert.equal(single.word, all[1].word);
  assert.ok(Math.abs(single.p - all[1].p) < 1e-6);
});

test("audio-capture uses text-model in Rules-only and Rules-first, and falls back when load fails", async () => {
  const textModelSource = fs.readFileSync(path.join(ROOT, "src/text-model.js"), "utf8");
  const audioSource = fs.readFileSync(path.join(ROOT, "src/audio-capture.js"), "utf8");
  const modelBytes = fs.readFileSync(SHIPPED_BIN);
  const realBuf = modelBytes.buffer.slice(modelBytes.byteOffset, modelBytes.byteOffset + modelBytes.byteLength);

  async function runScenario(fetchOk, mode) {
    const timers = [];
    const posted = [];
    const bgMessages = [];
    const captionSeg = { textContent: "what the [__] are you doing", contains() { return false; } };
    const ctx = {
      URL, Float32Array, Int32Array, Uint8Array, Int8Array, DataView, ArrayBuffer, TextDecoder, Map, Set, Promise, Math, console,
      location: { href: "https://www.youtube.com/watch?v=tmtest" },
      document: {
        querySelector(sel) { return sel === "video" ? { currentTime: 0, addEventListener() {}, removeEventListener() {} } : {}; },
        querySelectorAll(sel) { return sel === ".ytp-caption-segment" ? [captionSeg] : []; }
      },
      addEventListener() {},
      requestAnimationFrame(cb) { cb(); },
      MutationObserver: class { observe() {} disconnect() {} },
      setTimeout(cb) { timers.push(cb); return timers.length; },
      clearTimeout() {},
      postMessage(msg) { posted.push(msg); },
      fetch() {
        return fetchOk
          ? Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(realBuf) })
          : Promise.resolve({ ok: false, status: 404 });
      },
      browser: {
        runtime: {
          getURL(p) { return "moz-extension://test/" + p; },
          sendMessage(msg) { bgMessages.push(msg); return Promise.resolve({ ok: true, ready: true }); }
        }
      },
      UncensoredRules: require("../src/rules")
    };
    ctx.UncensoredTimedText = require("../src/timedtext");
    vm.createContext(ctx);
    vm.runInContext(textModelSource, ctx);
    vm.runInContext(audioSource, ctx);
    const api = ctx.UncensoredAudioInference;
    api.setOptions(Object.assign({ videoId: "tmtest", audioEnabled: true }, mode));
    const tokens = [
      { tokenIndex: 0, eventIndex: 0, eventTokenIndex: 0, timeSeconds: 5, context: "what the [__] are you doing", deterministicWord: "fuck", deterministicAmbiguous: false },
      { tokenIndex: 1, eventIndex: 1, eventTokenIndex: 0, timeSeconds: 10, context: "oh [__] man", deterministicWord: "", deterministicAmbiguous: false }
    ];
    const timeline = [
      { eventIndex: 0, startTime: 0, endTime: 8, text: "what the [__] are you doing", firstTokenIndex: 0, tokenCount: 1 },
      { eventIndex: 1, startTime: 9, endTime: 12, text: "oh [__] man", firstTokenIndex: 1, tokenCount: 1 }
    ];
    api.rememberTimedTextData({ tokens, timeline }, "lang=en&kind=asr", "tmtest");
    for (let step = 0; step < 12; step += 1) {
      await Promise.resolve();
      while (timers.length) timers.shift()();
    }
    return { caption: captionSeg.textContent, pending: api.pendingTokenValues(), posted, bgMessages };
  }

  // Rules-only with text-model resolves high-confidence blank and publishes to page-hook.
  const rulesOnly = await runScenario(true, { rulesEnabled: true, whisperEnabled: false, whisperFirst: false });
  assert.equal(rulesOnly.caption, "what the fuck are you doing");
  assert.equal(rulesOnly.pending.length, 0);
  assert.ok(rulesOnly.posted.some((m) => m.uncensoredWhisperResolution && JSON.parse(m.uncensoredWhisperResolution).source === "text-model"));

  // Rules-first skips Whisper on high-confidence slot #0 and keeps uncertain slot #1 pending for Whisper.
  const rulesFirst = await runScenario(true, { rulesEnabled: true, whisperEnabled: true, whisperFirst: false });
  assert.equal(rulesFirst.caption, "what the fuck are you doing");
  assert.deepEqual(Array.from(rulesFirst.pending, (t) => t.tokenIndex), [1]);
  assert.equal(rulesFirst.pending[0].textModelPending, false);

  // If text-model.bin fails to load, falls back cleanly to deterministic rules and unblocks Whisper.
  const fallback = await runScenario(false, { rulesEnabled: true, whisperEnabled: true, whisperFirst: false });
  assert.equal(fallback.caption, "what the fuck are you doing");
  assert.deepEqual(Array.from(fallback.pending, (t) => t.tokenIndex), [1]);

  // Rules-first shows a provisional Rules-only fill while waiting for Whisper on slots
  // between Rules-only (0.87) and Rules-first skip (0.94), so it never shows less than Rules-only.
  const provTimers = [];
  const provPosted = [];
  const provSeg = { textContent: "piece of [__] right now", contains() { return false; } };
  const provCtx = {
    URL, Float32Array, Int32Array, Uint8Array, Int8Array, DataView, ArrayBuffer, TextDecoder, Map, Set, Promise, Math, console,
    location: { href: "https://www.youtube.com/watch?v=provtest" },
    document: {
      querySelector(sel) { return sel === "video" ? { currentTime: 0, addEventListener() {}, removeEventListener() {} } : {}; },
      querySelectorAll(sel) { return sel === ".ytp-caption-segment" ? [provSeg] : []; }
    },
    addEventListener() {},
    requestAnimationFrame(cb) { cb(); },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout(cb) { provTimers.push(cb); return provTimers.length; },
    clearTimeout() {},
    postMessage(msg) { provPosted.push(msg); },
    browser: { runtime: { getURL(p) { return "moz-extension://test/" + p; }, sendMessage() { return Promise.resolve({ ok: true, ready: true }); } } },
    UncensoredRules: require("../src/rules"),
    UncensoredTextModel: Object.assign({}, textModel, {
      defaultModel: { models: [{}] },
      prepareTrack: () => ({ stream: ["[__]"], blankOffsets: [0] }),
      scoreAt: () => ({ tokenIndex: 0, word: "shit", p: 0.90, probs: new Float32Array(65) })
    })
  };
  provCtx.UncensoredTimedText = require("../src/timedtext");
  vm.createContext(provCtx);
  vm.runInContext(audioSource, provCtx);
  provCtx.UncensoredAudioInference.setOptions({ videoId: "provtest", audioEnabled: true, rulesEnabled: true, whisperEnabled: true, whisperFirst: false });
  provCtx.UncensoredAudioInference.rememberTimedTextData({
    tokens: [{ tokenIndex: 0, eventIndex: 0, eventTokenIndex: 0, timeSeconds: 5, context: "piece of [__] right now", deterministicWord: "", deterministicAmbiguous: false }],
    timeline: [{ eventIndex: 0, startTime: 0, endTime: 8, text: "piece of [__] right now", firstTokenIndex: 0, tokenCount: 1 }]
  }, "lang=en&kind=asr", "provtest");
  for (let step = 0; step < 6; step += 1) {
    await Promise.resolve();
    while (provTimers.length) provTimers.shift()();
  }
  assert.equal(provSeg.textContent, "piece of shit right now");
  assert.deepEqual(Array.from(provCtx.UncensoredAudioInference.pendingTokenValues(), (t) => t.tokenIndex), [0]);
  assert.ok(provPosted.some((m) => m.uncensoredWhisperResolution && JSON.parse(m.uncensoredWhisperResolution).source === "text-model-provisional"));

  // Firefox MV3 content scripts load text-model.bin via background.js when content-script fetch is blocked.
  const bgTimers = [];
  const bgSeg = { textContent: "what the [__] are you doing", contains() { return false; } };
  const bgCtx = {
    URL, Float32Array, Int32Array, Uint8Array, Int8Array, DataView, ArrayBuffer, TextDecoder, Map, Set, Promise, Math, console,
    location: { href: "https://www.youtube.com/watch?v=bgtest" },
    document: {
      querySelector(sel) { return sel === "video" ? { currentTime: 0, addEventListener() {}, removeEventListener() {} } : {}; },
      querySelectorAll(sel) { return sel === ".ytp-caption-segment" ? [bgSeg] : []; }
    },
    addEventListener() {},
    requestAnimationFrame(cb) { cb(); },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout(cb) { bgTimers.push(cb); return bgTimers.length; },
    clearTimeout() {},
    postMessage() {},
    fetch() { return Promise.reject(new Error("cross-compartment wrapper")); },
    browser: {
      runtime: {
        getURL(p) { return "moz-extension://test/" + p; },
        sendMessage(msg) {
          if (msg.type === "loadTextModel") return Promise.resolve({ ok: true, buffer: realBuf });
          return Promise.resolve({ ok: true, ready: true });
        }
      }
    },
    UncensoredRules: require("../src/rules")
  };
  bgCtx.UncensoredTimedText = require("../src/timedtext");
  vm.createContext(bgCtx);
  vm.runInContext(textModelSource, bgCtx);
  vm.runInContext(audioSource, bgCtx);
  bgCtx.UncensoredAudioInference.setOptions({ videoId: "bgtest", audioEnabled: false, rulesEnabled: true, whisperEnabled: false, whisperFirst: false });
  bgCtx.UncensoredAudioInference.rememberTimedTextData({
    tokens: [{ tokenIndex: 0, eventIndex: 0, eventTokenIndex: 0, timeSeconds: 5, context: "what the [__] are you doing", deterministicWord: "fuck", deterministicAmbiguous: false }],
    timeline: [{ eventIndex: 0, startTime: 0, endTime: 8, text: "what the [__] are you doing", firstTokenIndex: 0, tokenCount: 1 }]
  }, "lang=en&kind=asr", "bgtest");
  for (let step = 0; step < 12; step += 1) {
    await Promise.resolve();
    while (bgTimers.length) bgTimers.shift()();
  }
  assert.equal(bgSeg.textContent, "what the fuck are you doing");
});

test("exported int8 text-model binary matches PyTorch quantized reference within 1e-4", (t) => {
  const refsPath = path.join(RUN_DIR, "parity-refs.json");
  const bin1x = path.join(RUN_DIR, "text-model-1x.bin");
  if (!fs.existsSync(refsPath) || !fs.existsSync(bin1x)) {
    t.skip("exported text-model artifacts not present in tmp/");
    return;
  }
  const refs = JSON.parse(fs.readFileSync(refsPath, "utf8"));
  const m1 = textModel.parse(fs.readFileSync(bin1x));

  for (const c of refs.cases) {
    const toks = textModel.tokenizeStream(c.text);
    const bIdx = toks.indexOf("[__]");
    const enc = textModel.encodeSlices(m1, toks.slice(Math.max(0, bIdx - m1.win), bIdx), toks.slice(bIdx + 1, bIdx + 1 + m1.win));
    assert.deepEqual(Array.from(enc.ids), c.ids, `ids mismatch for: ${c.text}`);
    assert.deepEqual(Array.from(enc.s3), c.s3, `s3 mismatch for: ${c.text}`);
    assert.deepEqual(Array.from(enc.s4), c.s4, `s4 mismatch for: ${c.text}`);

    const probs = textModel.forward(m1, enc.ids, enc.s3, enc.s4);
    let maxDiff = 0;
    for (let i = 0; i < probs.length; i += 1) {
      maxDiff = Math.max(maxDiff, Math.abs(probs[i] - c.probs1x[i]));
    }
    assert.ok(maxDiff < 1e-4, `1x prob maxDiff=${maxDiff} on "${c.text}"`);
    const best = textModel.top(m1, probs);
    assert.equal(best.word, c.top1x[0]);
  }

  const bin2x = path.join(RUN_DIR, "text-model-2x.bin");
  if (fs.existsSync(bin2x) && refs.cases[0].probs2x) {
    const m2 = textModel.parse(fs.readFileSync(bin2x));
    for (const c of refs.cases) {
      const probs = textModel.forward(m2, Int32Array.from(c.ids), Int32Array.from(c.s3), Int32Array.from(c.s4));
      let maxDiff = 0;
      for (let i = 0; i < probs.length; i += 1) {
        maxDiff = Math.max(maxDiff, Math.abs(probs[i] - c.probs2x[i]));
      }
      assert.ok(maxDiff < 1e-4, `2x prob maxDiff=${maxDiff} on "${c.text}"`);
    }
  }
});
