// Supply the browser worker API and local extension resources in a Node worker.
import { readFile } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";

globalThis.fetch = async (path) => {
  const url = new URL(path);
  if (!workerData.simd && url.pathname.endsWith(".wasm")) throw new Error("SIMD unavailable");
  const buffer = await readFile(url);
  return { ok: true, arrayBuffer: () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) };
};
globalThis.postMessage = (data) => parentPort.postMessage(data);

await import("../src/text-model-worker.mjs");
parentPort.on("message", data => globalThis.onmessage({ data }));
