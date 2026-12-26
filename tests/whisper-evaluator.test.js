const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const evaluator = require("../tools/evaluate-whisper-only");

const args = evaluator.parseArgs(["--names", "one,two", "--limit", "3"]);
assert.deepStrictEqual([...args.names], ["one", "two"]);
assert.strictEqual(args.limit, 3);
assert.strictEqual(args.checkpointEvery, 25);
assert.strictEqual(args.fixtures, "test-fixtures");
assert.strictEqual(args.mode, "whisper-only");
assert.strictEqual(args.audioWindowKey, "shift=0;before=3;after=1.5");
const fixtureEntries = [{ name: "fixture" }];
assert.strictEqual(evaluator.normalizeFixtureManifest(fixtureEntries), fixtureEntries);
assert.strictEqual(evaluator.normalizeFixtureManifest({ fixtures: fixtureEntries }), fixtureEntries);
assert.strictEqual(evaluator.audioWindowKey({ shift: 0.25, before: 1, after: 2 }),
  "shift=0.25;before=1;after=2");
assert.notStrictEqual(evaluator.audioWindowKey(args), evaluator.audioWindowKey({ ...args, shift: 0.5 }));
assert.doesNotThrow(() => evaluator.validateTranscriptCacheWindow({ audioWindowKey: args.audioWindowKey }, args));
assert.throws(() => evaluator.validateTranscriptCacheWindow({}, args), /Transcript cache is incompatible.*missing/u);
assert.throws(() => evaluator.validateTranscriptCacheWindow({ audioWindowKey: "shift=1;before=3;after=1.5" }, args),
  /Regenerate it with --shift 0/u);
const generationFingerprint = evaluator.transcriptGenerationFingerprint();
assert.ok(generationFingerprint);
const originalReadFileSync = fs.readFileSync;
try {
  fs.readFileSync = function changedCoverageCode(file, ...options) {
    const value = originalReadFileSync.call(fs, file, ...options);
    return String(file) === path.resolve(__dirname, "../tools/audio-coverage.js") ? `${value}\n// changed coverage policy` : value;
  };
  assert.notStrictEqual(evaluator.transcriptGenerationFingerprint(), generationFingerprint,
    "coverage implementation changes must invalidate transcript caches");
} finally { fs.readFileSync = originalReadFileSync; }
assert.strictEqual(evaluator.transcriptGenerationFingerprint(), generationFingerprint);
assert.strictEqual(args.model, "");
const modelDir = fs.mkdtempSync(path.join(os.tmpdir(), "uncensored-model-"));
try {
  fs.mkdirSync(path.join(modelDir, "onnx"));
  const model = path.join(modelDir, "onnx", "encoder_model_quantized.onnx");
  fs.writeFileSync(model, "encoder-v1");
  const original = evaluator.transcriptGenerationFingerprint(modelDir);
  assert.notStrictEqual(original, generationFingerprint);
  fs.writeFileSync(model, "encoder-v2");
  assert.notStrictEqual(evaluator.transcriptGenerationFingerprint(modelDir), original,
    "replacing ONNX bytes at the same path invalidates transcripts");
} finally { fs.rmSync(modelDir, { recursive: true, force: true }); }

const evaluatorPath = require.resolve("../tools/evaluate-whisper-only");
const evaluatorSource = fs.readFileSync(evaluatorPath, "utf8");
function evaluatorWithRuleData(vocabulary, kept, allowedWords, source = evaluatorSource) {
  const load = require("module").createRequire(evaluatorPath);
  const env = { __dirname: path.dirname(evaluatorPath), Buffer, module: { exports: {} }, require(id) {
    const value = load(id);
    if (id === "../src/rules-data") return { ...value, WORD_CLASSES: { "test-class": vocabulary } };
    if (id === "../src/rules") return { ...value, ALLOWED_WORDS: allowedWords || value.ALLOWED_WORDS, DETERMINISTIC_RULES: [
      { template: "<test-class> [__] [__]", candidates: ["shit"], kept }
    ] };
    return value;
  } };
  require("vm").runInNewContext(source, env);
  return env.module.exports;
}
const originalRules = evaluatorWithRuleData(["owl"], [0]);
const newVocabulary = evaluatorWithRuleData(["bear"], [0]);
assert.notStrictEqual(originalRules.rulesFingerprint(), newVocabulary.rulesFingerprint());
assert.notStrictEqual(originalRules.auxiliaryRulesFingerprint(), newVocabulary.auxiliaryRulesFingerprint(),
  "class edits must also disable partial rules reuse");
assert.notStrictEqual(originalRules.rulesFingerprint(), evaluatorWithRuleData(["owl"], [1]).rulesFingerprint());

