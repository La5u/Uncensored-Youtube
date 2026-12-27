const assert = require("assert");
const rules = require("../src/rules");
const timedText = require("../src/timedtext");

const payload = {
  wireMagic: "pb3",
  events: [
    {
      tStartMs: 42000,
      dDurationMs: 2500,
      wWinId: 1,
      segs: [
        { utf8: "\"Timmy," },
        { utf8: " what", tOffsetMs: 960 },
        { utf8: " the", tOffsetMs: 1200 },
        { utf8: " [\u00a0__\u00a0]", tOffsetMs: 1440 },
        { utf8: " are", tOffsetMs: 1680 },
        { utf8: " you", tOffsetMs: 1919 }
      ]
    },
    {
      tStartMs: 44480,
      dDurationMs: 3919,
      wWinId: 1,
      segs: [
        { utf8: "hello" },
        { utf8: " [\u00a0__\u00a0]" },
        { utf8: " world" }
      ]
    },
    {
      tStartMs: 47000,
      dDurationMs: 1200,
      wWinId: 1,
      segs: [
        { utf8: "Stop." },
        { utf8: " [\u00a0__\u00a0]" },
        { utf8: " hell" }
      ]
    },
    {
      tStartMs: 49000,
      dDurationMs: 1200,
      wWinId: 1,
      segs: [
        { utf8: "oh" },
        { utf8: " [\u00a0__\u00a0]" },
        { utf8: " Timmy" }
      ]
    },
    {
      tStartMs: 51000,
      dDurationMs: 1200,
      wWinId: 1,
      segs: [
        { utf8: "Nice." }
      ]
    },
    {
      tStartMs: 52000,
      dDurationMs: 1200,
      wWinId: 1,
      segs: [
        { utf8: "[\u00a0__\u00a0]" },
        { utf8: " yeah." }
      ]
    },
    {
      tStartMs: 53000,
      dDurationMs: 1200,
      wWinId: 1,
      segs: [
        { utf8: "Holy" },
        { utf8: " [\u00a0__\u00a0]" }
      ]
    },
    {
      tStartMs: 54000,
      dDurationMs: 1200,
      wWinId: 1,
      segs: [
        { utf8: "There's more." }
      ]
    },
    {
      tStartMs: 55000,
      dDurationMs: 1200,
      wWinId: 1,
      segs: [
        { utf8: "Holy" }
      ]
    },
    {
      tStartMs: 56000,
      dDurationMs: 1200,
      wWinId: 1,
      segs: [
        { utf8: "[\u00a0__\u00a0]" },
        { utf8: " if something" }
      ]
    }
  ]
};

Object.assign(payload, JSON.parse(timedText.patchTimedTextBodyWithOverrides(
  JSON.stringify(payload), [], true
)));

assert.strictEqual(payload.events[0].segs.map((seg) => seg.utf8).join(""), "\"Timmy, what the fuck are you");
assert.strictEqual(payload.events[0].segs.length, 6);
assert.strictEqual(payload.events[0].segs[3].utf8, " fuck");
assert.strictEqual(payload.events[0].segs[3].tOffsetMs, 1440);
assert.strictEqual(payload.events[1].segs.map((seg) => seg.utf8).join(""), "hello fucking world");
assert.strictEqual(payload.events[1].segs[1].utf8, " fucking");
assert.strictEqual(payload.events[2].segs.map((seg) => seg.utf8).join(""), "Stop. Fucking hell");
assert.strictEqual(payload.events[3].segs.map((seg) => seg.utf8).join(""), "oh [\u00a0__\u00a0] Timmy");
assert.strictEqual(payload.events[5].segs.map((seg) => seg.utf8).join(""), "Fuck yeah.");
assert.ok(rules.normalizeCensoredTokens(
  payload.events[6].segs.map((seg) => seg.utf8).join("")
).includes(rules.CENSORED_TOKEN));
assert.ok(rules.normalizeCensoredTokens(
  payload.events[9].segs.map((seg) => seg.utf8).join("")
).includes(rules.CENSORED_TOKEN));
assert.ok(!payload.pens || !payload.pens.some((pen) => pen.fcForeColor === 8421504));
assert.ok(payload.events[3].segs.every((seg) => typeof seg.penId === "undefined"));
assert.ok(payload.events[6].segs.every((seg) => typeof seg.penId === "undefined"));

