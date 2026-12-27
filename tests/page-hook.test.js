const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

class FakeXHR {
  constructor() {
    this.status = 200;
    this.readyState = 0;
    this.responseType = "";
    this.body = "";
    this.listeners = new Set();
  }

  open(method, url) {
    this.method = method;
    this.url = url;
  }

  addEventListener(type, listener) {
    if (type === "readystatechange") this.listeners.add(listener);
  }

  removeEventListener(type, listener) {
    if (type === "readystatechange") this.listeners.delete(listener);
  }

  finish(body) {
    this.body = body;
    this.readyState = 4;
    Array.from(this.listeners).forEach((listener) => listener.call(this));
  }
}

Object.defineProperties(FakeXHR.prototype, {
  responseText: { configurable: true, get() { return this.body; } },
  response: { configurable: true, get() { return this.body; } }
});

const storage = new Map();
const listeners = new Map();
const timedTextDetails = [];
const patchOverrides = [];
const deterministicModes = [];
let fetchResult;
const audioMessages = [];
const context = {
  URL,
  URLSearchParams,
  Map,
  Set,
  Promise,
  Response,
  XMLHttpRequest: FakeXHR,
  location: { href: "https://www.youtube.com/watch?v=test" },
  document: { querySelector() { return null; } },
  sessionStorage: {
    getItem(key) { return storage.get(key) || null; },
    setItem(key, value) { storage.set(key, value); },
    removeItem(key) { storage.delete(key); }
  },
  fetch() { return fetchResult; },
  postMessage(message) { if (message.uncensoredSabrAudio) audioMessages.push(message); },
  addEventListener(type, listener) { listeners.set(type, listener); },
  dispatchEvent(event) {
    if (event.type === "uncensored-timedtext") timedTextDetails.push(JSON.parse(event.detail));
    listeners.get(event.type)?.call(context, event);
  },
  setTimeout(callback) { callback(); return 0; },
  clearTimeout() {},
  CustomEvent: class CustomEvent {
    constructor(type, options) {
      this.type = type;
      this.detail = options && options.detail;
    }
  },
  UncensoredRules: { ALLOWED_WORDS: ["fuck"] },
  UncensoredTimedText: {
    patchTimedTextBodyWithOverrides(body, overrides, useDeterministic) {
      patchOverrides.push(overrides.slice());
      deterministicModes.push(useDeterministic);
      return body.replace("[__]", overrides[0]?.word || "fuck");
    }
  },
  console
};

vm.runInNewContext(
  fs.readFileSync(path.join(__dirname, "../src/page-hook.js"), "utf8"),
  context
);

const xhr = new FakeXHR();
const captionUrl = "https://www.youtube.com/api/timedtext?fmt=json3&v=test&lang=en";
xhr.open("GET", captionUrl);
xhr.finish('{"events":[{"segs":[{"utf8":"[__]"}]}]}');
assert.ok(xhr.responseText.includes("fuck"));
assert.strictEqual(xhr.listeners.size, 0);

