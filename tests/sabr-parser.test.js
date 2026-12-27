const assert = require("assert");
const sabr = require("../src/sabr-parser");

function varint(value) {
  const bytes = [];

  while (value >= 0x80) {
    bytes.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 0x80);
  }
  bytes.push(value);
  return bytes;
}

function part(type, data) {
  // Outer UMP lengths use leading length bits, unlike the protobuf fields below.
  const n = data.length;
  const size = n < 128 ? [n] : n < 16384 ? [0x80 | (n & 63), n >> 6] :
    n < 2 ** 21 ? [0xc0 | (n & 31), n >> 5, n >> 13] : [0xe0 | (n & 15), n >> 4, n >> 12, n >> 20];
  return concat([Uint8Array.of(type, ...size), data]);
}

function header(fields) {
  return Uint8Array.from([]
    .concat(varint(8), varint(fields.headerId))
    .concat(fields.videoId ? [18, ...varint(fields.videoId.length), ...Buffer.from(fields.videoId)] : [])
    .concat(varint(24), varint(fields.itag))
    .concat(varint(64), varint(fields.isInitSeg ? 1 : 0))
    .concat(varint(88), varint(fields.startMs || 0))
    .concat(varint(96), varint(fields.durationMs || 0)));
}

function concat(chunks) {
  const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const bytes = new Uint8Array(length);
  let offset = 0;

  chunks.forEach((chunk) => {
    bytes.set(chunk, offset);
    offset += chunk.length;
  });
  return bytes;
}

const segments = [];
const parser = sabr.createParser({
  onSegment(segment) {
    segments.push(segment);
  }
});

const initHeader = header({ headerId: 1, itag: 140, isInitSeg: true });
const mediaHeader = header({ headerId: 2, itag: 140, startMs: 1200, durationMs: 300 });
const initPayload = concat([
  part(20, initHeader),
  part(21, Uint8Array.from([1, 10, 11]))
]);
const mediaStart = concat([
  part(20, mediaHeader),
  part(21, Uint8Array.from([2, 20, 21, 22]))
]);
const mediaPayload = concat([mediaStart, part(22, [2])]);
const payload = concat([
  initPayload,
  mediaPayload
]);

parser.push(payload.buffer.slice(0, 7));
parser.push(payload.buffer.slice(7));

assert.strictEqual(segments.length, 1);
assert.strictEqual(segments[0].itag, 140);
assert.strictEqual(segments[0].bytes, 3);
assert.strictEqual(segments[0].header.startMs, 1200);
assert.strictEqual(segments[0].header.durationMs, 300);
assert.deepStrictEqual(Array.from(new Uint8Array(sabr.chunksToArrayBuffer(segments[0].chunks))), [10, 11, 20, 21, 22]);

const left = [];
const right = [];
const leftParser = sabr.createParser({ onSegment: (segment) => left.push(segment) });
const rightParser = sabr.createParser({ onSegment: (segment) => right.push(segment) });

leftParser.push(payload.buffer.slice(0, 12));
rightParser.push(payload.buffer);
leftParser.push(payload.buffer.slice(12));

assert.strictEqual(left.length, 1);
assert.strictEqual(right.length, 1);
assert.deepStrictEqual(Array.from(new Uint8Array(sabr.chunksToArrayBuffer(left[0].chunks))), [10, 11, 20, 21, 22]);
assert.deepStrictEqual(Array.from(new Uint8Array(sabr.chunksToArrayBuffer(right[0].chunks))), [10, 11, 20, 21, 22]);

const longSegments = [];
const longParser = sabr.createParser({ onSegment: (segment) => longSegments.push(segment) });
const tenHoursMs = 10 * 60 * 60 * 1000;
longParser.push(initPayload.buffer);
longParser.push(concat([
  part(20, header({ headerId: 3, itag: 140, startMs: tenHoursMs, durationMs: 10000 })),
  part(21, Uint8Array.from([3, 30, 31])),
  part(22, Uint8Array.from([3]))
]).buffer);
assert.strictEqual(longSegments.length, 1);
assert.strictEqual(longSegments[0].header.startMs, tenHoursMs);