const body = JSON.stringify(payload);
assert.strictEqual(timedText.patchTimedTextBodyWithOverrides(body, [], true), body);

const splitPayload = {
  events: [
    {
      segs: [
        { utf8: "Bull " },
        { utf8: "[__]", tOffsetMs: 100 }
      ]
    },
    {
      segs: [
        { utf8: "[__]", tOffsetMs: 200 },
        { utf8: ", dude.", tOffsetMs: 300 }
      ]
    }
  ]
};
Object.assign(splitPayload, JSON.parse(timedText.patchTimedTextBodyWithOverrides(
  JSON.stringify(splitPayload), [], true
)));

assert.strictEqual(splitPayload.events[0].segs.map((seg) => seg.utf8).join(""), "Bull fucking");
assert.strictEqual(splitPayload.events[1].segs.map((seg) => seg.utf8).join(""), "shit, dude.");
assert.strictEqual(splitPayload.events[0].segs[1].utf8, "fucking");
assert.strictEqual(splitPayload.events[1].segs[0].utf8, "shit");
assert.strictEqual(splitPayload.events[0].segs[1].tOffsetMs, 100);
assert.strictEqual(splitPayload.events[1].segs[0].tOffsetMs, 200);

const audioPayload = {
  events: [
    {
      tStartMs: 10000,
      segs: [
        { utf8: "hello " },
        { utf8: "[__]", tOffsetMs: 750 }
      ]
    }
  ]
};

const heard = (token) => token.precedingWords.map((word) => word.word ?? `#${word.tokenIndex}`).join(" ");
for (const prefix of ["[unclosed [__]", "[laughter [ __ ]]", "[music] [__]"]) {
  const text = "intro " + prefix + " and later what the [__] happens";
  const body = JSON.stringify({ events: [{ segs: [{ utf8: text }] }] });
  assert.deepStrictEqual(timedText.collectTimedTextTokens(body, true).map(x => x.deterministicWord), ["", "fuck"]);
  const patched = JSON.parse(timedText.patchTimedTextBodyWithOverrides(body, [], true));
  assert.strictEqual(patched.events[0].segs[0].utf8, text.replace("what the [__]", "what the fuck"));
}
for (const prefix of ["[[Music] __]", "[__ [Music]]", "[ [Music][Noise] __ ]", "[\n[Music]__]"]) {
  const text = prefix + " oh [__] robbie and what the [__] is that";
  const body = JSON.stringify({ events: [{ segs: [{ utf8: text }] }] });
  assert.deepStrictEqual(timedText.collectTimedTextTokens(body, true).map(x => x.deterministicWord), ["shit", "fuck"]);
  const patched = JSON.parse(timedText.patchTimedTextBodyWithOverrides(body, [], true));
  assert.strictEqual(patched.events[0].segs[0].utf8, prefix + " oh shit robbie and what the fuck is that");
}
for (const [text, expected] of [["good [__]...", "good shit..."], ["holy [__]!?", "holy shit!?"]]) {
  const body = JSON.stringify({ events: [{ segs: [{ utf8: text }] }] });
  const patched = JSON.parse(timedText.patchTimedTextBodyWithOverrides(body, [], true));
  assert.strictEqual(patched.events[0].segs[0].utf8, expected);
}
const tokens = timedText.collectTimedTextTokens(JSON.stringify(audioPayload));
const audioData = timedText.collectTimedTextData(JSON.stringify(audioPayload));

assert.strictEqual(tokens.length, 1);
assert.strictEqual(tokens[0].timeSeconds, 10.75);
assert.deepStrictEqual(tokens[0].precedingWords, [{ word: "hello", time: 10 }]);
assert.strictEqual(tokens[0].nextWord, "");
assert.deepStrictEqual(tokens[0].candidates.includes("fuck"), true);

