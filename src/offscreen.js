(function runOffscreenHost(root) {
  "use strict";

  var runtime = root.browser || root.chrome;
  var host = root.UncensoredInferenceHost;

  runtime.runtime.onMessage.addListener(function offscreenMessage(message, sender, sendResponse) {
    if (!message || !message.uncensoredOffscreen) return;

    if (message.kind === "shutdown") {
      host.shutdown();
      sendResponse({ ok: true });
      return;
    }
    if (message.kind !== "inference") return;

    var data = message.data || {};
    host.request(data.type, data.data).then(sendResponse, function failed(error) {
      sendResponse({ error: error && (error.message || String(error)) });
    });
    return true;
  });
})(globalThis);
