const assert = require("assert");
const fs = require("fs");
const test = require("node:test");
const vm = require("vm");

const { makeHarness } = require("./audio-harness");

function timedCue(text, startTime, endTime, firstTokenIndex = 0) {
  return { text, startTime, endTime, firstTokenIndex };
}

async function startContentTrack(h, mode, captions, acousticHead = true) {
  const { context, listeners } = h;
  let changeStorage;
  Object.assign(context.UncensoredRules, require("../src/rules"));
  context.UncensoredTimedText = require("../src/timedtext");
  context.window = context;
  context.CustomEvent = class CustomEvent {};
  context.dispatchEvent = () => {};
  context.document.createElement = () => ({ remove() {} });
  context.document.documentElement = { appendChild: (script) => script.onload() };
  context.browser = {
    runtime: { getURL: (path) => path, sendMessage: () => Promise.resolve() },
    storage: {
      local: { get: (defaults) => Promise.resolve({ ...defaults, mode, acousticHead }) },
      onChanged: { addListener: (listener) => { changeStorage = listener; } }
    }
  };
  vm.runInContext(fs.readFileSync(require.resolve("../src/content"), "utf8"), context);
  await new Promise((resolve) => setImmediate(resolve));
  if (captions) sendContentTrack(h, captions);
  return (newValue) => changeStorage({ mode: { newValue } }, "local");
}

function sendContentTrack(h, captions, captionRevision) {
  const body = JSON.stringify({ events: captions.map((utf8, index) => ({
    tStartMs: index * 2000, dDurationMs: 2000, segs: [{ utf8 }]
  })) });
  h.listeners["uncensored-timedtext"]({
    detail: JSON.stringify({ body, trackId: "track-a", videoId: "video-a", captionRevision })
  });
}

test("Rules first with Sound check off keeps audio arriving before the first track", async () => {
  const h = makeHarness([(callback) => callback({ decision: { decisions: [
    { word: "shitting", evidence: "candidate-score" }
  ] } })]);
  h.context.AudioContext = class AudioContext {
    decodeAudioData() {
      return Promise.resolve({ sampleRate: 16000, length: 48000, numberOfChannels: 1, duration: 3,
        getChannelData() { return new Float32Array(48000); } });
    }
  };
  await startContentTrack(h, "rules-first", null, false);
  await h.audio.setSabrAudioData({ buffer: new ArrayBuffer(1), startMs: 0, durationMs: 3000 });
  h.listeners["uncensored-timedtext"]({
    detail: JSON.stringify({ body: "", trackId: "track-a", videoId: "video-a" })
  });
  const raw = "are you [__]";
  sendContentTrack(h, [raw]);
  await h.advance(0);
  assert.strictEqual(h.renderCaption(raw), "are you shitting");
  assert.strictEqual(h.messages.find((message) => message.type === "transcribe").data.options.acousticHead, false);
});

for (const [name, original, revised] of [
  ["following word", { nextWord: "now" }, { nextWord: "later" }],
  ["timed prefix", { precedingWords: [{ word: "say", time: 0.99 }] },
    { precedingWords: [{ word: "say", time: 1.01 }] }],
  ["slot time", { timeSeconds: 4 }, { timeSeconds: 4.02 }]
]) {
  test(`Whisper only rescores a completed abstention after a change to the ${name}`, async () => {
    const h = makeHarness([
      (callback) => callback({ decision: { decisions: [{ word: "", evidence: "none" }] } }),
      (callback) => callback({ decision: { decisions: [{ word: "fuck", evidence: "candidate-score" }] } })
    ]);
    const mode = { rulesEnabled: false, acousticHead: false };
    const raw = h.token(0).context;
    const timeline = [timedCue(raw, 0, 8)];
    h.audio.setOptions(mode);
    h.addAudio(8);
    h.audio.rememberTimedTextData({ tokens: [{ ...h.token(0, 0, 4), ...original }], timeline }, "track-a");
    await h.advance(0);
    assert.strictEqual(h.renderCaption(raw), raw);
    h.audio.setOptions({ ...mode, whisperEnabled: false });
    h.audio.rememberTimedTextData({ tokens: [{ ...h.token(0, 0, 4), ...revised }], timeline }, "track-a");
    h.audio.setOptions(mode);
    h.addAudio(8);
    await h.advance(0);
    assert.strictEqual(h.messages.filter((message) => message.type === "transcribe").length, 2);
    assert.strictEqual(h.renderCaption(raw), "say fuck now");
  });
}

test("A same-track refresh with no blanks retires a slot's in-flight result", async () => {
  let reply;
  const h = makeHarness([(callback) => { reply = callback; }]);
  h.start([h.token(0)]);
  await h.advance(0);
  assert.ok(reply);
  h.audio.rememberTimedTextData({ tokens: [], timeline: [timedCue("say this now", 0, 3)] }, "track-a");
  reply({ decision: { decisions: [{ word: "fuck", evidence: "candidate-score" }] } });
  await h.advance(0);
  assert.strictEqual(h.posted.length, 0);
  assert.strictEqual(h.audio.pendingTokenValues().length, 0);
});

test("An unchanged in-flight score uses the refreshed rule fallback", async () => {
  let reply;
  const h = makeHarness([(callback) => { reply = callback; }]);
  const token = { ...h.token(0), deterministicWord: "shit", deterministicAmbiguous: true };
  const timeline = [timedCue(token.context, 0, 3)];
  h.audio.setOptions({ whisperFirst: true });
  h.addAudio();
  h.audio.rememberTimedTextData({ tokens: [token], timeline }, "track-a");
  await h.advance(0);
  assert.ok(reply);
  h.audio.rememberTimedTextData({ tokens: [{ ...token, deterministicWord: "fuck" }], timeline }, "track-a");
  reply({ decision: { decisions: [{ word: "shit", evidence: "rule" }] } });
  await h.advance(0);
  assert.strictEqual(h.renderCaption(token.context), "say fuck now");
});

test("A new raw body republishes an unchanged decision under the new caption revision", async () => {
  const h = makeHarness([(callback) => callback({ decision: { decisions: [
    { word: "shitting", evidence: "candidate-score" }
  ] } })]);
  const raw = "are you [__]";
  await startContentTrack(h, "whisper", null, false);
  h.addAudio();
  sendContentTrack(h, [raw, "me", "old"], 1);
  await h.advance(0);
  sendContentTrack(h, [raw, "me", "revised"], 2);
  await h.advance(0);
  assert.deepStrictEqual(h.posted.map(({ uncensoredWhisperResolution }) => {
    const { word, captionRevision } = JSON.parse(uncensoredWhisperResolution);
    return [word, captionRevision];
  }), [["shitting", 1], ["shitting", 2]]);
  assert.strictEqual(h.messages.filter((message) => message.type === "transcribe").length, 1);
});

test("Mode cycling queues Whisper with the freshly analyzed split-cue rule", async () => {
  const h = makeHarness([(callback) => callback({ decision: { decisions: [{ word: "", evidence: "none" }] } })]);
  const raw = "are you [__]";
  const changeMode = await startContentTrack(h, "rules-first", [raw, "me"]);
  changeMode("whisper");
  changeMode("rules-first");
  h.addAudio();
  await h.advance(0);
  assert.strictEqual(h.renderCaption(raw), "are you shitting");
  const request = h.messages.find((message) => message.type === "transcribe");
  assert.strictEqual(request.data.options.slots[0].hybridRuleWord, "shitting");
});

test("Switching to Rules only fills a visible split cue from the full track", async () => {
  const h = makeHarness([]);
  const raw = "might be [__]";
  const changeMode = await startContentTrack(h, "whisper", [raw, "with"]);
  assert.strictEqual(h.renderCaption(raw), raw);
  changeMode("rules");
  assert.strictEqual(h.segments[0].textContent, "might be fucking");
});

test("Rules first uses an unambiguous rule after cycling through Rules only", async () => {
  const h = makeHarness([(callback) => callback({ decision: { decisions: [
    { word: "shit", evidence: "candidate-score", head: { word: "shit", p: 0.98 } }
  ] } })]);
  const raw = "what the [__]";
  const changeMode = await startContentTrack(h, "whisper-first", [raw]);
  h.addAudio();
  h.listeners.seeked();
  await h.advance(0);
  assert.strictEqual(h.renderCaption(raw), "what the shit");
  changeMode("rules");
  assert.strictEqual(h.renderCaption(raw), "what the fuck");
  changeMode("rules-first");
  assert.strictEqual(h.renderCaption(raw), "what the fuck");
  changeMode("whisper-first");
  assert.strictEqual(h.renderCaption(raw), "what the shit");
  assert.strictEqual(h.messages.filter((message) => message.type === "transcribe").length, 1);
});

test("1. Rules only preserves a scored multi-candidate fill", () => {
  const timedText = require("../src/timedtext");
  const raw = JSON.stringify({ events: [
    { tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: "are you [__] me" }] }
  ] });
  const patched = JSON.parse(timedText.patchTimedTextBodyWithOverrides(raw, [], true, true));
  const data = timedText.collectTimedTextData(raw, true);
  assert.strictEqual(data.tokens[0].deterministicAmbiguous, true);
  const segment = { textContent: patched.events[0].segs[0].utf8 };
  assert.strictEqual(segment.textContent, "are you shitting me");
  const h = makeHarness([]);
  h.segments.push(segment);
  h.audio.setOptions({ rulesEnabled: true, whisperEnabled: false });
  h.audio.rememberTimedTextData(data, "track-a", "video-a");
  assert.strictEqual(segment.textContent, "are you shitting me");
});