const firstCaption = timedTextDetails.at(-1);
assert.strictEqual(firstCaption.body, xhr.body);
const firstTrack = firstCaption.trackId;
listeners.get("message").call(context, {
  source: context,
  data: {
    uncensoredWhisperResolution: JSON.stringify({
      tokenIndex: 0,
      word: "fuck",
      source: "media",
      videoId: "test",
      trackId: firstTrack,
      captionRevision: firstCaption.captionRevision
    })
  }
});
context.dispatchEvent(new context.CustomEvent("uncensored-settings", {
  detail: JSON.stringify({ rulesEnabled: false, whisperEnabled: false, videoId: "test" })
}));
const disabledTrack = new FakeXHR();
disabledTrack.open("GET", captionUrl);
disabledTrack.finish('{"events":[{"segs":[{"utf8":"[__]"}]}]}');
assert.strictEqual(patchOverrides.at(-1).length, 0);
// Acoustic-head and fused fills follow the sound-check switch.
for (const evidence of ["acoustic-head", "acoustic-fusion"]) {
  listeners.get("message").call(context, { source: vm.runInContext("globalThis", context), data: {
    uncensoredWhisperResolution: JSON.stringify({
    tokenIndex: 0, word: "fuck", source: "media", evidence, videoId: "test", trackId: firstTrack,
    captionRevision: firstCaption.captionRevision
  }) } });
  for (const acousticHead of [false, true]) {
    context.dispatchEvent(new context.CustomEvent("uncensored-settings", {
      detail: JSON.stringify({ rulesEnabled: false, whisperEnabled: true, acousticHead, videoId: "test" })
    }));
    const headTrack = new FakeXHR();
    headTrack.open("GET", captionUrl);
    headTrack.finish('{"events":[{"segs":[{"utf8":"[__]"}]}]}');
    assert.strictEqual(patchOverrides.at(-1).length, acousticHead ? 1 : 0, evidence);
  }
}
const clearMediaFill = {
  tokenIndex: 0, word: "", source: "media", evidence: "none", videoId: "test", trackId: firstTrack,
  captionRevision: firstCaption.captionRevision
};
for (const trackId of ["another-track", firstTrack]) {
  listeners.get("message").call(context, {
    source: vm.runInContext("globalThis", context),
    data: { uncensoredWhisperResolution: JSON.stringify({ ...clearMediaFill, trackId }) }
  });
  const refreshed = new FakeXHR();
  refreshed.open("GET", captionUrl);
  refreshed.finish(xhr.body);
  assert.strictEqual(patchOverrides.at(-1).length, trackId === firstTrack ? 0 : 1);
}
listeners.get("message").call(context, {
  source: vm.runInContext("globalThis", context),
  data: { uncensoredWhisperResolution: JSON.stringify({
    tokenIndex: 0, word: "fuck", source: "deterministic", evidence: "rule", videoId: "test", trackId: firstTrack,
    captionRevision: firstCaption.captionRevision
  }) }
});
for (const rulesEnabled of [true, false]) {
  context.dispatchEvent(new context.CustomEvent("uncensored-settings", {
    detail: JSON.stringify({ rulesEnabled, whisperEnabled: true, videoId: "test" })
  }));
  const fallbackTrack = new FakeXHR();
  fallbackTrack.open("GET", captionUrl);
  fallbackTrack.finish(xhr.body);
  assert.strictEqual(patchOverrides.at(-1)[0]?.source, rulesEnabled ? "deterministic" : undefined);
}
context.dispatchEvent(new context.CustomEvent("uncensored-settings", {
  detail: JSON.stringify({ rulesEnabled: false, whisperEnabled: true, videoId: "test" })
}));
const alternateTrack = new FakeXHR();
alternateTrack.open("GET", captionUrl + "&name=English&tlang=es&vssId=.es");
alternateTrack.finish('{"events":[{"segs":[{"utf8":"[__]"}]}]}');
assert.notStrictEqual(timedTextDetails.at(-1).trackId, firstTrack);
assert.strictEqual(timedTextDetails.at(-1).supported, false);
assert.strictEqual(alternateTrack.responseText, alternateTrack.body);

context.dispatchEvent(new context.CustomEvent("uncensored-settings", {
  detail: JSON.stringify({ rulesEnabled: true, whisperEnabled: true, videoId: "test" })
}));
const hybridTrack = new FakeXHR();
hybridTrack.open("GET", captionUrl + "&name=hybrid");
hybridTrack.finish('{"events":[{"segs":[{"utf8":"[__]"}]}]}');
assert.strictEqual(deterministicModes.at(-1), true);
context.dispatchEvent(new context.CustomEvent("uncensored-settings", {
  detail: JSON.stringify({ rulesEnabled: true, whisperEnabled: false, videoId: "test" })
}));
const rulesTrack = new FakeXHR();
rulesTrack.open("GET", captionUrl + "&name=rules");
rulesTrack.finish('{"events":[{"segs":[{"utf8":"[__]"}]}]}');
assert.strictEqual(deterministicModes.at(-1), true);