test("8. Transcript fingerprints survive model relocation", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uncensored-model-move-"));
  try {
    const first = path.join(dir, "first", "model");
    const second = path.join(dir, "second", "model");
    fs.mkdirSync(path.join(first, "onnx"), { recursive: true });
    fs.mkdirSync(path.dirname(second));
    fs.writeFileSync(path.join(first, "onnx", "encoder_model_quantized.onnx"), "encoder");
    const fingerprint = evaluator.transcriptGenerationFingerprint(first);
    fs.renameSync(first, second);
    assert.strictEqual(evaluator.transcriptGenerationFingerprint(second), fingerprint);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("8. Transcript fingerprints depend on ordered scorer candidates", () => {
  const words = require("../src/rules").ALLOWED_WORDS;
  const reversed = evaluatorWithRuleData(["owl"], [0], words.slice().reverse());
  assert.notStrictEqual(reversed.transcriptGenerationFingerprint(), generationFingerprint);
});

test("#9. Transcript fingerprints depend on windowed scorer inputs and window length", () => {
  for (const [original, changed] of [
    ["      nextWord: token.nextWord,\n", ""],
    ["const WINDOW_SECONDS = 30;", "const WINDOW_SECONDS = 29;"]
  ]) {
    const source = evaluatorSource.replace(original, changed);
    assert.notStrictEqual(source, evaluatorSource);
    const modified = evaluatorWithRuleData(["owl"], [0], undefined, source);
    assert.notStrictEqual(modified.transcriptGenerationFingerprint(), generationFingerprint, original.trim());
  }
});

const completeTranscriptCache = {
  mode: "whisper-only",
  complete: true,
  audioWindowKey: args.audioWindowKey,
  transcriptGenerationFingerprint: generationFingerprint,
  fixtures: [{ results: [{ audioWord: "fuck", audioEvidence: "candidate-score", audioScore: -0.5 }] }]
};
assert.doesNotThrow(() => evaluator.validateTranscriptCache(
  completeTranscriptCache, args, generationFingerprint
));
assert.throws(() => evaluator.validateTranscriptCache(
  { ...completeTranscriptCache, mode: "rules-only" }, args, generationFingerprint
), /rules-only/u);
assert.throws(() => evaluator.validateTranscriptCache(
  { ...completeTranscriptCache, complete: false }, args, generationFingerprint
), /incomplete/u);
assert.throws(() => evaluator.validateTranscriptCache(
  { ...completeTranscriptCache, transcriptGenerationFingerprint: "stale" }, args, generationFingerprint
), /transcript generation/u);
assert.doesNotThrow(() => evaluator.validateTranscriptCache(
  { ...completeTranscriptCache, mode: "rules+whisper" }, args, generationFingerprint
));
assert.throws(() => evaluator.validateTranscriptCache(
  completeTranscriptCache, { ...args, mode: "rules-first" }, generationFingerprint
), /rules-first/u);
assert.strictEqual(args.allowUnscored, false);
assert.strictEqual(args.skipMissing, false);
assert.strictEqual(args.discoverPaired, false);
assert.strictEqual(args.discoverUnpaired, false);
assert.strictEqual(args.pairClass, "all");
assert.strictEqual(args.creatorSplit, "all");
assert.strictEqual(args.contextEvents, 4);
assert.strictEqual(args.rulesScoring, "strict");
assert.strictEqual(args.unpairedMinBlanks, 0);
// The evaluator runs the shipped acoustic head by default, as the extension does.
assert.strictEqual(args.acousticHead, "src/models/acoustic-head-cnn.bin");
assert.strictEqual(evaluator.parseArgs(["--discoverPaired", "true"]).discoverPaired, true);
assert.strictEqual(evaluator.parseArgs(["--discoverUnpaired", "true"]).discoverUnpaired, true);
assert.strictEqual(evaluator.parseArgs(["--pairClass", "auto-auto"]).pairClass, "auto-auto");
assert.throws(() => evaluator.parseArgs(["--pairClass", "invalid"]), /--pairClass/);
assert.strictEqual(evaluator.parseArgs([
  "--creatorManifest", "split.json", "--creatorSplit", "test", "--pairClass", "manual-auto"
]).creatorSplit, "test");
assert.throws(() => evaluator.parseArgs([
  "--creatorManifest", "split.json", "--creatorSplit", "test", "--pairClass", "auto-auto"
]), /manual-auto/u);
assert.throws(() => evaluator.parseArgs([
  "--creatorManifest", "split.json", "--creatorSplit", "test", "--pairClass", "manual-auto",
  "--skipMissing", "true"
]), /skipMissing/u);
assert.throws(() => evaluator.parseArgs([
  "--creatorManifest", "split.json", "--creatorSplit", "test", "--pairClass", "manual-auto",
  "--names", "one"
]), /--names/u);
assert.throws(() => evaluator.parseArgs([
  "--creatorManifest", "split.json", "--creatorSplit", "test", "--pairClass", "manual-auto",
  "--limit", "5"
]), /--limit/u);
assert.throws(() => evaluator.parseArgs([
  "--creatorManifest", "split.json", "--creatorSplit", "test", "--pairClass", "manual-auto",
  "--mode", "rules-only", "--rulesScoring", "any-candidate"
]), /--rulesScoring strict/u);
assert.throws(() => evaluator.parseArgs([
  "--creatorManifest", "split.json", "--creatorSplit", "test", "--pairClass", "manual-auto",
  "--allowUnscored", "true"
]), /--allowUnscored/u);
assert.throws(() => evaluator.parseArgs(["--creatorSplit", "test"]), /requires --creatorManifest/u);
assert.strictEqual(evaluator.parseArgs(["--unpairedMinBlanks", "10"]).unpairedMinBlanks, 10);
assert.strictEqual(evaluator.parseArgs(["--mode", "rules-only"]).mode, "rules-only");
assert.strictEqual(
  evaluator.parseArgs(["--mode", "rules-only", "--rulesScoring", "any-candidate"]).rulesScoring,
  "any-candidate"
);
assert.throws(() => evaluator.parseArgs(["--rulesScoring", "any-candidate"]), /requires --mode rules-only/);
assert.throws(() => evaluator.parseArgs(["--rulesScoring", "invalid"]), /--rulesScoring/);
assert.strictEqual(evaluator.parseArgs(["--mode", "rules+whisper"]).mode, "rules+whisper");
assert.throws(() => evaluator.parseArgs(["--mode", "invalid"]), /--mode/);
assert.throws(() => evaluator.parseArgs(["--limit"]), /Missing value/);
assert.throws(() => evaluator.parseArgs(["--limit", "nope"]), /--limit/);
assert.throws(() => evaluator.parseArgs(["--unknown", "value"]), /Unknown option/);
assert.throws(() => evaluator.parseArgs(["--retryAfter", "0"]), /Unknown option/);
assert.strictEqual(evaluator.shouldTranscribeToken({ deterministicWord: "shit" }, "rules+whisper"), true);
assert.strictEqual(evaluator.shouldTranscribeToken({
  deterministicWord: "shit", deterministicAmbiguous: true
}, "rules+whisper"), true);
assert.strictEqual(evaluator.shouldTranscribeToken({
  deterministicWord: "shit", deterministicAmbiguous: false, deterministicTier: "exact"
}, "rules+whisper"), true);
assert.strictEqual(evaluator.shouldTranscribeToken({
  deterministicWord: "fucking", deterministicTier: "frame"
}, "rules+whisper"), true);
assert.strictEqual(evaluator.contextWordForToken({
  deterministicWord: "", context: "a [__] good"
}), "fucking");
assert.strictEqual(evaluator.shouldTranscribeToken({ deterministicWord: "shit" }, "whisper-only"), true);
assert.strictEqual(evaluator.shouldTranscribeToken({}, "rules-only"), false);
assert.strictEqual(evaluator.parseArgs(["--mode", "rules-first"]).mode, "rules-first");
assert.strictEqual(evaluator.shouldTranscribeToken({ deterministicWord: "shit" }, "rules-first"), false);
assert.strictEqual(evaluator.shouldTranscribeToken({ deterministicWord: "shit", deterministicAmbiguous: true }, "rules-first"), true);
assert.strictEqual(evaluator.shouldTranscribeToken({}, "rules-first"), true);
assert.strictEqual(evaluator.ruleQualityGate({
  template: "literal [__] rule", matchedCount: 4, precision: 1, candidateCount: 1, creatorCount: 2
}).passed, true);
assert.strictEqual(evaluator.ruleQualityGate({
  template: "literal [__] rule", matchedCount: 50, precision: 0.84, candidateCount: 1, creatorCount: 2
}).passed, false);
const longLiteralGate = evaluator.ruleQualityGate({
  template: "literal [__] rule", matchedCount: 6, precision: 0.85, candidateCount: 1, creatorCount: 2
});
assert.strictEqual(longLiteralGate.minimumSupport, 6);
assert.strictEqual(longLiteralGate.passed, true);
assert.strictEqual(evaluator.ruleQualityGate({
  template: "literal * [__] rule", matchedCount: 10, precision: 0.91, candidateCount: 1, creatorCount: 2
}).passed, false);
const twoCandidateGate = evaluator.ruleQualityGate({
  template: "literal [__] rule", matchedCount: 6, candidateCount: 2,
  candidatePrecision: 0.92, precision: 0.89, creatorCount: 2
});
assert.strictEqual(twoCandidateGate.passed, false);
assert.strictEqual(twoCandidateGate.score, 0.89);
assert.strictEqual(twoCandidateGate.deterministicPassed, false);
assert.strictEqual(evaluator.ruleQualityGate({
  template: "literal [__] rule", matchedCount: 9, candidateCount: 3,
  candidatePrecision: 1, creatorCount: 2
}).passed, false);
assert.strictEqual(evaluator.ruleQualityGate({
  template: "frame <verb> [__]", matchedCount: 6, candidateCount: 2,
  candidatePrecision: 1, creatorCount: 2
}).minimumSupport, 6);
for (const [template, candidateCount, matchedCount, precision] of [
  ["literal [__]", 1, 4, 0.90], ["frame <verb> [__]", 1, 5, 0.92],
  ["* [__]", 1, 5, 0.92], ["[__]", 2, 6, 0.92],
  ["[__]", 3, 10, 0.95], ["[__]", 4, 20, 0.97], ["[__]", 6, 20, 0.97]
]) {
  const metric = { template, candidateCount, matchedCount, precision, creatorCount: 2, candidatePrecision: 1 };
  assert.ok(evaluator.ruleQualityGate(metric).passed);
  assert.ok(evaluator.ruleQualityGate(metric).deterministicPassed);
  assert.ok(!evaluator.ruleQualityGate({ ...metric, matchedCount: matchedCount - 1 }).passed);
  assert.ok(!evaluator.ruleQualityGate({ ...metric, precision: precision - 0.001 }).passed);
  assert.ok(!evaluator.ruleQualityGate({ ...metric, deterministicPrecision: precision - 0.001 }).deterministicPassed);
  assert.ok(!evaluator.ruleQualityGate({ ...metric, pairClass: "conflict" }).passed);
}
assert.strictEqual(evaluator.ruleQualityGate({
  template: "[__]", creatorCount: 2, matchedCount: 10, precision: 0.9,
  deterministicAttemptedCount: 5, deterministicPrecision: 0.88
}).deterministicPassed, false);
assert.strictEqual(evaluator.ruleQualityGate({
  template: "literal [__] rule", matchedCount: 20, precision: 1, candidateCount: 1, creatorCount: 1
}).passed, false);

const rules = require("../src/rules");
assert.strictEqual(rules.templatesMatch(["what the [__]"], "oh my god what the [__] was that"), true);
assert.strictEqual(rules.templatesMatch(["all your [__]"], "take all your [__] teeth next"), true);
assert.strictEqual(rules.templatesMatch(["what the [__]"], "this text has no censored slot"), false);
assert.strictEqual(rules.templatesMatch(["ghost [__] rule"], "all your [__] teeth"), false);

const { changedRuleTemplates, contentFingerprint } = evaluator;
const macro = evaluator.creatorMacro([
  { creator: "Alias A", creatorId: "UC-A", pairClass: "manual-auto", results: [
    { expected: ["fuck"], attempted: true, correct: true },
    { expected: ["shit"], attempted: true, correct: true }
  ] },
  { creator: "Creator B", creatorId: "UC-B", pairClass: "manual-auto", results: [
    { expected: ["fuck"], attempted: true, correct: true },
    { expected: ["shit"], attempted: true, correct: false }
  ] },
  { creator: "unknown", results: [{ expected: ["fuck"], attempted: true, correct: false }] }
]);
assert.strictEqual(macro.creatorCount, 2);
assert.strictEqual(macro.contributingCreatorCount, 2);
assert.strictEqual(macro.attemptedCreatorCount, 2);
assert.strictEqual(macro.precision, 0.75);
assert.strictEqual(macro.coverage, 0.75);
assert.deepStrictEqual(evaluator.creatorSplitForRecord(
  { creator: "Alias", creatorId: "UC-A" },
  { byName: new Map([["Alias", "validation"]]), byId: new Map([["UC-A", "test"]]) }
), "conflict");
assert.strictEqual(evaluator.creatorSplitForRecord(
  { creator: "Alias", creatorId: "UC-A" },
  { byName: new Map([["Alias", "test"]]), byId: new Map([["UC-A", "test"]]) }
), "test");
const frozenCreatorManifest = evaluator.loadCreatorManifest(
  "tools/caption-growth-heldout-test-manual-pilot.json"
);
assert.ok(frozenCreatorManifest.fingerprint);
assert.strictEqual(frozenCreatorManifest.manifest.version, 1);
assert.strictEqual(frozenCreatorManifest.manifest.prospective, true);
assert.strictEqual(frozenCreatorManifest.manifest.minimumCreators, 3);
assert.strictEqual(frozenCreatorManifest.manifest.minimumSlots, 30);
assert.ok([...frozenCreatorManifest.manifest.creators]
  .filter((creator) => creator.split === "test")
  .every((creator) => creator.channelId));
assert.strictEqual(evaluator.isCanonicalCreatorId("UCXGcEdl8PDZPpqB5zjLoQ2w"), true);
assert.strictEqual(evaluator.isCanonicalCreatorId("UC-A"), false);
assert.strictEqual(evaluator.isProspectiveTestFixture({
  pairClass: "manual-auto", creator: "Unsubscribe Clips",
  creatorId: "UCXGcEdl8PDZPpqB5zjLoQ2w"
}, frozenCreatorManifest), true);
assert.strictEqual(evaluator.isProspectiveTestFixture({
  pairClass: "auto-auto", creatorId: "UCXGcEdl8PDZPpqB5zjLoQ2w"
}, frozenCreatorManifest), false);
const temporaryManifestDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "uncensored-manifest-"));
const duplicateNameManifest = path.join(temporaryManifestDirectory, "duplicate-name.json");
const duplicateName = JSON.parse(JSON.stringify(frozenCreatorManifest.manifest));
duplicateName.creators.push({
  name: duplicateName.creators[0].name,
  channelId: "UCsAWSuxD1PBs9i2Fuw2snrw",
  split: "test"
});
fs.writeFileSync(duplicateNameManifest, JSON.stringify(duplicateName));
assert.throws(() => evaluator.loadCreatorManifest(duplicateNameManifest), /Duplicate creator manifest name/u);
const duplicateIdManifest = JSON.parse(JSON.stringify(frozenCreatorManifest.manifest));
duplicateIdManifest.creators[1].channelId = duplicateIdManifest.creators[0].channelId;
const duplicateIdPath = path.join(temporaryManifestDirectory, "duplicate-id.json");
fs.writeFileSync(duplicateIdPath, JSON.stringify(duplicateIdManifest));
assert.throws(() => evaluator.loadCreatorManifest(duplicateIdPath), /Duplicate creator manifest channelId/u);
const futureManifest = JSON.parse(JSON.stringify(frozenCreatorManifest.manifest));
futureManifest.frozenAt = new Date(Date.now() + 60_000).toISOString();
const futureManifestPath = path.join(temporaryManifestDirectory, "future.json");
fs.writeFileSync(futureManifestPath, JSON.stringify(futureManifest));
assert.throws(() => evaluator.loadCreatorManifest(futureManifestPath), /non-future frozenAt/u);
const wrongVersionManifest = JSON.parse(JSON.stringify(frozenCreatorManifest.manifest));
wrongVersionManifest.version = 2;
const wrongVersionPath = path.join(temporaryManifestDirectory, "version-2.json");
fs.writeFileSync(wrongVersionPath, JSON.stringify(wrongVersionManifest));
assert.throws(() => evaluator.loadCreatorManifest(wrongVersionPath), /version 1/u);
const weakMethodManifest = JSON.parse(JSON.stringify(frozenCreatorManifest.manifest));
weakMethodManifest.method = "Creators selected for convenience after reviewing captions.";
const weakMethodPath = path.join(temporaryManifestDirectory, "weak-method.json");
fs.writeFileSync(weakMethodPath, JSON.stringify(weakMethodManifest));
assert.throws(() => evaluator.loadCreatorManifest(weakMethodPath), /pre-registered method/u);
fs.rmSync(temporaryManifestDirectory, { recursive: true, force: true });
assert.deepStrictEqual(evaluator.validateProspectiveSummary({
  scoredCount: 30, creatorMacro: { contributingCreatorCount: 3 }
}, frozenCreatorManifest.manifest), {
  valid: true, creatorCount: 3, scoredSlots: 30, minimumCreators: 3, minimumSlots: 30
});
assert.strictEqual(evaluator.validateProspectiveSummary({
  scoredCount: 29, creatorMacro: { contributingCreatorCount: 3 }
}, frozenCreatorManifest.manifest).valid, false);
assert.deepStrictEqual(
  changedRuleTemplates(
    [{ template: "a [__] ", candidates: ["fuck"] }, { template: "gone [__]", candidates: ["shit"] }],
    [{ template: "a [__] ", candidates: ["fuck", "shit"] }, { template: "new [__] rule", candidates: ["bitch"] }]
  ),
  { changed: ["a [__] ", "new [__] rule"], removed: ["gone [__]"] }
);
assert.deepStrictEqual(
  changedRuleTemplates(
    [{ template: "a [__]", candidates: ["fuck"] }, { template: "b [__]", candidates: ["shit"] }],
    [{ template: "a [__]", candidates: ["fuck"] }, { template: "new [__]", candidates: ["bitch"] },
      { template: "b [__]", candidates: ["shit"] }]
  ),
  { changed: ["new [__]"], removed: [] }
);
assert.strictEqual(contentFingerprint("hello world"), contentFingerprint("hello world"));
assert.notStrictEqual(contentFingerprint("hello world"), contentFingerprint("hello worle"));
assert.ok(evaluator.decisionFingerprint());
assert.strictEqual(evaluator.decisionFingerprint(), evaluator.decisionFingerprint());
{
  const beforeDecision = evaluator.decisionFingerprint();
  const realRead = fs.readFileSync;
  for (const target of ["../tools/evaluation-alignment.js", "../src/timedtext.js"]) {
    try {
      fs.readFileSync = function changedDecisionInput(file, ...options) {
        const value = realRead.call(fs, file, ...options);
        return String(file) === path.resolve(__dirname, target)
          ? `${value}\n// changed` : value;
      };
      assert.notStrictEqual(evaluator.decisionFingerprint(), beforeDecision,
        `${target} edits must invalidate decisionFingerprint`);
    } finally { fs.readFileSync = realRead; }
  }
}
const temporaryFixtureDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "uncensored-fixture-"));
const cacheFixture = { name: "fixture", censored: "fixture_auto.json3", uncensored: "fixture_manual.json3" };
fs.writeFileSync(path.join(temporaryFixtureDirectory, cacheFixture.censored), "censored-v1");
fs.writeFileSync(path.join(temporaryFixtureDirectory, cacheFixture.uncensored), "manual-v1");
const cachedFixtureFingerprint = evaluator.fixtureFingerprint(temporaryFixtureDirectory, cacheFixture);
const labeledFixtureA = { ...cacheFixture, expectedByToken: { 0: ["fuck"], 2: ["shit"] } };
const labeledFixtureB = { ...cacheFixture, expectedByToken: { 2: ["shit"], 0: ["fuck"] } };
const labeledFixtureC = { ...cacheFixture, expectedByToken: { 0: ["bitch"], 2: ["shit"] } };
assert.notStrictEqual(evaluator.fixtureFingerprint(temporaryFixtureDirectory, labeledFixtureA), cachedFixtureFingerprint,
  "expectedByToken must participate in fixtureFingerprint");