test("2. Repeated nonoverlapping cues resolve the active blank while overlapping cues abstain", async () => {
  const h = makeHarness([(callback) => callback({ decision: { decisions: [
    { word: "shit", evidence: "candidate-score" }
  ] } })]);
  const frames = [];
  h.context.requestAnimationFrame = cb => frames.push(cb);
  const raw = "what the [__]";
  const segment = { textContent: raw };
  h.segments.push(segment);
  h.audio.setOptions({ whisperFirst: true });
  h.addAudio();
  h.audio.rememberTimedTextData({
    tokens: [h.token(0), h.token(1, 1, 8)].map((token) =>
      ({ ...token, context: raw, deterministicWord: "fuck" })),
    timeline: [timedCue(raw, 1, 2, 0), timedCue(raw, 8, 9, 1)]
  }, "track-a", "video-a");
  await h.advance(0);
  assert.strictEqual(JSON.parse(h.posted.at(-1).uncensoredWhisperResolution).word, "shit");
  frames.splice(0).forEach(cb => cb());
  assert.strictEqual(segment.textContent, "what the shit");

  const overlap = makeHarness([(callback) => callback({ decision: { decisions: [
    { word: "shit", evidence: "candidate-score" }
  ] } })]);
  const overlapSegment = { textContent: raw };
  overlap.segments.push(overlapSegment);
  overlap.audio.setOptions({ whisperFirst: true });
  overlap.addAudio();
  overlap.audio.rememberTimedTextData({
    tokens: [overlap.token(0), overlap.token(1, 1, 1.5)].map((token) =>
      ({ ...token, context: raw, deterministicWord: "fuck" })),
    timeline: [timedCue(raw, 0, 3, 0), timedCue(raw, 0.5, 3, 1)]
  }, "track-a", "video-a");
  await overlap.advance(0);
  assert.strictEqual(overlapSegment.textContent, raw);
});

test("A long cue cannot hide a later active row outside the context radius", async () => {
  const h = makeHarness([done => done({ decision: { decisions: [{ word: "shit", evidence: "candidate-score" }] } })]);
  const raw = "here [__] now";
  const timeline = [timedCue("opening", 0, 15)];
  for (let i = 1; i <= 6; i++) timeline.push(timedCue(i === 5 ? raw : "line " + i, 2 * i - 1, 2 * i + 1));
  h.audio.setOptions({ rulesEnabled: false });
  h.video.currentTime = 10;
  h.addAudio(14);
  h.audio.rememberTimedTextData({ tokens: [{ ...h.token(0, 5, 10), context: raw }], timeline }, "a");
  await h.advance(0);
  assert.strictEqual(h.renderCaption(raw), "here shit now");
});

for (const mode of ["whisper-first", "whisper", "rules-first"]) {
  test(mode + " displays only the positions where all active audio answers agree", async () => {
    const answers = ["shit", "fuck", "shit", "shit"];
    const h = makeHarness(answers.map(() => done => {
      const { slots } = h.messages.at(-1).data.options;
      done({ decision: { decisions: slots.map(s => ({ word: answers[s.tokenIndex], evidence: "candidate-score" })) } });
    }));
    const raw = "say [__] and [__] now";
    h.segments.push({ textContent: raw });
    if (mode === "rules-first") h.textWorker((data, done) => done({ word: "shit", p: 0.4 }));
    h.audio.setOptions({ rulesEnabled: mode !== "whisper", whisperFirst: mode === "whisper-first" });
    h.addAudio(5);
    h.audio.rememberTimedTextData({
      tokens: [0, 1, 2, 3].map(i => ({ ...h.token(i, Math.floor(i / 2), 1 + i / 10),
        context: raw, eventTokenIndex: i % 2, deterministicWord: "fuck" })),
      timeline: [timedCue(raw, 0, 3, 0), timedCue(raw, 0.5, 4, 2)]
    }, "track-a");
    assert.strictEqual(h.segments[0].textContent, raw, "unconfirmed rules do not pin either cue");
    await h.advance(0);
    assert.strictEqual(h.segments[0].textContent, raw.replace("[__]", "shit"), "only the first slot agrees");
    h.video.currentTime = 3.5;
    assert.strictEqual(h.renderCaption(raw), "say shit and shit now", "one active cue now");
  });
}

for (const mode of ["rules", "rules-first"]) {
  test(mode + " displays matching final text answers on overlapping cues", async () => {
    const raw = "say [__] now";
    for (const other of ["fuck", "shit", "pending", "provisional", "media"]) {
      if (mode === "rules" && (other === "provisional" || other === "media")) continue;
      const h = makeHarness([done => done({ decision: { decisions: [
        { word: "fuck", evidence: "candidate-score" }
      ] } })]);
      let scored = 0;
      h.textWorker((data, done) => {
        if (++scored === 1) return done({ word: "fuck", p: 0.99 });
        if (other !== "pending") done({ word: other === "shit" ? "shit" : "fuck",
          p: other === "provisional" || other === "media" ? 0.9 : 0.99 });
      });
      h.audio.setOptions({ rulesEnabled: true, whisperEnabled: mode !== "rules", whisperFirst: false });
      if (other === "media") h.addAudio(5);
      h.audio.rememberTimedTextData({
        tokens: [h.token(0), h.token(1, 1, 1.5)],
        timeline: [timedCue(raw, 0, 3), timedCue(raw, 0.5, 4, 1)]
      }, "track-a");
      await h.advance(0);
      assert.strictEqual(scored, 2);
      assert.strictEqual(h.renderCaption(raw),
        other === "fuck" || other === "media" ? "say fuck now" : raw, other);
      assert.strictEqual(h.messages.filter(m => m.type === "transcribe").length, other === "media" ? 1 : 0);
    }
  });
}

test("An ad caption matching a content cue cannot show or pin a content word", async () => {
  let reply;
  const h = makeHarness([callback => { reply = callback; }]);
  const raw = "say [__] now";
  h.video.closest = () => ({});
  h.audio.setOptions({ whisperFirst: true });
  h.addAudio();
  h.audio.rememberTimedTextData({
    tokens: [{ ...h.token(0), deterministicWord: "fuck" }],
    timeline: [timedCue(raw, 0, 3)]
  }, "track-a");
  await h.advance(0);
  assert.strictEqual(h.renderCaption(raw), raw);
  reply({ decision: { decisions: [{ word: "shit", evidence: "candidate-score" }] } });
  await h.advance(0);
  assert.strictEqual(h.segments[0].textContent, raw);
  h.video.closest = () => null;
  h.notifyPlayerClass();
  assert.strictEqual(h.segments[0].textContent, "say shit now", "no second caption mutation required");
});

test("A rendered cue can be the first indication of an ad", () => {
  const h = makeHarness([]);
  h.audio.setOptions({ whisperEnabled: false });
  const raw = "say [__] now";
  h.audio.rememberTimedTextData({
    tokens: [{ ...h.token(0), deterministicWord: "shit" }],
    timeline: [timedCue(raw, 0, 3)]
  }, "track-a");
  h.video.closest = () => ({});
  assert.strictEqual(h.renderCaption(raw), raw);
  h.video.closest = () => null;
  h.notifyPlayerClass();
  assert.strictEqual(h.segments[0].textContent, "say shit now");
});

test("A main source that starts under the ad class uses its own clock for repeated lines", () => {
  for (const start of [0, 600]) {
    const h = makeHarness([]);
    h.audio.setOptions({ whisperEnabled: false });
    const raw = "say [__] now";
    h.video.closest = () => ({});
    h.video.currentSrc = "blob:main";
    h.video.currentTime = start + 1;
    h.audio.rememberTimedTextData({
      tokens: ["shit", "fuck"].map((deterministicWord, index) => ({
        ...h.token(index, index, start + 1 + index * 37), eventTokenIndex: 0, deterministicWord
      })),
      timeline: [timedCue(raw, start, start + 3, 0), timedCue(raw, start + 37, start + 40, 1)]
    }, "track-a");
    h.listeners.loadedmetadata({ type: "loadedmetadata" });
    h.listeners.playing({ type: "playing" });
    assert.strictEqual(h.renderCaption(raw), raw);
    h.video.closest = () => null;
    h.notifyPlayerClass();
    assert.strictEqual(h.segments[0].textContent, "say shit now");
    for (const t of [2, 3, 38]) {
      h.video.currentTime = start + t;
      h.listeners.timeupdate({ type: "timeupdate" });
    }
    assert.strictEqual(h.renderCaption(raw), "say fuck now");
  }
});

test("A short main track can finish its last window after a pre-roll", async () => {
  const h = makeHarness([reply => reply({ decision: { decisions: [{ word: "fuck", evidence: "candidate-score" }] } })]);
  h.video.closest = () => ({});
  h.video.currentSrc = "blob:ad";
  h.video.currentTime = 74;
  h.video.duration = 74.3;
  h.start([h.token(0, 0, 9.5)], "track-a", "video-a", false, 10);
  await h.advance(0);
  assert.strictEqual(h.messages.filter(m => m.type === "transcribe").length, 0);
  h.video.currentSrc = "blob:main";
  h.video.currentTime = 0;
  h.video.duration = 10;
  h.listeners.loadedmetadata({ type: "loadedmetadata" });
  h.listeners.playing({ type: "playing" });
  h.notifyPlayerClass();
  h.video.closest = () => null;
  h.notifyPlayerClass();
  for (const t of [0.2, 0.5]) {
    h.video.currentTime = t;
    h.listeners.timeupdate({ type: "timeupdate" });
  }
  await h.advance(0);
  assert.strictEqual(h.messages.filter(m => m.type === "transcribe").length, 1);
});