// Use the real patcher to check which word a caption reload displays.
const mockTimedText = context.UncensoredTimedText;
context.UncensoredTimedText = require("../src/timedtext");
context.UncensoredRules = require("../src/rules");
function setCaptionMode(rulesEnabled, whisperEnabled, whisperFirst, acousticHead = true) {
  context.dispatchEvent(new context.CustomEvent("uncensored-settings", {
    detail: JSON.stringify({ rulesEnabled, whisperEnabled, whisperFirst, acousticHead, videoId: "test" })
  }));
}
function reloadCaption(name, captions) {
  const request = new FakeXHR();
  request.open("GET", captionUrl + "&name=" + name);
  request.finish(JSON.stringify({ events: [captions].flat().map((utf8, index) => ({
    tStartMs: index * 2000, dDurationMs: 2000, segs: [{ utf8 }]
  })) }));
  return JSON.parse(request.responseText).events.map(({ segs }) => segs[0].utf8).join(" ");
}
function publishCaptionWord(word, source, evidence, caption = timedTextDetails.at(-1)) {
  const { trackId, videoId, captionRevision } = caption;
  const detail = { tokenIndex: 0, word, source, evidence, trackId, videoId, captionRevision };
  listeners.get("message").call(context, {
    source: vm.runInContext("globalThis", context),
    data: { uncensoredWhisperResolution: JSON.stringify(detail) }
  });
}

const question = "what the [__]?";
setCaptionMode(true, false, false);
assert.strictEqual(reloadCaption("punctuation", question), "what the fuck?");
setCaptionMode(true, true, true, false);
const questionRuleFill = reloadCaption("retry", question);
assert.strictEqual(questionRuleFill, question, "Whisper first keeps the original marker until display");
publishCaptionWord("shit", "media", "candidate-score");
assert.strictEqual(reloadCaption("retry", question), "what the shit?");
setCaptionMode(true, true, true);
publishCaptionWord("fuck?", "deterministic", "rule");
assert.strictEqual(reloadCaption("retry", question), questionRuleFill,
  "a punctuated rule fallback retires the superseded decoder word");

const unambiguous = "what the [__]";
assert.strictEqual(reloadCaption("mode-cycle", unambiguous), unambiguous);
publishCaptionWord("shit", "media", "candidate-score");
assert.strictEqual(reloadCaption("mode-cycle", unambiguous), "what the shit");
setCaptionMode(true, false, false);
assert.strictEqual(reloadCaption("mode-cycle", unambiguous), "what the fuck");
setCaptionMode(true, true, false);
assert.strictEqual(reloadCaption("mode-cycle", unambiguous), "what the fuck",
  "Rules first gives an unambiguous rule priority over cached Whisper");
setCaptionMode(true, true, true);
assert.strictEqual(reloadCaption("mode-cycle", unambiguous), "what the shit");

// When the content script has the text model active, Rules-only and Rules-first defer
// initial deterministic patching to verified text-model resolutions. Whisper-first
// also leaves future slots open, whether or not a text model is available.
function setCaptionModeWithTextModel(rulesEnabled, whisperEnabled, whisperFirst) {
  context.dispatchEvent(new context.CustomEvent("uncensored-settings", {
    detail: JSON.stringify({ rulesEnabled, whisperEnabled, whisperFirst, textModel: true, videoId: "test" })
  }));
}
setCaptionModeWithTextModel(true, false, false);
assert.strictEqual(reloadCaption("tm-defer-rules", unambiguous), unambiguous);
publishCaptionWord("fuck", "text-model", "text-model");
assert.strictEqual(reloadCaption("tm-defer-rules", unambiguous), "what the fuck");
// Mode changes invalidate mode-dependent overrides on the same track so abstentions stay blank.
setCaptionModeWithTextModel(true, true, false);
assert.strictEqual(reloadCaption("tm-defer-rules", unambiguous), unambiguous,
  "switching from Rules-only to Rules-first drops stale text-model override");