assert.strictEqual(evaluator.fixtureFingerprint(temporaryFixtureDirectory, labeledFixtureA),
  evaluator.fixtureFingerprint(temporaryFixtureDirectory, labeledFixtureB),
  "fixtureFingerprint must be invariant to expectedByToken key order");
assert.notStrictEqual(evaluator.fixtureFingerprint(temporaryFixtureDirectory, labeledFixtureA),
  evaluator.fixtureFingerprint(temporaryFixtureDirectory, labeledFixtureC),
  "changing expectedByToken gold labels must invalidate fixtureFingerprint");
fs.writeFileSync(path.join(temporaryFixtureDirectory, "fixture.webm"), "audio-v1");
const cachedAudioFingerprint = evaluator.audioFingerprint(temporaryFixtureDirectory, cacheFixture);
const transcriptCache = { fixtures: [{ ...cacheFixture, contentFingerprint: cachedFixtureFingerprint,
  audioFingerprint: cachedAudioFingerprint, results: [{ tokenIndex: 0, transcript: "cached" }] }] };
assert.strictEqual(evaluator.transcriptCacheResults(transcriptCache.fixtures[0], cachedFixtureFingerprint, cachedAudioFingerprint)
  .get(0).transcript, "cached");
for (const indices of [[0, 0], [1, 0]]) {
  const results = indices.map(tokenIndex => ({ tokenIndex }));
  assert.strictEqual(evaluator.transcriptCacheResults({ ...transcriptCache.fixtures[0], results },
    cachedFixtureFingerprint, cachedAudioFingerprint), null, "reject duplicate or reordered transcript rows");
}
assert.strictEqual(evaluator.transcriptCacheResults(transcriptCache.fixtures[0], cachedFixtureFingerprint), null,
  "missing audio identity must fail closed");
