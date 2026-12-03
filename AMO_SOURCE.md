# AMO source notes

This repository is the extension source. `build.sh` copies checked-in files
without bundling and creates:

- `dist/uncensored-youtube-firefox-1.6.4.zip`
- `dist/uncensored-youtube-chromium-1.6.4.zip`

Build and validate with:

```sh
npm run test:release
```

Local Whisper and context inference require checked-in third-party and model artifacts:

- `src/vendor/transformers.min.js`
- `src/vendor/ort-wasm-simd-threaded.asyncify.{mjs,wasm}`
- `src/models/whisper-tiny.en/**` (the encoder is patched to accept inputs shorter than 30 s:
  `tools/make-truncatable-encoder.py`)
- `src/models/acoustic-head-cnn.bin` and `src/models/text-model.bin` (binary float32/int8 model
  weights only; parsed and evaluated in plain JS by `src/acoustic-head.js` and `src/text-model.js`
  with no `eval`, `Function`, or WASM)

No remote code is loaded. `whisper-module-worker.js` imports the local
Transformers.js bundle, and `whisper-local.js` restricts model loading to the
extension.

The vendored JavaScript contains two review-oriented patches:

- Emscripten `new Function(...)` method helpers use generic dispatchers.
- The dynamic ONNX loader is disabled because the local ONNX Runtime path is
  always used.