const unknownItagSegments = [];
const unknownItagParser = sabr.createParser({ onSegment: (segment) => unknownItagSegments.push(segment) });
unknownItagParser.push(concat([
  part(20, header({ headerId: 4, itag: 999, startMs: 2000, durationMs: 10000 })),
  part(21, Uint8Array.from([4, 40, 41])),
  part(22, Uint8Array.from([4]))
]).buffer);
assert.strictEqual(unknownItagSegments.length, 1);
assert.strictEqual(unknownItagSegments[0].itag, 999);

const flushedSegments = [];
const flushParser = sabr.createParser({ onSegment: (segment) => flushedSegments.push(segment) });
flushParser.push(concat([
  part(20, header({ headerId: 5, itag: 140, startMs: 3000, durationMs: 10000 })),
  part(21, Uint8Array.from([5, 50, 51]))
]).buffer);
assert.strictEqual(flushedSegments.length, 0);
flushParser.flush();
assert.strictEqual(flushedSegments.length, 1);
assert.deepStrictEqual(Array.from(flushedSegments[0].chunks[0]), [50, 51]);

const streamDecoder = sabr.createStreamDecoder();
const webmInit = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.from("A_OPUS")]);
const decoderInit = concat([
  part(20, initHeader),
  part(21, concat([Uint8Array.from([1]), webmInit]))
]);
// The watch URL can stay fixed while other videos load in the same player.
{
  const videoId = "watch_ID-01";
  const other = "other_ID-02";
  function frame(owner, init, data) {
    return concat([
      part(20, header({ headerId: 2, itag: 140, isInitSeg: init, videoId: owner })),
      part(21, [2, ...data]),
      part(22, [2])
    ]);
  }
  const decoder = sabr.createStreamDecoder();
  function push(streamId, data) {
    return decoder.push({ type: "chunk", streamId, videoId, buffer: data.buffer });
  }
  assert.deepStrictEqual(push(1, frame(other, true, webmInit)), []);
  decoder.push({ type: "end", streamId: 1, videoId });
  assert.deepStrictEqual(push(2, mediaPayload), [], "foreign init must not seed the same-itag cache");
  decoder.push({ type: "start", streamId: 3, videoId });
  const mixed = concat([
    frame(videoId, true, webmInit),
    mediaStart, // An unrelated header reuses the same ID before MEDIA_END.
    frame(other, false, [66]),
    frame(other, true, [...webmInit, 77]),
    frame(videoId, false, [42])
  ]);
  const accepted = Array.from(mixed).flatMap(byte => push(3, Uint8Array.of(byte)));
  assert.deepStrictEqual(accepted.map(s => [...new Uint8Array(s.buffer)]), [[...webmInit, 42]]);
  assert.deepStrictEqual(push(4, frame(other, false, [99])), [], "also filter on lazy stream creation");
  assert.deepStrictEqual(push(4, frame("ad_1234567890", false, [99])), [], "foreign IDs can differ in length");
  assert.strictEqual(push(4, mediaPayload).length, 1, "headers without an owner remain supported");
}
streamDecoder.push({ type: "start", streamId: 1 });
assert.deepStrictEqual(streamDecoder.push({ type: "chunk", streamId: 1, buffer: decoderInit.buffer }), []);
const decoded = streamDecoder.push({ type: "chunk", streamId: 1, buffer: mediaPayload.buffer });
assert.strictEqual(decoded.length, 1);
assert.strictEqual(decoded[0].startMs, 1200);
assert.strictEqual(decoded[0].durationMs, 300);
assert.deepStrictEqual(Array.from(new Uint8Array(decoded[0].buffer)), [...webmInit, 20, 21, 22]);

const splitInitDecoder = sabr.createStreamDecoder();
const splitWebmHeader = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3]);
const splitCodec = Uint8Array.from(Buffer.from("A_OPUS"));
const splitInitPayload = concat([
  part(20, header({ headerId: 6, itag: 140, isInitSeg: true })),
  part(21, concat([Uint8Array.from([6]), splitWebmHeader])),
  part(20, header({ headerId: 7, itag: 140, isInitSeg: true })),
  part(21, concat([Uint8Array.from([7]), splitCodec]))
]);
splitInitDecoder.push({ type: "start", streamId: 2 });
splitInitDecoder.push({ type: "chunk", streamId: 2, buffer: splitInitPayload.buffer });
const splitDecoded = splitInitDecoder.push({ type: "chunk", streamId: 2, buffer: mediaPayload.buffer });
assert.deepStrictEqual(
  Array.from(new Uint8Array(splitDecoded[0].buffer)),
  [...splitWebmHeader, ...splitCodec, 20, 21, 22]
);

