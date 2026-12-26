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

  function senderTabId(sender) {
    return sender && sender.tab && sender.tab.id;
  }

  function ensureOffscreen() {
    if (offscreenClosing) {
      return offscreenClosing.then(ensureOffscreen);
    }
    if (offscreenReady) return offscreenReady;

    var url = runtime.runtime.getURL("src/offscreen.html");
    offscreenReady = runtime.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [url]
    }).then(function createIfMissing(contexts) {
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
    if (textRequests || activeTabs.size) return;
    textIdleTimer = setTimeout(function afterTextQueue() {
      textIdleTimer = null;
      closeIdleHost();
    }, 5000);
  }

  function closeIdleHost() {
    if (activeTabs.size || textRequests || textIdleTimer !== null || offscreenClosing) return;
    if (!useOffscreen) {
      root.UncensoredInferenceHost.shutdown();
      return;
    }

    offscreenReady = null;
    offscreenClosing = runtime.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [runtime.runtime.getURL("src/offscreen.html")]
    }).then(function closeExisting(contexts) {
      if (!contexts.length) return;
      return runtime.runtime.sendMessage({
        uncensoredOffscreen: true,
        kind: "shutdown"
      }).catch(function ignoreShutdownError() {}).then(function closeDocument() {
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
      if (!message) return;

      if (message.uncensoredIdle) {
        var idleTabId = senderTabId(sender);
        activeTabs.delete(idleTabId);
        closeIdleHost();
        sendResponse({ ok: true });
        return;
      }

      if (message.uncensoredActive) {
        var activeTabId = senderTabId(sender);
        if (typeof activeTabId === "number") activeTabs.add(activeTabId);
        sendResponse({ ok: true });
        return;
      }

      if (!message.uncensoredWhisper) return;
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
        var whisperTabId = senderTabId(sender);
        if (typeof whisperTabId === "number") activeTabs.add(whisperTabId);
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
      activeTabs.delete(tabId);
      closeIdleHost();
    });
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
