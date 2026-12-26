# AMO source notes

This repository is the extension source. `build.sh` copies checked-in files
without bundling and creates:

- `dist/uncensored-youtube-firefox-1.6.5.zip`
- `dist/uncensored-youtube-chromium-1.6.5.zip`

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
  weights parsed by `src/acoustic-head.js` and `src/text-model.js`)
- `src/text-linear.wasm` accelerates the text model's linear layers in
  `src/text-model-worker.mjs`. Its complete source is `tools/text-linear.wat`.
  The worker falls back to JavaScript when SIMD is unavailable.

To reproduce the checked-in kernel with WABT 1.0.39, run the following command.

```sh
npx --yes --package=wabt@1.0.39 wat2wasm tools/text-linear.wat -o src/text-linear.wasm
```

No remote code is loaded. `whisper-module-worker.js` imports the local
Transformers.js bundle, and `whisper-local.js` restricts model loading to the
extension.

The vendored JavaScript contains two review-oriented patches:

- Emscripten `new Function(...)` method helpers use generic dispatchers.
- The dynamic ONNX loader is disabled because the local ONNX Runtime path is
  always used.
