(function buildSabrParser() {
  "use strict";
  var root = typeof globalThis !== "undefined" ? globalThis : this;

  var MAX_PART_BYTES = 2 * 1024 * 1024;
  // Large video parts can be skipped without allocating their declared size.
  var MAX_SKIP_BYTES = 64 * 1024 * 1024;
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

  function parseMediaHeader(bytes, expectedVideoId) {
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
        if (field === 2 && length.value && expectedVideoId) {
          // Compare the explicit owner in place. Some streams omit this
          // field, and a different owner's ID need not have the same size.
          if (offset > bytes.length || length.value !== expectedVideoId.length) {
            header.foreign = true;
          } else {
            for (var i = 0; i < length.value; i += 1) {
              if (bytes[length.offset + i] !== expectedVideoId.charCodeAt(i)) {
                header.foreign = true;
                break;
              }
            }
          }
        }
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
    var onInitComplete = options && options.onInitComplete;
    var skipMedia = options && options.skipMedia;
    var expectedVideoId = options && options.expectedVideoId;

    function resetState() {
      audio.clear();
      retainedBytes = 0;
      prefixLength = 0;
      pending = null;
      headers = Object.create(null);
      headerCount = 0;
    }

    function retire() {
      resetState();
      retired = true;
      return false;
    }

    function hasOpenInit(itag) {
      return Object.keys(headers).some(function openInit(id) {
        return headers[id].itag === itag && headers[id].isInitSeg;
      });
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

      retainedBytes += chunk.length;
      if (header.isInitSeg) {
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

    function closeHeader(id, discard) {
      var header = headers[id];
      if (!header) return;
      finalizeSegment(id, discard);
      headerCount -= 1;
      delete headers[id];
      if (header.isInitSeg && onInitComplete && !hasOpenInit(header.itag)) {
        onInitComplete(header.itag);
      }
    }

    return {
      push: function push(buffer) {
        if (retired) return false;
        if (!buffer) return true;

        var bytes = new Uint8Array(buffer);
        var offset = 0;
        while (offset < bytes.length) {
          if (!pending) {
            prefix[prefixLength++] = bytes[offset++];
            var view = prefix.subarray(0, prefixLength);
            var type = readUmpVarint(view, 0);
            var size = type && readUmpVarint(view, type.offset);
            if (!size) continue;
            prefixLength = 0;
            if (!size.value) continue;
            if (size.value > MAX_SKIP_BYTES || (type.value === 20 && size.value > MAX_PART_BYTES)) {
              return retire();
            }
            pending = {
              type: type.value, remaining: size.value, used: 0,
              needsId: type.value === 21 || type.value === 22,
              oversized: size.value > MAX_PART_BYTES
            };
            continue;
          }

          // Read just the media ID before deciding whether to copy the body.
          // Even discarded parts must consume exactly their own payload.
          if (pending.needsId) {
            prefix[prefixLength++] = bytes[offset++];
            pending.remaining -= 1;
            var id = readUmpVarint(prefix.subarray(0, prefixLength), 0);
            if (!id && pending.remaining) continue;
            prefixLength = 0;
            pending.needsId = false;
            var header = id && headers[id.value];
            if (header && pending.type === 22) {
              pending.endId = id.value;
            } else if (header && pending.oversized) {
              if (header.isInitSeg) return retire();
              closeHeader(id.value, true);
            } else if (header && (header.isInitSeg || !skipMedia ||
                hasOpenInit(header.itag) || !skipMedia(header.itag))) {
              pending.header = header;
            }
          }

          var count = Math.min(bytes.length - offset, pending.remaining);
          if (pending.type === 20 && !pending.data && count === pending.remaining) {
            pending.data = bytes.subarray(offset, offset + count);
          } else if (pending.type === 20 || pending.header) {
            if (!pending.data) pending.data = new Uint8Array(pending.remaining);
            pending.data.set(bytes.subarray(offset, offset + count), pending.used);
            pending.used += count;
          }
          pending.remaining -= count;
          offset += count;
          if (pending.remaining) return true;
          if (pending.type === 20) {
            var media = parseMediaHeader(pending.data, expectedVideoId);
            if (media.headerId !== undefined) {
              // Ads and preloads share the watch URL. Reject their init and
              // media before caching either, even when a header ID is reused.
              if (media.foreign) {
                closeHeader(media.headerId, true);
              } else {
                if (!headers[media.headerId]) headerCount += 1;
                else finalizeSegment(media.headerId, true);
                headers[media.headerId] = media;
              }
            }
          } else if (pending.header) {
            appendAudioChunk(pending.header, pending.data);
          } else if (pending.endId !== undefined) {
            closeHeader(pending.endId);
          }
          pending = null;
          if (retainedBytes > MAX_RETAINED_BYTES || headerCount > MAX_HEADERS || audio.size > MAX_HEADERS) return retire();
        }
        return true;
      },
      retired: function isRetired() {
        return retired;
      },
      flush: function flush() {
        // A missing end marker is recoverable. A truncated media body isn't.
        if (pending && pending.header) closeHeader(pending.header.headerId, true);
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

  function hasMagic(chunks, magic, offset) {
    var matched = -offset;
    for (var i = 0; chunks && i < chunks.length; i += 1) {
      for (var j = 0; j < chunks[i].length; j += 1) {
        if (matched >= 0 && chunks[i][j] !== magic[matched]) return false;
        if (++matched === magic.length) return true;
      }
    }
    return false;
  }

  function hasWebmHeader(chunks) {
    return hasMagic(chunks, [0x1a, 0x45, 0xdf, 0xa3], 0);
  }

  function initCodec(chunks) {
    // ISO BMFF begins with a box size followed by "ftyp". Neither MP4
    // video nor MP4 audio can be consumed by the WebM decoder.
    if (hasMagic(chunks, [0x66, 0x74, 0x79, 0x70], 4)) return "mp4";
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
      if (!pending) return initByItag.get(key);
      if (pending.codec) return pending;
      pending.codec = initCodec(pending.chunks) || "unknown";
      if (pending.codec !== "unknown") {
        // Snapshot completed chunks. Later init fragments in this stream
        // must not mutate another response's active initialization.
        if (initByItag.size >= 16 && !initByItag.has(key)) initByItag.clear();
        initByItag.set(key, {
          codec: pending.codec,
          chunks: pending.codec === "audio" ? pending.chunks.slice() : []
        });
      }
      return pending;
    }

    function parserFor(streamId, videoId) {
      if (parsers.size >= PARSER_LIMIT) {
        ignoredStreams.add(streamId);
        return null;
      }
      var state = { pending: new Map(), segments: [] };

      state.parser = createParser({
        expectedVideoId: videoId,
        skipMedia: function unsupportedMedia(itag) {
          var init = completeInitFor(state, itag);
          return init && (init.codec === "video" || init.codec === "mp4");
        },
        onInitSegment: function rememberInit(itag, chunk) {
          var key = String(itag);
          var init = state.pending.get(key) || { chunks: [] };
          init.chunks.push(chunk);
          init.codec = null;
          state.pending.set(key, init);
        },
        onInitComplete: function publishInit(itag) {
          completeInitFor(state, itag);
        },
        onSegment: function emitSegment(segment) {
          var chunks = segment.chunks;
          var init = completeInitFor(state, segment.itag);

          if (!init || init.codec !== "audio") return;
          if (!hasWebmHeader(chunks)) chunks = init.chunks.concat(chunks);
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
          state = parserFor(message.streamId, message.videoId);
        } else if (message.type === "chunk" && message.buffer) {
          if (!ignoredStreams.has(message.streamId)) {
            state = parsers.get(message.streamId) || parserFor(message.streamId, message.videoId);
            if (state && !state.parser.push(message.buffer) && state.parser.retired()) {
              parsers.delete(message.streamId);
              ignoredStreams.add(message.streamId);
              // Keep segments completed earlier in this same fetch chunk.
            }
          }
        } else if (message.type === "end") {
          ignoredStreams.delete(message.streamId);
          state = parsers.get(message.streamId);
          if (state) {
            state.parser.flush();
            state.pending.forEach(function publishInit(init, itag) {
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