const interpolatedTokens = timedText.collectTimedTextTokens(JSON.stringify({
  events: [
    {
      tStartMs: 10000,
      dDurationMs: 10000,
      segs: [{ utf8: "w6 w7 w8 w9 [__]" }]
    }
  ]
}), false);
assert.strictEqual(interpolatedTokens[0].timeSeconds, 18);

const nextCueInterpolatedTokens = timedText.collectTimedTextTokens(JSON.stringify({
  events: [
    { tStartMs: 10000, segs: [{ utf8: "w6 w7 w8 w9 [__]" }] },
    { tStartMs: 20000, segs: [{ utf8: "w11 w12" }] }
  ]
}), false);
assert.strictEqual(nextCueInterpolatedTokens[0].timeSeconds, 18);
assert.deepStrictEqual(audioData.timeline[0], {
  eventIndex: 0,
  startTime: 10,
  endTime: 15,
  text: "hello [__]",
  firstTokenIndex: 0,
  tokenCount: 1
});
assert.strictEqual(audioData.parsed, true);
assert.strictEqual(timedText.collectTimedTextData("").parsed, false);
assert.strictEqual(timedText.collectTimedTextData("not json").parsed, false);
assert.strictEqual(timedText.collectTimedTextData(JSON.stringify({ events: [] })).parsed, false);
const cleanTrack = timedText.collectTimedTextData(JSON.stringify({
  events: [{ tStartMs: 0, segs: [{ utf8: "no swears here" }] }]
}));
assert.strictEqual(cleanTrack.parsed, true);
assert.strictEqual(cleanTrack.tokens.length, 0);
const leadingTokenPayload = {
  events: [
    { segs: [{ utf8: "still on the previous line" }] },
    { aAppend: 1, segs: [{ utf8: "\n" }] },
    { segs: [{ utf8: "[__]" }, { utf8: " appears first" }] }
  ]
};
const leadingTokens = timedText.collectTimedTextTokens(JSON.stringify(leadingTokenPayload), false);

assert.strictEqual(leadingTokens[0].context, "still on the previous line [__] appears first");
assert.strictEqual(heard(leadingTokens[0]), "still on the previous line");
assert.strictEqual(leadingTokens[0].nextWord, "appears");

const deterministicPayload = {
  events: [
    {
      tStartMs: 1000,
      segs: [
        { utf8: "Holy " },
        { utf8: "[__]", tOffsetMs: 250 }
      ]
    },
    {
      tStartMs: 2000,
      segs: [
        { utf8: "what the " },
        { utf8: "[__]", tOffsetMs: 250 }
      ]
    }
  ]
};
const deterministicTokens = timedText.collectTimedTextTokens(JSON.stringify(deterministicPayload));
const whisperOnlyTokens = timedText.collectTimedTextTokens(JSON.stringify(deterministicPayload), false);

assert.strictEqual(deterministicTokens.length, 2);
assert.strictEqual(deterministicTokens[0].deterministicWord, "");
assert.deepStrictEqual(deterministicTokens[0].candidates, ["shit", "fuck", "fucking"]);
assert.strictEqual(deterministicTokens[1].deterministicWord, "fuck");
assert.strictEqual(whisperOnlyTokens[0].deterministicWord, "");

const cueSplitPayload = {
  events: [
    { segs: [{ utf8: "what the" }] },
    { segs: [{ utf8: "\n" }] },
    { segs: [{ utf8: "[__]" }] }
  ]
};
assert.strictEqual(
  JSON.parse(timedText.patchTimedTextBodyWithOverrides(JSON.stringify(cueSplitPayload), [], true)).events[2].segs[0].utf8,
  "fuck"
);

const adjacentCueSplitPayload = {
  events: cueSplitPayload.events.concat([
    { segs: [{ utf8: "\n" }] },
    { segs: [{ utf8: "[__]" }] }
  ])
};
assert.strictEqual(timedText.patchTimedTextBodyWithOverrides(JSON.stringify(adjacentCueSplitPayload), [], true), JSON.stringify(adjacentCueSplitPayload));

