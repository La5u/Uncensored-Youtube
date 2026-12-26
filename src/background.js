(function runUncensoredBackground(root) {
  "use strict";

  var runtime = root.browser || root.chrome;
  if (!runtime || !runtime.runtime) {
    return;
  }

  var manifestBackground = runtime.runtime.getManifest().background || {};
  var useOffscreen = Boolean(manifestBackground.service_worker);
  var offscreen = root.chrome && root.chrome.offscreen || runtime.offscreen;
  var offscreenReady = null;
  var offscreenClosing = null;
  var activeTabs = new Set();
  var speedUpdates = Promise.resolve();

  // Chromium can restart the service worker while its offscreen workers
  // are still busy. Only tab IDs survive in session storage, never captions.
  var tabSession = useOffscreen && runtime.storage && runtime.storage.session;
  var restoringTabs = tabSession && tabSession.get({ activeWhisperTabs: [] }).then(function restore(values) {
    activeTabs = new Set(values.activeWhisperTabs);
  }).catch(function useLocalState() {}).finally(function restored() {
    restoringTabs = null;
  });

  function setTabActive(id, active) {
    if (typeof id !== "number" || activeTabs.has(id) === active) return;
    if (active) activeTabs.add(id);
    else activeTabs.delete(id);
    if (tabSession) {
      tabSession.set({ activeWhisperTabs: Array.from(activeTabs) }).catch(function useLocalState() {});
    }
    if (!active) closeIdleHost();
  }

  function senderTabId(sender) {
    return sender && sender.tab && sender.tab.id;
  }

  function offscreenContexts() {
    return runtime.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [runtime.runtime.getURL("src/offscreen.html")]
    });
  }

  function ensureOffscreen() {
    if (offscreenClosing) {
      return offscreenClosing.then(function afterClose() {
        if (!hostBusy()) throw new Error("Extension host stopped");
        return ensureOffscreen();
      });
    }
    if (offscreenReady) return offscreenReady;

    offscreenReady = offscreenContexts().then(function createIfMissing(contexts) {
      if (contexts.length) return;
      return offscreen.createDocument({
        url: "src/offscreen.html",
        reasons: ["WORKERS"],
        justification: "Run local caption and speech inference"
      });
    }).catch(function resetOffscreen(error) {
      offscreenReady = null;
      throw error;
    });
    return offscreenReady;
  }

  function postOffscreen(kind, data) {
    return ensureOffscreen().then(function ready() {
      return runtime.runtime.sendMessage({
        uncensoredOffscreen: true,
        kind: kind,
        data: data
      }).catch(function resetAfterDeliveryFailure(error) {
        offscreenReady = null;
        throw error;
      });
    });
  }

  // Rules-only tabs do not hold the audio host open. Keep it alive across the
  // gaps between their individual text requests, including concurrent tabs.
  var textRequests = 0;
  var textIdleTimer = null;

  function finishTextRequest() {
    textRequests -= 1;
    if (textRequests) return;
    textIdleTimer = setTimeout(function afterTextQueue() {
      textIdleTimer = null;
      closeIdleHost();
    }, 5000);
  }

  function hostBusy() {
    return activeTabs.size || textRequests || textIdleTimer !== null;
  }

  function closeIdleHost() {
    if (hostBusy() || offscreenClosing) return;
    if (!useOffscreen) {
      root.UncensoredInferenceHost.shutdown();
      return;
    }

    // Let an in-flight create finish so the last idle cannot miss the new document.
    offscreenClosing = Promise.resolve(offscreenReady).then(offscreenContexts).then(function closeExisting(contexts) {
      if (contexts.length && hostBusy()) return;
      offscreenReady = null;
      if (!contexts.length) return;
      return runtime.runtime.sendMessage({
        uncensoredOffscreen: true,
        kind: "shutdown"
      }).catch(function ignoreShutdownError() {}).then(function closeDocument() {
        if (hostBusy()) return;
        return offscreen.closeDocument();
      });
    }).catch(function ignoreCloseError() {}).finally(function closed() {
      offscreenClosing = null;
    });
  }

  // Serialize measurements from all tabs. Content applies the recommendation at video start.
  function recordWhisperSpeed(data) {
    var storage = runtime.storage && runtime.storage.local;
    if (!storage || !data || !Number.isFinite(data.seconds) || data.seconds <= 0 ||
        !Number.isInteger(data.slots) || data.slots < 1) return Promise.resolve();

    // The budget is 0.74 s per window plus 0.64 s per blank (docs/DEVELOPMENT.md).
    var sample = data.seconds / (0.74 + 0.64 * data.slots);
    var update = speedUpdates.then(function readSpeeds() {
      return storage.get({ whisperSpeed: [] });
    }).then(function storeSpeed(values) {
      var speeds = values.whisperSpeed.concat(sample).slice(-15);
      var median = speeds.slice().sort(function ascending(a, b) { return a - b; })[Math.floor(speeds.length / 2)];
      return storage.set({
        whisperSpeed: speeds,
        autoMode: speeds.length >= 5 && median <= 1 ? "whisper-first" : "rules-first"
      });
    });
    speedUpdates = update.catch(function keepQueueAlive() {});
    return update;
  }

  runtime.runtime.onMessage.addListener(function onWhisperMessage(message, sender, sendResponse) {
      if (!message || !(message.uncensoredActive || message.uncensoredIdle || message.uncensoredWhisper)) return;
      if (restoringTabs) {
        restoringTabs.then(function afterRestore() { onWhisperMessage(message, sender, sendResponse); });
        return true;
      }

      if (message.uncensoredIdle || message.uncensoredActive) {
        setTabActive(senderTabId(sender), !message.uncensoredIdle);
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "recordSpeed") {
        recordWhisperSpeed(message.data).then(function recorded() {
          sendResponse({ ok: true });
        }, function failed(error) {
          sendResponse({ error: error && (error.message || String(error)) });
        });
        return true;
      }
      var isText = message.type === "loadTextModel" || message.type === "scoreText";
      if (isText) {
        textRequests += 1;
        if (textIdleTimer !== null) clearTimeout(textIdleTimer);
        textIdleTimer = null;
      } else if (message.type === "preload" || message.type === "transcribe") {
        setTabActive(senderTabId(sender), true);
      } else {
        return;
      }

      var result = useOffscreen
        ? postOffscreen("inference", { type: message.type, data: message.data })
        : root.UncensoredInferenceHost.request(message.type, message.data);
      if (isText) result = result.finally(finishTextRequest);
      result.then(sendResponse, function failed(error) {
        sendResponse({ error: error && (error.message || String(error)) });
      });
      return true;
    });

  var tabs = root.chrome && root.chrome.tabs || runtime.tabs;
  if (tabs && tabs.onRemoved) {
    tabs.onRemoved.addListener(function tabRemoved(tabId) {
      if (restoringTabs) restoringTabs.then(function afterRestore() { setTabActive(tabId, false); });
      else setTabActive(tabId, false);
    });
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
