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
  const { tiers, excluded } = compareModes(input);
  assert.equal(excluded, 1);
  assert.deepEqual(Object.keys(tiers), ["manual-auto"]);
  input["whisper-only"].fixtures[1].skipped = true;
  assert.throws(() => compareModes(input), /No paired labeled/);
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