const overflowDecoder = sabr.createStreamDecoder();
overflowDecoder.push({ type: "start", streamId: 1 });
overflowDecoder.push({ type: "chunk", streamId: 1, buffer: decoderInit.buffer.slice(0, 7) });
for (let streamId = 2; streamId <= 9; streamId += 1) {
  overflowDecoder.push({ type: "start", streamId });
}
overflowDecoder.push({ type: "chunk", streamId: 1, buffer: decoderInit.buffer.slice(7) });
const overflowDecoded = overflowDecoder.push({ type: "chunk", streamId: 1, buffer: mediaPayload.buffer });
assert.strictEqual(overflowDecoded.length, 1);
overflowDecoder.push({ type: "end", streamId: 2 });
assert.deepStrictEqual(
  overflowDecoder.push({ type: "chunk", streamId: 9, buffer: concat([decoderInit, mediaPayload]).buffer }),
  []
);

streamDecoder.push({ type: "end", streamId: 1 });
const resumed = streamDecoder.push({ type: "chunk", streamId: 2, buffer: mediaPayload.buffer });
assert.strictEqual(resumed.length, 1, "same-video streams reuse initialization data");
assert.deepStrictEqual(Array.from(new Uint8Array(resumed[0].buffer)), [...webmInit, 20, 21, 22]);
streamDecoder.reset();
assert.deepStrictEqual(
  streamDecoder.push({ type: "chunk", streamId: 3, buffer: mediaPayload.buffer }),
  [],
  "a new video must not reuse initialization data from the previous video"
);
const freshWebmInit = concat([webmInit, Uint8Array.from([99])]);
const freshInit = concat([
  part(20, initHeader),
  part(21, concat([Uint8Array.from([1]), freshWebmInit]))
]);
streamDecoder.push({ type: "chunk", streamId: 3, buffer: freshInit.buffer });
const recovered = streamDecoder.push({ type: "chunk", streamId: 3, buffer: mediaPayload.buffer });
assert.strictEqual(recovered.length, 1);
assert.deepStrictEqual(Array.from(new Uint8Array(recovered[0].buffer)), [...freshWebmInit, 20, 21, 22]);

function feed(decoder, bytes, streamId = 1) {
  return decoder.push({ type: "chunk", streamId, buffer: bytes.buffer });
}

const MiB = 1024 * 1024;
for (const size of [1200 * 1024, 2 * MiB]) {
  const decoder = sabr.createStreamDecoder();
  const data = new Uint8Array(size).fill(0x5a);
  data[0] = 2;
  // Exercise both five-byte UMP fields at the exact payload limit.
  const frame = size === 2 * MiB ?
    concat([[0xf0, 21, 0, 0, 0, 0xf0, 0, 0, 32, 0], data]) : part(21, data);
  feed(decoder, concat([decoderInit, part(20, mediaHeader)]));
  for (let i = 0; i < 10; i++) feed(decoder, frame.slice(i, i + 1));
  for (let i = 10; i < frame.length - 1; i += 65536) {
    assert.deepStrictEqual(feed(decoder, frame.slice(i, Math.min(i + 65536, frame.length - 1))), []);
  }
  assert.strictEqual(feed(decoder, concat([decoderInit, mediaPayload]), 2).length, 1);
  const results = feed(decoder, concat([frame.slice(-1), part(22, [2]), mediaPayload]));
  assert.strictEqual(results.length, 2);
  assert.deepStrictEqual(new Uint8Array(results[0].buffer), concat([webmInit, data.subarray(1)]));
  assert.deepStrictEqual(results[1], decoded[0]);
}

