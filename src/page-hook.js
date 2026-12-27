(function installUncensoredPageHook() {
  "use strict";

  var originalFetch = globalThis.fetch;
  var originalXHROpen = XMLHttpRequest.prototype.open;
  var settings = {
    rulesEnabled: false,
    whisperEnabled: true,
    whisperFirst: false,
    acousticHead: true,
    textModel: false,
    audioEnabled: null
  };
  var audioReplacements = new Map();
  var nextAudioStreamId = 1;
  var nextAudioMessageId = 1;
  var pendingAudioMessages = new Map();
  var audioDecisionWaiters = [];
  var currentCaptionTrackId = "";
  var currentCaptionBody;
  var captionRevision = 0;
  var captionListeners = new WeakMap();
  var nextCaptionRequest = 0;
  var acceptedCaptionRequest = 0;
  var activeVideoId = currentVideoId();
  var navigationPending = false;
  // Counts navigation starts so a response from a superseded navigation is not relabeled.
  var navigationGeneration = 0;
  var navigationWaiters = [];

  function currentVideoId() {
    try {
      var url = new URL(location.href);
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

  function safeJson(value) {
    try {
      return typeof value === "string" ? JSON.parse(value) : value;
    } catch (error) {
      return null;
    }
  }

  function syncVideo(videoId) {
    if (videoId === activeVideoId) return;
    activeVideoId = videoId;
    settings.audioEnabled = null;
    audioDecisionWaiters.splice(0).forEach(function cancelAudioDecision(resolve) {
      resolve(false);
    });
    pendingAudioMessages.forEach(function cancelPendingAudio(resolve, messageId) {
      pendingAudioMessages.delete(messageId);
      resolve();
    });
    audioReplacements.clear();
    currentCaptionTrackId = "";
    currentCaptionBody = undefined;
    captionRevision += 1;
  }

  globalThis.addEventListener("uncensored-settings", function updateSettings(event) {
    var detail = safeJson(event && event.detail);
    if (detail) {
      var previousRulesEnabled = settings.rulesEnabled;
      var previousWhisperEnabled = settings.whisperEnabled;
      var previousWhisperFirst = settings.whisperFirst;
      var previousAcousticHead = settings.acousticHead;
      var previousTextModel = settings.textModel;
      var previousTextAudio = previousTextModel && previousRulesEnabled && previousWhisperEnabled && !previousWhisperFirst;

      syncVideo(detail.videoId || currentVideoId());
      settings.rulesEnabled = detail.rulesEnabled !== false;
      settings.whisperEnabled = detail.whisperEnabled !== false;
      settings.whisperFirst = detail.whisperFirst === true;
      settings.acousticHead = detail.acousticHead !== false;
      settings.textModel = detail.textModel === true;
      settings.audioEnabled = detail.audioEnabled;
      var modeChanged = previousRulesEnabled !== settings.rulesEnabled ||
        previousWhisperEnabled !== settings.whisperEnabled ||
        previousWhisperFirst !== settings.whisperFirst ||
        previousAcousticHead !== settings.acousticHead ||
        previousTextModel !== settings.textModel;
      if (modeChanged) {
        var deferToTextModel = settings.textModel && settings.rulesEnabled && !settings.whisperFirst;
        var currentTextAudio = deferToTextModel && settings.whisperEnabled;
        audioReplacements.forEach(function pruneModeOverrides(replacement, key) {
          if (replacement.source === "text-model" || replacement.source === "text-model-provisional" ||
              deferToTextModel && (replacement.source === "deterministic" || replacement.source === "context") ||
              previousTextAudio !== currentTextAudio && replacement.source === "media" &&
              /^acoustic-(head|fusion)$/.test(replacement.evidence)) {
            audioReplacements.delete(key);
          }
        });
      }
      if (settings.audioEnabled !== null) {
        audioDecisionWaiters.splice(0).forEach(function resolveAudioDecision(resolve) {
          resolve(shouldCaptureAudio());
        });
      }
    }
  });

  function rememberResolution(detail) {
    detail = safeJson(detail);
    if (!detail || !Number.isInteger(detail.tokenIndex) || detail.tokenIndex < 0) return;

    var videoId = detail.videoId || currentVideoId();
    var trackId = detail.trackId || "";
    if (videoId !== currentVideoId() || trackId !== currentCaptionTrackId ||
        detail.captionRevision !== captionRevision) return;

    var key = videoId + ":" + trackId + ":" + detail.tokenIndex;
    if (detail.temporary || detail.word === "" && detail.source === "media") {
      audioReplacements.delete(key);
      return;
    }
    // Patching JSON3 commits the word for every future rendering of this cue.
    // A provisional guess is useful only in a DOM row we can still update.
    if (detail.source === "text-model-provisional") return;
    var previous = audioReplacements.get(key);
    if (previous && previous.source === "media" && detail.evidence === "rule" &&
        (detail.source === "deterministic" || detail.source === "context")) {
      audioReplacements.delete(key);
    }

    var allowed = globalThis.UncensoredRules && globalThis.UncensoredRules.ALLOWED_WORDS;
    if (!Array.isArray(allowed) || typeof detail.word !== "string") return;
    // The marker alone is replaced. Its punctuation already lives in the caption.
    var word = detail.evidence === "rule" ? detail.word.replace(/[.!?]+$/, "") : detail.word;
    if (allowed.indexOf(word.toLowerCase()) === -1) return;

    audioReplacements.set(key, {
      videoId: videoId,
      trackId: trackId,
      tokenIndex: detail.tokenIndex,
      word: word,
      confirmed: detail.confirmed,
      source: detail.source || "unknown",
      evidence: detail.evidence || "none"
    });
  }

  function hasCaptions(body) {
    if (!body) return false;
    if (body === currentCaptionBody) return true;
    var data = safeJson(body);
    return data && Array.isArray(data.events) && data.events.some(function hasText(event) {
      return event && Array.isArray(event.segs) && event.segs.some(function spoken(seg) {
        return seg && typeof seg.utf8 === "string" && /\S/.test(seg.utf8);
      });
    });
  }

  function captionTrackId(url) {
    return ["lang", "kind", "name", "tlang", "vssId"].map(function trackPart(name) {
      var value = url.searchParams.get(name) || "";
      if (name === "lang" || name === "tlang") value = value.toLowerCase();
      return name + "=" + encodeURIComponent(value);
    }).join("&");
  }

  function isSelectedTrack(params) {
    // YouTube can fetch tracks other than the one on screen. Only reject a
    // mismatch when the player supplies comparable track identifiers.
    try {
      var player = document.querySelector("#movie_player");
      var track = player && player.getOption && player.getOption("captions", "track");
      if (track && track.vssId && params.get("vssId") && track.vssId !== params.get("vssId")) return false;
      if (track && track.languageCode && params.get("lang") &&
          track.languageCode.toLowerCase() !== params.get("lang").toLowerCase()) return false;
      var target = track && track.translationLanguage && track.translationLanguage.languageCode;
      if (track && (track.vssId || track.languageCode || target) &&
          (target || "").toLowerCase() !== (params.get("tlang") || "").toLowerCase()) return false;
    } catch (error) {}
    return true;
  }

  function notifyTimedText(body, url, videoId, supported) {
    var trackId = captionTrackId(url);

    syncVideo(videoId);
    if (trackId !== currentCaptionTrackId || body !== currentCaptionBody) {
      currentCaptionTrackId = trackId;
      currentCaptionBody = body;
      captionRevision += 1;
      audioReplacements.clear();
    }
    var revision = captionRevision;
    globalThis.setTimeout(function dispatchTimedText() {
      if (revision !== captionRevision || videoId !== currentVideoId()) return;
      try {
        globalThis.dispatchEvent(new CustomEvent("uncensored-timedtext", {
          detail: JSON.stringify({
            body: body,
            supported: supported,
            trackId: trackId,
            videoId: videoId,
            captionRevision: revision
          })
        }));
      } catch (error) {}
    }, 0);
  }

  function notifyMissingCaptions(attempt) {
    var player = document.querySelector("#movie_player");
    var response;
    try {
      response = player && player.getPlayerResponse && player.getPlayerResponse();
    } catch (error) {}
    var videoId = response && response.videoDetails && response.videoDetails.videoId;
    if ((!videoId || videoId !== currentVideoId() || !response.captions) &&
        attempt < 8) {
      globalThis.setTimeout(function retryCaptionCheck() {
        notifyMissingCaptions(attempt + 1);
      }, 250);
      return;
    }
    if (!videoId || videoId !== currentVideoId()) return;
    if (response.captions) return;
    debugLog("no captions fallback", { videoId: videoId });
    globalThis.dispatchEvent(new CustomEvent("uncensored-no-captions", {
      detail: JSON.stringify({ videoId: videoId })
    }));
  }

  function postAudioMessage(message, transfer) {
    var messageId = nextAudioMessageId;

    nextAudioMessageId += 1;
    message.messageId = messageId;
    message.uncensoredSabrAudio = true;
    return new Promise(function waitForAudioRelay(resolve) {
      var timeout = globalThis.setTimeout(function audioRelayTimedOut() {
        pendingAudioMessages.delete(messageId);
        resolve();
      }, 120000);

      pendingAudioMessages.set(messageId, function audioRelayed() {
        globalThis.clearTimeout(timeout);
        resolve();
      });
      try {
        globalThis.postMessage(message, "*", transfer || []);
      } catch (error) {
        globalThis.clearTimeout(timeout);
        pendingAudioMessages.delete(messageId);
        debugLog("audio transfer failed", error && (error.message || String(error)));
        resolve();
      }
    });
  }

  globalThis.addEventListener("message", function audioMessageAcknowledged(event) {
    var message = event && event.data;
    var resolve;

    if (event.source !== globalThis || !message) {
      return;
    }

    if (message.uncensoredWhisperResolution) {
      rememberResolution(message.uncensoredWhisperResolution);
      return;
    }
    if (message.uncensoredSabrAck !== true) return;

    resolve = pendingAudioMessages.get(message.messageId);
    if (resolve) {
      pendingAudioMessages.delete(message.messageId);
      resolve();
    }
  });

  function debugEnabled() {
    try {
      return globalThis.localStorage && globalThis.localStorage.getItem("uncensoredDebug") === "1";
    } catch (error) {
      return false;
    }
  }

  function debugLog() {
    if (!debugEnabled() || !globalThis.console || !globalThis.console.debug) {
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
    globalThis.console.debug("[uncensored] " + message);
  }

  function isGoogleVideoPlaybackUrl(input) {
    var url = new URL(input, location.href);
    var mime;

    if (!/(^|\.)googlevideo\.com$/.test(url.hostname) || url.pathname.indexOf("/videoplayback") === -1) {
      return false;
    }

    mime = url.searchParams.get("mime") || "";
    return url.searchParams.get("sabr") === "1" || !mime || mime.indexOf("video/") !== 0;
  }

  function shouldCaptureAudio(videoId) {
    return settings.whisperEnabled && settings.audioEnabled === true &&
      (!videoId || videoId === currentVideoId());
  }

  function waitForAudioDecision() {
    if (settings.audioEnabled !== null) return Promise.resolve(shouldCaptureAudio());
    return new Promise(function wait(resolve) {
      var timer;
      function finish(needed) {
        var index = audioDecisionWaiters.indexOf(finish);
        if (index !== -1) audioDecisionWaiters.splice(index, 1);
        globalThis.clearTimeout(timer);
        resolve(needed);
      }
      timer = globalThis.setTimeout(function decisionTimedOut() {
        finish(false);
      }, 15000);
      audioDecisionWaiters.push(finish);
    });
  }

  function waitForNavigationFinish() {
    if (!navigationPending) return Promise.resolve();
    return new Promise(function wait(resolve) {
      navigationWaiters.push(resolve);
    });
  }

  function releaseNavigationWaiters() {
    navigationWaiters.splice(0).forEach(function release(resolve) {
      resolve();
    });
  }

  function processSabrResponse(response, responseVideoId, duringNavigation, requestGeneration) {
    if (response.body === null) return;
    var streamId = nextAudioStreamId;
    nextAudioStreamId += 1;
    var cloned = response.clone();

    waitForNavigationFinish().then(function navigationCommitted() {
      return waitForAudioDecision();
    }).then(function startWhenNeeded(needed) {
      var videoId = duringNavigation ? currentVideoId() : responseVideoId;
      if (!needed || !videoId || videoId !== currentVideoId() ||
          duringNavigation && requestGeneration !== navigationGeneration) {
        debugLog("audio stream skipped", {
          needed: needed,
          responseVideoId: responseVideoId,
          videoId: currentVideoId(),
          duringNavigation: duringNavigation
        });
        cloned.body.cancel().catch(function ignoreCancelError() {});
        return;
      }
      return processClonedSabrResponse(cloned, streamId, videoId);
    }).catch(function observationFailed(error) {
      debugLog("audio observation failed", error && (error.message || String(error)));
    });
  }

  // Chromium + Firefox: SABR audio arrives through readable Fetch response streams.
  function processClonedSabrResponse(cloned, streamId, videoId) {
    var reader = cloned.body.getReader();

    function pump() {
      return reader.read().then(function pumpResult(result) {
        var chunk;

        if (result.done || !shouldCaptureAudio(videoId)) {
          if (!result.done) {
            reader.cancel().catch(function ignoreCancelError() {});
          }
          return postAudioMessage({ type: "end", streamId: streamId, videoId: videoId });
        }

        chunk = result.value.byteOffset === 0 && result.value.byteLength === result.value.buffer.byteLength
          ? result.value.buffer
          : result.value.buffer.slice(result.value.byteOffset, result.value.byteOffset + result.value.byteLength);
        return postAudioMessage({ type: "chunk", streamId: streamId, videoId: videoId, buffer: chunk }, [chunk]).then(pump);
      }, function pumpError() {
        postAudioMessage({ type: "end", streamId: streamId, videoId: videoId });
      });
    }

    return postAudioMessage({ type: "start", streamId: streamId, videoId: videoId }).then(pump);
  }

  function replacementsForCurrentVideo() {
    var videoId = currentVideoId();
    var keyPrefix = videoId + ":" + currentCaptionTrackId + ":";
    var replacements = [];

    audioReplacements.forEach(function collectReplacement(replacement, key) {
      if (key.indexOf(keyPrefix) !== 0 ||
          /^acoustic-(head|fusion)$/.test(replacement.evidence) && !settings.acousticHead) return;
      if (replacement.source === "media") {
        if (settings.whisperEnabled) replacements.push(replacement);
        return;
      }
      if (!settings.rulesEnabled || settings.whisperEnabled && (settings.whisperFirst ||
          replacement.source === "context" && !replacement.confirmed)) return;
      replacements.push(replacement);
    });
    return replacements;
  }

  // Chromium + Firefox: observe Fetch only for multiplexed SABR media.
  function uncensoredFetch() {
    var requestVideoId = currentVideoId();
    var requestDuringNavigation = navigationPending;
    var requestGeneration = navigationGeneration;

    return originalFetch.apply(this, arguments).then(function observeAudio(response) {
      try {
        if (settings.whisperEnabled && (navigationPending ||
            settings.audioEnabled !== false && currentVideoId()) &&
            isGoogleVideoPlaybackUrl(response.url)) {
          processSabrResponse(response, requestVideoId, requestDuringNavigation, requestGeneration);
        }
      } catch (error) {
        debugLog("fetch observation failed", error && (error.message || String(error)));
      }
      return response;
    });
  }

  // Chromium + Firefox: selected-track JSON3 captions arrive through XHR, not Fetch.
  function uncensoredOpen(method, input) {
    var url = new URL(input, location.href);
    var previous = captionListeners.get(this);
    var result;

    // Reopening an unfinished XHR can bypass its DONE event.
    if (previous) {
      this.removeEventListener("readystatechange", previous);
      captionListeners.delete(this);
    }
    delete this.responseText;
    delete this.response;
    result = originalXHROpen.apply(this, arguments);

    if (url.pathname === "/api/timedtext" && url.searchParams.get("fmt") === "json3") {
      var params = url.searchParams;
      var videoId = params.get("v") || currentVideoId();
      var request = ++nextCaptionRequest;
      var generation = navigationGeneration;
      var listener = function onReadyStateChange() {
        if (this.readyState !== 4) return;
        this.removeEventListener("readystatechange", onReadyStateChange);
        captionListeners.delete(this);
        if (generation !== navigationGeneration || request < acceptedCaptionRequest ||
            !videoId || videoId !== currentVideoId() || this.status < 200 || this.status >= 300 ||
            (this.responseType !== "" && this.responseType !== "text") ||
            typeof this.responseText !== "string" || !hasCaptions(this.responseText) ||
            !isSelectedTrack(params)) return;

        acceptedCaptionRequest = request;
        var language = params.get("tlang") || params.get("lang") || (params.get("vssId") || "").replace(/^[a-z]?\./i, "");
        var supported = /^en(?:[-_]|$)/i.test(language);
        notifyTimedText(this.responseText, url, videoId, supported);
        if (!supported) return;
        var api = globalThis.UncensoredTimedText;
        // A word in the response is permanent, even for a cue hours from now.
        // Leave Whisper-first blanks for the content script to resolve at display.
        var useDeterministic = settings.rulesEnabled && !settings.textModel &&
          !(settings.whisperEnabled && settings.whisperFirst);
        var patchedBody = !api
          ? this.responseText
          : api.patchTimedTextBodyWithOverrides(
            this.responseText,
            replacementsForCurrentVideo(),
            useDeterministic,
            !settings.whisperEnabled,
            useDeterministic && settings.whisperEnabled && !settings.whisperFirst
          );
        if (patchedBody === this.responseText) return;

        try {
          Object.defineProperty(this, "responseText", { value: patchedBody, configurable: true });
          Object.defineProperty(this, "response", { value: patchedBody, configurable: true });
        } catch (error) {}
      };
      captionListeners.set(this, listener);
      this.addEventListener("readystatechange", listener);
    }
    return result;
  }

  // Chromium can replace these wrappers during SPA navigation, so both are reinstalled.
  function installNetworkHooks() {
    globalThis.fetch = uncensoredFetch;
    XMLHttpRequest.prototype.open = uncensoredOpen;
  }

  installNetworkHooks();
  globalThis.setTimeout(function checkInitialCaptions() {
    notifyMissingCaptions(0);
  }, 0);

  globalThis.addEventListener("yt-navigate-start", function navigationStarted() {
    installNetworkHooks();
    releaseNavigationWaiters();
    navigationPending = true;
    navigationGeneration += 1;
  });

  globalThis.addEventListener("yt-navigate-finish", function navigationFinished() {
    installNetworkHooks();
    navigationPending = false;
    releaseNavigationWaiters();
    syncVideo(currentVideoId());
    notifyMissingCaptions(0);
  });
})();