test("Whisper first keeps only painted rules stable and still fills sibling slots", async () => {
  for (const timing of ["early", "before frame", "hidden", "hidden span", "restored tab", "late"]) {
    let reply;
    const h = makeHarness([callback => { reply = callback; }]);
    const raw = "say [__] and [__] now";
    const cue = {
      tokens: [{ ...h.token(0), deterministicWord: "fuck" }, { ...h.token(1, 0), eventTokenIndex: 1 }],
      timeline: [timedCue(raw, 0, 3)], captionRevision: 1
    };
    h.audio.setOptions({ whisperFirst: true });
    h.addAudio();
    h.audio.rememberTimedTextData(cue, "track-a");
    await h.advance(0);
    const frames = [];
    if (timing === "before frame") h.context.requestAnimationFrame = cb => frames.push(cb);
    if (timing === "hidden" || timing === "restored tab") h.context.document.hidden = true;
    if (timing === "hidden span") {
      h.segments.push({ textContent: raw, checkVisibility() { return false; } });
      h.listeners.visibilitychange();
    } else if (timing !== "early") assert.strictEqual(h.renderCaption(raw), "say fuck and [__] now");
    h.context.document.hidden = false;
    if (timing === "restored tab") h.listeners.visibilitychange();
    reply({ decision: { decisions: [
      { word: "shit", evidence: "candidate-score" }, { word: "fuck", evidence: "candidate-score" }
    ] } });
    await h.advance(0);
    frames.splice(0).forEach(cb => cb());
    h.context.requestAnimationFrame = cb => cb();
    const pinned = timing === "late" || timing === "restored tab";
    const shown = pinned ? "say fuck and fuck now" : "say shit and fuck now";
    const published = () => h.posted.map(m => JSON.parse(m.uncensoredWhisperResolution))
      .filter(r => r.source === "media").map(r => [r.tokenIndex, r.word]).sort();
    assert.deepStrictEqual(published(), pinned ? [[1, "fuck"]] : [[0, "shit"], [1, "fuck"]],
      timing + " on a repeated caption request");
    if (timing !== "early") assert.strictEqual(h.segments[0].textContent, shown, timing);
    assert.strictEqual(h.renderCaption(raw), shown, timing + " on a rebuilt row");
    h.listeners.seeking();
    assert.strictEqual(h.segments[0].textContent, "say shit and fuck now", "seeking uses the audio cache");
    assert.deepStrictEqual(published(), [[0, "shit"], [1, "fuck"]], "publish late audio on replay");
    assert.strictEqual(h.messages.filter(m => m.type === "transcribe").length, 1);
  }
});

test("Whisper first releases painted rule words on a new revision, track or mode", async () => {
  for (const change of ["track", "revision", "mode"]) {
    let reply;
    const h = makeHarness([callback => { reply = callback; }]);
    const raw = "say [__] now";
    const cue = { tokens: [{ ...h.token(0), deterministicWord: "shit" }],
      timeline: [timedCue(raw, 0, 3)], captionRevision: 1 };
    h.audio.setOptions({ whisperFirst: true });
    h.addAudio();
    h.audio.rememberTimedTextData(cue, "track-a");
    await h.advance(0);
    assert.strictEqual(h.renderCaption(raw), "say shit now");
    reply({ decision: { decisions: [{ word: "fuck", evidence: "candidate-score" }] } });
    await h.advance(0);
    assert.strictEqual(h.renderCaption(raw), "say shit now");
    if (change === "mode") h.audio.setOptions({ rulesEnabled: false });
    if (change === "revision") h.audio.rememberTimedTextData({ ...cue, captionRevision: 2 }, "track-a");
    if (change === "track") h.audio.rememberTimedTextData({
      ...cue, tokens: [{ ...h.token(0), deterministicWord: "fuck" }]
    }, "track-b");
    assert.strictEqual(h.renderCaption(raw), "say fuck now", change);
  }
});

test("A row painted before the new track notification can still use the new answer", () => {
  const h = makeHarness([]);
  const raw = "say [__] now";
  const cue = word => ({
    tokens: [{ ...h.token(0), deterministicWord: word }],
    timeline: [timedCue(raw, 0, 3)]
  });
  h.audio.setOptions({ whisperFirst: true }, cue("fuck"), "first");
  // The page can insert a row immediately. The hook reports the new track
  // on the next task, after the mutation observer used the previous one.
  assert.strictEqual(h.renderCaption(raw), "say fuck now");
  h.audio.rememberTimedTextData(cue("shit"), "second");
  assert.strictEqual(h.segments[0].textContent, "say shit now");
});

test("Standalone [ __ ] cue resolves using active cue time", async () => {
  const h = makeHarness([(callback) => callback({ decision: { decisions: [
    { word: "fuck", evidence: "candidate-score" }
  ] } })]);
  const raw = "[ __ ]";
  const segment = { textContent: raw };
  h.segments.push(segment);
  h.audio.setOptions({ rulesEnabled: false });
  h.addAudio();
  h.audio.rememberTimedTextData({
    tokens: [{ ...h.token(0), context: raw, rawContext: raw }],
    timeline: [timedCue(raw, 0.5, 2.5, 0)]
  }, "track-a", "video-a");
  await h.advance(0);
  assert.strictEqual(segment.textContent, "fuck");
});

test("A rendered marker spanning elements is replaced once, preserving its neighbors", () => {
  for (const raw of [["say [ ", "__ ", "] then [__]"], ["say [", "_", "_", "] then [__]"]]) {
    const h = makeHarness([]);
    h.segments.push(...raw.map(textContent => ({ textContent, contains() { return false; } })));
    h.audio.setOptions({ rulesEnabled: true, whisperEnabled: false });
    h.audio.rememberTimedTextData({
      tokens: [{ ...h.token(0), deterministicWord: "fuck" }, { ...h.token(1), deterministicWord: "shit" }],
      timeline: [timedCue("say [ __ ] then [__]", 0, 3)]
    }, "track-a");
    assert.strictEqual(h.segments.map(n => n.textContent).join(""), "say fuck then shit");
    assert.strictEqual(h.segments[1].textContent, "fuck");
    h.audio.setOptions({ rulesEnabled: false, whisperEnabled: true });
    assert.deepStrictEqual(h.segments.map(n => n.textContent), raw, "mode switch restores individual pieces");
  }
});

test("Seeking past an old row and partial rerenders never restore broken marker fragments", () => {
  for (const raw of [["what the [__]", ""], ["what the [_", "_]"], ["what the [_", "", "_]"]]) {
    const h = makeHarness([]);
    h.segments.push(...raw.map(textContent => ({ textContent, contains() { return false; } })));
    h.video.currentTime = 10;
    h.audio.setOptions({ rulesEnabled: true, whisperEnabled: false }, {
      tokens: [{ ...h.token(0, 0, 10), deterministicWord: "fuck" }],
      timeline: [timedCue("what the [__]", 9, 12)]
    }, "track-a");
    const joined = () => h.segments.map(n => n.textContent).join("");
    assert.strictEqual(joined(), "what the fuck");
    h.video.currentTime = 60;
    h.listeners.seeking();
    h.listeners.seeked();
    assert.strictEqual(joined(), "what the fuck", "old row remains until replaced");
    h.video.currentTime = 10;
    h.listeners.seeking();
    h.segments.at(-1).textContent = " next line";
    h.notifyCaptionMutation();
    assert.strictEqual(joined(), "what the fuck next line", "no stale bracket on the surviving span");
  }
});

test("Only a current text reply may publish, even if a slot is reused", async () => {
  for (const change of ["seek", "mode", "track", "context", "navigation"]) {
    const h = makeHarness([]);
    const replies = [];
    h.textWorker((data, done) => replies.push(done));
    const mode = { rulesEnabled: true, whisperEnabled: false };
    const raw = "say [__] now";
    const data = (suffix) => ({
      tokens: [h.token(0)], timeline: [timedCue(raw, 0, 3), timedCue(suffix, 3, 5, 1)]
    });
    h.audio.setOptions(mode, data("first"), "a");
    await h.advance(0);
    assert.strictEqual(replies.length, 1);
    if (change === "seek") h.listeners.seeking();
    if (change === "mode") {
      h.audio.setOptions({ rulesEnabled: false, whisperEnabled: false });
      h.audio.setOptions(mode);
    }
    if (change === "navigation") h.context.location.href = "https://www.youtube.com/watch?v=video-b";
    if (change === "track" || change === "context" || change === "navigation") {
      h.audio.rememberTimedTextData(data("next"), change === "track" ? "b" : "a");
    }
    assert.strictEqual(replies.length, 1, "one request at a time");
    replies.shift()(change === "context" ? { error: "stale failure" } : { word: "shit", p: 0.97 });
    await h.advance(0);
    assert.strictEqual(h.posted.length, 0, change);
    assert.strictEqual(replies.length, 1, change);
    replies.shift()({ word: "fuck", p: 0.97 });
    await h.advance(0);
    assert.deepStrictEqual(h.posted.map(m => JSON.parse(m.uncensoredWhisperResolution).word), ["fuck"], change);
  }
});

test("A playhead late in a long cue prioritizes its visible text over future slots", async () => {
  const h = makeHarness([]);
  const order = [];
  h.textWorker((data, done) => {
    order.push(data.left.at(-1));
    done({ word: "fuck", p: 0.99 });
  });
  const timeline = [timedCue("past [__]", 0, 3), timedCue("active [__]", 5, 14, 1), timedCue("next [__]", 15, 20, 2)]
    .map((cue, eventIndex) => ({ ...cue, eventIndex, tokenCount: 1 }));
  const tokens = [1, 6, 16].map((time, i) => h.token(i, i, time));
  h.video.currentTime = 12;
  h.audio.setOptions({ rulesEnabled: true, whisperEnabled: false }, { tokens, timeline }, "a");
  await h.advance(0);
  assert.deepStrictEqual(order, ["active", "next", "past"]);
});