assert.strictEqual(evaluator.transcriptCacheResults({ contentFingerprint: cachedFixtureFingerprint, results: [] },
  cachedFixtureFingerprint, cachedAudioFingerprint), null, "legacy reports must not reuse audio decisions");
fs.writeFileSync(path.join(temporaryFixtureDirectory, "fixture.webm"), "audio-v2");
const changedAudioFingerprint = evaluator.audioFingerprint(temporaryFixtureDirectory, cacheFixture);
assert.notStrictEqual(changedAudioFingerprint, cachedAudioFingerprint, "same-size audio changes invalidate cache");
assert.strictEqual(evaluator.transcriptCacheResults(transcriptCache.fixtures[0], cachedFixtureFingerprint, changedAudioFingerprint), null);
fs.writeFileSync(path.join(temporaryFixtureDirectory, "fixture.source.json"), JSON.stringify({ videoId: "fixture", duration: 20 }));
const metadataFingerprint = evaluator.audioFingerprint(temporaryFixtureDirectory, cacheFixture);
assert.notStrictEqual(metadataFingerprint, changedAudioFingerprint, "source-end evidence participates in identity");
fs.writeFileSync(path.join(temporaryFixtureDirectory, "fixture.s10-20.webm"), "new-section");
assert.notStrictEqual(evaluator.audioFingerprint(temporaryFixtureDirectory, cacheFixture), metadataFingerprint);
fs.unlinkSync(path.join(temporaryFixtureDirectory, "fixture.webm"));
fs.unlinkSync(path.join(temporaryFixtureDirectory, "fixture.s10-20.webm"));
assert.strictEqual(evaluator.audioFingerprint(temporaryFixtureDirectory, cacheFixture), "");
fs.writeFileSync(path.join(temporaryFixtureDirectory, cacheFixture.censored), "censored-v2");
const changedFixtureFingerprint = evaluator.fixtureFingerprint(temporaryFixtureDirectory, cacheFixture);
assert.notStrictEqual(changedFixtureFingerprint, cachedFixtureFingerprint);
assert.strictEqual(evaluator.transcriptCacheResults(transcriptCache.fixtures[0], changedFixtureFingerprint, cachedAudioFingerprint), null);
fs.rmSync(temporaryFixtureDirectory, { recursive: true, force: true });
assert.strictEqual(evaluator.reviewContextForToken([
  { eventIndex: 0, firstTokenIndex: 0, text: "one" },
  { eventIndex: 3, firstTokenIndex: 0, text: "two [__]" },
  { eventIndex: 7, firstTokenIndex: 1, text: "three [__]" },
  { eventIndex: 9, firstTokenIndex: 2, text: "four" }
], { eventIndex: 7, tokenIndex: 1 }), "one two … three [__] four");

