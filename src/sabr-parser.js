(function buildSabrParser() {
  "use strict";
  var root = typeof globalThis !== "undefined" ? globalThis : this;

  var MAX_PART_BYTES = 2 * 1024 * 1024;
  // Per-stream budgets for init chunks, unfinished segments and media headers; a stream
  // that exceeds them is retired rather than allowed to grow without bound.
  var MAX_RETAINED_BYTES = 16 * 1024 * 1024;
  var MAX_HEADERS = 256;

  function readUmpVarint(bytes, offset) {
    var first = bytes[offset];
    var length;
    var value;

    if (first === undefined) {
      return null;
    }

    length = first < 128 ? 1 : first < 192 ? 2 : first < 224 ? 3 : first < 240 ? 4 : 5;
    if (offset + length > bytes.length) {
      return null;
    }

    if (length === 1) {
      value = first;
    } else if (length === 2) {
      value = (first & 0x3f) + 64 * bytes[offset + 1];
    } else if (length === 3) {
      value = (first & 0x1f) + 32 * (bytes[offset + 1] + 256 * bytes[offset + 2]);
    } else if (length === 4) {
      value = (first & 0x0f) + 16 * (bytes[offset + 1] + 256 * (bytes[offset + 2] + 256 * bytes[offset + 3]));
    } else {
      value = (first & 0x07) * Math.pow(2, 32) +
        bytes[offset + 1] + 256 * (bytes[offset + 2] + 256 * (bytes[offset + 3] + 256 * bytes[offset + 4]));
    }

    return {
      value: value,
      offset: offset + length
    };
  }

  function readProtoVarint(bytes, offset) {
    var shift = 0;
    var value = 0;

    while (offset < bytes.length) {
      var byte = bytes[offset];

      value += (byte & 0x7f) * Math.pow(2, shift);
      offset += 1;
      if (!(byte & 0x80)) {
        return {
          value: value,
          offset: offset
        };
      }
      shift += 7;
    }

    return null;
  }

  function parseMediaHeader(bytes) {
    var offset = 0;
    var header = {};

    while (offset < bytes.length) {
      var tag = readProtoVarint(bytes, offset);
      var field;
      var wire;
      var value;
      var length;

      if (!tag || tag.value === 0) {
        break;
      }

      offset = tag.offset;
      field = tag.value >> 3;
      wire = tag.value & 7;

      if (wire === 0) {
        value = readProtoVarint(bytes, offset);
        if (!value) {
          break;
        }
        offset = value.offset;
        if (field === 1) {
          header.headerId = value.value;
        } else if (field === 3) {
          header.itag = value.value;
        } else if (field === 8) {
          header.isInitSeg = Boolean(value.value);
        } else if (field === 11) {
          header.startMs = value.value;
        } else if (field === 12) {
          header.durationMs = value.value;
        }
      } else if (wire === 2) {
        length = readProtoVarint(bytes, offset);
        if (!length) {
          break;
        }
        offset = length.offset + length.value;
      } else if (wire === 5) {
        offset += 4;
      } else if (wire === 1) {
        offset += 8;
      } else {
        break;
      }
    }

    return header;
  }

  function chunksToArrayBuffer(chunks) {
    var length = chunks.reduce(function sum(total, chunk) {
      return total + chunk.length;
    }, 0);
    var bytes = new Uint8Array(length);
    var offset = 0;

    chunks.forEach(function copy(chunk) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    });

    return bytes.buffer;
  }

  function createParser(options) {
    // Each UMP frame starts with two varints of at most five bytes each.
    var prefix = new Uint8Array(10);
    var prefixLength = 0;
    var pending = null;
    var headers = Object.create(null);
    var audio = new Map();
    var retainedBytes = 0;
    var headerCount = 0;
    var retired = false;
    var onSegment = options && options.onSegment;
    var onInitSegment = options && options.onInitSegment;
    var isVideo = options && options.isVideo;

    function resetScratch() {
      prefixLength = 0;
      pending = null;
      // Discard unfinished data with its headers, even if the next frame reuses an ID.
      audio.forEach(function discardMedia(entry) {
        Object.keys(entry.activeSegments).forEach(function release(id) {
          retainedBytes -= entry.activeSegments[id].bytes;
        });
        entry.activeSegments = Object.create(null);
      });
      headers = Object.create(null);
      headerCount = 0;
    }

    function resetState() {
      audio.clear();
      retainedBytes = 0;
      resetScratch();
    }

    function appendAudioChunk(header, chunk) {
      var key = String(header.itag);
      var entry;
      var segment;

      if (!header.itag || !chunk.length) {
        return;
      }
      entry = audio.get(key);
      if (!entry) {
        entry = {
          itag: header.itag,
          initChunks: [],
          activeSegments: Object.create(null)
        };
        audio.set(key, entry);
      }

      // Wait for the init headers to close. Both the magic and the codec
      // can span multiple headers, and more init bytes invalidate the verdict.
      if (isVideo && !header.isInitSeg && entry.video !== false) {
        var initializing = Object.keys(headers).some(function openInit(id) {
          return headers[id].itag === header.itag && headers[id].isInitSeg;
        });
        if (!initializing && entry.video === undefined) {
          entry.video = isVideo(key, entry.initChunks);
        }
        if (!initializing && entry.video) return;
      }

      retainedBytes += chunk.length;
      chunk = chunk.slice();
      if (header.isInitSeg) {
        entry.video = undefined;
        entry.initChunks.push(chunk);
        if (onInitSegment) {
          onInitSegment(header.itag, chunk);
        }
        return;
      }

      segment = entry.activeSegments[String(header.headerId)];
      if (!segment) {
        segment = {
          header: header,
          chunks: [],
          bytes: 0
        };
        entry.activeSegments[String(header.headerId)] = segment;
      }
      segment.chunks.push(chunk);
      segment.bytes += chunk.length;
    }

    function finalizeSegment(headerId, discard) {
      var header = headers[headerId];
      var entry = audio.get(String(header && header.itag));
      var segment = entry && entry.activeSegments[String(headerId)];
      var chunks;

      if (!segment || !segment.chunks.length) {
        return;
      }

      delete entry.activeSegments[String(headerId)];
      retainedBytes -= segment.bytes;
      if (discard) return;
      chunks = entry.initChunks.concat(segment.chunks);
      if (onSegment) {
        onSegment({
          itag: segment.header.itag,
          header: segment.header,
          bytes: segment.bytes,
          chunks: chunks
        });
      }
    }

    function handlePart(type, data) {
      var headerId;
      var header;

      if (type === 20) {
        header = parseMediaHeader(data);
        if (header.headerId !== undefined) {
          if (!headers[header.headerId]) headerCount += 1;
          else finalizeSegment(header.headerId, true);
          headers[header.headerId] = header;
        }
      } else if (type === 21 && data.length) {
        headerId = readUmpVarint(data, 0);
        if (headerId && headers[headerId.value]) {
          appendAudioChunk(headers[headerId.value], data.subarray(headerId.offset));
        }
      } else if (type === 22) {
        headerId = readUmpVarint(data, 0);
        if (headerId) {
          finalizeSegment(headerId.value);
          if (headers[headerId.value]) headerCount -= 1;
          delete headers[headerId.value];
        }
      }
    }

    return {
      push: function push(buffer) {
        if (retired) return false;
        if (!buffer) return true;

        var bytes = new Uint8Array(buffer);
        var offset = 0;
        while (offset < bytes.length) {
          if (pending) {
            var count = Math.min(bytes.length - offset, pending.data.length - pending.used);
            pending.data.set(bytes.subarray(offset, offset + count), pending.used);
            pending.used += count;
            offset += count;
            if (pending.used < pending.data.length) return true;
            handlePart(pending.type, pending.data);
            pending = null;
          } else {
            prefix[prefixLength++] = bytes[offset++];
            var view = prefix.subarray(0, prefixLength);
            var type = readUmpVarint(view, 0);
            var size = type && readUmpVarint(view, type.offset);
            if (!size) continue;
            prefixLength = 0;
            if (size.value > MAX_PART_BYTES) {
              resetScratch();
              return false;
            }
            if (size.value > bytes.length - offset) {
              pending = { type: type.value, data: new Uint8Array(size.value), used: 0 };
              continue;
            }
            handlePart(type.value, bytes.subarray(offset, offset + size.value));
            offset += size.value;
          }
          if (retainedBytes > MAX_RETAINED_BYTES || headerCount > MAX_HEADERS) {
            resetState();
            retired = true;
            return false;
          }
        }
        return true;
      },
      retired: function isRetired() {
        return retired;
      },
      flush: function flush() {
        Object.keys(headers).forEach(function finish(id) { finalizeSegment(id); });
        prefixLength = 0;
        pending = null;
      },
      reset: function reset() {
        resetState();
        retired = false;
      }
    };
  }

  function hasWebmHeader(chunks) {
    var magic = [0x1a, 0x45, 0xdf, 0xa3];
    var matched = 0;
    for (var i = 0; chunks && i < chunks.length; i += 1) {
      for (var j = 0; j < chunks[i].length; j += 1) {
        if (chunks[i][j] !== magic[matched++]) return false;
        if (matched === magic.length) return true;
      }
    }
    return false;
  }

  function initCodec(chunks) {
    if (!hasWebmHeader(chunks)) return;
    var bytes = new Uint8Array(chunksToArrayBuffer(chunks));
    var text = new TextDecoder("latin1").decode(bytes);

    if (/A_OPUS|A_VORBIS/.test(text)) return "audio";
    if (!text.includes("A_") && /V_VP8|V_VP9|V_AV1/.test(text)) return "video";
  }

  function createStreamDecoder() {
    var PARSER_LIMIT = 8;
    var parsers = new Map();
    var ignoredStreams = new Set();
    var initByItag = new Map();

    function completeInitFor(state, itag) {
      var key = String(itag);
      var pending = state.pending.get(key);

      if (hasWebmHeader(pending)) {
        // A handful of audio itags is normal; do not let streams grow this cache without bound.
        if (initByItag.size >= 16 && !initByItag.has(key)) initByItag.clear();
        initByItag.set(key, pending);
        return pending;
      }

      return pending || initByItag.get(key);
    }

    function parserFor(streamId) {
      if (parsers.size >= PARSER_LIMIT) {
        ignoredStreams.add(streamId);
        return null;
      }
      var state = { pending: new Map(), segments: [] };

      state.parser = createParser({
        isVideo: function knownVideo(key, chunks) {
          return initCodec(chunks.length ? chunks : initByItag.get(key)) === "video";
        },
        onInitSegment: function rememberInit(itag, chunk) {
          var key = String(itag);
          var chunks = state.pending.get(key) || [];
          chunks.push(chunk);
          state.pending.set(key, chunks);
        },
        onSegment: function emitSegment(segment) {
          var chunks = segment.chunks;
          var init = completeInitFor(state, segment.itag);

          if (initCodec(init) !== "audio") return;
          if (!hasWebmHeader(chunks)) chunks = init.concat(chunks);
          if (!hasWebmHeader(chunks)) return;

          state.segments.push({
            startMs: typeof segment.header.startMs === "number" ? segment.header.startMs : null,
            durationMs: typeof segment.header.durationMs === "number" ? segment.header.durationMs : null,
            buffer: chunksToArrayBuffer(chunks)
          });
        }
      });

      parsers.set(streamId, state);
      return state;
    }

    return {
      push: function push(message) {
        var state;

        if (message.type === "start") {
          parsers.delete(message.streamId);
          ignoredStreams.delete(message.streamId);
          state = parserFor(message.streamId);
        } else if (message.type === "chunk" && message.buffer) {
          if (!ignoredStreams.has(message.streamId)) {
            state = parsers.get(message.streamId) || parserFor(message.streamId);
            if (state && !state.parser.push(message.buffer) && state.parser.retired()) {
              parsers.delete(message.streamId);
              ignoredStreams.add(message.streamId);
              state = null;
            }
          }
        } else if (message.type === "end") {
          ignoredStreams.delete(message.streamId);
          state = parsers.get(message.streamId);
          if (state) {
            state.parser.flush();
            state.pending.forEach(function publishInit(chunks, itag) {
              completeInitFor(state, itag);
            });
            parsers.delete(message.streamId);
          }
        }

        if (!state) return [];
        var segments = state.segments;
        state.segments = [];
        return segments;
      },
      reset: function reset() {
        parsers.clear();
        ignoredStreams.clear();
        initByItag.clear();
      }
    };
  }

  var exports = Object.freeze({
    createParser: createParser,
    createStreamDecoder: createStreamDecoder,
    chunksToArrayBuffer: chunksToArrayBuffer
  });

  root.UncensoredSabrParser = exports;
  if (typeof module === "object" && module.exports) {
    module.exports = exports;
  }
})();