const recoveredSegments = [];
const malformed = sabr.createParser({ onSegment: segment => recoveredSegments.push(segment) });
malformed.push(mediaStart.buffer);
assert.strictEqual(malformed.push(Uint8Array.of(21, 0xf0, 0, 0, 0).buffer), true);
assert.strictEqual(malformed.push(Uint8Array.of(255).buffer), false, "retire an implausibly large frame");
assert.strictEqual(malformed.retired(), true);
assert.strictEqual(malformed.push(payload.buffer), false, "never resume in the middle of a payload");
malformed.reset();
for (const byte of concat([part(21, []), part(21, [0xf0]), payload])) {
  assert.strictEqual(malformed.push(Uint8Array.of(byte).buffer), true);
}
assert.strictEqual(recoveredSegments[0].bytes, 3, "reused IDs must not resurrect discarded media");
malformed.push(concat([mediaStart, mediaPayload]).buffer);
assert.strictEqual(recoveredSegments[1].bytes, 3, "an unclosed earlier header must not prefix a new segment");

// Unfinished segments and headers are bounded per stream; an exhausted stream is retired.
const unfinished = sabr.createParser({});
const megabyte = part(21, concat([[5], new Uint8Array(MiB)]));
const unfinishedResults = [unfinished.push(part(20, header({ headerId: 5, itag: 140 })).buffer)];
for (let i = 0; i < 20; i += 1) unfinishedResults.push(unfinished.push(megabyte.buffer));
assert.strictEqual(unfinishedResults.indexOf(false), 17, "retired once retained bytes pass 16 MiB");
assert.strictEqual(unfinished.retired(), true);
unfinished.reset();
assert.strictEqual(unfinished.push(payload.buffer), true);
const headerFlood = sabr.createParser({});
assert.strictEqual(headerFlood.push(concat(Array.from({ length: 300 }, (_, index) =>
  part(20, header({ headerId: index + 1, itag: 140 })))).buffer), false);
const budgetDecoder = sabr.createStreamDecoder();
budgetDecoder.push({ type: "chunk", streamId: 1, buffer: part(20, header({ headerId: 5, itag: 140 })).buffer });
for (let i = 0; i < 17; i += 1) feed(budgetDecoder, megabyte);
for (let streamId = 2; streamId <= 9; streamId += 1) {
  budgetDecoder.push({ type: "chunk", streamId, buffer: decoderInit.buffer });
}
assert.strictEqual(budgetDecoder.push({ type: "chunk", streamId: 9, buffer: mediaPayload.buffer }).length, 1,
  "a retired stream frees its parser slot");

const videoHeader = part(20, header({ headerId: 5, itag: 248 }));
// Include real payload bytes with a valid-looking UMP frame inside. A skipped
// part must consume precisely its declared length, including across reads.
for (const type of [21, 99]) {
  const decoder = sabr.createStreamDecoder();
  const data = new Uint8Array(2 * MiB + 1).fill(0xbd);
  data[0] = 5;
  data.set(mediaPayload, 65531);
  const large = part(type, data);
  feed(decoder, concat([decoderInit, videoHeader, mediaStart]));
  for (let i = 0; i < large.length - 1; i += 65536) {
    assert.deepStrictEqual(feed(decoder, large.slice(i, Math.min(i + 65536, large.length - 1))), []);
  }
  assert.deepStrictEqual(feed(decoder, concat([large.slice(-1), part(22, [2]), mediaPayload])),
    [decoded[0], decoded[0]], "oversized video and metadata must preserve adjacent audio");
}

const oversized = [];
const largeParser = sabr.createParser({ onSegment: segment => oversized.push(segment) });
largeParser.push(mediaStart.buffer);
largeParser.push(part(21, concat([[2], new Uint8Array(2 * MiB)])).buffer);
largeParser.push(concat([part(21, [2, 0]), part(22, [2]), mediaPayload]).buffer);
assert.strictEqual(oversized.length, 1, "discard the entire segment if a middle part was dropped");
assert.strictEqual(oversized[0].bytes, 3);

const fragmented = sabr.createStreamDecoder();
const id300 = [0xac, 4];
const interleaved = concat([decoderInit,
  part(20, header({ headerId: 300, itag: 140, startMs: 1200, durationMs: 300 })),
  part(21, [...id300, 20, 21, 22]), part(22, id300)]);