assert.deepStrictEqual(
  [...evaluator.allowedExpectedWords(new Map([[0, "fuck"], [1, "ass"], [2, "nigga"]]))],
  [[0, "fuck"]]
);

assert.strictEqual(evaluator.isCorrect("fuuuuuck", ["fuck"], ""), true);
assert.strictEqual(evaluator.isCorrect("fuck", ["fuck's"], "[__] sake"), true);
assert.strictEqual(evaluator.isCorrect("fuck", ["fuck's"], "for [__]'s sake"), true);
assert.strictEqual(evaluator.isCorrect("fuck's", ["fuck's"], "for [__]'s sake"), false);

assert.strictEqual(evaluator.classifyResult({ expected: [], word: "fuck" }), "unscored");
assert.strictEqual(evaluator.classifyResult({ expected: ["shit"], correct: true, word: "shit" }), "correct-exact");
assert.strictEqual(evaluator.classifyResult({ expected: ["shit"], correct: false, word: "fuck" }), "different-swear");
assert.strictEqual(evaluator.classifyResult({ expected: ["shit"], correct: false, word: "" }), "missed");

const summary = evaluator.summarize([
  {
    results: [
      { expected: ["fuck"], word: "fuck", candidates: ["fuck"], attempted: true, correct: true,
        classification: "correct-exact", ruleId: "exact:test", ruleTemplate: "what [__]",
        ruleTier: "exact" },
      { expected: ["shit"], word: "fuck", candidates: ["fuck"], attempted: true, correct: false,
        classification: "different-swear", ruleId: "exact:test", ruleTemplate: "what [__]",
        ruleTier: "exact" },
      { expected: ["bitch"], word: "", correct: false, classification: "missed" },
      { expected: [], word: "fuck", correct: false, classification: "unscored" }
    ], creator: "Test Creator"
  },
  { skipped: true, manualCensoredCount: 2 }
]);
assert.strictEqual(summary.scoredCount, 3);
assert.strictEqual(summary.unscoredCount, 1);
assert.strictEqual(summary.alignmentRate, 0.75);
assert.strictEqual(summary.manualCensoredCount, 2);
assert.strictEqual(summary.manualCensoredFixtureCount, 1);
assert.strictEqual(summary.reviewFixtureCount, 0);
assert.strictEqual(summary.reviewUnscoredCount, 0);
assert.strictEqual(summary.contributingFixtureCount, 1);
assert.strictEqual(summary.fillRate, 0.75);
assert.strictEqual(summary.attemptedCount, 2);
assert.strictEqual(summary.correctCount, 1);
assert.strictEqual(summary.precision, 0.5);
assert.strictEqual(summary.coverage, 1 / 3);
assert.strictEqual(summary.accuracy, summary.coverage);
assert.deepStrictEqual(summary.pairClasses.unknown, {
  fixtureCount: 1,
  evaluatedCount: 4,
  scoredCount: 3,
  attemptedCount: 2,
  correctCount: 1,
  precision: 0.5,
  coverage: 1 / 3
});
assert.deepStrictEqual(summary.ruleMetrics, [{
  ruleId: "exact:test",
  template: "what [__]",
  tier: "exact",
  matchedCount: 2,
  attemptedCount: 2,
  correctCount: 1,
  deterministicAttemptedCount: 2,
  deterministicCorrectCount: 1,
  candidateCorrectCount: 1,
  pairClasses: {
    unknown: {
      matchedCount: 2,
      attemptedCount: 2,
      correctCount: 1,
      deterministicAttemptedCount: 2,
      deterministicCorrectCount: 1,
      candidateCorrectCount: 1,
      precision: 0.5,
      deterministicPrecision: 0.5,
      candidatePrecision: 0.5,
      creatorCount: 1,
      deterministicCreatorCount: 1,
      qualityGate: {
        passed: false,
        deterministicPassed: false,
        score: 0.5,
        minimumSupport: 4,
        minimumPrecision: 0.9,
        deterministicMinimumPrecision: 0.9,
        minimumCreators: 2,
        generalized: false
      }
    }
  },
  precision: 0.5,
  deterministicPrecision: 0.5,
  candidateCount: 1,
  candidatePrecision: 0.5,
  creatorCount: 1,
  deterministicCreatorCount: 1,
  qualityGate: {
    passed: false,
    deterministicPassed: false,
    score: 0.5,
    minimumSupport: 4,
    minimumPrecision: 0.9,
    deterministicMinimumPrecision: 0.9,
    minimumCreators: 2,
    generalized: false
  }
}]);

