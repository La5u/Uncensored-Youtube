// Media timestamps, not section filenames, determine coverage. Source end is explicit metadata.
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const cache = new Map();
const EXT = /\.(?:m4a|webm|opus|mp3|wav)$/i;
const TOLERANCE = 0.08; // Opus padding / timestamp rounding, not missing seconds.
const SAMPLE_RATE = 16000;

function sourceDuration(dir, id) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, `${id}.source.json`), "utf8"));
    return data.videoId === id && Number.isFinite(data.duration) && data.duration > 0 ? data.duration : null;
  } catch (_) { return null; }
}

// Tool failures (missing binary, timeout, buffer overflow) throw: "unknown" must never read as "invalid".
function toolRan(result, name) {
  if (result.error || result.status === null) {
    throw new Error(`Audio probe unavailable (${name}): ${result.error?.message || result.signal}`);
  }
  return result;
}

function probeAudio(file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  if (cache.get(file)?.key === key) return cache.get(file).value;
  // CSV keeps hours-long files within the buffer (JSON is ~5x larger). Packet lines are
  // "pts,duration[,side data...]"; the last line is format_name,start_time.
  const probe = toolRan(spawnSync("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_packets",
    "-show_entries", "packet=pts_time,duration_time:format=format_name,start_time", "-of", "csv=p=0", file],
  { encoding: "utf8", timeout: 120000, maxBuffer: 64 * 1024 * 1024 }), "ffprobe");
  let value = null;
  if (probe.status === 0 && !probe.stderr.trim()) {
    const lines = probe.stdout.trim().split("\n");
    const format = lines.pop();
    const packets = lines.map((line) => line.split(",", 2).map((field) => field ? Number(field) : NaN));
    if (packets.length && packets.every(([t, d]) => Number.isFinite(t) && Number.isFinite(d) && d > 0)) {
      const start = packets[0][0];
      let end = start, continuous = true;
      for (const [t, d] of packets) {
        if (t > end + TOLERANCE) continuous = false;
        end = Math.max(end, t + d);
      }
      // PCM WAV often has no format timestamp. A section may have lost its original timeline.
      const wholeWav = format === "wav,N/A" && /^[^.]+\.wav$/i.test(path.basename(file)) && Math.abs(start) <= TOLERANCE;
      const offset = wholeWav ? 0 : Number(format.split(",").at(-1) || NaN);
      const decode = continuous && Number.isFinite(offset) && toolRan(spawnSync("ffmpeg", ["-v", "error", "-i", file, "-map", "0:a:0", "-f", "null", "-"],
        { encoding: "utf8", timeout: 120000, maxBuffer: 1024 * 1024 }), "ffmpeg");
      if (decode && decode.status === 0 && !decode.stderr.trim()) {
        value = { start, end, offset };
      }
    }
  }
  if (cache.size >= 512) cache.clear();
  cache.set(file, { key, value });
  return value;
}

function coveredSlice(file, start, length, duration = null) {
  if (!Number.isFinite(start) || !Number.isFinite(length) || length <= 0) return null;
  // Negative shifts keep the full window from zero. A late first sample must not move its end.
  start = Math.max(0, start);
  if (duration !== null && (!Number.isFinite(duration) || start >= duration)) return null;
  const end = Math.min(start + length, duration ?? Infinity);
  const media = probeAudio(file);
  if (!media) return null;
  const decodeStart = Math.max(start, media.offset, media.start);
  if (decodeStart > start + TOLERANCE || media.end + TOLERANCE < end ||
      decodeStart >= end || decodeStart >= media.end) return null;
  // Input -ss is relative to format start. Slot times are relative to the requested start.
  return { file, offset: media.offset, seek: decodeStart - media.offset, duration: end - decodeStart,
    leadingSamples: Math.round((decodeStart - start) * SAMPLE_RATE) };
}

function covers(file, start, end, duration = null) {
  return Number.isFinite(start) && Number.isFinite(end) && Boolean(coveredSlice(file, start, end - start, duration));
}

function decodeSlice({ file, seek, duration, leadingSamples = 0 }, format) {
  const { error, status, stderr, stdout } = spawnSync("ffmpeg", [
    "-nostdin", "-v", "error", "-ss", String(seek), "-i", file, "-t", String(duration),
    "-map", "0:a:0", "-map_metadata", "-1", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", format, "pipe:1"
  ], { maxBuffer: 8 * 1024 * 1024 });
  if (error) throw error;
  if (status !== 0 || stderr.length) throw new Error(stderr.toString() || `ffmpeg exited with ${status}`);
  // Validate real samples before adding silence. Piped WAV has a variable-length
  // header with unknown chunk sizes, so it can be kept intact.
  const data = format === "wav" ? stdout.indexOf("data", 12) : 0;
  const header = format === "wav" ? data + 8 : 0;
  const bytesPerSample = format === "wav" ? 2 : 4;
  const samples = (stdout.length - header) / bytesPerSample;
  if (data < 0 || !Number.isInteger(samples) || samples <= 0 || samples < (duration - TOLERANCE) * SAMPLE_RATE) {
    throw Object.assign(new Error(`Incomplete decoded audio from ${file} for ${duration}s`),
      { code: "NO_AUDIO_COVERAGE" });
  }
  if (!leadingSamples) return stdout;
  return Buffer.concat([stdout.subarray(0, header), Buffer.alloc(leadingSamples * bytesPerSample), stdout.subarray(header)]);
}

function audioId(file) {
  return path.parse(file).name.split("_(")[0].replace(/\.s\d+-\d+$/i, "");
}

function audioFiles(dir, id, { legacy = false } = {}) {
  // Acquisition also uses this list for cleanup. Only evaluation reads legacy names.
  return fs.readdirSync(dir).filter((name) => EXT.test(name) &&
    (legacy ? name.startsWith(`${id}.`) || name.startsWith(`${id}_(`)
      : name.replace(EXT, "") === id || name.startsWith(`${id}.s`))).sort().map((name) => path.join(dir, name));
}

function hasAudio(dir, id, windows) {
  const duration = sourceDuration(dir, id);
  // Whole-file completion also needs an independently acquired source duration.
  const required = windows || (duration ? [[0, duration]] : null);
  return Boolean(required && required.every(([start, end]) =>
    audioFiles(dir, id).some((file) => covers(file, start, end, duration))));
}

module.exports = { sourceDuration, probeAudio, coveredSlice, decodeSlice, covers, audioId, audioFiles, hasAudio };
