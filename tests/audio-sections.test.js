const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { audioFingerprint, audioSection, findAudio, pcmSlice } = require("../tools/evaluate-whisper-only");
const { covers, hasAudio, probeAudio } = require("../tools/audio-coverage");
const { getWav } = require("../tools/deepgram-triage");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audio-sections-"));
const missing = (file, start, duration) =>
  assert.throws(() => pcmSlice(file, start, duration), { code: "NO_AUDIO_COVERAGE" });
try {
  const legacy = path.join(dir, "demo_(title).webm");
  const fixture = { videoId: "demo" };
  fs.writeFileSync(legacy, "legacy");
  assert.strictEqual(findAudio(dir, fixture), legacy);
  const fingerprint = () => audioFingerprint(dir, fixture);
  const before = fingerprint();
  assert.ok(before);
  const other = path.join(dir, "demo.s0-5.webm");
  fs.writeFileSync(other, "cut");
  const mixed = fingerprint();
  assert.ok(mixed);
  assert.notStrictEqual(mixed, before);
  fs.writeFileSync(legacy, "edited");
  assert.notStrictEqual(fingerprint(), mixed);
  for (const [start, length] of [[NaN, 1], [-Infinity, 1], [1, Infinity], [1, 0], [1, -1]]) {
    missing(legacy, start, length);
  }
  for (const tool of ["ffmpeg", "ffprobe"]) {
    const check = spawnSync(tool, ["-version"]);
    if (["ENOENT", "EPERM", "EACCES"].includes(check.error?.code)) {
      console.log(`audio-sections.test.js: selection checks passed, media tests skipped: ${check.error}`);
      return;
    }
    if (check.error) throw check.error;
    assert.strictEqual(check.status, 0, check.stderr.toString());
  }

  const full = path.join(dir, "vid.webm");
  const part = path.join(dir, "vid.s17-33.webm");
  const ffmpeg = (...args) => {
    const result = spawnSync("ffmpeg", ["-nostdin", "-v", "error", "-y", ...args]);
    if (result.error) throw result.error;
    assert.strictEqual(result.status, 0, result.stderr.toString());
    return result.stdout;
  };
  ffmpeg("-f", "lavfi", "-i", "sine=frequency=220:duration=40,vibrato=f=3", "-c:a", "libopus", full);
  // Same cut as fetch-heldout-audio.js: stream copy snaps back to a cluster; -copyts keeps the true start.
  ffmpeg("-ss", "17", "-to", "33", "-i", full, "-c", "copy", "-copyts", part);

  assert.strictEqual(hasAudio(dir, "vid", [[10, 15]]), true);
  assert.strictEqual(audioSection(part, 10, 5).file, full);
  assert.strictEqual(pcmSlice(findAudio(dir, { name: "vid" }), 10, 5).length, 80000);
  // Verify that the comparison really exercises both files.
  for (const time of [17, 20.5, 28]) {
    assert.strictEqual(audioSection(part, time, 5).file, part);
    assert.strictEqual(audioSection(full, time, 5).file, full);
    const expected = pcmSlice(full, time, 5);
    const actual = pcmSlice(part, time, 5);
    assert.strictEqual(actual.length, expected.length);
    assert.ok(actual.every((value, index) => Math.abs(value - expected[index]) < 1e-6), `section differs at ${time}s`);
  }
  // Isolate sections before checking gaps. Keep the full reference under a different ID.
  const reference = path.join(dir, "reference.webm");
  fs.renameSync(full, reference);
  assert.strictEqual(findAudio(dir, { name: "vid" }), part);
  missing(part, 10, 5);
  // The last AVAILABLE section is not evidence of the source end.
  missing(part, 30, 5);
  // A real source end permits a clamped window only with independent duration metadata.
  const last = path.join(dir, "vid.s35-40.webm");
  ffmpeg("-ss", "35", "-i", reference, "-c", "copy", "-copyts", last);
  missing(part, 30, 5);
  missing(last, 37, 5);
  fs.writeFileSync(path.join(dir, "vid.source.json"), JSON.stringify({ videoId: "vid", duration: 40 }));
  assert.strictEqual(audioSection(part, 37, 5).file, last);
  const expected = pcmSlice(reference, 37, 3);
  const actual = pcmSlice(part, 37, 5);
  // A section cut through the file end decodes ~1 ms shifted (Opus padding); allow <= 2 ms.
  assert.ok(Math.abs(actual.length - expected.length) <= 32);
  const error = (shift) => expected.slice(100, -100).reduce((sum, value, i) => sum + Math.abs(value - actual[i + 100 + shift]), 0) / (expected.length - 200);
  assert.ok(Array.from({ length: 65 }, (_, i) => error(i - 32)).some((mean) => mean < 1e-3), "clamped last section differs");

  // A short whole file cannot hide a valid section or satisfy a negative shift.
  ffmpeg("-to", "2.7", "-i", reference, "-c", "copy", full);
  missing(full, -1, 3.5);
  missing(full, 0, 3.5);
  assert.strictEqual(audioSection(findAudio(dir, { name: "vid" }), 20, 5).file, part);
  assert.strictEqual(pcmSlice(full, 20, 5).length, 80000);
  missing(full, 40, 1);
  fs.unlinkSync(path.join(dir, "vid.source.json"));
  missing(full, 37, 5);
  fs.copyFileSync(reference, legacy);
  assert.strictEqual(audioSection(findAudio(dir, fixture), 12, 3).file, legacy);
  assert.strictEqual(pcmSlice(other, 12, 3).length, 48000);

  const wav = path.join(dir, "sound.wav");
  ffmpeg("-f", "lavfi", "-i", "sine=duration=4", "-ar", "16000", wav);
  assert.ok(covers(wav, 0, 4));
  assert.strictEqual(pcmSlice(wav, -1, 3.5).length, 56000);
  const untrusted = path.join(dir, "lost.s5-9.wav");
  fs.copyFileSync(wav, untrusted);
  assert.strictEqual(probeAudio(untrusted), null);
  missing(untrusted, 0, 1);
  fs.writeFileSync(path.join(dir, "sound.source.json"), JSON.stringify({ videoId: "sound", duration: 3 }));
  assert.strictEqual(pcmSlice(wav, 2, 2).length, 16000);
  missing(wav, 3, 1);

  const offset = path.join(dir, "offset.webm");
  ffmpeg("-f", "lavfi", "-i", "sine=duration=11", "-c:a", "libopus", "-output_ts_offset", "0.05", offset);
  assert.ok(probeAudio(offset).offset > 0);
  missing(offset, 0, 11.1);
  const control = ffmpeg("-ss", "0", "-i", offset, "-t", "10", "-ac", "1", "-ar", "16000", "-f", "wav", "pipe:1");
  assert.ok(getWav(offset, 2).equals(control), "positive origin must seek to zero");
  const gap = path.join(dir, "gap.webm");
  ffmpeg("-f", "lavfi", "-i", "sine=duration=2", "-af", "aselect='not(between(t,0.5,1))'", "-c:a", "libopus", gap);
  missing(gap, 0, 2);
  fs.writeFileSync(path.join(dir, "broken.webm"), "corrupt");
  assert.throws(() => pcmSlice(path.join(dir, "broken.webm"), 0, 5), /No audio coverage/);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log("audio-sections.test.js passed");