// deterministicPassed must not credit any-candidate, text-model, or Whisper overrides, and must keep pair classes separate.
{
  const makeRows = (extra) => [
    { creator: "Creator A", pairClass: "manual-auto", results: [
      { expected: ["fuck"], word: "fuck", candidates: ["fuck"], attempted: true, correct: true,
        ruleId: "exact:gate", ruleTemplate: "literal [__] rule", ruleTier: "exact", ...extra },
      { expected: ["fuck"], word: "fuck", candidates: ["fuck"], attempted: true, correct: true,
        ruleId: "exact:gate", ruleTemplate: "literal [__] rule", ruleTier: "exact", ...extra }
    ] },
    { creator: "Creator B", pairClass: "manual-auto", results: [
      { expected: ["fuck"], word: "fuck", candidates: ["fuck"], attempted: true, correct: true,
        ruleId: "exact:gate", ruleTemplate: "literal [__] rule", ruleTier: "exact", ...extra },
      { expected: ["fuck"], word: "fuck", candidates: ["fuck"], attempted: true, correct: true,
        ruleId: "exact:gate", ruleTemplate: "literal [__] rule", ruleTier: "exact", ...extra }
    ] }
  ];
  assert.strictEqual(evaluator.summarize(makeRows({ source: "deterministic" })).ruleMetrics[0].qualityGate.deterministicPassed, true);
  const aliases = makeRows({ source: "deterministic" });
  for (const fixture of aliases) fixture.creatorId = "UCXGcEdl8PDZPpqB5zjLoQ2w";
  aliases.push({ ...aliases[0], creatorId: "", creator: "N/A" });
  aliases.push({ ...aliases[0], creatorId: "", creator: "Anonymous" });
  const summary = evaluator.summarize(aliases);
  assert.strictEqual(summary.creatorMacro.creatorCount, 1);
  assert.strictEqual(summary.ruleMetrics[0].creatorCount, 1);
  assert.strictEqual(summary.ruleMetrics[0].deterministicCreatorCount, 1);
  assert.strictEqual(summary.ruleMetrics[0].qualityGate.passed, false);
  const normalized = makeRows({});
  normalized[1].creator = "  ＣＲＥＡＴＯＲ   a  ";
  assert.strictEqual(evaluator.summarize(normalized).ruleMetrics[0].creatorCount, 1);
  const incomplete = makeRows({});
  incomplete[1].evidenceEligible = false;
  assert.strictEqual(evaluator.summarize(incomplete).ruleMetrics[0].matchedCount, 2);
  const nonAdmission = makeRows({}).map(f => ({ ...f, pairClass: "auto-auto" }));
  assert.strictEqual(evaluator.summarize(nonAdmission).ruleMetrics[0].qualityGate.passed, false);
  const recalled = evaluator.summarize(makeRows({
    source: "any-candidate", candidateScoring: true, candidates: ["shit", "fuck"]
  }).flatMap(f => [f, f])).ruleMetrics[0];
  assert.strictEqual(recalled.candidatePrecision, 1);
  assert.strictEqual(recalled.qualityGate.score, 0);
  assert.strictEqual(recalled.qualityGate.passed, false);
  assert.strictEqual(evaluator.summarize(makeRows({ candidateScoring: true, source: "any-candidate" })).ruleMetrics[0].qualityGate.deterministicPassed, false);
  assert.strictEqual(evaluator.summarize(makeRows({ source: "text-model" })).ruleMetrics[0].qualityGate.deterministicPassed, false);
  assert.strictEqual(evaluator.summarize(makeRows({ source: "text-model-rule" })).ruleMetrics[0].qualityGate.deterministicPassed, false);
  assert.strictEqual(evaluator.summarize(makeRows({ source: "candidate-score" })).ruleMetrics[0].qualityGate.deterministicPassed, false);
  assert.strictEqual(evaluator.summarize(makeRows({ source: "acoustic-fusion" })).ruleMetrics[0].qualityGate.deterministicPassed, false);

  // Rule gating must score the rule's own first choice rather than text-model corrections.
  const correctedByTextModel = evaluator.summarize(makeRows({
    word: "fuck", deterministicWord: "shit", candidates: ["shit"], source: "text-model"
  })).ruleMetrics[0];
  assert.strictEqual(correctedByTextModel.correctCount, 0);
  assert.strictEqual(correctedByTextModel.precision, 0);
  assert.strictEqual(correctedByTextModel.qualityGate.passed, false);
  assert.strictEqual(correctedByTextModel.qualityGate.deterministicPassed, false);

  const mixed = evaluator.summarize([
    { creator: "Creator A", pairClass: "manual-auto", results: [
      { expected: ["fuck"], word: "fuck", candidates: ["fuck"], attempted: true, correct: true, source: "deterministic",
        ruleId: "exact:mixed", ruleTemplate: "literal [__] rule", ruleTier: "exact" },
      { expected: ["fuck"], word: "fuck", candidates: ["fuck"], attempted: true, correct: true, source: "deterministic",
        ruleId: "exact:mixed", ruleTemplate: "literal [__] rule", ruleTier: "exact" }
    ] },
    { creator: "Creator B", pairClass: "synthetic", results: [
      { expected: ["fuck"], word: "fuck", candidates: ["fuck"], attempted: true, correct: true, source: "deterministic",
        ruleId: "exact:mixed", ruleTemplate: "literal [__] rule", ruleTier: "exact" },
      { expected: ["fuck"], word: "fuck", candidates: ["fuck"], attempted: true, correct: true, source: "deterministic",
        ruleId: "exact:mixed", ruleTemplate: "literal [__] rule", ruleTier: "exact" }
    ] }
  ]).ruleMetrics[0];
  assert.strictEqual(mixed.qualityGate.deterministicPassed, false);
  assert.strictEqual(mixed.qualityGate.mixedPairClasses, true);
  assert.strictEqual(mixed.pairClasses["manual-auto"].qualityGate.deterministicPassed, false);
  assert.strictEqual(mixed.pairClasses.synthetic.qualityGate.deterministicPassed, false);
}
assert.deepStrictEqual(summary.topConfusions, [
  { pair: "bitch <- (none)", count: 1 },
  { pair: "shit <- fuck", count: 1 }
]);

