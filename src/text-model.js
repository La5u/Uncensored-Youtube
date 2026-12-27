(function buildTextModel() {
  "use strict";
  // Compact bidirectional Transformer cloze classifier distilled from ELECTRA-small
  // over clean synthetic + unlabeled YouTube auto-captions. The extension's
  // text worker optionally accelerates linear layers independently of Whisper.
  var root = typeof globalThis !== "undefined" ? globalThis : this;
  // Consume labels and blanks in the same pass. Removing a nested label first
  // can join an outer "[" to "__]" and shift every subsequent blank.
  var STREAM_RE = /\[\s*__\s*\]|\[[^\[\]\n]*\]|>>|[.!?]+|,|[a-z0-9]+(?:['’][a-z0-9]+)*/giu;

  function fnv1a(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  // Exact erf approximation matching src/acoustic-head.js (|error| < 1.5e-7) for PyTorch GELU.
  function gelu(x) {
    var z = Math.abs(x) / Math.SQRT2;
    var t = 1 / (1 + 0.3275911 * z);
    var erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
    return 0.5 * x * (1 + (x < 0 ? -erf : erf));
  }

  function layerNorm(x, offset, n, weight, bias, out, outOffset) {
    var mean = 0, variance = 0, i;
    for (i = 0; i < n; i += 1) mean += x[offset + i];
    mean /= n;
    for (i = 0; i < n; i += 1) {
      var d = x[offset + i] - mean;
      variance += d * d;
    }
    var inv = 1 / Math.sqrt(variance / n + 1e-5);
    for (i = 0; i < n; i += 1) out[outOffset + i] = (x[offset + i] - mean) * inv * weight[i] + bias[i];
  }

  function assertFinite(values, label) {
    for (var i = 0; i < values.length; i += 1) {
      if (!Number.isFinite(values[i])) throw new Error("Non-finite value in " + label);
    }
  }

  function assertBounds(offset, size, total, label) {
    if (!Number.isInteger(offset) || !Number.isInteger(size) || offset < 0 || size < 0 || offset + size > total) {
      throw new Error("Out-of-bounds tensor in " + label);
    }
  }

  // File format v1: uint32 LE header length, 4-byte padded JSON header, 4-byte aligned f32/i8 tensors.
  function parse(buffer) {
    var bytes = buffer instanceof ArrayBuffer
      ? buffer
      : buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    if (bytes.byteLength < 8) throw new Error("Truncated text model header");
    var length = new DataView(bytes).getUint32(0, true);
    assertBounds(4, length, bytes.byteLength, "header");
    var header = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 4, length)));
    var base = 4 + length;
    var vocabMap = new Map();
    header.vocab.forEach(function indexWord(w, idx) { vocabMap.set(w, idx); });

    var models = header.models.map(function loadModel(entry) {
      var temp = entry.temp === undefined ? 1 : entry.temp;
      if (!Number.isFinite(temp) || temp <= 0) throw new Error("Invalid text model temperature");
      var m = { temp: temp };
      var tensors = entry.tensors;
      Object.keys(tensors).forEach(function loadTensor(name) {
        var spec = tensors[name];
        var size = spec[1].reduce(function mul(a, b) { return a * b; }, 1);
        if (spec[0] === "f32") {
          assertBounds(base + spec[2], 4 * size, bytes.byteLength, name);
          m[name] = new Float32Array(bytes.slice(base + spec[2], base + spec[2] + 4 * size));
          assertFinite(m[name], name);
          return;
        }
        // Keep large embedding tables quantized in int8 + per-row scale (saves ~3 MB RAM & load time).
        assertBounds(base + spec[2], size, bytes.byteLength, name);
        assertBounds(base + spec[3], 4 * spec[1][0], bytes.byteLength, name + " scale");
        var q = new Int8Array(bytes.slice(base + spec[2], base + spec[2] + size));
        var scale = new Float32Array(bytes.slice(base + spec[3], base + spec[3] + 4 * spec[1][0]));
        assertFinite(scale, name + " scale");
        if (name === "emb.weight" || name === "s3_emb.weight" || name === "s4_emb.weight") {
          m[name] = { q: q, scale: scale, cols: size / spec[1][0] };
          return;
        }
        var row = size / spec[1][0];
        var w = new Float32Array(size);
        for (var i = 0; i < size; i += 1) w[i] = q[i] * scale[(i / row) | 0];
        assertFinite(w, name);
        m[name] = w;
      });
      return m;
    });

    return Object.freeze({
      format: header.format,
      arch: header.arch,
      win: header.win,
      seqLen: 2 * header.win + 1,
      dim: header.dim,
      sdim: header.sdim,
      width: header.width,
      layers: header.layers,
      heads: header.heads,
      suffixBuckets: header.suffixBuckets,
      words: header.words,
      vocabMap: vocabMap,
      models: models
    });
  }

  function tokenizeStream(text) {
    var cleaned = String(text || "").replace(/\u00a0/g, " ");
    var out = [];
    var m;
    STREAM_RE.lastIndex = 0;
    while ((m = STREAM_RE.exec(cleaned)) !== null) {
      var raw = m[0];
      if (raw[0] !== "[") out.push(raw.replace(/\u2019/g, "'"));
      else if (/^\[\s*__\s*\]$/.test(raw)) out.push("[__]");
    }
    return out;
  }

  function encodeSlices(model, leftTokens, rightTokens) {
    var win = model.win;
    var T = model.seqLen;
    var sb = model.suffixBuckets - 1;
    var vocab = model.vocabMap;
    var ids = new Int32Array(T);
    var s3 = new Int32Array(T);
    var s4 = new Int32Array(T);
    var L = leftTokens.length > win ? leftTokens.slice(leftTokens.length - win) : leftTokens;
    var R = rightTokens.length > win ? rightTokens.slice(0, win) : rightTokens;
    var offL = win - L.length;
    var i, tl, idx;

    for (i = 0; i < L.length; i += 1) {
      tl = L[i].toLowerCase();
      idx = vocab.get(tl);
      ids[offL + i] = idx === undefined ? 1 : idx;
      if (tl.length >= 4 && tl !== "[__]") {
        s3[offL + i] = (fnv1a(tl.slice(-3)) % sb) + 1;
        if (tl.length >= 6) s4[offL + i] = (fnv1a(tl.slice(-4)) % sb) + 1;
      }
    }
    ids[win] = 2; // <MASK>
    for (i = 0; i < R.length; i += 1) {
      tl = R[i].toLowerCase();
      idx = vocab.get(tl);
      ids[win + 1 + i] = idx === undefined ? 1 : idx;
      if (tl.length >= 4 && tl !== "[__]") {
        s3[win + 1 + i] = (fnv1a(tl.slice(-3)) % sb) + 1;
        if (tl.length >= 6) s4[win + 1 + i] = (fnv1a(tl.slice(-4)) % sb) + 1;
      }
    }
    return { ids: ids, s3: s3, s4: s4 };
  }

  function addLinearRow(x, xOff, W, b, inDim, outDim, out, outOff) {
    var in4 = inDim & ~3;
    for (var o = 0; o < outDim; o += 1) {
      var sum = b[o];
      var wOff = o * inDim;
      var i = 0;
      for (; i < in4; i += 4) {
        sum += W[wOff + i] * x[xOff + i] +
          W[wOff + i + 1] * x[xOff + i + 1] +
          W[wOff + i + 2] * x[xOff + i + 2] +
          W[wOff + i + 3] * x[xOff + i + 3];
      }
      for (; i < inDim; i += 1) sum += W[wOff + i] * x[xOff + i];
      out[outOff + o] = sum;
    }
  }

  // The local SIMD kernel multiplies two rows at a time in double precision.
  // Cache each immutable weight matrix once per worker. See tools/text-linear.wat.
  function withSimd(model, kernel) {
    var memory = kernel.memory;
    var values = new Float64Array(memory.buffer);
    var matrices = new WeakMap();
    var next = 1024; // The first two 4 KiB regions are input and output.

    function pack(W, b, inDim, outDim) {
      var start = next;
      var end = start + (inDim + 1) * (outDim + outDim % 2);
      if (end > values.length) {
        try {
          memory.grow(Math.ceil((end - values.length) * 8 / 65536));
          values = new Float64Array(memory.buffer);
        } catch (error) {
          return null; // A larger future model can still use the JS implementation.
        }
      }
      for (var o = 0; o < outDim; o += 2) {
        values[next++] = b[o];
        values[next++] = o + 1 < outDim ? b[o + 1] : 0;
        for (var i = 0; i < inDim; i++) {
          values[next++] = W[o * inDim + i];
          values[next++] = o + 1 < outDim ? W[(o + 1) * inDim + i] : 0;
        }
      }
      return { start: start * 8, end: end * 8 };
    }

    function linear(x, xOff, W, b, inDim, outDim, out, outOff) {
      var matrix = matrices.get(W);
      if (matrix === undefined) {
        matrix = inDim > 0 && inDim <= 512 && inDim % 4 === 0 && outDim > 0 && outDim <= 512
          ? pack(W, b, inDim, outDim) : null;
        matrices.set(W, matrix);
      }
      if (!matrix) return addLinearRow(x, xOff, W, b, inDim, outDim, out, outOff);
      values.set(x.subarray(xOff, xOff + inDim));
      kernel.linear(matrix.start, matrix.end, inDim * 8);
      out.set(values.subarray(512, 512 + outDim), outOff);
    }

    return Object.freeze(Object.assign({}, model, { linear: linear }));
  }

  // Residual kernel-3 conv1d with LayerNorm: h += gelu(conv1d(norm(h)))
  function residualConv3(h, T, W, nw, nb, cw, cb) {
    var normed = new Float32Array(T * W);
    var out = new Float32Array(T * W);
    var t, o, k, s, i;
    var w4 = W & ~3;
    for (t = 0; t < T; t += 1) layerNorm(h, t * W, W, nw, nb, normed, t * W);
    for (t = 0; t < T; t += 1) {
      for (o = 0; o < W; o += 1) {
        var sum = cb[o];
        var ow = o * W;
        for (k = 0; k < 3; k += 1) {
          s = t + k - 1;
          if (s < 0 || s >= T) continue;
          var sOff = s * W;
          for (i = 0; i < w4; i += 4) {
            sum += cw[(ow + i) * 3 + k] * normed[sOff + i] +
              cw[(ow + i + 1) * 3 + k] * normed[sOff + i + 1] +
              cw[(ow + i + 2) * 3 + k] * normed[sOff + i + 2] +
              cw[(ow + i + 3) * 3 + k] * normed[sOff + i + 3];
          }
          for (; i < W; i += 1) sum += cw[(ow + i) * 3 + k] * normed[sOff + i];
        }
        out[t * W + o] = gelu(sum);
      }
    }
    for (i = 0; i < out.length; i += 1) h[i] += out[i];
  }

  // Pre-LN multi-head self-attention + GELU FFN block.
  // When `tStart`/`tEnd` narrow the query range (final layer only reads center 3 positions),
  // skips attention/output/FFN work on unused tokens with identical mathematical output.
  function transformerBlock(h, padMask, T, D, heads, m, prefix, tStart, tEnd, linear) {
    var hd = D / heads;
    var invSqrt = 1 / Math.sqrt(hd);
    var n1 = new Float32Array(T * D);
    var qkv = new Float32Array(T * 3 * D);
    var attnOut = new Float32Array(T * D);
    var scores = new Float32Array(T);
    var ffnDim = m[prefix + "fc1.bias"].length;
    var ffnBuf = new Float32Array(ffnDim);
    var qkvW = m[prefix + "qkv.weight"], qkvB = m[prefix + "qkv.bias"];
    var oW = m[prefix + "o.weight"], oB = m[prefix + "o.bias"];
    var n2W = m[prefix + "n2.weight"], n2B = m[prefix + "n2.bias"];
    var fc1W = m[prefix + "fc1.weight"], fc1B = m[prefix + "fc1.bias"];
    var fc2W = m[prefix + "fc2.weight"], fc2B = m[prefix + "fc2.bias"];
    var t, t2, head, d, o, i;

    for (t = 0; t < T; t += 1) {
      if (!padMask[t] && (t < tStart || t >= tEnd)) continue;
      layerNorm(h, t * D, D, m[prefix + "n1.weight"], m[prefix + "n1.bias"], n1, t * D);
      linear(n1, t * D, qkvW, qkvB, D, 3 * D, qkv, t * 3 * D);
    }

    for (head = 0; head < heads; head += 1) {
      var hOff = head * hd;
      for (t = tStart; t < tEnd; t += 1) {
        var qOff = t * 3 * D + hOff;
        var maxS = -Infinity;
        for (t2 = 0; t2 < T; t2 += 1) {
          if (!padMask[t2]) {
            scores[t2] = -1e4;
          } else {
            var kOff = t2 * 3 * D + D + hOff;
            var dot = 0;
            for (d = 0; d < hd; d += 1) dot += qkv[qOff + d] * qkv[kOff + d];
            scores[t2] = dot * invSqrt;
          }
          if (scores[t2] > maxS) maxS = scores[t2];
        }
        var sumE = 0;
        for (t2 = 0; t2 < T; t2 += 1) {
          scores[t2] = Math.exp(scores[t2] - maxS);
          sumE += scores[t2];
        }
        var invSum = 1 / sumE;
        var oOff = t * D + hOff;
        for (d = 0; d < hd; d += 1) attnOut[oOff + d] = 0;
        for (t2 = 0; t2 < T; t2 += 1) {
          if (!padMask[t2]) continue;
          var p = scores[t2] * invSum;
          var vOff = t2 * 3 * D + 2 * D + hOff;
          for (d = 0; d < hd; d += 1) attnOut[oOff + d] += p * qkv[vOff + d];
        }
      }
    }

    var projRow = new Float32Array(D);
    var n2 = new Float32Array(D);
    for (t = tStart; t < tEnd; t += 1) {
      linear(attnOut, t * D, oW, oB, D, D, projRow, 0);
      for (d = 0; d < D; d += 1) h[t * D + d] += projRow[d];
      layerNorm(h, t * D, D, n2W, n2B, n2, 0);
      linear(n2, 0, fc1W, fc1B, D, ffnDim, ffnBuf, 0);
      for (i = 0; i < ffnDim; i += 1) ffnBuf[i] = gelu(ffnBuf[i]);
      linear(ffnBuf, 0, fc2W, fc2B, ffnDim, D, projRow, 0);
      for (o = 0; o < D; o += 1) h[t * D + o] += projRow[o];
    }
  }

  function forwardOne(m, model, ids, s3, s4) {
    var linear = model.linear || addLinearRow;
    var T = model.seqLen;
    var dim = model.dim;
    var sdim = model.sdim;
    var inDim = dim + sdim;
    var W = model.width;
    var x = new Float32Array(T * inDim);
    var h = new Float32Array(T * W);
    var padMask = new Uint8Array(T);
    var emb = m["emb.weight"], s3e = m["s3_emb.weight"], s4e = m["s4_emb.weight"], pos = m["pos_emb"];
    var t, d;

    for (t = 0; t < T; t += 1) {
      var id = ids[t], i3 = s3[t], i4 = s4[t];
      padMask[t] = id !== 0 ? 1 : 0;
      var xOff = t * inDim;
      var eOff = id * dim, eSc = emb.scale[id];
      for (d = 0; d < dim; d += 1) x[xOff + d] = emb.q[eOff + d] * eSc + pos[xOff + d];
      var o3 = i3 * sdim, sc3 = s3e.scale[i3];
      var o4 = i4 * sdim, sc4 = s4e.scale[i4];
      for (d = 0; d < sdim; d += 1) x[xOff + dim + d] = s3e.q[o3 + d] * sc3 + s4e.q[o4 + d] * sc4 + pos[xOff + dim + d];
      linear(x, xOff, m["proj.weight"], m["proj.bias"], inDim, W, h, t * W);
      for (d = 0; d < W; d += 1) h[t * W + d] = gelu(h[t * W + d]);
    }

    residualConv3(h, T, W, m["local_conv.norm.weight"], m["local_conv.norm.bias"],
      m["local_conv.conv.weight"], m["local_conv.conv.bias"]);

    var c = model.win;
    for (var layer = 0; layer < model.layers; layer += 1) {
      var isLast = layer === model.layers - 1;
      transformerBlock(h, padMask, T, W, model.heads, m, "blocks." + layer + ".",
        isLast ? c - 1 : 0, isLast ? c + 2 : T, linear);
    }

    var cat = new Float32Array(W * 3);
    cat.set(h.subarray((c - 1) * W, c * W), 0);
    cat.set(h.subarray(c * W, (c + 1) * W), W);
    cat.set(h.subarray((c + 1) * W, (c + 2) * W), 2 * W);
    layerNorm(cat, 0, W * 3, m["norm_out.weight"], m["norm_out.bias"], cat, 0);

    var C = model.words.length;
    var logits = new Float32Array(C);
    linear(cat, 0, m["head.weight"], m["head.bias"], W * 3, C, logits, 0);
    var invT = 1 / m.temp;
    var maxL = -Infinity, sum = 0;
    for (d = 0; d < C; d += 1) {
      logits[d] *= invT;
      if (logits[d] > maxL) maxL = logits[d];
    }
    for (d = 0; d < C; d += 1) {
      logits[d] = Math.exp(logits[d] - maxL);
      sum += logits[d];
    }
    for (d = 0; d < C; d += 1) logits[d] /= sum;
    return logits;
  }

  function forward(model, ids, s3, s4) {
    var probs = new Float32Array(model.words.length);
    var inv = 1 / model.models.length;
    for (var k = 0; k < model.models.length; k += 1) {
      var p = forwardOne(model.models[k], model, ids, s3, s4);
      for (var c = 0; c < probs.length; c += 1) probs[c] += p[c] * inv;
    }
    return probs;
  }

  function top(model, probs) {
    var best = 0;
    for (var c = 1; c < probs.length; c += 1) if (probs[c] > probs[best]) best = c;
    return { word: model.words[best], p: probs[best] };
  }

  function scoreSlices(model, leftTokens, rightTokens) {
    var enc = encodeSlices(model, leftTokens, rightTokens);
    return forward(model, enc.ids, enc.s3, enc.s4);
  }

  // Calibrated decision thresholds selected on held-out synthetic calibration splits (v2 2x).
  var RULES_ONLY_THRESHOLD = 0.87;
  var RULES_ONLY_AGREE_THRESHOLD = 0.60;
  var RULES_FIRST_SKIP_THRESHOLD = 0.94;
  var RULES_FIRST_AGREE_THRESHOLD = 0.88;

  function cleanRuleWord(word) {
    return String(word || "").toLowerCase().replace(/\u2019/g, "'").replace(/[.!?,]+$/g, "").trim();
  }

  function decideWithThresholds(prediction, deterministicWord, deterministicAmbiguous, standaloneTau, agreeTau) {
    if (!prediction || !prediction.word) return null;
    if (prediction.p >= standaloneTau) {
      return { word: prediction.word, evidence: "text-model" };
    }
    if (deterministicWord && !deterministicAmbiguous &&
        cleanRuleWord(deterministicWord) === prediction.word && prediction.p >= agreeTau) {
      return { word: prediction.word, evidence: "text-model-rule" };
    }
    return null;
  }

  function decideRulesOnly(prediction, deterministicWord, deterministicAmbiguous) {
    return decideWithThresholds(prediction, deterministicWord, deterministicAmbiguous,
      RULES_ONLY_THRESHOLD, RULES_ONLY_AGREE_THRESHOLD);
  }

  function decideRulesFirstSkip(prediction, deterministicWord, deterministicAmbiguous) {
    return decideWithThresholds(prediction, deterministicWord, deterministicAmbiguous,
      RULES_FIRST_SKIP_THRESHOLD, RULES_FIRST_AGREE_THRESHOLD);
  }

  function prepareTrack(textOrEvents) {
    var stream = Array.isArray(textOrEvents)
      ? textOrEvents.reduce(function append(acc, ev) {
        if (!ev || !ev.trim()) return acc;
        var toks = tokenizeStream(ev);
        for (var i = 0; i < toks.length; i += 1) acc.push(toks[i]);
        return acc;
      }, [])
      : tokenizeStream(textOrEvents);
    var blankOffsets = [];
    for (var i = 0; i < stream.length; i += 1) {
      if (stream[i] === "[__]") blankOffsets.push(i);
    }
    return { stream: stream, blankOffsets: blankOffsets };
  }

  function slicesAt(win, prepared, tokenIndex) {
    if (!prepared || tokenIndex < 0 || tokenIndex >= prepared.blankOffsets.length) return null;
    var pos = prepared.blankOffsets[tokenIndex];
    return {
      left: prepared.stream.slice(Math.max(0, pos - win), pos),
      right: prepared.stream.slice(pos + 1, pos + 1 + win)
    };
  }

  function scoreAt(model, prepared, tokenIndex) {
    var slices = slicesAt(model.win, prepared, tokenIndex);
    if (!slices) return null;
    var probs = scoreSlices(model, slices.left, slices.right);
    var best = top(model, probs);
    return { tokenIndex: tokenIndex, word: best.word, p: best.p, probs: probs };
  }

  // Score every [__] token in a full caption track string (or array of event strings).
  function scoreTrack(model, textOrEvents) {
    var prepared = prepareTrack(textOrEvents);
    var results = [];
    for (var i = 0; i < prepared.blankOffsets.length; i += 1) {
      results.push(scoreAt(model, prepared, i));
    }
    return results;
  }

  function load(url) {
    return root.fetch(url).then(function read(response) {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.arrayBuffer();
    }).then(function loaded(buffer) {
      return { model: parse(buffer), error: "" };
    }).catch(function withoutModel(error) {
      var reason = error && (error.message || String(error)) || "unknown error";
      if (root.console && root.console.warn) root.console.warn("[uncensored] text model unavailable:", reason);
      return { model: null, error: reason };
    });
  }

  var exports = Object.freeze({
    RULES_ONLY_THRESHOLD: RULES_ONLY_THRESHOLD,
    RULES_ONLY_AGREE_THRESHOLD: RULES_ONLY_AGREE_THRESHOLD,
    RULES_FIRST_SKIP_THRESHOLD: RULES_FIRST_SKIP_THRESHOLD,
    RULES_FIRST_AGREE_THRESHOLD: RULES_FIRST_AGREE_THRESHOLD,
    parse: parse,
    withSimd: withSimd,
    load: load,
    tokenizeStream: tokenizeStream,
    encodeSlices: encodeSlices,
    forward: forward,
    scoreSlices: scoreSlices,
    prepareTrack: prepareTrack,
    slicesAt: slicesAt,
    scoreAt: scoreAt,
    scoreTrack: scoreTrack,
    top: top,
    cleanRuleWord: cleanRuleWord,
    decideRulesOnly: decideRulesOnly,
    decideRulesFirstSkip: decideRulesFirstSkip
  });
  root.UncensoredTextModel = exports;
  if (typeof module === "object" && module.exports) module.exports = exports;
})();
