// Shared by the Firefox background page and Chromium's offscreen document.
// Separate workers keep caption scoring independent of the Whisper queue.
(function createInferenceHost(root) {
  "use strict";

  var runtime = (root.browser || root.chrome).runtime;

  function channel(script, serial) {
    var worker = null;
    var nextId = 1;
    var pending = new Map();
    var loading = null;

    function remove(job) {
      clearTimeout(job.timer);
      pending.delete(job.id);
      if (job === loading) loading = null;
    }

    function stop(reason) {
      if (worker) worker.terminate();
      worker = null;
      pending.forEach(function fail(request) {
        remove(request);
        request.reject(new Error(reason || "Worker failed"));
      });
    }

    function getWorker() {
      if (worker) return worker;
      var created = new Worker(runtime.getURL(script), { type: "module" });
      worker = created;
      created.onmessage = function workerMessage(event) {
        var message = event.data || {};
        var request = pending.get(message.id);
        if (!request || request.waiting || worker !== created) return;
        remove(request);
        if (message.ok) request.resolve(message.decision || message);
        else request.reject(new Error(message.error || "Worker failed"));
        // A failed transfer must not strand the next tab in the queue.
        if (serial) {
          for (var next of pending.values()) {
            if (post(next)) break;
          }
        }
      };
      created.onerror = function workerError(event) {
        if (worker === created) stop(event && event.message);
      };
      return created;
    }

    function post(job) {
      if (job.waiting) clearTimeout(job.timer);
      job.waiting = false;
      job.timer = setTimeout(function timedOut() {
        stop("Worker timed out");
      }, job.type === "transcribe" ? 60000 : 30000);
      try {
        var transfer = job.type === "transcribe" && job.data && job.data.audio ? [job.data.audio] : [];
        getWorker().postMessage(Object.assign({}, job.data, { id: job.id, type: job.type }), transfer);
        return true;
      } catch (error) {
        remove(job);
        job.reject(error);
        return false;
      }
    }

    function request(type, data) {
      var load = type === "preload" || type === "loadTextModel";
      if (load && loading) return loading.promise;
      var job = { id: nextId++, type: type, data: data };
      job.promise = new Promise(function waitForWorker(resolve, reject) {
        job.resolve = resolve;
        job.reject = reject;
        if (load) loading = job;
        pending.set(job.id, job);
        // Whisper runs one job at a time. Expire waiters locally, before transfer.
        if (serial && pending.size > 1) {
          job.waiting = true;
          job.timer = setTimeout(function queueTimeout() {
            remove(job);
            reject(new Error("Worker queue timed out"));
          }, 60000);
        } else {
          post(job);
        }
      });
      return job.promise;
    }

    return { request: request, stop: stop };
  }

  var text = channel("src/text-model-worker.mjs");
  var whisper = channel("src/whisper-module-worker.js", true);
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