const candidateSummary = evaluator.summarize([{ results: [
  {
    expected: ["shit"], word: "", candidates: ["shit", "fuck"], attempted: true,
    candidateScoring: true, correct: true, classification: "correct-normalized-variant"
  },
  {
    expected: ["bitch"], word: "", candidates: ["shit", "fuck"], attempted: true,
    candidateScoring: true, correct: false, classification: "missed"
  },
  {
    expected: ["fuck"], word: "", candidates: [], attempted: false,
    candidateScoring: true, correct: false, classification: "missed"
  }
] }]);
assert.strictEqual(candidateSummary.attemptedCount, 2);
assert.strictEqual(candidateSummary.correctCount, 1);
assert.strictEqual(candidateSummary.precision, 0.5);
assert.strictEqual(candidateSummary.coverage, 1 / 3);
assert.deepStrictEqual(candidateSummary.topConfusions, [
  { pair: "bitch <- shit|fuck", count: 1 },
  { pair: "fuck <- (none)", count: 1 }
]);

const multiTokenSummary = evaluator.summarize([
  { creator: "one", results: [
    { expected: ["fucking"], candidates: ["fucking"], attempted: true, correct: true,
      ruleId: "exact:multi", ruleTemplate: "piece of [__] [__]", ruleTier: "exact" },
    { expected: ["shit"], candidates: ["shit"], attempted: true, correct: true,
      ruleId: "exact:multi", ruleTemplate: "piece of [__] [__]", ruleTier: "exact" }
  ] },
  { creator: "two", results: [
    { expected: ["fucking"], candidates: ["fucking"], attempted: true, correct: true,
      ruleId: "exact:multi", ruleTemplate: "piece of [__] [__]", ruleTier: "exact" },
    { expected: ["shit"], candidates: ["shit"], attempted: true, correct: true,
      ruleId: "exact:multi", ruleTemplate: "piece of [__] [__]", ruleTier: "exact" }
  ] }
]).ruleMetrics[0];
assert.strictEqual(multiTokenSummary.candidateCount, 1);
assert.strictEqual(multiTokenSummary.qualityGate.minimumSupport, 4);

test("Synthetic labels use exact slots and reject a mismatched reference timeline", () => {
  const payload = (utf8, tStartMs = 10) => ({ events: [{ tStartMs, segs: [{ utf8 }] }] });
  const body = JSON.stringify(payload("word [__] and [__]"));
  const fixture = { pairClass: "synthetic" };
  const tokens = [{ tokenIndex: 0 }, { tokenIndex: 1 }];
  const reference = payload("word nothing and fuck");
  assert.deepStrictEqual(evaluator.referenceLabels(fixture, body, tokens, reference), new Map([[1, "fuck"]]));
  assert.strictEqual(evaluator.referenceLabels(fixture, body, tokens, payload("word shit and fuck", 11)), null);
  assert.strictEqual(evaluator.referenceLabels(fixture, body, tokens, payload("wrong shit and fuck")), null);
  assert.deepStrictEqual(evaluator.referenceLabels({ ...fixture, expectedByToken: { 1: ["shit"] } },
    body, tokens, reference), new Map([[1, "shit"]]));
});

