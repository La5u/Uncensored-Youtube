"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { Worker } = require("node:worker_threads");
const { once } = require("node:events");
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

test("nested caption labels cannot fabricate blanks or shift the rest of the track", () => {
  for (const label of ["[\n[music]__]", "[ [music] __]", "[__[laughter]]"]) {
    assert.deepEqual(textModel.prepareTrack(label).blankOffsets, []);
    const track = textModel.prepareTrack(["lead [__]", label, "tail [__] end"]);
    assert.deepEqual(track.blankOffsets, [1, 3]);
    assert.deepEqual(textModel.slicesAt(1, track, 1), { left: ["tail"], right: ["end"] });
  }
  assert.deepEqual(textModel.tokenizeStream("[noise [ __ ] words]"), ["noise", "[__]", "words"]);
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

test("Real worker scores match every JS probability with SIMD on or unavailable", async (t) => {
  const model = textModel.parse(fs.readFileSync(SHIPPED_BIN));
  const track = textModel.prepareTrack(["[__] you.", "What the [ __ ] are you [__] doing?", "oh [__]"]);
  for (const simd of [true, false]) {
    const worker = new Worker(path.join(__dirname, "text-model-worker.mjs"), { workerData: { simd } });
    t.after(() => worker.terminate());
    async function request(message) {
      const response = once(worker, "message");
      worker.postMessage(message);
      const [result] = await response;
      assert.equal(result.id, message.id);
      assert.equal(result.ok, true, result.error);
      return result;
    }
    // A cold worker may receive a score first after the browser closed an idle host.
    for (const i of [1, 0, 3, 2]) {
      const slice = textModel.slicesAt(model.win, track, i);
      const { decision } = await request({ id: i, type: "scoreText", ...slice });
      const { word, p, probs } = textModel.scoreAt(model, track, i);
      assert.deepEqual(decision, { word, p, probs });
    }
    assert.deepEqual(await request({ id: 4, type: "loadTextModel" }),
      { id: 4, ok: true, win: model.win, models: 2, simd });
  }
});

test("audio-capture uses text-model in Rules-only and Rules-first, and falls back when load fails", async () => {
  const textModelSource = fs.readFileSync(path.join(ROOT, "src/text-model.js"), "utf8");
  const audioSource = fs.readFileSync(path.join(ROOT, "src/audio-capture.js"), "utf8");
  const model = textModel.parse(fs.readFileSync(SHIPPED_BIN));
  async function runScenario(loadOk, mode) {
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
      setTimeout(cb, delay) { if (!delay) timers.push(cb); return timers.length; },
      clearTimeout() {},
      postMessage(msg) { posted.push(msg); },
      fetch() { throw new Error("The page must never fetch weights"); },
      browser: {
        runtime: {
          getURL(p) { return "moz-extension://test/" + p; },
          async sendMessage(msg) {
            bgMessages.push(msg);
            if (msg.type === "loadTextModel") return loadOk ? { ok: true, win: model.win } : { error: "missing model" };
            if (msg.type === "scoreText") {
              const probs = textModel.scoreSlices(model, msg.data.left, msg.data.right);
              return { ...textModel.top(model, probs), probs };
            }
            return { ok: true, ready: true };
          }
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
  assert.deepEqual(rulesOnly.bgMessages.map(m => m.type), ["loadTextModel", "scoreText", "scoreText"]);
  assert.deepEqual(Array.from(rulesOnly.bgMessages[1].data.right), ["are", "you", "doing", "oh", "[__]", "man"]);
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

  assert.equal(fallback.pending[0].textModelPending, false);
  assert.equal(fallback.bgMessages.some(m => m.type === "scoreText"), false);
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