publishCaptionWord("fuck", "text-model-provisional", "text-model");
assert.strictEqual(reloadCaption("tm-defer-rules", unambiguous), unambiguous,
  "a reload between provisional text and final audio leaves the marker available");
publishCaptionWord("fuck", "context", "rule");
assert.strictEqual(reloadCaption("tm-defer-rules", unambiguous), unambiguous,
  "unconfirmed context also waits for audio");
publishCaptionWord("shit", "media", "acoustic-fusion");
assert.strictEqual(reloadCaption("tm-defer-rules", unambiguous), "what the shit");
setCaptionModeWithTextModel(false, true, false);
assert.strictEqual(reloadCaption("tm-defer-rules", unambiguous), unambiguous,
  "leaving Rules-first drops text-assisted acoustic-fusion override");
setCaptionModeWithTextModel(true, true, true);
assert.strictEqual(reloadCaption("tm-defer-wf", unambiguous), unambiguous);
publishCaptionWord("fuck", "deterministic", "rule");
assert.strictEqual(reloadCaption("tm-defer-wf", unambiguous), unambiguous, "do not precommit a cached rule");
setCaptionModeWithTextModel(true, false, false);
assert.strictEqual(reloadCaption("tm-defer-wf", unambiguous), unambiguous,
  "switching from Whisper-first to Rules-only drops deterministic override when Rules-only abstains");
publishCaptionWord("fuck", "text-model", "text-model");
assert.strictEqual(reloadCaption("tm-defer-wf", unambiguous), "what the fuck",
  "republished eligible cached decision fills the blank");
setCaptionMode(true, true, true);

const ambiguous = "are you [__] me";
assert.strictEqual(reloadCaption("ambiguous", ambiguous), ambiguous);
publishCaptionWord("fucking", "media", "candidate-score");
setCaptionMode(true, true, false);
assert.strictEqual(reloadCaption("ambiguous", ambiguous), "are you fucking me");

const split = "are you [__]";
setCaptionMode(true, true, true);
reloadCaption("rule-refresh", [split, "me"]);
publishCaptionWord("shitting", "deterministic", "rule");
setCaptionMode(true, false, false);
const refreshedRule = [reloadCaption("rule-refresh", [split, "kidding"]),
  reloadCaption("rule-refresh", [split, "kidding"])];

setCaptionMode(false, true, false);
reloadCaption("media-refresh", [split, "me"]);
const oldCaption = timedTextDetails.at(-1);
publishCaptionWord("shitting", "media", "candidate-score");
assert.strictEqual(reloadCaption("media-refresh", [split, "me"]), "are you shitting me");
const refreshedMedia = [reloadCaption("media-refresh", [split, "kidding"])];
publishCaptionWord("shitting", "media", "candidate-score", oldCaption);
refreshedMedia.push(reloadCaption("media-refresh", [split, "kidding"]));
publishCaptionWord("fucking", "media", "candidate-score");
refreshedMedia.push(reloadCaption("media-refresh", [split, "kidding"]));
assert.deepStrictEqual({ refreshedRule, refreshedMedia }, {
  refreshedRule: ["are you fucking kidding", "are you fucking kidding"],
  refreshedMedia: ["are you [__] kidding", "are you [__] kidding", "are you fucking kidding"]
});

const emitImmediately = context.setTimeout;
const pendingCaptions = [];
const captionCount = timedTextDetails.length;
context.setTimeout = (callback) => pendingCaptions.push(callback);
reloadCaption("pending-refresh", "there were no blanks");
reloadCaption("pending-refresh", split);
context.setTimeout = emitImmediately;
pendingCaptions.forEach((callback) => callback());
assert.deepStrictEqual(timedTextDetails.slice(captionCount).map(({ body }) =>
  JSON.parse(body).events[0].segs[0].utf8), [split]);

