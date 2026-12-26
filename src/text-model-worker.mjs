import "./text-model.js";

const api = globalThis.UncensoredTextModel;
let ready;

async function loadKernel() {
  try {
    const response = await fetch(new URL("./text-linear.wasm", import.meta.url));
    if (!response.ok) return null;
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
    return instance.exports;
  } catch {
    // SIMD may be unavailable. Keep plain JS inference in this same worker.
    return null;
  }
}

async function loadModel() {
  const [result, kernel] = await Promise.all([
    api.load(new URL("./models/text-model.bin", import.meta.url).href),
    loadKernel()
  ]);
  if (!result.model) throw new Error(result.error);
  return kernel ? api.withSimd(result.model, kernel) : result.model;
}

globalThis.onmessage = async function onTextMessage(event) {
  const { id, type, left, right } = event.data;
  try {
    if (!ready) {
      ready = loadModel().catch(error => {
        ready = null;
        throw error;
      });
    }
    const model = await ready;
    if (type === "loadTextModel") {
      globalThis.postMessage({ id, ok: true, win: model.win, models: model.models.length, simd: Boolean(model.linear) });
    } else {
      const probs = api.scoreSlices(model, left, right);
      const { word, p } = api.top(model, probs);
      globalThis.postMessage({ id, ok: true, decision: { word, p, probs } });
    }
  } catch (error) {
    globalThis.postMessage({ id, ok: false, error: error.message || String(error) });
  }
};
