// Shared by the Firefox background page and Chromium's offscreen document.
// Separate workers keep caption scoring independent of the Whisper queue.
(function createInferenceHost(root) {
  "use strict";

  var runtime = (root.browser || root.chrome).runtime;

  function channel(script) {
    var worker = null;
    var nextId = 1;
    var pending = new Map();

    function stop(reason) {
      if (worker) worker.terminate();
      worker = null;
      pending.forEach(function fail(request) {
        clearTimeout(request.timer);
        request.reject(new Error(reason || "Worker failed"));
      });
      pending.clear();
    }

    function getWorker() {
      if (worker) return worker;
      var created = new Worker(runtime.getURL(script), { type: "module" });
      worker = created;
      created.onmessage = function workerMessage(event) {
        var message = event.data || {};
        var request = pending.get(message.id);
        if (!request || worker !== created) return;
        clearTimeout(request.timer);
        pending.delete(message.id);
        if (message.ok) request.resolve(message.decision || message);
        else request.reject(new Error(message.error || "Worker failed"));
      };
      created.onerror = function workerError(event) {
        if (worker === created) stop(event && event.message);
      };
      return created;
    }

    function request(type, data) {
      return new Promise(function waitForWorker(resolve, reject) {
        var target = getWorker();
        var id = nextId++;
        var timer = setTimeout(function timedOut() {
          stop("Worker timed out");
        }, type === "transcribe" ? 60000 : 30000);
        pending.set(id, { resolve: resolve, reject: reject, timer: timer });
        try {
          var transfer = type === "transcribe" && data && data.audio ? [data.audio] : [];
          target.postMessage(Object.assign({}, data, { id: id, type: type }), transfer);
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error);
        }
      });
    }

    return { request: request, stop: stop };
  }

  var text = channel("src/text-model-worker.mjs");
  var whisper = channel("src/whisper-module-worker.js");
  root.UncensoredInferenceHost = Object.freeze({
    request: function request(type, data) {
      if (type === "loadTextModel" || type === "scoreText") return text.request(type, data);
      if (type === "preload" || type === "transcribe") return whisper.request(type, data);
      return Promise.reject(new Error("Unknown inference request"));
    },
    shutdown: function shutdown() {
      text.stop("Extension host stopped");
      whisper.stop("Extension host stopped");
    }
  });
})(globalThis);