setCaptionModeWithTextModel(true, true, false);
reloadCaption("stable", question);
const stable = timedTextDetails.at(-1);
publishCaptionWord("shit", "media", "candidate-score");
for (const [status, body] of [[0, ""], [429, stable.body], [500, "<html>"], [200, ""],
  [200, "bad json"], [200, "{}"], [200, '{"events":[]}'], [200, '{"events":[{"id":1}]}']]) {
  const failed = new FakeXHR();
  failed.open("GET", captionUrl + "&name=failed");
  failed.status = status;
  const count = timedTextDetails.length;
  failed.finish(body);
  assert.strictEqual(failed.responseText, body);
  assert.strictEqual(timedTextDetails.length, count, "failed replacement is not announced");
  assert.strictEqual(reloadCaption("stable", question), "what the shit?");
  assert.strictEqual(timedTextDetails.at(-1).captionRevision, stable.captionRevision);
}
publishCaptionWord("fuck", "media", "candidate-score", stable);
assert.strictEqual(reloadCaption("stable", question), "what the fuck?");
const slow = new FakeXHR();
slow.open("GET", captionUrl + "&name=older");
reloadCaption("clean", "no blanks");
const clean = timedTextDetails.at(-1);
assert.ok(clean.captionRevision > stable.captionRevision);
slow.finish(stable.body);
assert.strictEqual(slow.responseText, stable.body);
assert.strictEqual(timedTextDetails.at(-1), clean, "an older request cannot replace a newer valid track");
assert.strictEqual(reloadCaption("stable", question), question, "a valid clean track retired the old answers");

const reused = new FakeXHR();
reused.open("GET", captionUrl + "&name=abandoned");
reused.open("GET", "/other");
const beforeReopen = timedTextDetails.length;
reused.finish(stable.body);
assert.strictEqual(timedTextDetails.length, beforeReopen);
assert.strictEqual(reused.listeners.size, 0);

function requestLanguage(query) {
  const req = new FakeXHR();
  req.open("GET", captionUrl.replace("lang=en", query));
  req.finish(stable.body);
  return JSON.parse(req.responseText).events[0].segs[0].utf8;
}
for (const language of ["lang=en&tlang=es", "lang=es", "lang=en-US", "lang=fr&tlang=en-GB"]) {
  assert.strictEqual(requestLanguage(language), question);
  publishCaptionWord("shit", "media", "candidate-score");
  assert.strictEqual(requestLanguage(language), language.endsWith("es") ? question : "what the shit?", language);
}
context.document.querySelector = () => ({ getOption: () => ({ languageCode: "en", vssId: "a.en" }) });
const selected = timedTextDetails.at(-1);
requestLanguage("lang=en&vssId=.en");
assert.strictEqual(timedTextDetails.at(-1), selected, "ignore a different track when the player identifies its selection");
const english = "lang=en&vssId=a.en";
requestLanguage(english);
publishCaptionWord("shit", "media", "candidate-score");
const originalTrack = timedTextDetails.at(-1);
requestLanguage(english + "&tlang=es");
assert.strictEqual(timedTextDetails.at(-1), originalTrack, "a translation prefetch cannot retire the original");
assert.strictEqual(requestLanguage(english), "what the shit?");
context.document.querySelector = () => ({ getOption: () => ({
  languageCode: "fr", vssId: "a.fr", translationLanguage: { languageCode: "en-US" }
}) });
const translated = "lang=fr&vssId=a.fr&tlang=en-us";
assert.strictEqual(requestLanguage(translated), question);
const translatedTrack = timedTextDetails.at(-1);
assert.ok(translatedTrack.captionRevision > originalTrack.captionRevision);
assert.strictEqual(translatedTrack.supported, true);
publishCaptionWord("shit", "media", "candidate-score");
requestLanguage("lang=fr&vssId=a.fr");
assert.strictEqual(timedTextDetails.at(-1), translatedTrack);
assert.strictEqual(requestLanguage(translated.replace("en-us", "en-US")), "what the shit?");
context.document.querySelector = () => null;
setCaptionModeWithTextModel(true, false, false);
for (const punctuation of ["", "?", "..."]) {
  const raw = unambiguous + punctuation;
  reloadCaption("fallback", raw);
  publishCaptionWord("fuck" + punctuation, "deterministic", "rule");
  assert.strictEqual(reloadCaption("fallback", raw), "what the fuck" + punctuation, "preserve terminal punctuation once");
}
publishCaptionWord("invalid!", "deterministic", "rule");
assert.strictEqual(reloadCaption("fallback", unambiguous + "..."), "what the fuck...");