const ambiguousPayload = {
  events: [
    {
      tStartMs: 1000,
      segs: [
        { utf8: "oh " },
        { utf8: "[__]", tOffsetMs: 250 }
      ]
    }
  ]
};
const ambiguousTokens = timedText.collectTimedTextTokens(JSON.stringify(ambiguousPayload));

assert.strictEqual(ambiguousTokens.length, 1);
assert.strictEqual(ambiguousTokens[0].deterministicWord, "");
assert.deepStrictEqual(ambiguousTokens[0].deterministicCandidates, ["fuck", "shit"]);

const multiCandidateTokens = timedText.collectTimedTextTokens(JSON.stringify({
  events: [{ segs: [{ utf8: "holy [__]" }] }]
}));
assert.strictEqual(multiCandidateTokens[0].deterministicWord, "");
assert.deepStrictEqual(multiCandidateTokens[0].deterministicCandidates, ["shit", "fuck", "fucking"]);
assert.strictEqual(multiCandidateTokens[0].deterministicAmbiguous, true);
assert.strictEqual(multiCandidateTokens[0].deterministicRuleTemplate, "holy [__]");
assert.match(multiCandidateTokens[0].deterministicRuleId, /^exact\/.+:\d+$/u);
assert.strictEqual(multiCandidateTokens[0].deterministicTier, "exact");

const formattedSingleCandidate = timedText.collectTimedTextTokens(JSON.stringify({
  events: [{ segs: [{ utf8: "Stop. [__] hell" }] }]
}))[0];
assert.deepStrictEqual(formattedSingleCandidate.deterministicCandidates, ["fucking", "Fucking"]);
assert.strictEqual(formattedSingleCandidate.deterministicAmbiguous, false);

const broadGrammarPayload = {
  events: ["[__] it", "[__] those", "[__] me", "[__] all the", "you [__] up"].map((text) => ({
    segs: [{ utf8: text }]
  }))
};
const broadGrammarTokens = timedText.collectTimedTextTokens(JSON.stringify(broadGrammarPayload));

assert.deepStrictEqual(broadGrammarTokens.map((token) => token.deterministicCandidates), [
  ["fuck", "fucking", "fucked", "shit", "bullshit", "bitch"],
  [],
  ["fuck", "fucked", "fucking", "shitting"],
  [],
  ["fucked", "fuck", "fucking", "fuckers", "fucks"]
]);

const multiTokenPayload = {
  events: [
    {
      tStartMs: 1000,
      segs: [
        { utf8: "oh " },
        { utf8: "[__]", tOffsetMs: 100 },
        { utf8: " oh " },
        { utf8: "[__]", tOffsetMs: 200 },
        { utf8: " oh " },
        { utf8: "[__]", tOffsetMs: 300 }
      ]
    }
  ]
};
const multiTokens = timedText.collectTimedTextTokens(JSON.stringify(multiTokenPayload), false);

assert.deepStrictEqual(multiTokens.map((token) => token.eventTokenIndex), [0, 1, 2]);
// Earlier censored slots stay in the audio-scoring prefix by token index.
assert.deepStrictEqual(multiTokens.map((token) => [heard(token), token.nextWord]), [
  ["oh", "oh"], ["oh #0 oh", "oh"], ["oh #0 oh #1 oh", ""]
]);

// Keep transcript order across overlapping rows, but test each timestamp.
const overlapping = timedText.collectTimedTextTokens(JSON.stringify({
  events: [[9999, "old"], [10000, "edge"], [11000, "[__]"], [8000, "older"],
    [30000, "recent"], [40000, "[__]"], [41000, "[music]"], [42000, "next"],
    [43000, "[__]"], [45001, "late"]].map(([tStartMs, utf8]) => ({
    tStartMs, segs: [{ utf8, tOffsetMs: 0 }]
  }))
}), false);
assert.deepStrictEqual(overlapping.map(token => [heard(token), token.nextWord]), [
  ["old edge", "older"], ["edge #0 recent", "next"], ["recent #1 [music] next", ""]
]);