test("A stale worker load failure does not disable text for the next video", async () => {
  const h = makeHarness([]);
  h.textWorker((data, done) => done({ word: "shit", p: 0.97 }));
  const runtime = h.context.chrome.runtime;
  const send = runtime.sendMessage;
  let failLoad;
  runtime.sendMessage = (message, callback) => {
    if (message.type === "loadTextModel") failLoad = callback;
    else send(message, callback);
  };
  const data = { tokens: [h.token(0)], timeline: [] };
  h.audio.setOptions({ rulesEnabled: true, whisperEnabled: false }, data, "a");
  h.context.location.href = "https://www.youtube.com/watch?v=video-b";
  h.audio.rememberTimedTextData(data, "b");
  runtime.sendMessage = send;
  failLoad({ error: "previous host disappeared" });
  await h.advance(0);
  assert.deepStrictEqual(h.posted.map(m => JSON.parse(m.uncensoredWhisperResolution).videoId), ["video-b"]);
});

test("Text windows are bounded and prioritize the playhead after a seek", async () => {
  const h = makeHarness([]);
  const requests = [];
  h.textWorker((data, done) => requests.push({ data, done }));
  const tokens = [1, 21, 41].map((time, i) => h.token(i, i, time));
  const timeline = tokens.map(({ timeSeconds: t }, i) =>
    timedCue("prefix ".repeat(20) + i + " [__] " + "suffix ".repeat(20), t - 1, t + 2, i));
  h.video.currentTime = 20;
  h.audio.setOptions({ rulesEnabled: true, whisperEnabled: false }, { tokens, timeline }, "a");
  await h.advance(0);
  assert.strictEqual(requests[0].data.left.at(-1), "1");
  h.video.currentTime = 40;
  h.listeners.seeking();
  for (const index of [1, 2, 0, 1]) {
    assert.strictEqual(requests.length, 1);
    const { data: { left, right }, done } = requests.shift();
    assert.strictEqual(left.at(-1), String(index));
    assert.strictEqual(left.length, 12);
    assert.strictEqual(right.length, 12);
    done({ word: "fuck", p: 0.97 });
    await h.advance(0);
  }
  assert.strictEqual(requests.length, 0);
});

test("A transient text host failure retries the current window without disabling the video", async () => {
  for (const type of ["loadTextModel", "scoreText"]) {
    for (const browser of [true, false]) {
      const h = makeHarness([], browser);
      h.textWorker((data, done) => done({ word: "shit", p: 0.97 }));
      const runtime = h.context.chrome.runtime;
      const send = runtime.sendMessage;
      let attempts = 0;
      runtime.sendMessage = (message, callback) => {
        if (message.type === type && ++attempts === 1) return callback({ error: "host evicted" });
        send(message, callback);
      };
      const data = { tokens: [h.token(0), h.token(1)], timeline: [] };
      h.audio.setOptions({ rulesEnabled: true, whisperEnabled: false }, data, "a");
      await h.advance(0);
      assert.strictEqual(attempts, type === "loadTextModel" ? 2 : 3);
      assert.deepStrictEqual(h.posted.map(m => JSON.parse(m.uncensoredWhisperResolution).word), ["shit", "shit"]);
    }
  }
});

test("A failed load releases the gates until the next seek", async () => {
  const h = makeHarness([]);
  h.textWorker((data, done) => done({ word: "shit", p: 0.99 }));
  const runtime = h.context.chrome.runtime;
  const send = runtime.sendMessage;
  let attempts = 0;
  runtime.sendMessage = (message, callback) => {
    if (message.type !== "loadTextModel") return send(message, callback);
    attempts++;
    callback({ error: "timeout" });
  };
  h.audio.setOptions({ rulesEnabled: true, whisperEnabled: true }, { tokens: [h.token(0)], timeline: [] }, "a");
  await h.advance(0);
  assert.strictEqual(attempts, 2);
  assert.strictEqual(h.audio.pendingTokenValues()[0].textModelPending, false);
  runtime.sendMessage = send;
  h.listeners.seeking();
  h.listeners.seeked();
  await h.advance(0);
  assert.strictEqual(h.messages.filter(m => m.type === "scoreText").length, 1);
  assert.strictEqual(JSON.parse(h.posted[0].uncensoredWhisperResolution).word, "shit");
});

test("Scoring failure unblocks every pending Whisper slot and uses deterministic fallback", async () => {
  const h = makeHarness([]);
  h.textWorker((data, done) => done({ error: "worker lost" }));
  const tokens = [{ ...h.token(0), deterministicWord: "fuck" }, h.token(1), h.token(2)];
  h.audio.setOptions({ rulesEnabled: true, whisperEnabled: true }, { tokens, timeline: [] }, "a");
  await h.advance(0);
  assert.strictEqual(h.messages.filter(m => m.type === "scoreText").length, 2, "one bounded retry");
  assert.ok(h.messages.some(m => m.type === "preload"));
  assert.deepStrictEqual(Array.from(h.audio.pendingTokenValues(), t => [t.tokenIndex, t.textModelPending]),
    [[1, false], [2, false]]);
  assert.strictEqual(JSON.parse(h.posted[0].uncensoredWhisperResolution).word, "fuck");
  h.textWorker((data, done) => done({ word: "shit", p: 0.99 }));
  h.audio.setOptions({ rulesEnabled: true, whisperEnabled: false });
  await h.advance(0);
  assert.strictEqual(h.messages.filter(m => m.type === "scoreText").length, 5, "a mode change can recover");
  assert.strictEqual(JSON.parse(h.posted.at(-1).uncensoredWhisperResolution).source, "text-model");
});

test("A later text failure preserves earlier per-slot eligibility, probabilities and fallback", async () => {
  for (const word of ["shit", ""]) {
    const h = makeHarness([done => done({ decision: { decisions: [{
      word, evidence: word ? "candidate-score" : "none", head: { word: "shit", p: 0.1 }
    }] } })]);
    const raw = "what the [__]";
    let scores = 0, decodes = 0;
    h.textWorker((data, done) => done(++scores === 1
      ? { word: "shit", p: 0.4, probs: new Float32Array(65) } : { error: "lost worker" }));
    h.context.AudioContext = class {
      async decodeAudioData() {
        decodes++;
        return { duration: 3, sampleRate: 16000, length: 48000, numberOfChannels: 1,
          getChannelData() { return new Float32Array(48000); } };
      }
    };
    const track = { tokens: [{ ...h.token(0), context: raw, deterministicWord: "fuck" }, h.token(1, 1, 55)],
      timeline: [timedCue(raw, 0, 3), timedCue("say [__] now", 54, 60, 1)] };
    h.audio.setOptions({ rulesEnabled: true, whisperEnabled: true }, track, "a");
    await h.advance(0);
    assert.strictEqual(scores, 3);
    h.audio.rememberTimedTextData(track, "a");
    await h.audio.setSabrAudioData({ buffer: new ArrayBuffer(16), startMs: 0, durationMs: 3000 });
    await h.advance(0);
    assert.strictEqual(decodes, 1);
    assert.strictEqual(h.messages.find(m => m.type === "transcribe").data.options.slots[0].textProbs.length, 65);
    assert.deepStrictEqual(Array.from(h.audio.pendingTokenValues(), t => [t.tokenIndex, t.textModelPending]), [[1, false]]);
    assert.strictEqual(h.renderCaption(raw), word ? "what the shit" : raw);
  }
});

test("Seek recovery clears temporary rule fills even when the new score abstains", async () => {
  const h = makeHarness([]);
  const raw = "what the [__]";
  h.textWorker((data, done) => done({ error: "worker unavailable" }));
  h.audio.setOptions({ rulesEnabled: true, whisperEnabled: false }, {
    tokens: [{ ...h.token(0), context: raw, deterministicWord: "fuck" }],
    timeline: [timedCue(raw, 0, 3)]
  }, "a");
  await h.advance(0);
  assert.strictEqual(h.renderCaption(raw), "what the fuck");
  assert.strictEqual(JSON.parse(h.posted[0].uncensoredWhisperResolution).temporary, true);
  h.textWorker((data, done) => done({ word: "shit", p: 0.4 }));
  h.listeners.seeking();
  h.listeners.seeked();
  await h.advance(0);
  assert.strictEqual(h.segments[0].textContent, raw);
  assert.strictEqual(h.renderCaption(raw), raw);
});

test("Late arrivals and seeks use the lifetime of a visible cue and bound malformed tails", async () => {
  for (const [time, end, expected] of [[1.8, 1.5, 1], [6, 9, 1], [9, 9, 0], [20, 20000, 0]]) {
    const h = makeHarness([done => done({ decision: { decisions: [{ word: "shit", evidence: "candidate-score" }] } })]);
    h.context.AudioContext = class {
      async decodeAudioData() {
        return { duration: 3, sampleRate: 16000, length: 48000, numberOfChannels: 1,
          getChannelData() { return new Float32Array(48000); } };
      }
    };
    h.audio.setOptions({ rulesEnabled: false, whisperEnabled: true });
    h.video.currentTime = time;
    const packet = () => h.audio.setSabrAudioData({ buffer: new ArrayBuffer(1), startMs: 0, durationMs: 3000 });
    await packet();
    const raw = "say [__] now";
    h.audio.rememberTimedTextData(h.context.UncensoredTimedText.collectTimedTextData(JSON.stringify({
      events: [{ tStartMs: 0, dDurationMs: end * 1000, segs: [{ utf8: raw, tOffsetMs: 1000 }] }]
    }), false), "a");
    await h.audio.setSabrAudioData(null);
    await h.advance(0);
    const runs = () => h.messages.filter(m => m.type === "transcribe").length;
    assert.strictEqual(runs(), expected, "initial playhead " + time);
    if (!expected) {
      await packet();
      await h.advance(0);
      assert.strictEqual(runs(), 0, "expired cues skip newly arriving audio too");
      h.video.currentTime = 3;
      h.listeners.seeking();
      h.listeners.seeked();
      await packet();
      await h.advance(0);
    }
    assert.strictEqual(runs(), 1);
    assert.strictEqual(h.renderCaption(raw), "say shit now");
  }
});