context.UncensoredTimedText = mockTimedText;

// Reopening a patched XHR restores native responses for the next request.
xhr.open("GET", "https://www.youtube.com/youtubei/v1/player");
xhr.finish("next response");
assert.strictEqual(xhr.responseText, "next response");
assert.strictEqual(xhr.response, "next response");

const plain = new FakeXHR();
plain.open("GET", "https://www.youtube.com/youtubei/v1/player");
plain.finish("plain response");
assert.strictEqual(plain.responseText, "plain response");

(async function testTransparentFetchObservation() {
  context.dispatchEvent(new context.CustomEvent("uncensored-settings", {
    detail: JSON.stringify({ whisperEnabled: true, audioEnabled: true, videoId: "test" })
  }));
  const mediaUrl = "https://rr1.googlevideo.com/videoplayback?sabr=1";
  let clonedEmpty = false;
  for (const response of [
    { url: mediaUrl, body: null, clone() { clonedEmpty = true; return this; } },
    { url: mediaUrl, clone() { return { body: { getReader() { throw new Error("locked"); } } }; } },
    new Response("synthetic response"),
    { get url() { throw new Error("url unavailable"); } },
    {
      url: "https://rr1.googlevideo.com/videoplayback?sabr=1",
      clone() { throw new Error("response cannot be cloned"); }
    }
  ]) {
    fetchResult = Promise.resolve(response);
    assert.strictEqual(await context.fetch("/youtubei/v1/browse"), response,
      "observation errors must not replace or reject a successful response");
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(clonedEmpty, false);

  const networkError = new Error("network failed");
  fetchResult = Promise.reject(networkError);
  await assert.rejects(context.fetch("/youtubei/v1/browse"), (error) => error === networkError,
    "real Fetch failures must pass through unchanged");

  // Audio requested during one navigation must not be relabeled after a newer one starts.
  context.dispatchEvent(new context.CustomEvent("uncensored-settings", {
    detail: JSON.stringify({ rulesEnabled: true, whisperEnabled: true, audioEnabled: true, videoId: "test" })
  }));
  let cancelled = false;
  listeners.get("yt-navigate-start")();
  fetchResult = Promise.resolve({
    url: "https://rr1.googlevideo.com/videoplayback?sabr=1",
    clone() {
      return { body: {
        cancel() { cancelled = true; return Promise.resolve(); },
        getReader() { return { read: () => Promise.resolve({ done: true }), cancel: () => Promise.resolve() }; }
      } };
    }
  });
  await context.fetch("https://rr1.googlevideo.com/videoplayback?sabr=1");
  // The newer navigation's URL is live before its finish event resets audio settings.
  listeners.get("yt-navigate-start")();
  context.location.href = "https://www.youtube.com/watch?v=newer";
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  assert.ok(cancelled, "superseded navigation audio is cancelled");
  assert.strictEqual(audioMessages.length, 0);

  console.log("page-hook.test.js passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
