"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

function harness(chromium) {
  const workers = [], timers = new Map();
  let listener, offscreen, restart, onRemoved, open = false, timerId = 0;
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
    setTimeout(fn, ms) { timers.set(++timerId, { fn, ms }); return timerId; },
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
    workers, timers, restart, remove: id => onRemoved(id),
    request: (id, type, data) => send(id, { uncensoredWhisper: true, type, data }),
    idle: id => send(id, { uncensoredIdle: true }),
    flush: () => new Promise(resolve => setImmediate(resolve)),
    tick(ms) {
      const [id, timer] = Array.from(timers).find(([, task]) => task.ms === ms);
      timers.delete(id);
      timer.fn();
    }
  };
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
  test(name + " routes overlapping scores separately from audio and recovers after a crash", async () => {
    const h = harness(chromium);
    const one = h.request(1, "loadTextModel");
    await h.flush();
    const [text] = h.workers;
    assert.equal(h.workers.length, 1);
    assert.ok(text.url.endsWith("/text-model-worker.mjs"));
    const two = h.request(2, "scoreText", { left: ["word"], right: [] });
    const audio = new ArrayBuffer(16);
    const three = h.request(3, "transcribe", { audio });
    await h.flush();
    const whisper = h.workers[1];
    assert.ok(whisper.url.endsWith("/whisper-module-worker.js"));
    assert.equal(whisper.posts[0].transfer[0], audio);
    assert.equal(text.posts[1].data.left[0], "word");
    text.respond(1, { decision: { word: "answer" } });
    assert.equal((await two).word, "answer");
    text.onerror({ message: "lost text" });
    assert.equal((await one).error, "lost text");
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