const singleBytes = [];
for (const byte of interleaved) singleBytes.push(...feed(fragmented, Uint8Array.of(byte)));
assert.deepStrictEqual(singleBytes, decoded, "media IDs can straddle reads too");
const invalidSize = [21, 0xf0, 0, 0, 0, 255];
assert.deepStrictEqual(feed(fragmented, concat([mediaPayload, invalidSize])), decoded);
assert.deepStrictEqual(feed(fragmented, mediaPayload), [], "retired responses cannot restart on a clean chunk");

const truncated = sabr.createStreamDecoder();
feed(truncated, concat([decoderInit, mediaStart, part(21, [2, 1, 2]).slice(0, -1)]));
assert.deepStrictEqual(truncated.push({ type: "end", streamId: 1 }), []);

const mp4 = Uint8Array.from([0, 0, 0, 16, ...Buffer.from("ftypisom"), 0, 0, 0, 0, 0, 0, 0, 8, ...Buffer.from("moov")]);
for (const streamId of [1, 2]) {
  const decoder = sabr.createStreamDecoder();
  feed(decoder, concat([
    part(20, header({ headerId: 3, itag: 248, isInitSeg: true })),
    part(21, concat([[3], mp4.slice(0, 6)])), part(21, concat([[3], mp4.slice(6)])), part(22, [3])
  ]));
  feed(decoder, concat([decoderInit, videoHeader, mediaStart]), streamId);
  for (let i = 0; i < 17; i++) {
    feed(decoder, megabyte.slice(0, 6), streamId);
    feed(decoder, megabyte.slice(6), streamId);
  }
  assert.deepStrictEqual(feed(decoder, part(22, [2]), streamId), decoded,
    "closed ISO BMFF init must spare the WebM audio budget here and in concurrent responses");
}

function initFor(itag, codec) {
  return concat([
    part(20, header({ headerId: 3, itag, isInitSeg: true })),
    part(21, concat([[3], splitWebmHeader, Buffer.from(codec)])), part(22, [3])
  ]);
}
for (const codec of ["V_VP9", "unknown", "A_VORBIS"]) {
  const decoder = sabr.createStreamDecoder();
  feed(decoder, concat([initFor(248, codec), videoHeader, decoderInit, mediaStart]));
  for (let i = 0; i < 17; i++) feed(decoder, megabyte);
  assert.deepStrictEqual(feed(decoder, part(22, [2])), codec === "V_VP9" ? decoded : [],
    "only confirmed video bypasses the unfinished media budget");
}
const rawVideo = [];
sabr.createParser({ onSegment: segment => rawVideo.push(segment) }).push(concat([
  initFor(248, "V_VP9"), videoHeader, part(21, [5, 42]), part(22, [5])
]).buffer);
assert.strictEqual(rawVideo[0].bytes, 1, "raw parser stays codec-neutral");

const resumedVideo = sabr.createStreamDecoder();
feed(resumedVideo, concat([initFor(248, "V_VP9"), decoderInit]));
resumedVideo.push({ type: "end", streamId: 1 });
feed(resumedVideo, videoHeader, 2);
for (let i = 0; i < 17; i++) feed(resumedVideo, megabyte, 2);
assert.deepStrictEqual(feed(resumedVideo, mediaPayload, 2), decoded,
  "later responses may omit init for the same video and audio formats");

// Even the magic and the codec can span several completed init headers.
const vorbis = sabr.createStreamDecoder();
const mixedInit = concat([splitWebmHeader, Buffer.from("V_VP9 A_VORBIS")]);
for (const piece of [mixedInit.slice(0, 2), mixedInit.slice(2, -3), mixedInit.slice(-3)]) {
  feed(vorbis, concat([part(20, initHeader), part(21, concat([[1], piece])), part(22, [1])]));
}
assert.deepStrictEqual(new Uint8Array(feed(vorbis, mediaPayload)[0].buffer), concat([mixedInit, [20, 21, 22]]));

const openInit = sabr.createStreamDecoder();
feed(openInit, concat([initFor(140, "V_VP9").slice(0, -3), mediaStart]));
const delayed = feed(openInit, concat([
  part(21, concat([[3], Buffer.from(" A_VORBIS")])), part(22, [3]), part(22, [2])
]));
assert.deepStrictEqual(delayed, feed(vorbis, mediaPayload), "do not skip media while initialization is open");

console.log("sabr-parser.test.js passed");
