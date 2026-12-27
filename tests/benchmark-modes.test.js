const assert = require("node:assert/strict");
const test = require("node:test");
const { modes, compareModes, checkBenchmark } = require("../tools/benchmark-modes");

function reports() {
  return Object.fromEntries(modes.map(mode => [mode, {
    complete: true, mode, rulesScoring: "strict", fixtures: ["synthetic", "manual-auto"].map(pairClass => ({
      name: pairClass, pairClass, contentFingerprint: "captions", audioFingerprint: mode === "rules-only" ? "" : "audio",
      results: [{ tokenIndex: 0, timeSeconds: 1, expected: ["fuck"], word: "fuck",
        deterministicWord: "shit", candidates: ["shit", "fuck"], context: "what the [__]" }]
    }))
  }]));
}

test("A recalled candidate cannot hide a wrong first choice or a wrong Rules first output", () => {
  const input = reports();
  const result = compareModes(input);
  const synthetic = result.tiers.synthetic;
  assert.equal(result.tiers["manual-auto"].scored, 1);
  assert.equal(synthetic.metrics["rule-first-choice"].correct, 0);
  assert.equal(synthetic.metrics["any-candidate (diagnostic)"].correct, 1);
  for (const mode of modes) assert.equal(synthetic.metrics[mode].correct, 1);
  input["rules-first"].fixtures[0].results[0].word = "shit";
  assert.throws(() => checkBenchmark(compareModes(input)), /Rules first precision/);
});

test("Comparisons require complete strict reports on identical inputs and labels", () => {
  for (const change of [
    r => { r.complete = false; }, r => { r.complete = "false"; }, r => { r.rulesScoring = "any-candidate"; },
    r => { r.fixtures[0].name = ""; }, r => { r.fixtures[0].pairClass = ""; },
    r => r.fixtures.pop(), r => r.fixtures.push(r.fixtures[0]),
    r => { r.fixtures[0].contentFingerprint = "changed"; },
    r => { r.fixtures[0].audioFingerprint = "changed"; },
    r => { r.fixtures[0].results[0].expected = ["shit"]; },
    r => { r.fixtures[0].results[0].tokenIndex++; },
    r => { r.fixtures[0].results[0].candidateScoring = true; }
  ]) {
    const input = reports();
    change(input["rules-first"]);
    assert.throws(() => compareModes(input), /strict|fixture|reference/i);
  }
  const input = reports();
  input["whisper-only"].fixtures[0].skipped = true;
  const { tiers, excluded, excludedByTier } = compareModes(input);
  assert.equal(excluded, 1);
  assert.deepEqual(excludedByTier, { synthetic: 1 });
  assert.deepEqual(Object.keys(tiers), ["manual-auto"]);
  assert.throws(() => checkBenchmark(compareModes(input)), /No paired.*synthetic/);
  input["whisper-only"].fixtures[1].skipped = true;
  assert.throws(() => compareModes(input), /No paired labeled/);
});

test("A release benchmark needs the primary tier and every selected fixture", () => {
  const manual = reports();
  for (const r of Object.values(manual)) r.fixtures.shift();
  const secondary = compareModes(manual);
  checkBenchmark(secondary); // A secondary-only development comparison is valid.
  assert.throws(() => checkBenchmark(secondary, { release: true }), /requires synthetic/);

  const mixed = reports();
  for (const r of Object.values(mixed)) {
    r.fixtures.push({ ...r.fixtures[0], name: "partial", skipped: r.mode === "rules-first" });
  }
  const summary = compareModes(mixed);
  assert.deepEqual(summary.excludedByTier, { synthetic: 1 });
  checkBenchmark(summary);
  assert.throws(() => checkBenchmark(summary, { release: true }), /skipped fixtures/);

  for (const tier of ["unknown", "conflict"]) {
    const invalid = reports();
    for (const r of Object.values(invalid)) r.fixtures[0].pairClass = tier;
    assert.throws(() => checkBenchmark(compareModes(invalid)), /provenance/);
  }
  const complete = compareModes(reports());
  assert.throws(() => checkBenchmark(complete, { release: true }), /missing displayed/i);
  for (const tier of Object.values(complete.tiers)) tier.metrics["rules-first displayed"] = tier.metrics["rules-first"];
  checkBenchmark(complete, { release: true });
});

test("Display replay rejects reports that silently omit a manifest entry or duplicate a name", async () => {
  const { addDisplayMetrics } = require("../tools/benchmark-display");
  const input = reports();
  const manifest = input["rules-only"].fixtures.map(({ name }) => ({ name }));
  for (const extra of [{ name: "missing" }, manifest[0]]) {
    await assert.rejects(addDisplayMetrics(compareModes(input), input, manifest.concat(extra)), /manifest/i);
  }
});

test("Display replay scores the painted word when a later answer differs", async () => {
  const { replay } = require("../tools/benchmark-display");
  const { collectTimedTextTokens } = require("../src/timedtext");
  const body = JSON.stringify({ events: [
    { tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: "what the [__]?" }] }
  ] });
  const slots = collectTimedTextTokens(body).map(({ tokenIndex, timeSeconds }) => ({
    tokenIndex, timeSeconds, audioWord: "shit", audioEvidence: "candidate-score"
  }));
  const early = await replay(body, "rules+whisper", slots);
  const late = await replay(body, "rules+whisper", slots, null, true);
  assert.deepEqual(early.shown, ["shit"]);
  assert.deepEqual(late.waiting, ["fuck"]);
  assert.deepEqual(late.shown, ["fuck"]);
  await assert.rejects(replay(body, "whisper-only", []), /token mismatch/);
  const summary = compareModes(reports());
  summary.tiers.synthetic.metrics["rules-first displayed"] = { attempted: 1, correct: 0 };
  assert.throws(() => checkBenchmark(summary), /Rules first precision/);
});