test("Context guesses stay local until an audio abstention confirms the fallback", async () => {
  let reply;
  const h = makeHarness([done => { reply = done; }]);
  h.context.UncensoredRules.applyDeterministicRules = () => ({ replacements: [{ word: "fuck" }] });
  h.audio.setOptions({ rulesEnabled: true, whisperEnabled: true });
  h.addAudio();
  const raw = "say [__] now";
  h.audio.rememberTimedTextData({ tokens: [h.token(0)], timeline: [timedCue(raw, 0, 3)] }, "a");
  await h.advance(0);
  assert.strictEqual(h.renderCaption(raw), "say fuck now");
  assert.strictEqual(h.posted.length, 0);
  reply({ decision: { decisions: [{ word: "", evidence: "none" }] } });
  await h.advance(0);
  assert.strictEqual(JSON.parse(h.posted[0].uncensoredWhisperResolution).confirmed, true);
});

test("Provisional text-model fill is replaced on the same DOM node by Whisper", async () => {
  let reply;
  const h = makeHarness([(callback) => { reply = callback; }]);
  h.textWorker((data, done) => done({ word: "shit", p: 0.90, probs: new Float32Array(65) }));
  const raw = "piece of [__] now";
  const segment = { textContent: raw };
  h.segments.push(segment);
  h.audio.setOptions({ rulesEnabled: true, whisperEnabled: true, whisperFirst: false });
  h.addAudio();
  h.audio.rememberTimedTextData({
    tokens: [{ ...h.token(0), context: raw }],
    timeline: [timedCue(raw, 0, 3, 0)]
  }, "track-a", "video-a");
  await h.advance(0);
  assert.strictEqual(segment.textContent, "piece of shit now");
  assert.strictEqual(h.posted.length, 0, "the page response must not contain provisional text");
  assert.ok(reply);
  reply({ decision: { decisions: [{ word: "fuck", evidence: "candidate-score", head: { word: "fuck", p: 0.96 } }] } });
  await h.advance(0);
  assert.strictEqual(segment.textContent, "piece of fuck now");
  assert.strictEqual(JSON.parse(h.posted[0].uncensoredWhisperResolution).word, "fuck");
});

test("Same-track edit to a later cue invalidates shipped text-model score and retires in-flight Whisper", async () => {
  let reply;
  const h = makeHarness([
    (callback) => { reply = callback; },
    (callback) => callback({ decision: { decisions: [{ word: "fucking", evidence: "acoustic-head", head: { word: "fucking", p: 0.96 } }] } })
  ]);
  const textModel = require("../src/text-model");
  const model = textModel.parse(fs.readFileSync(require.resolve("../src/models/text-model.bin")));
  h.textWorker(({ left, right }, done) => {
    const probs = textModel.scoreSlices(model, left, right);
    done({ ...textModel.top(model, probs), probs });
  });
  const raw = "I was [__]";
  const segment = { textContent: raw };
  h.segments.push(segment);
  h.audio.setOptions({ rulesEnabled: true, whisperEnabled: false, whisperFirst: false });
  h.audio.rememberTimedTextData({
    tokens: [{ ...h.token(0), context: raw }],
    timeline: [timedCue(raw, 0, 3, 0), timedCue("up", 5, 7, 1)]
  }, "track-a", "video-a");
  await h.advance(0);
  const firstWord = segment.textContent;
  h.audio.rememberTimedTextData({
    tokens: [{ ...h.token(0), context: raw }],
    timeline: [timedCue(raw, 0, 3, 0), timedCue("around", 5, 7, 1)]
  }, "track-a", "video-a");
  await h.advance(0);
  assert.strictEqual(firstWord, "I was fucked");
  assert.strictEqual(segment.textContent, "I was fucking");

  // Also ensure a same-track edit retires an in-flight text-assisted Whisper request.
  const h2 = makeHarness([
    (callback) => { reply = callback; },
    (callback) => callback({ decision: { decisions: [{ word: "fucking", evidence: "candidate-score", head: { word: "fucking", p: 0.96 } }] } })
  ]);
  h2.textWorker(({ right }, done) => done({
    word: right.at(-1) === "up" ? "fucked" : "fucking", p: 0.80, probs: new Float32Array(65)
  }));
  const seg2 = { textContent: raw };
  h2.segments.push(seg2);
  h2.audio.setOptions({ rulesEnabled: true, whisperEnabled: true, whisperFirst: false });
  h2.addAudio();
  h2.audio.rememberTimedTextData({
    tokens: [{ ...h2.token(0), context: raw }],
    timeline: [timedCue(raw, 0, 3, 0), timedCue("up", 5, 7, 1)]
  }, "track-a", "video-a");
  await h2.advance(0);
  assert.ok(reply);
  h2.audio.rememberTimedTextData({
    tokens: [{ ...h2.token(0), context: raw }],
    timeline: [timedCue(raw, 0, 3, 0), timedCue("around", 5, 7, 1)]
  }, "track-a", "video-a");
  reply({ decision: { decisions: [{ word: "fucked", evidence: "acoustic-fusion", head: { word: "fucked", p: 0.96 } }] } });
  await h2.advance(0);
  assert.strictEqual(seg2.textContent, "I was fucking");
});

test("Rules-only to Whisper-only mode switch clears text-model fill and runs Whisper without textProbs", async () => {
  const h = makeHarness([(callback) => callback({ decision: { decisions: [
    { word: "shit", evidence: "candidate-score", head: { word: "shit", p: 0.97 } }
  ] } })]);
  h.textWorker((data, done) => done({ word: "fuck", p: 0.96, probs: new Float32Array(65) }));
  const raw = "what the [__]";
  const segment = { textContent: raw };
  h.segments.push(segment);
  h.audio.setOptions({ rulesEnabled: true, whisperEnabled: false, whisperFirst: false });
  h.audio.rememberTimedTextData({
    tokens: [{ ...h.token(0), context: raw }],
    timeline: [timedCue(raw, 0, 3, 0)]
  }, "track-a", "video-a");
  await h.advance(0);
  assert.strictEqual(segment.textContent, "what the fuck");

  h.audio.setOptions({ rulesEnabled: false, whisperEnabled: true, whisperFirst: false });
  assert.strictEqual(segment.textContent, raw);
  h.addAudio();
  await h.advance(0);
  const req = h.messages.find((m) => m.type === "transcribe");
  assert.strictEqual(req.data.options.slots[0].textProbs, undefined);
  assert.strictEqual(segment.textContent, "what the shit");
});

for (const mode of ["whisper-first", "whisper", "rules-first"]) {
  test(mode + " keeps both answers through repeated Sound check changes after a cascade hit", async () => {
    const h = makeHarness([
      (callback) => callback({ decision: { decisions: [
        { word: "shit", evidence: "acoustic-head", head: { word: "shit", p: 0.98 } }
      ] } }),
      (callback) => callback({ decision: { decisions: [
        { word: "fuck", evidence: "candidate-score" }
      ] } })
    ]);
    const raw = "say [__] now";
    const segment = { textContent: raw };
    h.segments.push(segment);
    if (mode === "rules-first") h.textWorker((data, done) => done({ word: "shit", p: 0.4, probs: new Float32Array(65) }));
    const setSound = acousticHead => h.audio.setOptions({
      rulesEnabled: mode !== "whisper", whisperFirst: mode === "whisper-first", whisperEnabled: true, acousticHead
    });
    setSound(true);
    h.addAudio();
    h.audio.rememberTimedTextData({
      tokens: [h.token(0)],
      timeline: [timedCue(raw, 0, 3, 0)]
    }, "track-a", "video-a");
    await h.advance(0);
    assert.strictEqual(segment.textContent, "say shit now");
    assert.strictEqual(h.audio.mediaAudio.segments.length, 0);

    // Turn Sound check off without adding more audio: retained PCM runs the decoder.
    setSound(false);
    await h.advance(0);
    const requests = h.messages.filter((m) => m.type === "transcribe");
    assert.deepStrictEqual(requests.map((r) => r.data.options.acousticHead), [true, false]);
    assert.strictEqual(segment.textContent, "say fuck now");
    for (const enabled of [true, false, true]) {
      setSound(enabled);
      await h.advance(0);
      assert.strictEqual(segment.textContent, enabled ? "say shit now" : "say fuck now");
      assert.strictEqual(h.audio.pendingTokenValues().length, 0);
      assert.strictEqual(h.messages.filter(m => m.type === "transcribe").length, 2);
    }
  });
}

test("A prefilled word with an attached suffix keeps sibling markers aligned", async () => {
  for (const suffix of ["", "'s", "’S", "ing"]) {
    const h = makeHarness([done => done({ decision: { decisions: ["fuck", "shit"]
      .map(word => ({ word, evidence: "candidate-score" })) } })]);
    const raw = "what the [__]" + suffix + " that [__]";
    h.audio.setOptions({ rulesEnabled: false });
    h.addAudio(4);
    h.audio.rememberTimedTextData({
      tokens: [h.token(0), h.token(1, 0, 1.2)].map(token => ({ ...token, context: raw })),
      timeline: [timedCue(raw, 0, 3)]
    }, "a");
    await h.advance(0);
    const resolved = "what the fuck" + suffix + " that shit";
    assert.strictEqual(h.renderCaption(raw.replace("[__]", "fuck")), resolved);
    assert.strictEqual(h.renderCaption(raw), resolved);
    const mismatch = raw.replace("[__]", "fake");
    assert.strictEqual(h.renderCaption(mismatch), mismatch);
  }
});