// A blank right before another blank has no known next word.
const adjacentTokens = timedText.collectTimedTextTokens(JSON.stringify({
  events: [{ segs: [{ utf8: "say [__] [__] now" }] }]
}), false);
assert.deepStrictEqual(adjacentTokens.map((token) => [heard(token), token.nextWord]), [
  ["say", ""], ["say #0", "now"]
]);

// Attached/adjacent blanks without intervening spaces must stay separate spoken pieces.
const attachedAdjacent = timedText.collectTimedTextTokens(JSON.stringify({
  events: [{ tStartMs: 1000, segs: [{ utf8: "look[__][__] stop [__] next" }] }]
}), false);
assert.strictEqual(attachedAdjacent.length, 3);
assert.deepStrictEqual(attachedAdjacent.map((token) => [heard(token), token.nextWord]), [
  ["look", ""],
  ["look #0", "stop"],
  ["look #0 #1 stop", "next"]
]);

const nbspAttached = timedText.collectTimedTextTokens(JSON.stringify({
  events: [{ tStartMs: 1000, segs: [{ utf8: "([\u00a0__\u00a0])[\u00a0__\u00a0] end" }] }]
}), false);
assert.strictEqual(nbspAttached.length, 2);
assert.deepStrictEqual(nbspAttached.map((token) => [heard(token), token.nextWord]), [
  ["(", ")"],
  ["( #0 )", "end"]
]);

const separatedRuleTokens = timedText.collectTimedTextTokens(JSON.stringify({
  events: [{ segs: [{ utf8: "what the [__] [__]" }] }]
}));
assert.deepStrictEqual(
  separatedRuleTokens.map((token) => rules.applyDeterministicRules(token.context).replacements.map((replacement) => replacement.word)),
  [["fuck"], []]
);

const overridePayload = {
  events: [
    {
      segs: [
        { utf8: "what the " },
        { utf8: "[__]" },
        { utf8: " did you just " },
        { utf8: "[__]" },
        { utf8: " call me" }
      ]
    }
  ]
};
const overrideBody = timedText.patchTimedTextBodyWithOverrides(JSON.stringify(overridePayload), [
  { tokenIndex: 1, word: "fucking" }
], true);
const overrideResult = JSON.parse(overrideBody);

assert.strictEqual(overrideResult.events[0].segs.map((seg) => seg.utf8).join(""), "what the fuck did you just fucking call me");


// The generated group stays out of runtime captions in both rule modes.
const wordClassBody = JSON.stringify({ events: [{ tStartMs: 0, segs: [{ utf8: "we might [ __ ] believe" }] }] });
for (const resolveAmbiguous of [true, false]) {
  assert.strictEqual(timedText.patchTimedTextBodyWithOverrides(wordClassBody, [], true, resolveAmbiguous), wordClassBody);
}

const spanning = JSON.stringify({ events: [{ segs: [{ utf8: "bull [__] [__]" }] }] });
for (const [index, expected] of [[0, ["fuck", "shit"]], [1, ["fucking", "fuck"]]]) {
  const body = timedText.patchTimedTextBodyWithOverrides(spanning, [{ tokenIndex: index, word: "fuck" }], true, false);
  assert.strictEqual(JSON.parse(body).events[0].segs[0].utf8, "bull " + expected.join(" "),
    "an override targets just one slot in a spanning rule");
}

let matcherCalls = 0;
const realm = { UncensoredRules: { ...rules, applyDeterministicRules(text) {
  matcherCalls += 1;
  return rules.applyDeterministicRules(text);
} } };
require("vm").runInNewContext(require("fs").readFileSync(require.resolve("../src/timedtext"), "utf8"), realm);
const raw = realm.UncensoredTimedText.collectTimedTextData(JSON.stringify(overridePayload), false);
assert.strictEqual(raw.tokens.length, 2);
assert.strictEqual(matcherCalls, 0, "Whisper only collects timing without running rules");
const analyzed = realm.UncensoredTimedText.collectTimedTextData(JSON.stringify(overridePayload), true);
assert.strictEqual(matcherCalls, 1);
assert.deepStrictEqual(analyzed.tokens.map(token => token.rawContext), raw.tokens.map(token => token.context));

