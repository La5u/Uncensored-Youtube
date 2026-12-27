"use strict";

// Replay decisions through the same caption observer used in playback. The
// simulated player draws one complete cue at a time with a span per blank.
const fs = require("node:fs");
const path = require("node:path");
const { makeHarness } = require("../tests/audio-harness");
const rules = require("../src/rules");
const timed = require("../src/timedtext");
const text = require("../src/text-model");
const { fixtureFingerprint, isCorrect } = require("./evaluate-whisper-only");
const { modes, pairedFixtures } = require("./benchmark-modes");

function paint(h, timeline) {
  const words = [];
  for (const cue of timeline) {
    if (!cue.tokenCount) continue;
    h.video.currentTime = (cue.startTime + cue.endTime) / 2;
    const spans = cue.text.split(/(\[\s*__\s*\])/gu).map(textContent => ({ textContent, contains: () => false }));
    h.segments.splice(0, h.segments.length, ...spans);
    h.notifyCaptionMutation();
    if (spans.length !== 2 * cue.tokenCount + 1) throw new Error("Missing cue markers in display replay");
    for (let i = 0; i < cue.tokenCount; i++) {
      const shown = spans[2 * i + 1].textContent;
      words[cue.firstTokenIndex + i] = timed.countCensoredTokens(shown) ? "" : shown;
    }
  }
  h.segments.length = 0;
  h.video.currentTime = 0;
  return words;
}

async function replay(body, mode, results, model, late = false) {
  const whisperFirst = mode === "rules+whisper";
  const rulesEnabled = mode !== "whisper-only";
  const whisperEnabled = mode !== "rules-only";
  const data = timed.collectTimedTextData(body, rulesEnabled);
  if (!data.parsed || data.tokens.length !== results.length ||
      data.tokens.some((token, i) => results[i].tokenIndex !== i || results[i].timeSeconds !== token.timeSeconds)) {
    throw new Error("Display replay token mismatch");
  }
  const pending = new Set(results.filter(r => r.audioWord !== undefined).map(r => r.tokenIndex));
  let mismatch = false;
  const h = makeHarness(({ options }, callback) => {
    const decisions = options.slots.map(({ tokenIndex }) => {
      if (!pending.delete(tokenIndex)) mismatch = true;
      const r = results[tokenIndex];
      return { word: r.audioWord, evidence: r.audioEvidence, decoderWord: r.audioDecoderWord };
    });
    callback({ decisions });
  });
  h.video.currentTime = 0;
  Object.assign(h.context.UncensoredRules, rules);
  let scores = 0;
  if (rulesEnabled && !whisperFirst) h.textWorker(({ left, right }, done) => {
    const probs = text.scoreSlices(model, left, right);
    scores++;
    done({ ...text.top(model, probs), probs });
  });
  h.audio.setOptions({ videoId: "video-a", rulesEnabled, whisperFirst, whisperEnabled, audioEnabled: whisperEnabled },
    data, "track-a");
  if (whisperEnabled && data.tokens.length) {
    // The host returns recorded decisions. A silent buffer only drives the queue.
    const endTime = data.tokens.reduce((end, t) => Math.max(end, t.timeSeconds + 30), 0);
    h.audio.mediaAudio.segments.push({ startTime: 0, endTime,
      buffer: { length: Math.ceil(endTime * 16000), sampleRate: 16000, numberOfChannels: 0 } });
  }
  const waiting = late ? paint(h, data.timeline) : null;
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i <= results.length && pending.size; i++) {
    await h.advance(0);
    h.messages.length = 0;
  }
  await h.advance(0);
  if (pending.size || mismatch || (rulesEnabled && !whisperFirst && scores !== results.length)) {
    throw new Error("Display replay disagrees with evaluator slot selection in " + mode);
  }
  const shown = paint(h, data.timeline);
  if (shown.length !== results.length) throw new Error("Incomplete displayed slot coverage");
  return { shown, waiting };
}

async function addDisplayMetrics(summary, reports, manifest) {
  const files = new Map(manifest.map(f => [f.name, f]));
  const fixtures = pairedFixtures(reports);
  if (files.size !== manifest.length || files.size !== fixtures.size || manifest.some(f => !fixtures.has(f.name))) {
    throw new Error("Benchmark reports must include each manifest entry exactly once");
  }
  const model = text.parse(fs.readFileSync(path.resolve(__dirname, "../src/models/text-model.bin")));
  const folder = path.resolve(__dirname, "../test-fixtures");
  for (const [name, row] of fixtures) {
    if (modes.some(mode => row[mode].skipped)) continue;
    const fixture = files.get(name);
    const base = row["rules-only"];
    const body = fs.readFileSync(path.join(folder, fixture.censored), "utf8");
    if (fixtureFingerprint(folder, fixture, body) !== base.contentFingerprint) {
      throw new Error("Caption inputs changed before display replay");
    }
    const { metrics } = summary.tiers[base.pairClass];
    function score(key, words) {
      const metric = metrics[key] ||= { attempted: 0, correct: 0 };
      for (const [i, slot] of base.results.entries()) {
        if (!slot.expected.length || !words[i]) continue;
        metric.attempted++;
        if (isCorrect(words[i], slot.expected, slot.context)) metric.correct++;
      }
    }
    for (const mode of modes) {
      const { shown } = await replay(body, mode, row[mode].results, model);
      score(mode + " displayed", shown);
    }
    const delayed = await replay(body, "rules+whisper", row["rules+whisper"].results, model, true);
    score("rules+whisper before audio", delayed.waiting);
    score("rules+whisper after late audio", delayed.shown);
  }
}
module.exports = { replay, addDisplayMetrics };