test("3. Whisper posts a decision for a slot with a suffix", async () => {
  for (const suffix of ["'s", "’S", "ing"]) {
    const h = makeHarness([(callback) => callback({ decision: { decisions: [
      { word: "shit", evidence: "candidate-score" }
    ] } })]);
    const raw = `For [__]${suffix} sake`;
    const segment = { textContent: `For fuck${suffix} sake` };
    h.segments.push(segment);
    h.audio.setOptions({ whisperFirst: true });
    h.addAudio();
    h.audio.rememberTimedTextData({
      tokens: [{ ...h.token(0), context: raw, deterministicWord: "fuck" }],
      timeline: [timedCue(raw, 0, 3)]
    }, "track-a", "video-a");
    await h.advance(0);
    assert.strictEqual(JSON.parse(h.posted.at(-1).uncensoredWhisperResolution).word, "shit");
    assert.strictEqual(segment.textContent, `For fuck${suffix} sake`);
  }
});

test("4. Whisper first keeps a cached word heard in Whisper only", async () => {
  const h = makeHarness([(callback) => callback({ decision: { decisions: [
    { word: "shit", evidence: "candidate-score", head: { word: "shit", p: 0.98 } }
  ] } })]);
  const raw = "what the [__]";
  const segment = { textContent: raw };
  h.segments.push(segment);
  h.audio.setOptions({ rulesEnabled: false });
  h.addAudio();
  const cue = { tokens: [{ ...h.token(0), context: raw }], timeline: [timedCue(raw, 0, 3)] };
  h.audio.rememberTimedTextData(cue, "track-a", "video-a");
  await h.advance(0);
  assert.strictEqual(segment.textContent, "what the shit");
  h.audio.setOptions({ whisperFirst: true });
  cue.tokens[0].deterministicWord = "fuck";
  h.audio.rememberTimedTextData(cue, "track-a", "video-a");
  assert.strictEqual(segment.textContent, "what the shit");

  h.audio.setOptions({ rulesEnabled: false, whisperEnabled: false });
  h.audio.setOptions({ rulesEnabled: false, whisperEnabled: true });
  h.audio.rememberTimedTextData({ tokens: [{ ...h.token(0), context: raw }], timeline: cue.timeline },
    "track-a", "video-a");
  assert.strictEqual(h.renderCaption(raw), "what the shit");
  assert.strictEqual(h.audio.pendingTokenValues().length, 0);
  assert.strictEqual(h.messages.filter((message) => message.type === "transcribe").length, 1);
});

test("5. Off leaves an already filled on-screen cue as displayed", () => {
  const h = makeHarness([]);
  const segment = { textContent: "say fuck now" };
  h.segments.push(segment);
  h.audio.setOptions({ rulesEnabled: true, whisperEnabled: false });
  h.audio.rememberTimedTextData({
    tokens: [{ ...h.token(0), deterministicWord: "fuck" }],
    timeline: [timedCue("say [__] now", 0, 3)]
  }, "track-a", "video-a");
  h.audio.setOptions({ rulesEnabled: false, whisperEnabled: false });
  assert.strictEqual(segment.textContent, "say fuck now");
  assert.strictEqual(h.renderCaption("say [__] now"), "say [__] now");
});

test("6. Enabling Sound check requeues a decoder-only abstention", async () => {
  const h = makeHarness([
    (callback) => callback({ decision: { decisions: [{ word: "", evidence: "none" }] } }),
    (callback) => callback({ decision: { decisions: [
      { word: "shit", evidence: "acoustic-head", decoderWord: "", head: { word: "shit", p: 0.98 } }
    ] } })
  ]);
  h.start([h.token(0)], "track-a", "video-a", false, 3, { acousticHead: false });
  await h.advance(0);
  assert.strictEqual(h.audio.pendingTokenValues().length, 0);
  h.audio.setOptions({ rulesEnabled: false, acousticHead: true });
  h.listeners.seeking();
  h.addAudio();
  await h.advance(0);
  assert.deepStrictEqual(h.messages.filter((message) => message.type === "transcribe")
    .map((message) => message.data.options.acousticHead), [false, true]);
  assert.strictEqual(JSON.parse(h.posted.at(-1).uncensoredWhisperResolution).word, "shit");
  assert.strictEqual(h.audio.pendingTokenValues().length, 0);
});

test("#5. A Sound check retry that abstains clears the earlier decoder fill", async () => {
  const h = makeHarness([
    (callback) => callback({ decision: { decisions: [
      { word: "shit", evidence: "candidate-score" },
      { word: "fuck", evidence: "candidate-score" }
    ] } }),
    (callback) => callback({ decision: { decisions: [
      { word: "", evidence: "none", head: { word: "fuck", p: 0.4 } }
    ] } })
  ]);
  const tokens = [h.token(0), h.token(1, 1, 1.2)];
  tokens[0].context = "oh [__] well";
  const timeline = tokens.map((token) => timedCue(token.context, 0, 3, token.tokenIndex));
  h.audio.setOptions({ rulesEnabled: false, acousticHead: false });
  h.addAudio();
  h.audio.rememberTimedTextData({ tokens, timeline }, "track-a", "video-a");
  await h.advance(0);
  assert.strictEqual(h.renderCaption(tokens[1].context), "say fuck now");

  h.video.currentTime = 2.1;
  h.audio.setOptions({ rulesEnabled: false, acousticHead: true });
  h.listeners.seeking();
  h.addAudio();
  await h.advance(0);
  const requests = h.messages.filter((message) => message.type === "transcribe");
  assert.deepStrictEqual(Array.from(requests[0].data.options.slots, (slot) => slot.tokenIndex), [0, 1]);
  assert.deepStrictEqual(Array.from(requests[1].data.options.slots, (slot) => slot.tokenIndex), [1]);
  assert.strictEqual(h.renderCaption(tokens[1].context), tokens[1].context);
  const latest = JSON.parse(h.posted.at(-1).uncensoredWhisperResolution);
  assert.strictEqual(latest.tokenIndex, 1);
  assert.strictEqual(latest.word, "");
});

test("#8. A skipped head attempt retries once after reactivation", async () => {
  const skipped = (callback) => callback({ decision: { decisions: [{ word: "", evidence: "none" }] } });
  const h = makeHarness([skipped, skipped]);
  h.start([h.token(0)]);
  await h.advance(0);
  assert.strictEqual(h.audio.pendingTokenValues().length, 0);

  h.audio.setOptions({ rulesEnabled: false, whisperEnabled: false });
  h.audio.setOptions({ rulesEnabled: false, whisperEnabled: true });
  h.listeners.seeking();
  h.addAudio();
  await h.advance(0);
  assert.strictEqual(h.messages.filter((message) => message.type === "transcribe").length, 2);
  assert.strictEqual(h.audio.pendingTokenValues().length, 0);

  h.audio.rememberTimedTextData({ tokens: [h.token(0)], timeline: [] }, "track-a", "video-a");
  h.addAudio();
  await h.advance(0);
  assert.strictEqual(h.messages.filter((message) => message.type === "transcribe").length, 2);
});

test("#8. Scoring on a restarted worker requeues earlier skipped slots", async () => {
  const h = makeHarness([
    (callback) => callback({ decision: { workerId: "first", decisions: [{ word: "", evidence: "none" }] } }),
    (callback) => callback({ decision: { workerId: "second", decisions: [
      { word: "fuck", evidence: "candidate-score", head: { word: "fuck", p: 0.98 } }
    ] } }),
    (callback) => callback({ decision: { workerId: "second", decisions: [
      { word: "shit", evidence: "acoustic-head", head: { word: "shit", p: 0.98 } }
    ] } })
  ]);
  const first = h.token(0);
  h.start([first]);
  await h.advance(0);
  assert.strictEqual(h.audio.pendingTokenValues().length, 0);

  const second = h.token(1, 1, 8);
  h.addAudio(10);
  h.audio.rememberTimedTextData({ tokens: [first, second], timeline: [] }, "track-a", "video-a");
  await h.advance(0);
  assert.deepStrictEqual(h.messages.filter((message) => message.type === "transcribe")
    .map((message) => Array.from(message.data.options.slots, (slot) => slot.tokenIndex)), [[0], [1], [0]]);
  assert.strictEqual(h.audio.pendingTokenValues().length, 0);
});

test("A restarted speech worker can replace a final text fallback after an abstention", async () => {
  const h = makeHarness([
    done => done({ decision: { workerId: "first", decisions: [{ word: "", evidence: "none" }] } }),
    done => done({ decision: { workerId: "second", decisions: [
      { word: "shit", evidence: "acoustic-head", head: { word: "shit", p: 0.98 } }
    ] } }),
    done => done({ decision: { workerId: "second", decisions: [
      { word: "fuck", evidence: "acoustic-head", head: { word: "fuck", p: 0.98 } }
    ] } })
  ]);
  h.textWorker((data, done) => done({ word: "shit", p: 0.90 }));
  h.audio.setOptions({ rulesEnabled: true, whisperEnabled: true, whisperFirst: false, acousticHead: true });
  const raw = "say [__] now";
  h.addAudio(38);
  h.audio.rememberTimedTextData({
    tokens: [h.token(0), h.token(1, 1, 35)],
    timeline: [timedCue(raw, 0, 3), timedCue(raw, 34, 37, 1)]
  }, "track-a");
  await h.advance(0);
  assert.deepStrictEqual(h.messages.filter(m => m.type === "transcribe")
    .map(m => Array.from(m.data.options.slots, slot => slot.tokenIndex)), [[0], [1], [0]]);
  assert.strictEqual(h.renderCaption(raw), "say fuck now");
  const published = h.posted.map(m => JSON.parse(m.uncensoredWhisperResolution));
  assert.deepStrictEqual(published.filter(r => r.tokenIndex === 0).map(r => [r.word, r.source]),
    [["shit", "text-model"], ["fuck", "media"]]);
});