// A JSON3 event is the unit of slot identity. Segmentation can split either
// bracket, both underscores, and even multiple blanks in a single event.
const splitBody = JSON.stringify({ events: [
  { tStartMs: 2000, dDurationMs: 3500, segs: [
    { utf8: "say [ ", tOffsetMs: 0 }, { utf8: "_", tOffsetMs: 600, pPenId: 7 },
    { utf8: "_ ] and [", tOffsetMs: 1000 }, { utf8: "__ ", tOffsetMs: 1800 },
    { utf8: "] then [__]!", tOffsetMs: 2300 }
  ] },
  { tStartMs: 6000, segs: [{ utf8: "next [__]" }] }
] });
for (const withRules of [true, false]) {
  const { tokens, timeline } = timedText.collectTimedTextData(splitBody, withRules);
  assert.deepStrictEqual(tokens.map(t => [t.tokenIndex, t.eventIndex, t.eventTokenIndex, t.timeSeconds]), [
    [0, 0, 0, 2.6], [1, 0, 1, 3.8], [2, 0, 2, 4.3], [3, 1, 0, 6]
  ]);
  assert.deepStrictEqual(timeline.map(cue => [cue.firstTokenIndex, cue.tokenCount]), [[0, 3], [3, 1]]);
  assert.strictEqual(heard(tokens[2]), "say #0 and #1 then");
  assert.strictEqual(tokens[0].nextWord, "and");
  assert.strictEqual(tokens[1].nextWord, "then");
}
const edits = ["one", "two", "three", "four"].map((word, tokenIndex) => ({ tokenIndex, word }));
const complete = JSON.parse(timedText.patchTimedTextBodyWithOverrides(splitBody, edits, false));
assert.deepStrictEqual(complete.events[0].segs.map(s => s.utf8), ["say ", "one", " and ", "two", " then three!"]);
assert.deepStrictEqual(complete.events[0].segs[1], { utf8: "one", tOffsetMs: 600, pPenId: 7 });
assert.strictEqual(complete.events[1].segs[0].utf8, "next four");
const partial = JSON.parse(timedText.patchTimedTextBodyWithOverrides(splitBody, [edits[1]], false));
assert.deepStrictEqual(partial.events[0].segs.map(s => s.utf8), ["say [ ", "_", "_ ] and ", "two", " then [__]!"]);
assert.strictEqual(partial.events[1].segs[0].utf8, "next [__]");

const sample = "😀 [\u00a0__ ] [__] now";
for (let i = 0; i <= sample.length; i++) {
  for (let j = i; j <= sample.length; j++) {
    const parts = [sample.slice(0, i), sample.slice(i, j), sample.slice(j)];
    assert.strictEqual(timedText.replaceSegmentTokens(parts).join(""), sample);
    assert.strictEqual(timedText.replaceSegmentTokens(parts, k => edits[k].word).join(""), "😀 one two now");
    const untimed = JSON.stringify({ events: [{ tStartMs: 0, dDurationMs: 3000, segs: parts.map(utf8 => ({ utf8 })) }] });
    assert.deepStrictEqual(timedText.collectTimedTextTokens(untimed, false).map(t => t.timeSeconds), [0, 1]);
  }
}
assert.deepStrictEqual(timedText.replaceSegmentTokens(["what the [", "__", "]?"], () => "fuck?"),
  ["what the ", "fuck", "?"]);
assert.deepStrictEqual(timedText.replaceSegmentTokens(["what the [__]", " Next"], () => "fuck."),
  ["what the fuck.", " Next"]);

console.log("timedtext.test.js passed");
