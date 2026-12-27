(function buildAudioCapture() {
  "use strict";
  var root = typeof globalThis !== "undefined" ? globalThis : this;
  var rules = root.UncensoredRules;
  var runtime = root.browser || root.chrome;

  // Candidate scoring hears the caption words spoken before the slot.
  var AUDIO_BEFORE_SECONDS = 3;
  var AUDIO_AFTER_SECONDS = 1.5;
  // One encoder pass can cover up to 30 s of decoded speech.
  var WINDOW_SECONDS = 30;
  // The player can advertise captions without ever requesting a track. Keep
  // a bounded portion of its compressed prefetch until we know what to decode.
  var EARLY_AUDIO_MS = 180000;
  var EARLY_AUDIO_BYTES = 8 * 1024 * 1024;
  var EARLY_AUDIO_SEGMENTS = 128;
  var SLOT_GRACE_SECONDS = 1;
  var MAX_CUE_TAIL_SECONDS = 15;
  var AUDIO_DECODE_TIMEOUT_MS = 15000;
  var WHISPER_RETRY_DELAY_MS = 250;
  var WHISPER_MAX_RETRIES = 1;
  var MEDIA_GAP_TOLERANCE_SECONDS = 0.05;
  var TIMELINE_EVENT_RADIUS = 4;
  var TIMELINE_TIME_RADIUS_SECONDS = 15;
  var CAPTION_MUTATION_SELECTOR = ".ytp-caption-segment, .caption-window, .caption-visual-line, .ytp-caption-window-container";
  var TARGET_SAMPLE_RATE = 16000;
  var CENSORED_TOKEN_GLOBAL_REGEX = new RegExp(rules.CENSORED_TOKEN_REGEX.source, "gu");
  var pendingTokens = new Map();
  var resolvedTokens = new Map();
  var displayedRules = new Map(); // Only Whisper-first words that reached a visible frame.
  var audioDecisions = new Map(); // Completed inference, including abstentions.
  var failedTokens = new Set();
  var captionObserver = null;
  var playerClassObserver = null;
  var captionObserverTarget = null;
  var visibleResolutionScheduled = false;
  var captionTimeline = [];
  var captionTokens = [];
  var captionTrackId = "";
  var captionRevision;
  var captionGeneration = 0;
  var seekGeneration = 0;
  var observedVideo = null;
  var lastContentTime = 0;
  var lastContentSource = "";
  var interruptedSource = null;
  var resumeTime = null;
  var lastPatchedCaptionText = "";
  var renderedCaptions = new WeakMap();
  var retryAudio = new Map();
  var whisperBusy = false;
  var whisperQueueScheduled = false;
  var audioContext = null;
  var decodeQueue = Promise.resolve();
  // Retained PCM supplies completed dedup; this map owns queued/in-flight work only.
  var decodingSegmentStarts = new Map();
  var whisperModelState = "idle";
  var whisperWorkerId;
  var textModelState = "idle";
  var textModelWindow = 0;
  var textModelPrepared = null;
  var textModelScores = new Map();
  var textModelQueueScheduled = false;
  var headAttemptGeneration = 0;
  var navigationGeneration = 0;
  var activeVideoId = "";
  var tokenMetadataKnown = false;
  var earlyAudio = [];
  var mediaAudio = {
    videoId: "",
    segments: []
  };
  var options = {
    rulesEnabled: true,
    whisperEnabled: true,
    whisperFirst: false,
    audioEnabled: true,
    acousticHead: true
  };
  function debugEnabled() {
    try {
      return root.localStorage && root.localStorage.getItem("uncensoredDebug") === "1";
    } catch (error) {
      return false;
    }
  }

  function debugLog() {
    if (!debugEnabled() || !root.console || !root.console.debug) {
      return;
    }

    var message = Array.prototype.map.call(arguments, function formatDebugValue(value) {
      if (typeof value === "string") return value;
      try {
        return JSON.stringify(value);
      } catch (error) {
        return String(value);
      }
    }).join(" ");
    root.console.debug("[uncensored] " + message);
  }

  function mediaTimestamp(seconds) {
    seconds = Math.max(0, Math.floor(Number(seconds) || 0));
    return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  }

  function findVideo() {
    return root.document.querySelector("video");
  }

  function currentVideoId() {
    try {
      var url = new URL(root.location.href);
      if (url.pathname === "/watch") {
        var videoId = url.searchParams.get("v");
        if (videoId) return videoId;
      }
      var match = url.pathname.match(/^\/(?:live|shorts)\/([^/]+)/);
      return match ? match[1] : "";
    } catch (error) {
      return "";
    }
  }

  function resetForNavigation() {
    navigationGeneration += 1;
    lastContentTime = 0;
    // The old player can survive a trip through Home or still be on an ad.
    // Preserve the interruption across non-watch pages without holding a DOM node.
    if (activeVideoId) {
      var previous = (interruptedSource !== null || !lastContentSource) && findVideo();
      interruptedSource = previous ? previous.currentSrc || "" : lastContentSource || interruptedSource;
    }
    resumeTime = null;
    lastContentSource = "";
    tokenMetadataKnown = false;
    earlyAudio = [];
    displayedRules.clear();
    pendingTokens.clear();
    resolvedTokens.clear();
    audioDecisions.clear();
    failedTokens.clear();
    textModelPrepared = null;
    textModelScores.clear();
    if (textModelState === "failed") textModelState = "idle";
    retryAudio.clear();
    renderedCaptions = new WeakMap();
    mediaAudio.videoId = "";
    mediaAudio.segments = [];
    decodingSegmentStarts.clear();
    lastPatchedCaptionText = "";
    captionTimeline = [];
    captionTokens = [];
    captionTrackId = "";
    captionRevision = undefined;
    captionGeneration += 1;
    seekGeneration += 1;
    stopCaptionWatching();
  }

  function syncVideo(videoId) {
    var current = currentVideoId();

    if (videoId && videoId !== current) return false;
    videoId = videoId || current;
    if (videoId === activeVideoId) return true;
    resetForNavigation();
    activeVideoId = videoId;
    mediaAudio.videoId = videoId;
    if (videoId) debugLog("new video", videoId);
    return true;
  }

  // ── Local inference via extension host ──

  function bgMessage(type, data) {
    // Audio gets 60 s queued, then 60 s to score or 30 s to preload.
    // Text gets 25 s queued and 30 s active.
    // Leave room for transport so a caller retry can't duplicate a live job.
    var timeoutMs = type === "transcribe" ? 125000 : type === "preload" ? 95000 : 60000;
    return new Promise(function bg(resolve, reject) {
      var message = Object.assign({ uncensoredWhisper: true, type: type }, data ? { data: data } : {});
      var resolved = false;
      var timer = root.setTimeout(function bgTimedOut() {
        if (!resolved) {
          resolved = true;
          debugLog("bgMessage timeout", { type: type });
          reject(new Error("Inference host timed out"));
        }
      }, timeoutMs);

      function done(response) {
        if (!resolved) {
          resolved = true;
          root.clearTimeout(timer);
          if (!response || response.error) {
            reject(new Error(response && response.error || "No inference host response"));
          } else {
            resolve(response);
          }
        }
      }

      try {
        if (root.browser && runtime === root.browser) {
          runtime.runtime.sendMessage(message).then(done, function handlePromiseError(error) {
            if (!resolved) {
              resolved = true;
              root.clearTimeout(timer);
              reject(error instanceof Error ? error : new Error(String(error || "Inference host failed")));
            }
          });
          return;
        }

        runtime.runtime.sendMessage(message, function handleResponse(response) {
          var error = runtime.runtime.lastError;
          done(error ? { error: error.message || String(error) } : response);
        });
      } catch (error) {
        if (!resolved) {
          resolved = true;
          root.clearTimeout(timer);
          reject(error);
        }
      }
    });
  }

  function whisperTranscribe(audio, candidates, context, options, retryAllowed) {
    if (!audio || !audio.length || !candidates || !candidates.length) {
      return Promise.resolve({ word: "", transcript: "", evidence: "none" });
    }

    // Capture epochs, not just mutable token fields: a mode switch can requeue
    // the same slot while its old host request is still outstanding.
    var navigation = navigationGeneration;
    var caption = captionGeneration;
    var seek = seekGeneration;
    function checkCurrentRequest() {
      if (navigation !== navigationGeneration || caption !== captionGeneration ||
          seek !== seekGeneration || retryAllowed && !retryAllowed()) {
        var error = new Error("Whisper request superseded");
        error.cancelled = true;
        throw error;
      }
    }

    function attempt(retriesLeft) {
      var copy = audio.slice();
      return bgMessage("transcribe", {
        audio: copy.buffer,
        candidates: candidates,
        context: context,
        options: options
      }).then(function onDecision(response) {
        checkCurrentRequest();
        var decision = response.decision || response;
        if (!Array.isArray(decision.decisions)) throw new Error("Invalid Whisper decision");
        return decision;
      }).catch(function retryTransient(error) {
        checkCurrentRequest();
        if (error.cancelled || !retryAllowed || retriesLeft <= 0) throw error;
        return new Promise(function waitForRetry(resolve) {
          root.setTimeout(resolve, WHISPER_RETRY_DELAY_MS);
        }).then(function retryWhenReady() {
          checkCurrentRequest();
          return attempt(retriesLeft - 1);
        });
      });
    }

    return attempt(WHISPER_MAX_RETRIES);
  }

  function preloadWhisper() {
    if (whisperModelState !== "idle") {
      return;
    }

    whisperModelState = "loading";
    debugLog("whisper model starting");
    bgMessage("preload").then(function modelPreloaded(response) {
      if (response && (response.ready || response.ok)) {
        whisperModelState = "ready";
        debugLog("whisper model started", { acousticHead: response.acousticHead || "unknown" });
      } else {
        whisperModelState = "idle";
        if (root.console && root.console.warn) {
          root.console.warn("[uncensored] whisper model failed to start", response && response.error || "No response");
        }
      }
    }, function modelPreloadFailed(error) {
      whisperModelState = "idle";
      debugLog("whisper model failed to start", error && (error.message || String(error)));
    });
  }

  // ── Shared audio segment helpers ──

  function addAudioSegment(startTime, buffer) {
    var segment = {
      startTime: startTime,
      endTime: startTime + buffer.duration,
      buffer: buffer
    };
    var duplicate = mediaAudio.segments.some(function hasSegment(existing) {
      return Math.abs(existing.startTime - segment.startTime) < 0.01 &&
        Math.abs(existing.endTime - segment.endTime) < 0.01;
    });
    if (duplicate) return;
    mediaAudio.videoId = mediaAudio.videoId || currentVideoId();
    mediaAudio.segments.push(segment);
    compactMediaSegments();
    scheduleWhisperQueue();
  }

  function resampleLinear(input, sourceRate, targetRate) {
    if (!input || !input.length || sourceRate === targetRate) {
      return input || new Float32Array(0);
    }

    var outputLength = Math.max(1, Math.round(input.length * targetRate / sourceRate));
    var output = new Float32Array(outputLength);
    var ratio = sourceRate / targetRate;
    var index;

    for (index = 0; index < outputLength; index += 1) {
      var position = index * ratio;
      var leftIndex = Math.floor(position);
      var rightIndex = Math.min(leftIndex + 1, input.length - 1);
      var weight = position - leftIndex;

      output[index] = input[leftIndex] * (1 - weight) + input[rightIndex] * weight;
    }

    return output;
  }

  function currentAudioContext() {
    if (!audioContext || audioContext.state === "closed") {
      audioContext = new root.AudioContext();
    }

    if (audioContext && audioContext.state === "suspended") {
      audioContext.resume().catch(function ignoreResumeError() {});
    }

    return Promise.resolve(audioContext);
  }

  function closeAudioContext() {
    var context = audioContext;

    audioContext = null;
    if (context && context.state !== "closed" && context.close) {
      context.close().catch(function ignoreCloseError() {});
    }
  }

  function decodeAudio(context, buffer) {
    var timer;

    return Promise.race([
      context.decodeAudioData(buffer),
      new Promise(function decodeTimeout(resolve, reject) {
        timer = root.setTimeout(function timedOut() {
          reject(new Error("Audio decode timed out"));
        }, AUDIO_DECODE_TIMEOUT_MS);
      })
    ]).finally(function clearDecodeTimeout() {
      root.clearTimeout(timer);
    });
  }

  function earlyAudioRelevant(segment, playheadMs, tailSeconds) {
    var start = Number.isFinite(segment.startMs) ? segment.startMs : segment.receivedMs;
    var duration = Number.isFinite(segment.durationMs) && segment.durationMs > 0
      ? segment.durationMs : WINDOW_SECONDS * 1000;
    return start + duration > playheadMs - (AUDIO_BEFORE_SECONDS + tailSeconds) * 1000;
  }

  function timingRank(segment) {
    if (!Number.isFinite(segment.startMs)) return 2;
    return Number.isFinite(segment.durationMs) && segment.durationMs > 0 ? 0 : 1;
  }

  function bufferEarlyAudio(detail) {
    if (detail.buffer.byteLength > EARLY_AUDIO_BYTES) return;
    var playheadMs = contentTiming(detail).playhead * 1000;
    var bytes = 0;
    var duration = 0;
    var count = 0;
    var retainedStarts = new Set();
    // Prefer full timing, then missing durations, then untimed packets
    // (newest first). Only an accepted packet owns its timestamp.
    earlyAudio.unshift(Number.isFinite(detail.startMs) ? detail : Object.assign({}, detail, { receivedMs: playheadMs }));
    earlyAudio.sort(function byTime(a, b) {
      return timingRank(a) - timingRank(b) || (a.startMs || 0) - (b.startMs || 0) ||
        (b.durationMs || 0) - (a.durationMs || 0);
    });
    earlyAudio = earlyAudio.filter(function retain(segment) {
      if (!earlyAudioRelevant(segment, playheadMs, MAX_CUE_TAIL_SECONDS) || retainedStarts.has(segment.startMs)) return false;
      var ms = Number.isFinite(segment.durationMs) ? Math.max(0, segment.durationMs) : 0;
      if (bytes + segment.buffer.byteLength > EARLY_AUDIO_BYTES ||
          duration + ms > EARLY_AUDIO_MS || count >= EARLY_AUDIO_SEGMENTS) return false;
      if (Number.isFinite(segment.startMs)) retainedStarts.add(segment.startMs);
      bytes += segment.buffer.byteLength;
      duration += ms;
      count += 1;
      return true;
    });
  }

  function setSabrAudioData(detail) {
    var segmentKey;

    if (detail && detail.videoId && detail.videoId !== currentVideoId()) return decodeQueue;
    syncVideo(detail && detail.videoId);
    var generation = navigationGeneration;

    if (!options.whisperEnabled || !options.audioEnabled || !detail || !(detail.buffer instanceof ArrayBuffer)) {
      return decodeQueue;
    }
    if (!tokenMetadataKnown) {
      bufferEarlyAudio(detail);
      return decodeQueue;
    }
    if (!encodedSegmentNeeded(detail)) {
      return decodeQueue;
    }

    segmentKey = Number.isFinite(detail.startMs) ? Math.round(detail.startMs) : null;
    if (segmentKey !== null && (decodingSegmentStarts.has(segmentKey) ||
        mediaAudio.segments.some(function retainedSegment(segment) {
          return Math.round(segment.startTime * 1000) === segmentKey;
        }))) return decodeQueue;
    var reservation = {};
    if (segmentKey !== null) decodingSegmentStarts.set(segmentKey, reservation);

    function stillNeeded() {
      return generation === navigationGeneration && options.whisperEnabled &&
        options.audioEnabled && encodedSegmentNeeded(detail);
    }

    decodeQueue = decodeQueue.then(function decodeNextSegment() {
      if (!stillNeeded()) return null;

      return currentAudioContext().then(function decodeWithContext(context) {
        return stillNeeded() ? decodeAudio(context, detail.buffer) : null;
      });
    }).then(function decoded(buffer) {
      if (!buffer || generation !== navigationGeneration ||
          !options.whisperEnabled || !options.audioEnabled) {
        return;
      }

      var startTime = typeof detail.startMs === "number" ? detail.startMs / 1000 : 0;

      debugLog("audio decoded", mediaTimestamp(startTime));
      return addAudioSegment(startTime, buffer);
    }).catch(function failed(error) {
      debugLog("audio decode failed", error && (error.message || String(error)));
    }).finally(function releaseDecodeReservation() {
      // Navigation may have reserved this start again for a different video.
      if (segmentKey !== null && decodingSegmentStarts.get(segmentKey) === reservation) {
        decodingSegmentStarts.delete(segmentKey);
      }
    });

    return decodeQueue;
  }

  function encodedSegmentNeeded(detail) {
    var startTime;
    var endTime;

    if (!pendingTokens.size) return false;
    if (!Number.isFinite(detail.startMs) || !Number.isFinite(detail.durationMs)) {
      return true;
    }
    startTime = detail.startMs / 1000;
    endTime = startTime + detail.durationMs / 1000;
    return segmentNeeded(startTime, endTime, contentTiming());
  }

  function readMediaSlice(buffer, startTime, endTime) {
    var sampleRate = buffer.sampleRate;
    var startSample = Math.max(0, Math.floor(startTime * sampleRate));
    var endSample = Math.min(buffer.length, Math.ceil(endTime * sampleRate));
    var length = Math.max(0, endSample - startSample);
    var channels = buffer.numberOfChannels;
    var output = new Float32Array(length);
    var channelIndex;
    var sampleIndex;

    if (!length) {
      return output;
    }

    for (channelIndex = 0; channelIndex < channels; channelIndex += 1) {
      var channel = buffer.getChannelData(channelIndex);

      for (sampleIndex = 0; sampleIndex < length; sampleIndex += 1) {
        output[sampleIndex] += channel[startSample + sampleIndex] / channels;
      }
    }

    return output;
  }

  function mediaSegmentsForRange(startTime, endTime) {
    var cursor = startTime;
    var selected = [];

    mediaAudio.segments.forEach(function collectSegment(segment) {
      if (cursor >= endTime || segment.endTime <= cursor || segment.startTime >= endTime) {
        return;
      }
      if (segment.startTime > cursor + MEDIA_GAP_TOLERANCE_SECONDS) {
        return;
      }

      selected.push(segment);
      cursor = Math.max(cursor, segment.endTime);
    });

    return cursor >= endTime - MEDIA_GAP_TOLERANCE_SECONDS ? selected : [];
  }

  function readMediaWindow(startTime, endTime) {
    var segments = mediaSegmentsForRange(startTime, endTime);
    var output = new Float32Array(Math.max(1, Math.round((endTime - startTime) * TARGET_SAMPLE_RATE)));

    if (!segments.length) {
      return null;
    }

    segments.forEach(function copySegment(segment) {
      var overlapStart = Math.max(startTime, segment.startTime);
      var overlapEnd = Math.min(endTime, segment.endTime);
      var source = readMediaSlice(
        segment.buffer,
        overlapStart - segment.startTime,
        overlapEnd - segment.startTime
      );
      var pcm = resampleLinear(source, segment.buffer.sampleRate, TARGET_SAMPLE_RATE);
      var outputStart = Math.max(0, Math.round((overlapStart - startTime) * TARGET_SAMPLE_RATE));
      var copyLength = Math.min(pcm.length, output.length - outputStart);

      if (copyLength > 0) {
        output.set(pcm.subarray(0, copyLength), outputStart);
      }
    });

    return output;
  }

  // Audio ends with the media, so slots near the end must not wait for audio past it.
  // A duration shorter than the slot time belongs to something else (an ad) and is ignored.
  function tokenWindow(token, timing) {
    var duration = timing.duration;
    var endTime = token.timeSeconds + AUDIO_AFTER_SECONDS;
    return {
      startTime: Math.max(0, token.timeSeconds - AUDIO_BEFORE_SECONDS),
      endTime: Number.isFinite(duration) && duration >= token.timeSeconds ? Math.min(endTime, duration) : endTime
    };
  }

  function candidatesForToken() {
    // Hybrid runs the same full-vocabulary recognizer as Whisper-only; rules
    // never restrict what audio may recognize.
    return rules.ALLOWED_WORDS;
  }

  function normalizeContext(text) {
    return text
      .toLowerCase()
      .replace(/\[\s*__\s*\]/gu, rules.CENSORED_TOKEN)
      .replace(/[^a-z0-9_\[\]\s']+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function tokenCacheKey(token) {
    return JSON.stringify([token.tokenIndex, token.timeSeconds, normalizeContext(token.rawContext || token.context),
      token.nextWord || "", token.precedingWords || []]);
  }

  function pendingTokenValues() {
    return Array.from(pendingTokens.values());
  }

  function resolutionForTokenIndex(tokenIndex) {
    var shown = displayedRules.get(tokenIndex);
    if (shown) return shown;
    var token = captionTokens[tokenIndex];
    if (!token || token.tokenIndex !== tokenIndex) token = captionTokens.find(function currentToken(candidate) {
      return candidate.tokenIndex === tokenIndex;
    });

    return token ? resolvedTokens.get(token.cacheKey) : null;
  }

  function resolutionPriority(resolution) {
    if (resolution.source === "media") {
      return resolution.evidence === "transcript-anchor" || resolution.hybridCrossFamily ? 3 : 1;
    }
    if (resolution.source === "text-model-provisional") return 0;
    return resolution.source === "context" || resolution.source === "deterministic" ||
      resolution.source === "text-model" ? 2 : 0;
  }

  function resolutionEnabled(resolution) {
    if (/^acoustic-(head|fusion)$/.test(resolution.evidence) && !options.acousticHead) return false;
    return resolution.source === "media" ? options.whisperEnabled : options.rulesEnabled;
  }

  function notifyTimedTextResolution(slot, word, source, evidence) {
    var detail;

    // A repeat caption request must not bake late audio into a row while
    // the viewer is still seeing the fallback. Publish it on the next seek.
    if (typeof slot.tokenIndex !== "number" || slot.tokenIndex < 0 ||
        source === "text-model-provisional" || evidence === "pending" ||
        source === "media" && word && displayedRules.has(slot.tokenIndex) ||
        source === "deterministic" && evidence !== "rule") {
      return;
    }

    try {
      detail = JSON.stringify({
        tokenIndex: slot.tokenIndex,
        word: word,
        source: source,
        evidence: evidence,
        confirmed: source === "context" && hasCompletedAudioDecision(slot.cacheKey),
        temporary: textModelState === "failed" && (source === "deterministic" || source === "context") &&
          !options.whisperFirst,
        videoId: mediaAudio.videoId || currentVideoId(),
        trackId: captionTrackId,
        captionRevision: captionRevision
      });
      root.postMessage({ uncensoredWhisperResolution: detail }, "*");
    } catch (error) {
      return;
    }
  }

  function rememberResolution(token, word, source, evidence, hybridCrossFamily) {
    var key;
    var existing;
    var candidate;

    if (!word || !tokenIsCurrent(token)) {
      return;
    }

    source = source || "unknown";
    evidence = evidence || "none";
    word = rules.formatWordCase(word, token.context);
    key = token.cacheKey;
    existing = resolvedTokens.get(key);
    candidate = { source: source, evidence: evidence, hybridCrossFamily: Boolean(hybridCrossFamily) };

    if (existing) {
      if (resolutionPriority(existing) > resolutionPriority(candidate) ||
          existing.word === word && existing.source === source && existing.evidence === evidence &&
          existing.hybridCrossFamily === candidate.hybridCrossFamily) return;
      existing.word = word;
      existing.source = source;
      existing.evidence = evidence;
      existing.hybridCrossFamily = candidate.hybridCrossFamily;
    } else {
      existing = { tokenIndex: token.tokenIndex, word: word, source: source, evidence: evidence,
        hybridCrossFamily: candidate.hybridCrossFamily };
      resolvedTokens.set(key, existing);
    }
    notifyTimedTextResolution(token, word, source, evidence);
    watchCaptionMutations();
    scheduleVisibleCaptionResolution();
  }

  function tokenIsCurrent(token) {
    return token.navigationGeneration === navigationGeneration &&
      token.captionGeneration === captionGeneration;
  }

  function hasCompletedAudioDecision(key) {
    var decision = audioDecisions.get(key);
    if (!decision) return false;
    // A decoder-skipped acoustic cascade slot must run the decoder if Sound check is turned off.
    if (!options.acousticHead && decision.decoderSkipped) {
      return false;
    }
    // A skipped head can retry once when a worker or Sound check starts again.
    return !options.acousticHead || decision.headConsulted ||
      decision.headAttemptGeneration === headAttemptGeneration;
  }

  // ── Text model (Rules-only & Rules-first skip gate) ──

  function textModelApi() {
    return root.UncensoredTextModel || null;
  }

  function canUseTextModel() {
    return Boolean(textModelApi() && options.rulesEnabled && !options.whisperFirst &&
      textModelState !== "failed" && runtime && runtime.runtime && runtime.runtime.sendMessage);
  }

  // A later failure stops new requests, but doesn't invalidate earlier scores.
  function cachedTextScore(token) {
    return options.rulesEnabled && !options.whisperFirst && textModelApi() && textModelScores.get(token.cacheKey);
  }

  function hasReadyWhisperToken() {
    var ready = false;
    pendingTokens.forEach(function checkReady(token) {
      if (!token.textModelPending) ready = true;
    });
    return ready;
  }

  function textModelFailed(error) {
    textModelState = "failed";
    debugLog("text model unavailable", error && error.message);
    // Release every pending gate, including later slots that have no score yet.
    if (options.rulesEnabled && !options.whisperFirst) {
      rememberTimedTextTokens(captionTokens.filter(function unscored(token) {
        return !textModelScores.has(token.cacheKey);
      }));
    }
  }

  // An evicted host or crashed worker can reject all tabs at once. The
  // worker reloads its own weights, so a current request can retry once.
  function textRequest(type, data) {
    var track = captionTokens;
    var generation = captionGeneration;
    var seek = seekGeneration;
    return bgMessage(type, data).catch(function retryCurrent(error) {
      if (!canUseTextModel() || generation !== captionGeneration ||
          type === "scoreText" && (track !== captionTokens || seek !== seekGeneration)) throw error;
      return bgMessage(type, data);
    });
  }

  function ensureTextModel() {
    if (!canUseTextModel() || textModelState !== "idle") return;
    var generation = captionGeneration;
    textModelState = "loading";
    textRequest("loadTextModel").then(function loaded(result) {
      if (!Number.isInteger(result.win) || result.win < 1) throw new Error("Missing text window size");
      textModelWindow = result.win;
      textModelState = "ready";
      debugLog("text model loaded", { models: result.models, simd: result.simd });
      if (captionTokens.length) scheduleTextModelQueue();
    }).catch(function loadFailed(error) {
      if (generation === captionGeneration && canUseTextModel()) return textModelFailed(error);
      textModelState = "idle";
      if (captionTokens.length) ensureTextModel();
    });
  }

  function preparedTextTrack() {
    if (!textModelPrepared && captionTimeline.length) {
      textModelPrepared = textModelApi().prepareTrack(captionTimeline.map(function textOf(event) { return event.text; }));
    }
    return textModelPrepared && textModelPrepared.blankOffsets.length === captionTokens.length ? textModelPrepared : null;
  }

  function scoreTokenWithTextModel(token) {
    var api = textModelApi();
    var slices = api.slicesAt(textModelWindow, preparedTextTrack(), token.tokenIndex);
    if (!slices) {
      var ctx = api.prepareTrack(token.rawContext || token.context || "");
      slices = api.slicesAt(textModelWindow, ctx, 0);
    }
    return slices ? textRequest("scoreText", slices) : { word: "", p: 0 };
  }

  function applyTextModelDecision(token, score) {
    var api = textModelApi();
    if (!api || !score || !tokenIsCurrent(token)) return false;
    var key = token.cacheKey;
    if (!options.whisperEnabled) {
      var pick = api.decideRulesOnly(score, token.deterministicWord, token.deterministicAmbiguous);
      if (pick) {
        debugLog("text model resolved", JSON.stringify(pick.word), "p=" + score.p.toFixed(2));
        rememberResolution(token, pick.word, "text-model", pick.evidence);
      }
      return Boolean(pick);
    }
    var skip = api.decideRulesFirstSkip(score, token.deterministicWord, token.deterministicAmbiguous);
    if (skip) {
      debugLog("text model skipped whisper", JSON.stringify(skip.word), "p=" + score.p.toFixed(2));
      rememberResolution(token, skip.word, "text-model", skip.evidence);
      var existingPending = pendingTokens.get(key);
      if (existingPending) existingPending.captionGeneration = -1;
      pendingTokens.delete(key);
      compactMediaSegments();
      return true;
    }
    var decision = audioDecisions.get(key);
    if (decision && hasCompletedAudioDecision(key)) {
      applyAudioDecision(token, decision);
      pendingTokens.delete(key);
      compactMediaSegments();
      return false;
    }
    // Provisional Rules-only fallback while waiting for Whisper (or if Whisper fails,
    // audio is off, or the viewer already passed the slot); priority 0 lets Whisper replace it.
    var provisional = api.decideRulesOnly(score, token.deterministicWord, token.deterministicAmbiguous);
    if (provisional) {
      rememberResolution(token, provisional.word, "text-model-provisional", provisional.evidence);
    }
    var pending = pendingTokens.get(key);
    if (pending) pending.textModelPending = false;
    if (pendingTokens.size && hasReadyWhisperToken()) {
      preloadWhisper();
      scheduleWhisperQueue();
    }
    return false;
  }

  function nextUnscoredTextToken() {
    var playhead = contentTiming().playhead;
    var bestUpcoming = null;
    var bestEarlier = null;
    for (var i = 0; i < captionTokens.length; i += 1) {
      var token = captionTokens[i];
      if (!tokenIsCurrent(token) || textModelScores.has(token.cacheKey)) continue;
      // A seek can land late in a long cue while its blank is still on screen.
      if (!tokenPassed(token, playhead)) {
        if (!bestUpcoming || token.timeSeconds < bestUpcoming.timeSeconds) bestUpcoming = token;
      } else if (!bestEarlier || token.timeSeconds < bestEarlier.timeSeconds) {
        bestEarlier = token;
      }
    }
    return bestUpcoming || bestEarlier;
  }

  function scheduleTextModelQueue() {
    if (textModelQueueScheduled || !canUseTextModel() || textModelState !== "ready") return;
    textModelQueueScheduled = true;
    processTextModelQueue();
  }

  // At most one outstanding score per tab. Recheck the playhead after each
  // round trip so seeks do not wait for a backlog of obsolete windows.
  async function processTextModelQueue() {
    try {
      while (canUseTextModel() && textModelState === "ready") {
        var token = nextUnscoredTextToken();
        if (!token) break;
        var track = captionTokens;
        var generation = captionGeneration;
        var seek = seekGeneration;
        try {
          var score = await scoreTokenWithTextModel(token);
          if (!Number.isFinite(score.p)) throw new Error("Invalid text score");
        } catch (error) {
          if (track !== captionTokens || generation !== captionGeneration || seek !== seekGeneration) continue;
          textModelFailed(error);
          break;
        }
        if (track !== captionTokens || generation !== captionGeneration || seek !== seekGeneration) continue;
        textModelScores.set(token.cacheKey, score);
        applyTextModelDecision(token, score);
      }
    } finally {
      textModelQueueScheduled = false;
    }
  }

  // "Rules first" leaves high-confidence text fills to the text model (or unambiguous
  // rules if unavailable); "Whisper first" checks every slot and lets audio replace it.
  function preferDeterministicRule(token) {
    var score = cachedTextScore(token);
    if (score) {
      return Boolean(textModelApi().decideRulesFirstSkip(score, token.deterministicWord, token.deterministicAmbiguous));
    }
    if (canUseTextModel()) return false;
    return options.rulesEnabled && !options.whisperFirst && token.deterministicWord && !token.deterministicAmbiguous;
  }

  function shouldResolveWithWhisper(token) {
    var key = token.cacheKey;
    if (!options.whisperEnabled || failedTokens.has(key) || hasCompletedAudioDecision(key)) return false;
    return !preferDeterministicRule(token);
  }

  function markWhisperFailed(token) {
    if (tokenIsCurrent(token)) failedTokens.add(token.cacheKey);
  }

  function resolveGroupFromMedia(group) {
    var retained = retryAudio.get(group[0].cacheKey);
    var timing = contentTiming();
    var startTime = retained ? retained.startTime : tokenWindow(group[0], timing).startTime;
    var pcm = retained ? retained.pcm : readMediaWindow(startTime, tokenWindow(group[group.length - 1], timing).endTime);
    var acousticHead = options.acousticHead;
    var textAssisted = false;

    if (!pcm) return Promise.reject(new Error("Incomplete decoded media audio"));
    debugLog("whisper window", {
      tokens: group.map(function tokenIndex(token) { return token.tokenIndex; }),
      time: mediaTimestamp(startTime)
    });
    return whisperTranscribe(pcm, candidatesForToken(), "", {
      acousticHead: acousticHead,
      slots: group.map(function slot(token) {
        var textScore = acousticHead && cachedTextScore(token);
        var textProbs = textScore && textScore.probs ? Array.from(textScore.probs) : undefined;
        textAssisted = textAssisted || Boolean(textProbs);
        return {
          tokenIndex: token.tokenIndex,
          time: token.timeSeconds - startTime,
          prefix: (token.precedingWords || []).filter(function inWindow(word) { return word.time >= startTime; }),
          nextWord: token.nextWord,
          textProbs: textProbs,
          hybridRuleWord: options.rulesEnabled && (token.deterministicWord || token.contextWord) || "",
          hybridRuleSource: token.contextWord ? "context" : "deterministic"
        };
      })
    }, function canRetryGroup() {
      return group.every(tokenIsCurrent) && options.whisperEnabled && options.audioEnabled;
    }).then(function resolvedDecisions(result) {
      if (result.workerId && result.workerId !== whisperWorkerId) {
        if (whisperWorkerId) headAttemptGeneration += 1;
        whisperWorkerId = result.workerId;
      }
      if (result.inferenceMs) {
        bgMessage("recordSpeed", { seconds: result.inferenceMs / 1000, slots: group.length }).catch(function ignoreStorageError() {});
      }
      return group.map(function resolution(token, index) {
        var decision = result.decisions[index] || {};

        debugLog("whisper decision", Object.assign({ token: token.tokenIndex, word: decision.word || "",
          evidence: decision.evidence }, decision.head ? { head: decision.head.word + " " + decision.head.p.toFixed(2) } : {},
          decision.decoderWord !== undefined ? { decoder: decision.decoderWord } : {}));
        var decoderSkipped = decision.decoderWord === undefined && /^acoustic-(head|fusion)$/.test(decision.evidence);
        return { word: decision.word, evidence: decision.evidence, decoderWord: decision.decoderWord,
          decoderSkipped: decoderSkipped, textAssisted: textAssisted,
          retryWindow: decoderSkipped || textAssisted ? { pcm: pcm, startTime: startTime } : null,
          headConsulted: decoderSkipped || Boolean(decision.head),
          headAttemptGeneration: acousticHead ? headAttemptGeneration : undefined };
      });
    });
  }

  function applyAudioDecision(token, decision, supersedesDecision) {
    if (!options.whisperEnabled) return;
    var ruleWord = options.rulesEnabled && (token.deterministicWord || token.contextWord);
    var useDecoder = !options.acousticHead && decision.decoderWord !== undefined;
    var audioWord = decision.evidence === "rule" || !options.acousticHead && decision.decoderSkipped
      ? "" : useDecoder ? decision.decoderWord : decision.word;
    if (supersedesDecision) {
      var key = token.cacheKey;
      var previous = resolvedTokens.get(key);
      // An earlier abstention can leave a final text fallback. Recompute it
      // only if the new worker also abstains, so it cannot outrank fresh audio.
      if (previous && (previous.source === "media" || previous.source === "text-model")) resolvedTokens.delete(key);
    }
    if (audioWord) {
      rememberResolution(token, audioWord, "media",
        useDecoder ? "candidate-score" : decision.evidence, Boolean(ruleWord));
    } else if (cachedTextScore(token)) {
      var textFallback = textModelApi().decideRulesOnly(
        textModelScores.get(token.cacheKey), token.deterministicWord, token.deterministicAmbiguous
      );
      if (textFallback) rememberResolution(token, textFallback.word, "text-model", textFallback.evidence);
      else if (supersedesDecision) notifyTimedTextResolution(token, "", "media", "none");
    } else if (ruleWord) {
      rememberResolution(token, ruleWord, token.contextWord ? "context" : "deterministic", "rule");
    } else if (supersedesDecision) {
      notifyTimedTextResolution(token, "", "media", "none");
    }
    return audioWord;
  }

  function contextWordForToken(token) {
    var result;

    if (token.deterministicWord) return "";

    result = rules.applyDeterministicRules(token.context);
    return result.replacements && result.replacements.length === 1
      ? result.replacements[0].word
      : "";
  }

  function playingAd(video) {
    return Boolean(video && video.closest && video.closest(".ad-showing, .ad-interrupting"));
  }

  function sameInterruptedMedia(video) {
    return interruptedSource !== null && (!video.currentSrc || interruptedSource === video.currentSrc);
  }

  function interruptClock(video) {
    interruptedSource = video.currentSrc || "";
    resumeTime = null;
  }

  function contentTiming(prefetch) {
    var video = findVideo();
    if (playingAd(video)) {
      interruptClock(video);
    } else if (prefetch && video && sameInterruptedMedia(video) && Number.isFinite(video.currentTime) &&
        earlyAudioRelevant(prefetch, video.currentTime * 1000, 0)) {
      // Before captions there are no playback listeners. Sample the player
      // only with packets that could still belong at this position. An old
      // clock at 500 s must not expire a new video's opening packets.
      // Wait out the slot grace period so one burst of packets in a
      // short gap between ads cannot confirm the ad's moving clock.
      if (clockAdvanced(video, SLOT_GRACE_SECONDS)) recordContentTime(video);
    }
    if (!video || sameInterruptedMedia(video)) return { playhead: lastContentTime };
    return { playhead: Number.isFinite(video.currentTime) ? video.currentTime : 0, duration: video.duration };
  }

  function clockAdvanced(video, minimum) {
    if (resumeTime === null || video.currentTime < resumeTime) resumeTime = video.currentTime;
    return video.currentTime - resumeTime > minimum;
  }

  function recordContentTime(video) {
    lastContentTime = video.currentTime;
    lastContentSource = video.currentSrc || "";
    if (interruptedSource === null) return;
    interruptedSource = null;
    resumeTime = null;
    if (!tokenMetadataKnown) return;
    scheduleVisibleCaptionResolution();
    scheduleWhisperQueue();
  }

  function contentPlayback(event) {
    var video = observedVideo;
    if (!video || !Number.isFinite(video.currentTime)) return;
    if (playingAd(video)) {
      interruptClock(video);
      return;
    }
    // The main source can start before the ad class clears. In that case
    // there is no second playing event. Two advancing samples distinguish
    // playback from a stale end time between ads.
    if (event && event.type === "timeupdate" && sameInterruptedMedia(video) && !clockAdvanced(video, 0)) return;
    recordContentTime(video);
  }

  // Slots the viewer has already passed are not scored and their audio is released;
  // they stay pending so seeking back makes them eligible again.
  function tokenPassed(token, playhead) {
    // A rolling cue may still be visible on a late seek. Bound bogus durations
    // so an old cue can't hold an entire video's audio or starve new slots.
    return token.timeSeconds < playhead - SLOT_GRACE_SECONDS &&
      !(token.cueEnd > playhead && token.timeSeconds + MAX_CUE_TAIL_SECONDS > playhead);
  }

  // Audio is needed for the 30 s before an unresolved upcoming slot, so it can share
  // a window with earlier slots.
  function tokenNeedsAudio(token, startTime, endTime, timing) {
    var window = tokenWindow(token, timing);
    return shouldResolveWithWhisper(token) && !tokenPassed(token, timing.playhead) &&
      endTime > window.endTime - WINDOW_SECONDS && startTime < window.endTime;
  }

  // Score the next slot the viewer will see first so its word is ready before the
  // caption is drawn. Later slots join its window while the window stays within
  // Whisper's 30 s and their audio is already decoded.
  function nextResolvableMediaGroup() {
    var timing = contentTiming();
    var ordered = pendingTokenValues().filter(function resolvable(token) {
      var window = tokenWindow(token, timing);
      return shouldResolveWithWhisper(token) && !token.resolving && !token.textModelPending && !tokenPassed(token, timing.playhead) &&
        (retryAudio.has(token.cacheKey) || mediaSegmentsForRange(window.startTime, window.endTime).length);
    }).sort(function upcomingFirst(left, right) {
      return left.timeSeconds - right.timeSeconds;
    });
    if (!ordered.length) return null;
    var retained = retryAudio.get(ordered[0].cacheKey);
    if (retained) return ordered.filter(function sameWindow(token) {
      var retry = retryAudio.get(token.cacheKey);
      return retry && retry.pcm === retained.pcm;
    });
    var startTime = tokenWindow(ordered[0], timing).startTime;
    var group = [];

    ordered.some(function addToWindow(token) {
      var endTime = tokenWindow(token, timing).endTime;
      if (group.length && (endTime > startTime + WINDOW_SECONDS || !mediaSegmentsForRange(startTime, endTime).length)) {
        return true;
      }
      group.push(token);
      return false;
    });
    return group.length ? group : null;
  }

  function compactPendingTokens() {
    pendingTokens.forEach(function deleteResolvedToken(token, key) {
      if (hasCompletedAudioDecision(key) || failedTokens.has(key)) pendingTokens.delete(key);
    });
    compactMediaSegments();
  }

  function segmentNeeded(startTime, endTime, timing) {
    var needed = false;

    pendingTokens.forEach(function findCoveredToken(token) {
      if (!needed && tokenNeedsAudio(token, startTime, endTime, timing)) needed = true;
    });

    return needed;
  }

  function compactMediaSegments() {
    if (!mediaAudio.segments.length) return;
    var timing = contentTiming();
    mediaAudio.segments.sort(function sortSegments(left, right) {
      return left.startTime - right.startTime;
    });
    mediaAudio.segments = mediaAudio.segments.filter(function keep(segment) {
      return segmentNeeded(segment.startTime, segment.endTime, timing);
    });
  }

  function scheduleWhisperQueue() {
    if (whisperQueueScheduled) return;

    whisperQueueScheduled = true;
    root.setTimeout(processWhisperQueue, 0);
  }

  function processWhisperQueue() {
    var group;

    whisperQueueScheduled = false;
    if (!options.whisperEnabled || !options.audioEnabled ||
        !(mediaAudio.segments.length || retryAudio.size) || !pendingTokens.size || whisperBusy) {
      return;
    }

    group = nextResolvableMediaGroup();
    if (!group) {
      compactPendingTokens();
      return;
    }

    group.forEach(function markResolving(token) { token.resolving = true; });
    whisperBusy = true;
    var attemptGeneration = headAttemptGeneration;
    resolveGroupFromMedia(group).then(function applyMediaResolutions(decisions) {
      group.forEach(function applyResolution(token, index) {
        if (!tokenIsCurrent(token)) return;
        var decision = decisions[index];
        var key = token.cacheKey;
        var previous = audioDecisions.get(key);
        // A head-only cascade hit has no decoder answer. Toggling Sound
        // check off supplies that missing half without replacing the hit.
        if (!options.acousticHead && previous && previous.decoderSkipped) {
          previous.decoderWord = decision.evidence === "rule" ? "" : decision.word || "";
          previous.decoderSkipped = false;
          decision = previous;
        }
        if (!decision.textAssisted) retryAudio.delete(key);
        if (decision.retryWindow) {
          retryAudio.set(key, Object.assign({ time: token.timeSeconds }, decision.retryWindow));
          delete decision.retryWindow;
        }
        audioDecisions.set(key, decision);
        var audioWord = applyAudioDecision(token, decision, Boolean(previous));
        if (audioWord) {
          // Positive lead: the word was ready before its caption could be displayed.
          debugLog("whisper resolved", JSON.stringify(audioWord),
            "lead " + (token.timeSeconds - contentTiming().playhead).toFixed(1) + "s");
        }
      });
      // Each window shares a 30-second mono buffer. Bound memory to the 12 nearest windows.
      var playhead = contentTiming().playhead;
      var windows = new Set();
      Array.from(retryAudio).sort(function nearest(left, right) {
        return Math.abs(left[1].time - playhead) - Math.abs(right[1].time - playhead);
      }).forEach(function capRetryAudio(entry) {
        if (windows.size < 12 || windows.has(entry[1].pcm)) windows.add(entry[1].pcm);
        else retryAudio.delete(entry[0]);
      });
      if (attemptGeneration !== headAttemptGeneration) rememberTimedTextTokens(captionTokens);
    }).catch(function logMediaResolutionError(error) {
      debugLog("media window unresolved", {
        tokens: group.map(function tokenIndex(token) { return token.tokenIndex; }),
        error: error && (error.message || String(error))
      });

      if (!error || !error.cancelled) group.forEach(markWhisperFailed);
    }).finally(function clearMediaResolving() {
      whisperBusy = false;
      group.forEach(function clearResolving(token) { token.resolving = false; });
      compactPendingTokens();
      scheduleWhisperQueue();
    });
  }

  function rememberTimedTextTokens(tokens) {
    var useText = canUseTextModel();
    var needsTextScoring = false;

    if (!tokens || !tokens.length) {
      compactMediaSegments();
      return;
    }

    tokens.forEach(function addPendingToken(token) {
      var key = token.cacheKey;
      var decision = audioDecisions.get(key);
      var pending = pendingTokens.get(key);
      var textScore = cachedTextScore(token);

      token.navigationGeneration = navigationGeneration;
      token.captionGeneration = captionGeneration;
      token.contextWord = options.rulesEnabled ? contextWordForToken(token) : "";

      if (useText || textScore) {
        if (textScore) {
          applyTextModelDecision(token, textScore);
        } else {
          needsTextScoring = true;
        }
      } else if (decision && options.whisperEnabled && !preferDeterministicRule(token)) {
        applyAudioDecision(token, decision);
      } else if (options.rulesEnabled && token.deterministicWord && (!options.whisperEnabled || !token.deterministicAmbiguous)) {
        rememberResolution(token, token.deterministicWord, "deterministic", textModelState === "failed" ? "rule" : undefined);
      } else if (token.contextWord) {
        rememberResolution(token, token.contextWord, "context", options.whisperEnabled ? "pending" : "rule");
      }

      if (!shouldResolveWithWhisper(token)) {
        if (pending) pending.captionGeneration = -1;
        pendingTokens.delete(key);
      } else if (pending) {
        Object.assign(pending, token, { textModelPending: Boolean(useText && !textScore) });
      } else {
        pendingTokens.set(key, Object.assign({}, token, {
          resolving: false,
          textModelPending: Boolean(useText && !textScore)
        }));
      }
    });

    if (useText && needsTextScoring) {
      ensureTextModel();
      if (textModelState === "ready") scheduleTextModelQueue();
    }
    if (options.whisperEnabled && pendingTokens.size && hasReadyWhisperToken()) {
      preloadWhisper();
      scheduleWhisperQueue();
    }
    if (pendingTokens.size || useText && needsTextScoring) watchCaptionMutations();
  }

  // A same-track refresh can move or rewrite slots; pending and in-flight work for slots that
  // are gone must not publish under a token index that now names different text.
  function retireChangedTokens(tokens) {
    var keys = new Set(tokens.map(function keyForToken(token) { return token.cacheKey; }));

    pendingTokens.forEach(function retire(token, key) {
      if (keys.has(key)) return;
      token.captionGeneration = -1;
      pendingTokens.delete(key);
    });
    [resolvedTokens, audioDecisions, failedTokens, textModelScores, retryAudio].forEach(function pruneCache(cache) {
      for (var key of cache.keys()) {
        if (!keys.has(key)) cache.delete(key);
      }
    });
  }

  function rememberTimedTextData(data, trackId, videoId) {
    var trackChanged;

    if (!syncVideo(videoId)) return;
    data = data || { tokens: [], timeline: [] };
    tokenMetadataKnown = true;
    trackId = trackId || "";
    trackChanged = captionTrackId !== trackId;
    var timeline = data.timeline || [];
    var cueEnds = new Map();
    timeline.forEach(function noteEnd(event) {
      if (event.tokenCount) cueEnds.set(event.eventIndex, event.endTime);
    });
    captionTokens = (data.tokens || []).map(function copyCaptionToken(token) {
      return Object.assign({}, token, { cacheKey: tokenCacheKey(token), cueEnd: cueEnds.get(token.eventIndex) });
    });

    var contextChanged = textModelApi() && (timeline.length !== captionTimeline.length || timeline.some(function changed(event, index) {
      return event.text !== captionTimeline[index].text;
    }));
    if (trackChanged || contextChanged) {
      textModelPrepared = null;
      textModelScores.clear();
    }
    if (trackChanged) {
      captionTrackId = trackId;
      captionGeneration += 1;
      pendingTokens.clear();
      resolvedTokens.clear();
      audioDecisions.clear();
      failedTokens.clear();
      retryAudio.clear();
      // The observer can patch the new row before its track notification.
      // Keep the original marker on any surviving DOM node for remapping.
      lastPatchedCaptionText = "";
    } else {
      retireChangedTokens(captionTokens);
      if (contextChanged && options.rulesEnabled && !options.whisperFirst) {
        audioDecisions.forEach(function discardContextScore(decision, key) {
          if (decision.textAssisted) audioDecisions.delete(key);
        });
        pendingTokens.forEach(function retireAudioRequest(token, key) {
          if (!token.resolving) return;
          token.captionGeneration = -1;
          pendingTokens.delete(key);
        });
      }
    }
    if (trackChanged || contextChanged || data.captionRevision !== captionRevision) {
      if (textModelState === "failed") textModelState = "idle";
      displayedRules.clear();
      captionRevision = data.captionRevision;
      resolvedTokens.clear(); // Republish still-valid resolutions to the page for this body.
      lastPatchedCaptionText = "";
    }
    captionTimeline = timeline;
    rememberTimedTextTokens(captionTokens);
    var buffered = earlyAudio;
    earlyAudio = [];
    if (pendingTokens.size && buffered.length) {
      var playheadMs = contentTiming().playhead * 1000;
      var tail = SLOT_GRACE_SECONDS;
      pendingTokens.forEach(function noteVisibleSlot(token) {
        if (!tokenPassed(token, playheadMs / 1000)) tail = Math.max(tail, playheadMs / 1000 - token.timeSeconds);
      });
      buffered.forEach(function replay(segment) {
        if (earlyAudioRelevant(segment, playheadMs, tail)) setSabrAudioData(segment);
      });
    }
    if (pendingTokens.size || resolvedTokens.size || canUseTextModel() && captionTokens.length) {
      watchVideoSeeks();
      scheduleVisibleCaptionResolution();
    } else {
      stopCaptionWatching();
    }
  }

  function captionSegments() {
    var segments = Array.prototype.slice.call(root.document.querySelectorAll(".ytp-caption-segment"));
    if (!segments.length) {
      segments = Array.prototype.slice.call(root.document.querySelectorAll(".caption-window span, .caption-visual-line span"));
    }

    return segments.filter(function keepLeafSegment(segment) {
      return !segments.some(function hasParentSegment(candidate) {
        return candidate !== segment && candidate.contains(segment);
      });
    });
  }

  function captionSnapshot(segments, useOriginal) {
    var fullText = "";
    var entries = [];

    segments.forEach(function addSegment(segment) {
      var visible = segment.textContent || "";
      var previous = useOriginal && renderedCaptions.get(segment);
      if (previous && previous.visible !== visible) {
        renderedCaptions.delete(segment);
        previous = null;
      }
      var text = previous ? previous.original : visible;

      // Do not insert a synthetic word boundary between the two underscores.
      if (fullText && text && !(fullText.endsWith("_") && text.startsWith("_"))) fullText += " ";

      entries.push({
        segment: segment,
        visible: visible,
        text: text
      });
      fullText += text;
    });

    return {
      text: fullText,
      entries: entries
    };
  }

  function captionWords(text) {
    return normalizeContext(text.replace(CENSORED_TOKEN_GLOBAL_REGEX, " [__] ")).split(/\s+/).filter(Boolean);
  }

  function nearbyTimelineWords(playhead) {
    var nearestIndex = -1;
    var lastNearestIndex = -1;
    var nearestDistance = Infinity;

    captionTimeline.forEach(function findNearestEvent(event, index) {
      var distance = playhead < event.startTime
        ? event.startTime - playhead
        : playhead > event.endTime ? playhead - event.endTime : 0;
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearestIndex = index;
        lastNearestIndex = index;
      } else if (distance === 0) {
        // A long opening cue can overlap many newer rolling rows.
        lastNearestIndex = index;
      }
    });
    if (nearestIndex < 0) return [];

    return captionTimeline.slice(
      Math.max(0, nearestIndex - TIMELINE_EVENT_RADIUS),
      lastNearestIndex + TIMELINE_EVENT_RADIUS + 1
    ).filter(function nearPlayhead(event) {
      return event.endTime >= playhead - TIMELINE_TIME_RADIUS_SECONDS &&
        event.startTime <= playhead + TIMELINE_TIME_RADIUS_SECONDS;
    }).reduce(function flattenEvents(words, event) {
      var eventTokenIndex = 0;
      var markers;
      captionWords(event.text).forEach(function appendWord(word) {
        if (!markers && word === rules.CENSORED_TOKEN) markers = event.text.matchAll(CENSORED_TOKEN_GLOBAL_REGEX);
        var marker = word === rules.CENSORED_TOKEN && markers.next().value;
        var suffix = marker && event.text.slice(marker.index + marker[0].length).match(/^[a-z0-9']+/i);
        words.push({
          word: word,
          suffix: suffix && suffix[0].toLowerCase(),
          active: event.startTime <= playhead && playhead < event.endTime,
          tokenIndex: word === rules.CENSORED_TOKEN ? event.firstTokenIndex + eventTokenIndex++ : -1
        });
      });
      return words;
    }, []);
  }

  function visibleTokenMapping(text) {
    var visibleWords = captionWords(text);
    if (!visibleWords.includes(rules.CENSORED_TOKEN)) return null;
    // Protect buffered audio while the clock is uncertain, but always match
    // visible content against the current frame, never an earlier occurrence.
    var video = findVideo();
    if (playingAd(video)) {
      interruptClock(video);
      return null;
    }
    var timelineWords = nearbyTimelineWords(video && Number.isFinite(video.currentTime) ? video.currentTime : 0);
    var matches = new Map();
    var activeMatches = new Map();
    var start;

    for (start = 0; start + visibleWords.length <= timelineWords.length; start += 1) {
      var mapping = [];
      var anchors = 0;
      var active = true;
      var visibleSlot = 0;
      var cursor = start;
      var valid = visibleWords.every(function wordMatches(visibleWord) {
        var timelineWord = timelineWords[cursor++];
        if (!timelineWord) return false;
        var resolution;
        active = active && timelineWord.active;

        if (timelineWord.word !== rules.CENSORED_TOKEN) {
          if (timelineWord.word === visibleWord) anchors += 1;
          return timelineWord.word === visibleWord;
        }
        if (visibleWord === rules.CENSORED_TOKEN) {
          mapping[visibleSlot++] = timelineWord.tokenIndex;
          return true;
        }
        resolution = resolutionForTokenIndex(timelineWord.tokenIndex);
        if (!resolution || !resolutionEnabled(resolution)) return false;
        var resolved = normalizeContext(resolution.word);
        if (resolved === visibleWord) return true;
        // The raw timeline splits "[__]'s" at the marker. When the XHR
        // already supplied its word, "word's" occupies one visible position.
        if (timelineWord.suffix && resolved + timelineWord.suffix === visibleWord &&
            timelineWords[cursor] && timelineWords[cursor].word === timelineWord.suffix) {
          cursor++;
          return true;
        }
        return false;
      });

      if (valid && mapping.length) {
        var key = mapping.join(",");
        if (anchors) matches.set(key, mapping);
        if (active) activeMatches.set(key, mapping);
      }
    }
    var candidates = activeMatches.size ? activeMatches : matches;
    if (candidates.size === 1) return candidates.values().next().value;
    if (activeMatches.size < 2) return null;

    // Overlapping rows can repeat the visible phrase. A final text answer
    // can skip speech entirely. Never use a provisional or unconfirmed rule.
    function finalWord(index) {
      var answer = resolutionForTokenIndex(index);
      return answer && (answer.source === "media" || answer.source === "text-model") &&
        resolutionEnabled(answer) && answer.word;
    }
    var alternatives = Array.from(activeMatches.values());
    return alternatives[0].map(function agreedSlot(index, ordinal) {
      var word = finalWord(index);
      return word && alternatives.every(function sameWord(candidate) {
        return finalWord(candidate[ordinal]) === word;
      }) ? index : undefined;
    });
  }

  function markerVisible(entries, anchor) {
    if (root.document.hidden) return false;
    for (var entry of entries) {
      if (anchor < entry.text.length) {
        return !entry.segment.checkVisibility ||
          entry.segment.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      }
      anchor -= entry.text.length;
    }
    return false;
  }

  function applyResolvedVisibleTimeline(visibleFrame) {
    var segments = captionSegments();
    if (!options.rulesEnabled && !options.whisperEnabled) return false;
    var snapshot = captionSnapshot(segments, true);
    var mapping = visibleTokenMapping(snapshot.text);
    // During a seek or a rolling-row update, only part of the old cue
    // may still exist. Restoring those fragments can expose half a blank.
    if (!mapping) return false;
    var parts = snapshot.entries.map(function original(entry) { return entry.text; });
    var rendered = root.UncensoredTimedText.replaceSegmentTokens(parts, function wordAt(ordinal, marker, anchor) {
      var index = mapping[ordinal];
      if (index === undefined) return undefined;
      var resolution = resolutionForTokenIndex(index);
      if (!resolution || !resolutionEnabled(resolution)) return undefined;
      // The audio cache can keep improving. Do not change a rule word already
      // shown in this playback, even when YouTube rebuilds the rolling rows.
      if (visibleFrame && options.whisperFirst && options.whisperEnabled && !displayedRules.has(index) &&
          (resolution.source === "deterministic" || resolution.source === "context") &&
          markerVisible(snapshot.entries, anchor)) {
        displayedRules.set(index, Object.assign({}, resolution));
      }
      return resolution.word;
    });
    var changed = false;
    snapshot.entries.forEach(function render(entry, index) {
      var text = rendered[index];
      if (text === entry.text) renderedCaptions.delete(entry.segment);
      else renderedCaptions.set(entry.segment, { original: entry.text, visible: text });
      if (text === entry.visible) return;
      entry.segment.textContent = text;
      changed = true;
    });
    if (changed) lastPatchedCaptionText = captionSnapshot(segments).text;
    return changed;
  }

  function scheduleVisibleCaptionResolution() {
    var generation = seekGeneration;

    if (visibleResolutionScheduled) {
      return;
    }

    visibleResolutionScheduled = true;
    function resolveVisibleSoon() {
      visibleResolutionScheduled = false;
      if (generation !== seekGeneration) {
        scheduleVisibleCaptionResolution();
        return;
      }
      applyResolvedVisibleTimeline(true);
    }

    root.requestAnimationFrame(resolveVisibleSoon);
  }

  function mutationNodeIsCaptionRelated(node) {
    var element = node && node.nodeType === 3 ? node.parentElement : node;
    return Boolean(element && element.closest && element.closest(CAPTION_MUTATION_SELECTOR));
  }

  function mutationIsCaptionRelated(mutation) {
    var nodes = mutation.addedNodes || [];
    var index;

    if (mutationNodeIsCaptionRelated(mutation.target)) {
      return true;
    }
    for (index = 0; index < nodes.length; index += 1) {
      if (mutationNodeIsCaptionRelated(nodes[index])) {
        return true;
      }
    }
    return false;
  }

  function watchCaptionMutations() {
    var target = root.document.querySelector("#movie_player, .html5-video-player");

    watchVideoSeeks();
    if (!target || captionObserver && captionObserverTarget === target) {
      return;
    }
    if (captionObserver) captionObserver.disconnect();
    if (playerClassObserver) playerClassObserver.disconnect();
    // Observe the player alone. Watching attributes on every caption and
    // control in its subtree would put this on the hot path for animations.
    playerClassObserver = new root.MutationObserver(function playerChanged() {
      if (playingAd(observedVideo)) {
        interruptClock(observedVideo);
      } else if (interruptedSource !== null) {
        scheduleVisibleCaptionResolution();
        scheduleWhisperQueue();
      }
    });
    playerClassObserver.observe(target, { attributeFilter: ["class"] });

    captionObserver = new root.MutationObserver(function captionsChanged(mutations) {
      var captionText;

      if (!resolvedTokens.size || !Array.prototype.some.call(mutations || [], mutationIsCaptionRelated)) {
        return;
      }

      captionText = captionSnapshot(captionSegments()).text;
      if (captionText === lastPatchedCaptionText) {
        lastPatchedCaptionText = "";
        return;
      }
      // Patch a freshly rendered cue before it paints; throttled frames (hidden or background
      // windows) would otherwise show [__] for up to a second. Our own write is skipped above.
      // In Whisper first, check again at the frame boundary before pinning a
      // provisional rule. Audio may finish between this mutation and paint.
      if (!applyResolvedVisibleTimeline() || options.whisperFirst) scheduleVisibleCaptionResolution();
    });
    captionObserver.observe(target, {
      childList: true,
      characterData: true,
      subtree: true
    });
    captionObserverTarget = target;
  }

  function stopCaptionWatching() {
    if (captionObserver) captionObserver.disconnect();
    if (playerClassObserver) playerClassObserver.disconnect();
    playerClassObserver = null;
    captionObserver = null;
    captionObserverTarget = null;
    unwatchVideo();
  }

  function unwatchVideo() {
    if (observedVideo) {
      observedVideo.removeEventListener("seeking", captionSeekStarted);
      observedVideo.removeEventListener("seeked", captionSeekFinished);
      observedVideo.removeEventListener("loadedmetadata", contentPlayback);
      observedVideo.removeEventListener("playing", contentPlayback);
      observedVideo.removeEventListener("timeupdate", contentPlayback);
    }
    observedVideo = null;
  }

  function watchVideoSeeks() {
    var video = findVideo();

    if (!video || video === observedVideo) return;
    unwatchVideo();
    observedVideo = video;
    observedVideo.addEventListener("seeking", captionSeekStarted);
    observedVideo.addEventListener("seeked", captionSeekFinished);
    observedVideo.addEventListener("loadedmetadata", contentPlayback);
    observedVideo.addEventListener("playing", contentPlayback);
    observedVideo.addEventListener("timeupdate", contentPlayback);
  }

  function captionSeekStarted() {
    // An ad can seek its own media. A seek on the content source still
    // counts even if it immediately triggers a mid-roll.
    if (playingAd(observedVideo) && lastContentSource && observedVideo.currentSrc &&
        observedVideo.currentSrc !== lastContentSource) {
      interruptClock(observedVideo);
      return;
    }
    seekGeneration += 1;
    lastContentTime = 0;
    lastPatchedCaptionText = "";
    displayedRules.forEach(function releaseShownRule(shown, index) {
      displayedRules.delete(index);
      var answer = resolutionForTokenIndex(index);
      if (answer && answer.source === "media") {
        notifyTimedTextResolution(answer, answer.word, answer.source, answer.evidence);
      }
    });
    scheduleVisibleCaptionResolution();
    scheduleWhisperQueue();
  }

  function captionSeekFinished() {
    contentPlayback();
    if (textModelState === "failed" && options.rulesEnabled && !options.whisperFirst) {
      textModelState = "idle";
      resolvedTokens.forEach(function dropTemporaryRule(answer, key) {
        if (answer.source === "deterministic" || answer.source === "context") resolvedTokens.delete(key);
      });
      rememberTimedTextTokens(captionTokens);
    }
    scheduleVisibleCaptionResolution();
    scheduleWhisperQueue();
  }

  var exports = Object.freeze({
    setSabrAudioData: setSabrAudioData,
    setOptions: function setOptions(nextOptions, data, trackId) {
      var previousRulesEnabled = options.rulesEnabled;
      var previousWhisperEnabled = options.whisperEnabled;
      var previousWhisperFirst = options.whisperFirst;
      var previousAcousticHead = options.acousticHead;
      var previousTextAudio = previousRulesEnabled && previousWhisperEnabled && !previousWhisperFirst;

      nextOptions = nextOptions || {};
      if (!syncVideo(nextOptions.videoId)) return;
      options.rulesEnabled = nextOptions.rulesEnabled !== false;
      options.whisperEnabled = nextOptions.whisperEnabled !== false;
      options.whisperFirst = nextOptions.whisperFirst === true;
      options.audioEnabled = nextOptions.audioEnabled !== false;
      options.acousticHead = nextOptions.acousticHead !== false;
      if (options.whisperEnabled && options.acousticHead && (!previousWhisperEnabled || !previousAcousticHead)) {
        headAttemptGeneration += 1;
      }
      var changed = previousRulesEnabled !== options.rulesEnabled || previousWhisperEnabled !== options.whisperEnabled ||
        previousWhisperFirst !== options.whisperFirst || previousAcousticHead !== options.acousticHead;
      if (changed) {
        if (textModelState === "failed") textModelState = "idle";
        displayedRules.clear();
        captionGeneration += 1;
        pendingTokens.clear();
        failedTokens.clear();
        resolvedTokens.clear();
        if (previousTextAudio !== (options.rulesEnabled && options.whisperEnabled && !options.whisperFirst) && textModelApi()) {
          audioDecisions.forEach(function discardModeScore(decision, key) {
            if (decision.textAssisted || decision.headConsulted) audioDecisions.delete(key);
          });
        }
        scheduleVisibleCaptionResolution();
      }
      if (data) rememberTimedTextData(data, trackId, nextOptions.videoId);
      else if (changed && tokenMetadataKnown) rememberTimedTextTokens(captionTokens);
      if (!options.whisperEnabled || !options.audioEnabled || tokenMetadataKnown && !pendingTokens.size) {
        earlyAudio = [];
        mediaAudio.segments = [];
        closeAudioContext();
      } else if (pendingTokens.size && hasReadyWhisperToken()) {
        preloadWhisper();
        scheduleWhisperQueue();
      }
      if (resolvedTokens.size || options.whisperEnabled && pendingTokens.size || canUseTextModel() && captionTokens.length) {
        watchCaptionMutations();
      } else {
        stopCaptionWatching();
      }
    },
    rememberTimedTextData: rememberTimedTextData,
    pendingTokenValues: pendingTokenValues,
    mediaAudio: mediaAudio
  });

  root.UncensoredAudioInference = exports;
  root.addEventListener("visibilitychange", function tabVisibilityChanged() {
    if (!root.document.hidden && options.whisperFirst && resolvedTokens.size) scheduleVisibleCaptionResolution();
  });
  root.addEventListener("yt-navigate-finish", function navigationFinished() {
    syncVideo(currentVideoId());
    if (pendingTokens.size || resolvedTokens.size) {
      watchCaptionMutations();
      scheduleVisibleCaptionResolution();
      scheduleWhisperQueue();
    }
  });
  if (typeof module === "object" && module.exports) {
    module.exports = exports;
  }
})();