async function hybridUsesFullWhisperPath() {
  const h = makeHarness([(callback) => callback({ decision: { decisions: [{
    word: 'shit', evidence: 'transcript', hybridCrossFamily: true
  }] } })]);
  const deterministic = Object.assign(h.token(0), {
    deterministicWord: 'fuck', deterministicCandidates: ['fuck'],
    deterministicTier: 'fallback', candidates: ['fuck']
  });
  h.start([deterministic], 'track-a', 'video-a', true, 3, { whisperFirst: true });
  await h.advance(0);
  const request = h.messages.find((message) => message.type === 'transcribe');
  assert.ok(request, 'Whisper first must check rule-filled slots');
  assert.ok(request.data.candidates.includes('fuck'));
  assert.ok(request.data.candidates.includes('shit'));
  assert.deepStrictEqual(Array.from(request.data.candidates), ['fuck', 'shit']);
  assert.strictEqual(JSON.parse(h.posted.at(-1).uncensoredWhisperResolution).word, 'shit');
}

async function replacesOnlyTheVisibleBlank() {
  const h = makeHarness([(callback) => callback({ decision: { decisions: [{
    word: "shit", evidence: "candidate-score", hybridCrossFamily: true
  }] } })]);
  const segment = { textContent: "fuck, say fuck now" };
  h.segments.push(segment);
  h.audio.setOptions({ whisperFirst: true });
  h.addAudio();
  h.audio.rememberTimedTextData({
    tokens: [Object.assign(h.token(0), { deterministicWord: "fuck" })],
    timeline: [{ text: "fuck, say [__] now", startTime: 0, endTime: 3, firstTokenIndex: 0 }]
  }, "track-a", "video-a");
  assert.strictEqual(segment.textContent, "fuck, say fuck now");
  await h.advance(0);
  assert.strictEqual(segment.textContent, "fuck, say fuck now");
  assert.strictEqual(h.renderCaption("fuck, say [__] now"), "fuck, say shit now");
}

async function ruleFallbackStaysRuleEvidence() {
  for (const source of ["context", "deterministic"]) {
    const h = makeHarness([(callback) => callback({ decision: { decisions: [{
      word: "fuck", source, evidence: "rule"
    }] } })]);
    const token = h.token(0);
    if (source === "deterministic") Object.assign(token, { deterministicWord: "fuck", deterministicAmbiguous: true });
    else h.context.UncensoredRules.applyDeterministicRules = () => ({ replacements: [{ word: "fuck" }] });
    const segment = { textContent: token.context };
    h.segments.push(segment);
    h.audio.setOptions({ whisperFirst: true });
    h.addAudio();
    h.audio.rememberTimedTextData({ tokens: [token],
      timeline: [{ text: token.context, startTime: 0, endTime: 3, firstTokenIndex: 0 }]
    }, "track-a", "video-a");
    await h.advance(0);
    assert.strictEqual(segment.textContent, "say fuck now");
    assert.strictEqual(JSON.parse(h.posted.at(-1).uncensoredWhisperResolution).source, source);
    h.audio.setOptions({ rulesEnabled: false, whisperEnabled: true });
    assert.strictEqual(h.renderCaption(token.context), token.context);
    assert.strictEqual(h.audio.pendingTokenValues().length, 0, "the decoder already abstained");
  }
}

async function reportsWindowTimingToBackground() {
  const h = makeHarness([(callback) => callback({ decision: { inferenceMs: 690, decisions: [{ word: "fuck" }] } })]);
  h.start([h.token(0)]);
  await h.advance(0);
  const timing = h.messages.find((message) => message.type === "recordSpeed");
  assert.ok(timing, "the shared host receives the measurement");
  assert.strictEqual(timing.data.seconds, 0.69);
  assert.strictEqual(timing.data.slots, 1);
}

async function successAfterTransient() {
  const h = makeHarness([
    (callback) => callback({ error: "temporary" }),
    (callback) => callback({ decision: { decisions: [{ word: "fuck", evidence: "transcript" }] } })
  ]);
  h.start([h.token(0)]);
  await h.advance(0);
  await h.advance(250);
  assert.strictEqual(h.messages.filter((message) => message.type === "transcribe").length, 2);
  assert.strictEqual(h.audio.pendingTokenValues().length, 0);
  assert.strictEqual(JSON.parse(h.posted[0].uncensoredWhisperResolution).word, "fuck");
}

async function exhaustedCap() {
  const h = makeHarness([(callback) => callback({ error: "temporary" }),
    (callback) => callback({ error: "temporary" })]);
  h.start([h.token(0)]);
  await h.advance(0);
  await h.advance(250);
  assert.strictEqual(h.messages.filter((message) => message.type === "transcribe").length, 2);
  assert.strictEqual(h.audio.pendingTokenValues().length, 0);
}

async function emptyDoesNotRetry() {
  const h = makeHarness([(callback) => callback({ decision: { decisions: [{ word: "", transcript: "", evidence: "none" }] } })]);
  h.start([h.token(0)]);
  await h.advance(0);
  await h.advance(1000);
  assert.strictEqual(h.messages.filter((message) => message.type === "transcribe").length, 1);
  assert.strictEqual(h.audio.pendingTokenValues().length, 0);
  assert.strictEqual(h.posted.length, 0);
}

async function rulesFirstSkipsRuleFills() {
  const h = makeHarness([(callback) => callback({ decision: { decisions: [{ word: "shit", evidence: "candidate-score" }] } })]);
  const ruled = Object.assign(h.token(0), { deterministicWord: "fuck", deterministicCandidates: ["fuck"] });
  const ambiguous = Object.assign(h.token(1, 1, 1.2), { deterministicWord: "fuck", deterministicAmbiguous: true });
  h.start([ruled, ambiguous], "track-a", "video-a", true);
  await h.advance(0);
  const requests = h.messages.filter((message) => message.type === "transcribe");
  assert.strictEqual(requests.length, 1);
  assert.strictEqual(requests[0].data.options.slots.length, 1, "only the ambiguous slot is scored");
}

async function nearbyTokensShareWindow() {
  const h = makeHarness([(callback) => callback({ error: "temporary" }),
    (callback) => callback({ decision: { decisions: [
      { word: "fuck", evidence: "candidate-score" }, { word: "shit", evidence: "candidate-score" }
    ] } })]);
  h.start([Object.assign(h.token(0, 4, 1), { precedingWords: [{ word: "oh", time: 0.5 }], nextWord: "no" }),
    Object.assign(h.token(1, 4, 1.2), { precedingWords: [{ word: "oh", time: 0.5 }, { word: "no", time: 1.1 }] })]);
  await h.advance(0);
  await h.advance(250);
  const requests = h.messages.filter((message) => message.type === "transcribe");
  assert.strictEqual(requests.length, 2);
  assert.strictEqual(JSON.stringify(requests[0].data.options.slots.map((slot) =>
    [slot.tokenIndex, slot.prefix.map((word) => word.word).join(" "), slot.nextWord || ""])),
  JSON.stringify([[0, "oh", "no"], [1, "oh no", ""]]));
  // The acoustic head needs each slot's time from the window start; it is on by default.
  assert.strictEqual(JSON.stringify(requests[0].data.options.slots.map((slot) => slot.time)), "[1,1.2]");
  assert.strictEqual(requests[0].data.options.acousticHead, true);
  assert.strictEqual(h.audio.pendingTokenValues().length, 0);
  assert.strictEqual(h.posted.length, 2);
}

// Changing Sound check uses the decoder decision already computed in the same window.
async function acousticHeadSwitch(evidence = "acoustic-head") {
  const decoderWord = evidence === "acoustic-fusion" ? "fuck" : "";
  const h = makeHarness([(callback) => callback({ decision: { decisions: [{ word: "shit", evidence,
    decoderWord, head: { word: "shit", p: 0.987 } }] } })]);
  const debug = [];
  h.context.localStorage = { getItem: (key) => key === "uncensoredDebug" ? "1" : null };
  h.context.console = { debug: (line) => debug.push(line), warn() {} };
  const segment = { textContent: "say [__] now" };
  h.segments.push(segment);
  h.start([h.token(0)]);
  h.audio.rememberTimedTextData({ tokens: [h.token(0)],
    timeline: [{ text: "say [__] now", startTime: 0, endTime: 3, firstTokenIndex: 0 }] }, "track-a", "video-a");
  await h.advance(0);
  // Debug log: head status at model start, and the head's top word when it was consulted.
  assert.ok(debug.includes('[uncensored] whisper model started {"acousticHead":"loaded"}'), debug.join("\n"));
  // A fused decision also names the decoder's word.
  assert.ok(debug.includes(`[uncensored] whisper decision {"token":0,"word":"shit","evidence":"${evidence}","head":"shit 0.99"` +
    `,"decoder":"${decoderWord}"}`), debug.join("\n"));
  assert.strictEqual(JSON.parse(h.posted[0].uncensoredWhisperResolution).evidence, evidence);
  h.audio.setOptions({ rulesEnabled: false, whisperEnabled: true, audioEnabled: true, videoId: "video-a",
    acousticHead: false });
  assert.strictEqual(h.audio.mediaAudio.segments.length, 0);
  await h.advance(0);
  const requests = h.messages.filter((message) => message.type === "transcribe");
  assert.strictEqual(requests.length, 1);
  assert.strictEqual(h.audio.pendingTokenValues().length, 0);
  assert.strictEqual(h.renderCaption("say [__] now"), `say ${decoderWord || "[__]"} now`);
  if (decoderWord) assert.strictEqual(JSON.parse(h.posted.at(-1).uncensoredWhisperResolution).word, decoderWord);
  h.audio.setOptions({ rulesEnabled: false, whisperEnabled: true, acousticHead: true });
  assert.strictEqual(h.renderCaption("say [__] now"), "say shit now");
}

