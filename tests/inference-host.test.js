"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

function harness(chromium) {
  const workers = [], timers = new Map();
  let listener, offscreen, restart, onRemoved, open = false, timerId = 0, now = 0;
  let stored = {};
  const tabs = { onRemoved: { addListener(fn) { onRemoved = fn; } } };
  const runtime = {
    getURL: name => "extension://test/" + name,
    getManifest: () => ({ background: chromium ? { service_worker: "background.js" } : {} }),
    getContexts: async () => open ? [{}] : [],
    sendMessage: message => new Promise(resolve => offscreen(message, {}, resolve)),
    onMessage: { addListener(fn) { listener = fn; } }
  };
  const shared = {
    setTimeout(fn, ms) { timers.set(++timerId, { fn, at: now + ms }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    Worker: class {
      constructor(url, options) {
        assert.equal(options.type, "module");
        this.url = url;
        this.posts = [];
        workers.push(this);
      }
      postMessage(data, transfer) { this.posts.push({ data, transfer }); }
      respond(index, data) { this.onmessage({ data: { id: this.posts[index].data.id, ok: true, ...data } }); }
      terminate() { this.stopped = true; }
    }
  };
  function load(ctx, names) {
    for (const name of names) vm.runInNewContext(fs.readFileSync("src/" + name + ".js", "utf8"), ctx);
  }
  if (chromium) {
    const session = {
      async get(defaults) { return { ...defaults, ...stored }; },
      async set(update) { stored = structuredClone(update); }
    };
    const chrome = { runtime, tabs, storage: { session }, offscreen: {
      async createDocument() { open = true; },
      async closeDocument() { open = false; }
    } };
    load({ ...shared, chrome }, ["inference-host", "offscreen"]);
    offscreen = listener;
    restart = () => load({ ...shared, chrome }, ["background"]);
    restart();
  } else {
    load({ ...shared, browser: { runtime, tabs } }, ["inference-host", "background"]);
  }
  function send(id, message) {
    return new Promise(resolve => listener(message, { tab: { id } }, resolve));
  }
  return {
    workers, timers, runtime, restart, remove: id => onRemoved(id),
    isOpen: () => open,
    active: id => send(id, { uncensoredActive: true }),
    request: (id, type, data) => send(id, { uncensoredWhisper: true, type, data }),
    idle: id => send(id, { uncensoredIdle: true }),
    flush: () => new Promise(resolve => setImmediate(resolve)),
    tick(ms) {
      const end = now + ms;
      for (;;) {
        const [id, timer] = Array.from(timers).sort((a, b) => a[1].at - b[1].at)[0] || [];
        if (!timer || timer.at > end) break;
        now = timer.at;
        timers.delete(id);
        timer.fn();
      }
      now = end;
    }
  };
}

test("Text worker retries a shared failed load and keeps the model after a score error", async () => {
  let loads = 0;
  const replies = [];
  const ctx = {
    URL, fetch: async () => ({ ok: false }), postMessage: reply => replies.push(reply),
    UncensoredTextModel: {
      load: async () => ++loads === 1 ? { error: "bad load" } : { model: { win: 12, models: [] } },
      scoreSlices() { throw new Error("bad score"); }
    }
  };
  const source = fs.readFileSync("src/text-model-worker.mjs", "utf8")
    .replace('import "./text-model.js";', "").replaceAll("import.meta.url", '"file:///worker.mjs"');
  vm.runInNewContext(source, ctx);
  const send = (id, type = "loadTextModel") => ctx.onmessage({ data: { id, type } });
  await Promise.all([send(1), send(2, "scoreText")]);
  assert.deepEqual(replies.map(r => r.error), ["bad load", "bad load"]);
  await send(3, "scoreText");
  assert.equal(replies[2].error, "bad score");
  await send(4);
  assert.equal(replies[3].win, 12);
  assert.equal(loads, 2);
});

test("Chromium last idle during startup and teardown leaves no worker", async () => {
  const h = harness(true);
  const load = h.request(1, "preload");
  await h.idle(1);
  const late = h.request(2, "preload");
  await h.idle(2);
  await h.flush();
  assert.ok(!h.isOpen() && h.workers.every(w => w.stopped));
  assert.equal((await load).error, "Extension host stopped");
  assert.equal((await late).error, "Extension host stopped");
});

for (const activity of ["active tab", "scoreText", "active during shutdown"]) {
  test("Chromium rechecks for " + activity + " before teardown", async () => {
    const h = harness(true);
    const load = h.request(1, "preload");
    await h.flush();
    const [worker] = h.workers;
    worker.respond(0, { ready: true });
    await load;
    const duringShutdown = activity === "active during shutdown";
    const method = duringShutdown ? "sendMessage" : "getContexts";
    const original = h.runtime[method];
    let resume;
    h.runtime[method] = (...args) => {
      const result = original(...args);
      return new Promise(resolve => { resume = () => resolve(result); });
    };
    await h.idle(1);
    await h.flush();
    const score = activity === "scoreText" && h.request(2, activity);
    if (!score) await h.active(2);
    h.runtime[method] = original;
    resume();
    await h.flush();
    assert.equal(Boolean(worker.stopped), duringShutdown);
    assert.ok(h.isOpen());
    if (score) {
      h.workers[1].respond(0, { decision: { word: "answer" } });
      assert.equal((await score).word, "answer");
      h.tick(5000);
    } else await h.idle(2);
    await h.flush();
    assert.ok(!h.isOpen() && h.workers.every(w => w.stopped));
  });
}

test("Chromium service worker restart preserves the active offscreen audio host", async () => {
  const h = harness(true);
  const load = h.request(3, "preload");
  await h.flush();
  const [whisper] = h.workers;
  whisper.respond(0, { ready: true });
  assert.equal((await load).ready, true);
  h.restart();
  h.remove(5);
  const score = h.request(1, "scoreText");
  await h.flush();
  assert.ok(!whisper.stopped);
  h.workers[1].respond(0, { decision: { word: "answer" } });
  assert.equal((await score).word, "answer");
  h.tick(5000);
  await h.flush();
  assert.ok(!whisper.stopped, "text idle must not terminate the active audio tab");
  h.restart();
  h.remove(3);
  await h.flush();
  assert.ok(whisper.stopped && h.workers[1].stopped, "last tab can close even while restoring");
});

for (const chromium of [false, true]) {
  const name = chromium ? "Chromium offscreen" : "Firefox background";
  test(name + " coalesces preloads behind a 35s transcription and gives each job its full budget", async () => {
    const h = harness(chromium);
    const first = h.request(1, "transcribe");
    await h.flush();
    const [worker] = h.workers;
    h.tick(1000);
    const loads = [h.request(2, "preload"), h.request(3, "preload")];
    const audio = new ArrayBuffer(16);
    const second = h.request(2, "transcribe", { audio });
    await h.flush();
    h.tick(34000);
    assert.equal(worker.posts.length, 1);
    assert.ok(!worker.stopped);
    worker.respond(0, { decision: { word: "first" } });
    assert.equal(worker.posts[1].data.type, "preload");
    assert.equal((await first).word, "first");
    loads.push(h.request(1, "preload"));
    await h.flush();
    h.tick(25000);
    worker.respond(1, { ready: true });
    for (const load of loads) assert.equal((await load).ready, true);
    assert.equal(worker.posts[2].transfer[0], audio);
    h.tick(59999);
    worker.respond(2, { decision: { word: "second" } });
    assert.equal((await second).word, "second");
    assert.equal(worker.posts.length, 3);
    assert.equal(h.timers.size, 0);
  });

  test(name + " expires only the waiter, skips failed transfers and retries a failed preload", async () => {
    const h = harness(chromium);
    const first = h.request(1, "transcribe");
    const second = h.request(2, "transcribe");
    const expired = h.request(3, "preload");
    await h.flush();
    const [worker] = h.workers;
    h.tick(35000);
    worker.respond(0, { ok: false, error: "bad clip" });
    assert.equal((await first).error, "bad clip");
    h.tick(25000);
    assert.equal((await expired).error, "Worker queue timed out");
    assert.ok(!worker.stopped);
    const bad = h.request(3, "transcribe", { audio: new ArrayBuffer(4) });
    const load = h.request(1, "preload");
    await h.flush();
    const post = worker.postMessage.bind(worker);
    worker.postMessage = (data, transfer) => {
      if (transfer.length) throw new Error("bad transfer");
      post(data, transfer);
    };
    worker.respond(1, { decision: { word: "second" } });
    assert.equal((await second).word, "second");
    assert.equal((await bad).error, "bad transfer");
    worker.respond(2, { ok: false, error: "load failed" });
    assert.equal((await load).error, "load failed");
    const retry = h.request(3, "preload");
    await h.flush();
    worker.respond(3, { ready: true });
    assert.equal((await retry).ready, true);
    assert.equal(h.timers.size, 0);
  });

  test(name + " drains active and waiting requests on last idle and active timeout", async () => {
    const h = harness(chromium);
    for (const reason of ["Extension host stopped", "Worker timed out"]) {
      const pending = [h.request(1, "preload"), h.request(2, "preload"), h.request(2, "transcribe")];
      await h.flush();
      const worker = h.workers.at(-1);
      await h.idle(1);
      assert.ok(!worker.stopped);
      if (reason === "Worker timed out") h.tick(30000);
      else await h.idle(2);
      for (const response of await Promise.all(pending)) assert.equal(response.error, reason);
      assert.ok(worker.stopped);
      assert.equal(worker.posts.length, 1);
      assert.equal(h.timers.size, 0);
      await h.flush();
    }
    assert.equal(h.workers.length, 2);
  });

  test(name + " expires a waiting text request without interrupting an active tab's score", async () => {
    const h = harness(chromium);
    const first = h.request(1, "scoreText");
    const next = h.request(2, "scoreText");
    const waiting = h.request(3, "loadTextModel");
    await h.flush();
    const [text] = h.workers;
    assert.equal(text.posts.length, 1);
    h.tick(21000);
    text.respond(0, { decision: { word: "first" } });
    assert.equal((await first).word, "first");
    h.tick(4000);
    assert.equal((await waiting).error, "Worker queue timed out");
    h.tick(25000);
    assert.ok(!text.stopped);
    text.respond(1, { decision: { word: "second" } });
    assert.equal((await next).word, "second");
    assert.equal(text.posts.length, 2);
    const retry = h.request(3, "loadTextModel");
    await h.flush();
    text.respond(2, { win: 12 });
    assert.equal((await retry).win, 12);
  });

  test(name + " routes overlapping scores separately from audio and recovers after a crash", async () => {
    const h = harness(chromium);
    const one = h.request(1, "loadTextModel");
    await h.flush();
    const [text] = h.workers;
    assert.equal(h.workers.length, 1);
    assert.ok(text.url.endsWith("/text-model-worker.mjs"));
    const sharedLoad = h.request(2, "loadTextModel");
    const two = h.request(2, "scoreText", { left: ["word"], right: [] });
    const audio = new ArrayBuffer(16);
    const three = h.request(3, "transcribe", { audio });
    await h.flush();
    const whisper = h.workers[1];
    assert.ok(whisper.url.endsWith("/whisper-module-worker.js"));
    assert.equal(whisper.posts[0].transfer[0], audio);
    assert.equal(text.posts.length, 1);
    text.respond(0, { win: 12 });
    assert.equal((await one).win, 12);
    assert.equal((await sharedLoad).win, 12);
    assert.equal(text.posts[1].data.left[0], "word");
    const queued = h.request(1, "scoreText");
    await h.flush();
    text.onerror({ message: "lost text" });
    assert.equal((await two).error, "lost text");
    assert.equal((await queued).error, "lost text");
    assert.ok(text.stopped);
    assert.ok(!whisper.stopped);
    const again = h.request(1, "scoreText", { left: [], right: [] });
    await h.flush();
    text.onerror({ message: "old worker" });
    assert.ok(!h.workers[2].stopped);
    h.workers[2].respond(0, { decision: { word: "new" } });
    assert.equal((await again).word, "new");
    whisper.respond(0, { decision: { word: "audio" } });
    assert.equal((await three).word, "audio");
    await h.idle(3);
    await h.flush();
    assert.ok(!whisper.stopped && !h.workers[2].stopped, "last audio tab closed between text requests");
    const next = h.request(1, "scoreText");
    await h.flush();
    assert.equal(h.workers.length, 3);
    h.workers[2].respond(1, { decision: { word: "same worker" } });
    assert.equal((await next).word, "same worker");
    h.tick(5000);
    await h.flush();
    assert.ok(whisper.stopped && h.workers[2].stopped);
    assert.equal(h.timers.size, 0);
  });

  test(name + " keeps a Rules-only request alive across idle signals and unloads after the queue", async () => {
    const h = harness(chromium);
    const load = h.request(1, "loadTextModel");
    await h.idle(1);
    await h.flush();
    const [text] = h.workers;
    assert.ok(!text.stopped);
    text.respond(0, { win: 12 });
    assert.equal((await load).win, 12);
    const score = h.request(2, "scoreText");
    await h.flush();
    h.tick(30000);
    assert.equal((await score).error, "Worker timed out");
    assert.ok(text.stopped);
    const retry = h.request(1, "loadTextModel");
    await h.flush();
    h.workers[1].respond(0, { win: 12 });
    assert.equal((await retry).win, 12);
    await h.idle(1);
    assert.ok(!h.workers[1].stopped);
    h.tick(5000);
    await h.flush();
    assert.ok(h.workers[1].stopped);
    assert.equal(h.timers.size, 0);
  });
}