test("Strict transcript replay matches fresh scoring across limits and partial windows", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uncensored-replay-"));
  try {
    const fixture = { name: "replay", censored: "replay.json3", uncensored: "manual.json3",
      expectedByToken: { 0: ["fuck"], 1: ["shit"], 2: ["fuck"], 3: ["shit"], 4: ["fuck"] } };
    const manifest = path.join(dir, "manifest.json");
    const provenance = path.join(dir, "provenance.json");
    const cache = path.join(dir, "cache.json");
    const output = path.join(dir, "out.json");
    const model = path.join(dir, "model");
    fs.mkdirSync(path.join(model, "onnx"), { recursive: true });
    fs.writeFileSync(manifest, JSON.stringify([fixture]));
    fs.writeFileSync(provenance, JSON.stringify({ provenance: [] }));
    fs.writeFileSync(path.join(dir, "replay.webm"), "cache media identity");
    fs.writeFileSync(path.join(dir, fixture.uncensored), JSON.stringify({ events: [] }));
    const captions = path.join(dir, fixture.censored);
    const body = JSON.stringify({ events: [
      { tStartMs: 1000, segs: [{ tOffsetMs: 0, utf8: "This [__] is weird. Oh [__] now." }] },
      { tStartMs: 40000, segs: [{ tOffsetMs: 0, utf8: "Earlier [__] here." }] },
      { tStartMs: 46000, segs: [{ tOffsetMs: 0, utf8: "Later [__] there." }] },
      { tStartMs: 71000, segs: [{ tOffsetMs: 0, utf8: "Last [__] now." }] }
    ] });
    fs.writeFileSync(captions, body);
    // Exercise main and the on-disk report format without a decoder or valid media.
    const load = require("module").createRequire(evaluatorPath);
    const windows = [];
    let offline = false;
    function scoreSlots(transformers, asr, pcm, candidates, slots) {
      windows.push(structuredClone({ ...pcm, slots }));
      return slots.map(({ tokenIndex, prefix }) => {
        if (tokenIndex === 0) return { word: "fuck", evidence: "acoustic-fusion", decoderWord: "shit", score: -1.5 };
        if (tokenIndex === 1) return { word: "shit", evidence: "acoustic-head", decoderWord: "" };
        return { word: prefix.some(piece => piece.tokenIndex === 2) ? "shit" : "fuck",
          evidence: "candidate-score", score: -pcm.duration };
      });
    }
    const env = { __dirname: path.dirname(evaluatorPath), Buffer, module: { exports: {} }, require(id) {
      return id === "../src/whisper-local" ? { ...load(id), scoreSlots } : load(id);
    } };
    require("vm").runInNewContext(evaluatorSource, env);
    env.createTranscriber = async () => {
      assert.ok(!offline, "complete replay must not load Whisper");
      return {};
    };
    env.pcmSlice = (audio, start, duration) => {
      assert.ok(!offline, "complete replay must not decode media");
      return { start, duration };
    };
    async function run({ limit = 0, mode = "whisper-only", transcripts } = {}) {
      windows.length = 0;
      if (transcripts) fs.writeFileSync(cache, JSON.stringify(transcripts));
      await env.module.exports.main(["--fixtures", dir, "--audioDir", dir, "--manifest", manifest,
        "--provenanceReports", provenance, "--model", model, "--acousticHead", "none",
        "--rulesScoring", "strict", "--mode", mode, "--limit", String(limit), "--output", output,
        ...(transcripts ? ["--transcripts", cache] : [])]);
      return JSON.parse(fs.readFileSync(output, "utf8"));
    }

    const sample = await run({ limit: 3 });
    const truncated = windows[1];
    const fresh = await run();
    const canonical = windows.slice();
    assert.deepStrictEqual(canonical.map(w => w.slots.map(s => s.tokenIndex)), [[0, 1], [2, 3], [4]]);
    assert.ok(canonical[1].slots[1].prefix.some(piece => piece.tokenIndex === 2));
    assert.strictEqual(fresh.summary.correctCount, 5);
    assert.deepStrictEqual(await run({ transcripts: sample }), fresh);
    assert.deepStrictEqual(windows, canonical.slice(1), "only the first window survived the limit change");
    assert.deepStrictEqual(await run({ limit: 3, transcripts: fresh }), sample);
    assert.deepStrictEqual(windows, [truncated], "a strict subset cannot reuse a longer cached window");
    const single = await run({ limit: 1 });
    assert.deepStrictEqual(await run({ limit: 1, transcripts: fresh }), single);
    assert.deepStrictEqual(windows, [{ ...canonical[0], slots: canonical[0].slots.slice(0, 1) }],
      "simultaneous blanks share bounds but changing membership still invalidates the window");

    // Isolate the window check by keeping the outer fixture fingerprint valid.
    fs.writeFileSync(captions, body.replace("Earlier", "Other"));
    const changedPrefix = await run();
    fs.writeFileSync(captions, body);
    changedPrefix.fixtures[0].contentFingerprint = fresh.fixtures[0].contentFingerprint;
    assert.deepStrictEqual(await run({ transcripts: changedPrefix }), fresh);
    assert.deepStrictEqual(windows, [canonical[1]], "the timed prefix is part of window identity");

    for (const damage of [
      rows => rows.splice(2, 1),
      rows => delete rows[2].audioWindowFingerprint,
      rows => delete rows[3].audioEvidence,
      rows => { rows[2].nextWord = "changed"; },
      rows => { rows[3].audioWindowFingerprint = rows[0].audioWindowFingerprint; }
    ]) {
      const partial = structuredClone(fresh);
      damage(partial.fixtures[0].results);
      assert.deepStrictEqual(await run({ transcripts: partial }), fresh);
      assert.deepStrictEqual(windows, [canonical[1]], String(damage));
    }
    const hybrid = await run({ mode: "rules+whisper" });
    offline = true;
    const report = await run({ mode: "rules+whisper", transcripts: fresh });
    assert.deepStrictEqual(report, hybrid);
    assert.deepStrictEqual(await run({ transcripts: report }), fresh);
    const decisions = [
      { tokenIndex: 0, audioWord: "fuck", audioEvidence: "acoustic-fusion", audioScore: null,
        audioDecoderWord: "shit", audioDecoderScore: -1.5 },
      { tokenIndex: 1, audioWord: "shit", audioEvidence: "acoustic-head", audioScore: null,
        audioDecoderWord: "", audioDecoderScore: null }
    ];
    const results = report.fixtures[0].results.slice(0, 2);
    assert.deepStrictEqual(results.map(result => result.source), ["acoustic-fusion", "acoustic-head"]);
    assert.deepStrictEqual(results.map(result => Object.fromEntries(Object.keys(decisions[0]).map(key => [key, result[key]]))),
      decisions, "replay preserves evidence and attributes the score to the decoder word");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("10. Rules-only evaluation ignores the transcript cache", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uncensored-rules-replay-"));
  try {
    const manifest = path.join(dir, "manifest.json");
    const provenance = path.join(dir, "provenance.json");
    const cache = path.join(dir, "cache.json");
    fs.writeFileSync(manifest, JSON.stringify([{ name: "rules", censored: "rules.json3" }]));
    fs.writeFileSync(provenance, JSON.stringify({ provenance: [] }));
    fs.writeFileSync(cache, JSON.stringify(completeTranscriptCache));
    fs.writeFileSync(path.join(dir, "rules.json3"), JSON.stringify({ events: [
      { tStartMs: 1000, segs: [{ utf8: "what the [__]" }] }
    ] }));
    const report = await evaluator.main(["--fixtures", dir, "--manifest", manifest, "--mode", "rules-only",
      "--allowUnscored", "true", "--provenanceReports", provenance, "--transcripts", cache,
      "--output", path.join(dir, "out.json")]);
    assert.strictEqual(report.fixtures[0].results[0].word, "fuck");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("11. Rules-first passes pred.probs to acoustic scoring so 90% head + 90% text clears 95% cascade", () => {
  const acousticHead = require("../src/acoustic-head");
  const classes = require("../src/rules").ALLOWED_WORDS;
  const fuckIndex = classes.indexOf("fuck");
  const headProbs = new Float32Array(classes.length).fill(0.1 / (classes.length - 1));
  headProbs[fuckIndex] = 0.90;
  const textProbs = new Float32Array(classes.length).fill(0.1 / (classes.length - 1));
  textProbs[fuckIndex] = 0.90;
  const headOnly = acousticHead.cascade({ words: classes }, headProbs, null, classes);
  assert.strictEqual(headOnly.word, "", "90% head alone must not clear 95% cascade");
  const combined = acousticHead.cascade({ words: classes }, headProbs, textProbs, classes);
  assert.strictEqual(combined.word, "fuck");
  assert.ok(combined.p >= 0.95, `expected combined prob >= 0.95, got ${combined.p}`);
  assert.ok(evaluatorSource.includes("probs: pred.probs") && evaluatorSource.includes("textProbs:"),
    "evaluator must preserve pred.probs and pass textProbs to scoreSlots");
});