async function disabledHeadStillAllowsRuleFallback() {
  const h = makeHarness([(callback) => callback({ decision: { decisions: [{
    word: "shit", decoderWord: "", evidence: "acoustic-head", hybridCrossFamily: true
  }] } })]);
  const token = Object.assign(h.token(0), { deterministicWord: "fuck", deterministicAmbiguous: true });
  const segment = { textContent: token.context };
  h.segments.push(segment);
  h.audio.setOptions({ whisperFirst: true });
  h.addAudio();
  h.audio.rememberTimedTextData({ tokens: [token],
    timeline: [{ text: token.context, startTime: 0, endTime: 3, firstTokenIndex: 0 }]
  }, "track-a", "video-a");
  await h.advance(0);
  assert.strictEqual(segment.textContent, "say shit now");
  h.audio.setOptions({ whisperFirst: true, acousticHead: false });
  assert.strictEqual(h.renderCaption(token.context), "say fuck now");
  assert.strictEqual(JSON.parse(h.posted.at(-1).uncensoredWhisperResolution).source, "deterministic");
}

// A same-track refresh that rewrites a slot drops the old slot's in-flight result.
async function sameTrackRefreshDropsStaleResult() {
  let reply;
  const h = makeHarness([(callback) => { reply = callback; }]);
  h.start([h.token(0)]);
  await h.advance(0);
  assert.ok(reply, "the original slot is in flight");
  h.audio.rememberTimedTextData({ tokens: [Object.assign(h.token(0), { context: "said [__] later" })], timeline: [] },
    "track-a", "video-a");
  reply({ decision: { decisions: [{ word: "fuck", evidence: "candidate-score" }] } });
  await h.advance(0);
  assert.ok(!h.posted.some((message) => message.uncensoredWhisperResolution &&
    JSON.parse(message.uncensoredWhisperResolution).word === "fuck"), "stale result must not publish");
}

// Audio ends with the video, so a slot in its last 1.5 s must still get a window.
async function endOfVideoSlotScored() {
  const h = makeHarness([(callback) => callback({ decision: { decisions: [{ word: "fuck", evidence: "candidate-score" }] } })]);
  h.video.currentTime = 8;
  h.video.duration = 10;
  h.start([h.token(0, 0, 9.5)], "track-a", "video-a", false, 10);
  await h.advance(0);
  assert.strictEqual(h.messages.filter((message) => message.type === "transcribe").length, 1);
  assert.strictEqual(JSON.parse(h.posted[0].uncensoredWhisperResolution).word, "fuck");
}

async function passedSlotsNotScored() {
  const h = makeHarness([(callback) => callback({ decision: { decisions: [{ word: "fuck", evidence: "candidate-score" }] } })]);
  h.video.currentTime = 5;
  h.start([Object.assign(h.token(0, 0, 2), { precedingWords: [{ word: "passed", time: 1 }] }),
    Object.assign(h.token(1, 1, 8), { precedingWords: [{ word: "upcoming", time: 7 }] })],
    "track-a", "video-a", false, 20);
  await h.advance(0);
  await h.advance(0);
  const requests = h.messages.filter((message) => message.type === "transcribe");
  assert.strictEqual(requests.length, 1, "slots behind the playhead are not scored");
  assert.deepStrictEqual(requests[0].data.options.slots[0].prefix, [{ word: "upcoming", time: 7 }]);
}

async function staleWorkIsAborted() {
  const h = makeHarness([(callback) => callback({ error: "temporary" })]);
  h.start([h.token(0)]);
  await h.advance(0);
  h.context.location.href = "https://www.youtube.com/watch?v=video-b";
  h.listeners["yt-navigate-finish"]();
  await h.advance(250);
  assert.strictEqual(h.messages.filter((message) => message.type === "transcribe").length, 1);
  h.start([h.token(1)], "track-a", "video-b");
  assert.strictEqual(h.audio.pendingTokenValues().length, 1);
  h.start([h.token(2)], "track-b", "video-b");
  assert.strictEqual(h.audio.pendingTokenValues().length, 1);

  const disabled = makeHarness([(callback) => callback({ error: "temporary" })]);
  disabled.start([disabled.token(0)]);
  await disabled.advance(0);
  disabled.audio.setOptions({ rulesEnabled: false, whisperEnabled: false, audioEnabled: true, videoId: "video-a" });
  await disabled.advance(250);
  assert.strictEqual(disabled.messages.filter((message) => message.type === "transcribe").length, 1);
  assert.strictEqual(disabled.audio.pendingTokenValues().length, 0);
}

async function trackAndSeekCancelBackoff() {
  for (const change of ['track', 'seek', 'audio']) {
    const h = makeHarness([(callback) => callback({ error: "temporary" })]);
    h.start([h.token(0)]);
    await h.advance(0);
    h.audio.mediaAudio.segments = [];
    if (change === 'track') h.audio.rememberTimedTextData({ tokens: [], timeline: [] }, 'track-b', 'video-a');
    if (change === 'seek') h.listeners.seeking();
    if (change === 'audio') h.audio.setOptions({ rulesEnabled: false, audioEnabled: false });
    await h.advance(250);
    assert.strictEqual(h.messages.filter((message) => message.type === "transcribe").length, 1, change);
    assert.strictEqual(h.posted.length, 0, change);
  }
}

async function lateSuccessDoesNotApply() {
  let respond;
  const h = makeHarness([(callback) => { respond = callback; }]);
  h.start([h.token(0)]);
  await h.advance(0);
  h.audio.setOptions({ rulesEnabled: false, whisperEnabled: false });
  respond({ decision: { decisions: [{ word: "fuck", evidence: "transcript" }] } });
  await h.advance(0);
  assert.strictEqual(h.posted.length, 0);
}

async function cancellationDoesNotPoisonRequeuedSlot() {
  const h = makeHarness([(callback) => callback({ error: 'temporary' }),
    (callback) => callback({ decision: { decisions: [{ word: 'fuck' }] } })]);
  h.start([h.token(0)]);
  await h.advance(0);
  h.audio.setOptions({ rulesEnabled: false, whisperEnabled: false });
  h.start([h.token(0)]);
  await h.advance(250);
  assert.strictEqual(h.messages.filter((message) => message.type === 'transcribe').length, 2);
  assert.strictEqual(h.posted.length, 1);
  assert.strictEqual(h.audio.pendingTokenValues().length, 0);
}

async function hostTimeout() {
  const h = makeHarness([(callback) => {}]);
  h.start([h.token(0)]);
  await h.advance(0);
  await h.advance(120000);
  assert.strictEqual(h.messages.filter((message) => message.type === "transcribe").length, 1,
    "do not duplicate a live transcription waiting behind a long job");
  await h.advance(5000);
  await h.advance(250);
  assert.strictEqual(h.messages.filter((message) => message.type === "transcribe").length, 2);
  await h.advance(125000);
  await h.advance(1000);
  assert.strictEqual(h.messages.filter((message) => message.type === "transcribe").length, 2);
  assert.strictEqual(h.audio.pendingTokenValues().length, 0);
}

async function hostFailuresAreRetryable() {
  for (const browser of [false, true]) {
    const failed = makeHarness([() => { throw new Error('delivery failed'); },
      (callback) => callback({ decision: { decisions: [{ word: 'fuck' }] } })], browser);
    failed.start([failed.token(0)]);
    await failed.advance(0);
    await failed.advance(250);
    assert.strictEqual(failed.messages.filter((message) => message.type === 'transcribe').length, 2);
    assert.strictEqual(failed.posted.length, 1);
  }
  const h = makeHarness([
    (callback, context) => { context.chrome.runtime.lastError = new Error("transport"); callback(); delete context.chrome.runtime.lastError; },
    (callback) => callback({ decision: { decisions: [{ word: "fuck", evidence: "transcript" }] } })
  ]);
  h.start([h.token(0)]);
  await h.advance(0);
  await h.advance(250);
  assert.strictEqual(h.messages.filter((message) => message.type === "transcribe").length, 2);
  assert.strictEqual(h.audio.pendingTokenValues().length, 0);

  const absent = makeHarness([(callback) => callback(undefined),
    (callback) => callback({ decision: { decisions: [{ word: "fuck", evidence: "transcript" }] } })]);
  absent.start([absent.token(0)]);
  await absent.advance(0);
  await absent.advance(250);
  assert.strictEqual(absent.messages.filter((message) => message.type === "transcribe").length, 2);
  assert.strictEqual(absent.audio.pendingTokenValues().length, 0);
}

(async function main() {
  await hybridUsesFullWhisperPath();
  await replacesOnlyTheVisibleBlank();
  await ruleFallbackStaysRuleEvidence();
  await reportsWindowTimingToBackground();
  await successAfterTransient();
  await exhaustedCap();
  await emptyDoesNotRetry();
  await nearbyTokensShareWindow();
  await rulesFirstSkipsRuleFills();
  await acousticHeadSwitch();
  await acousticHeadSwitch("acoustic-fusion");
  await disabledHeadStillAllowsRuleFallback();
  await passedSlotsNotScored();
  await endOfVideoSlotScored();
  await sameTrackRefreshDropsStaleResult();
  await staleWorkIsAborted();
  await trackAndSeekCancelBackoff();
  await lateSuccessDoesNotApply();
  await cancellationDoesNotPoisonRequeuedSlot();
  await hostTimeout();
  await hostFailuresAreRetryable();
  console.log("audio-whisper-retry.test.js passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
