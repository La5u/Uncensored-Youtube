// Offline only. Exercise the planners without loading queues or starting downloads.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { collectTimedTextTokens } = require("../src/timedtext");
const { countCensored, hasTimedGroundTruth } = require("../tools/download-paired-captions");
const { sections } = require("../tools/fetch-heldout-audio");
const { selectFixtures } = require("../tools/download-whisper-fixtures");

const manifest = ["a", "b", "c"].map((name) => ({ name }));
assert.deepEqual(selectFixtures(manifest, []), manifest);
assert.deepEqual(selectFixtures(manifest, ["b"]), [manifest[1]]);
assert.deepEqual(selectFixtures(manifest, ["c", "a", "c"]), [manifest[0], manifest[2]]);
assert.throws(() => selectFixtures(manifest, ["unknown"]), /Unknown fixture ID/);
assert.throws(() => selectFixtures(manifest, ["a", "unknown"]), /Unknown fixture ID/);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acquisition-planning-"));
const file = path.join(dir, "demo_auto.en.json3");
const cue = (tStartMs, ...parts) => ({
  tStartMs, dDurationMs: 5000, segs: parts.map((utf8, i) => ({ utf8, tOffsetMs: i * 100 }))
});

function check(events, times, windows) {
  const body = JSON.stringify({ events, metadata: "[__]" });
  fs.writeFileSync(file, body);
  assert.deepEqual(collectTimedTextTokens(body, false).map((token) => token.timeSeconds), times);
  assert.equal(countCensored(file), times.length);
  assert.deepEqual(sections("demo", dir), windows);
  assert.equal(fs.readFileSync(file, "utf8"), body);
}

try {
  assert.equal(countCensored(file), 0);
  assert.equal(sections("demo", dir), null);
  check([], [], null);
  check([cue(0, "["), cue(1000, "__]"), {}, null], [], null);

  const split = cue(90000, "[", "__", "]");
  check([split], [90.1], [[55, 121]]);
  const manual = path.join(dir, "demo_manual.en.json3");
  fs.writeFileSync(manual, JSON.stringify({ events: [cue(90000, "shit")] }));
  assert.ok(hasTimedGroundTruth(file, manual, true));
  check([cue(10000, "[__]"), split], [10, 90.1], [[0, 40], [55, 121]]);
  // Distinguish the first underscore from both the opening bracket and second underscore.
  check([{ tStartMs: 40000, segs: [
    { utf8: "[ \n" }, { utf8: "_", tOffsetMs: 2100 }, { utf8: "_ ]", tOffsetMs: 4900 }
  ] }], [42.1], [[7, 73]]);
  check([cue(40000, "[__][ __ ]", "[", "__]")], [40, 40, 40.2], [[5, 71]]);
  check([{ tStartMs: 10000, segs: [{ utf8: "one two [" }, { utf8: "__]" }] },
    cue(130000, "end")], [90], [[55, 120]]);

  fs.writeFileSync(file, '{"metadata":"[__]"');
  assert.equal(countCensored(file), 0);
  assert.throws(() => sections("demo", dir), SyntaxError);
  // Large counts should not need runtime word contexts for thousands of slots.
  fs.writeFileSync(file, JSON.stringify({ events: Array(4096).fill(split) }));
  assert.equal(countCensored(file), 4096);
} finally {
  fs.rmSync(dir, { recursive: true });
}
console.log("Acquisition planning tests passed");
