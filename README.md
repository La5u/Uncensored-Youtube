# Uncensored

Uncensored restores words hidden as `[__]` in YouTube captions, primarily for
deaf and hard-of-hearing viewers. Audio, captions, and inference stay local.

## Modes

Use the popup switch to stop all processing. The slider defaults to **Automatic**.

| Mode | Behavior | CPU load |
| --- | --- | --- |
| Rules only | Use caption context and leave uncertain slots blank. | Minimal |
| Rules first | Let Whisper check slots the text model cannot confidently fill. | Moderate |
| Automatic | Selects a mode for the next video based on device speed. | Moderate or high |
| Whisper first | Check every slot with Whisper and use rules if audio is still pending at display time. | High |
| Whisper only | Local Whisper only. | High |

Automatic starts with **Rules first**. After five timed windows, it selects **Whisper first** if the median of the last 15 windows fits within 0.74 s per window plus 0.64 s per blank. Timings are device-specific and exclude the first window after model load. The popup shows “measuring” during calibration.

Older settings carry over. Enabling both switches selects Automatic. Off or both switches off disables the extension with Automatic selected. The evaluator calls Whisper first `rules+whisper`.

<!-- evaluation-metrics:start -->
### Evaluation snapshot

The canonical snapshot is [`docs/evaluation-metrics.json`](docs/evaluation-metrics.json), as of 2026-10-02.

| Tier | Status | Scored slots | Precision | Coverage |
| --- | --- | ---: | ---: | ---: |
| Manual-auto | development (historical) | 26,429 | 89.60% | 44.81% |
| Synthetic | development (historical) | 149,135 | 89.94% | 40.16% |
| Auto-auto | development (historical) | 10 | 100.00% | 80.00% |
| Historical validation (unverified) | diagnostic | 9 | 100.00% | 11.11% |
| Held-out test | held-out-test | — | — | — |
| Any-candidate oracle | diagnostic | — | 90.81% | 49.83% |
| Synthetic Filmot gap sample, rules-only | diagnostic (stale/superseded) | 110 | 85.37% | 31.82% |
| Manual Filmot wave, rules-only | diagnostic (stale/superseded) | 275 | 69.72% | 27.64% |
| Dense audio set, rules only | diagnostic (stale/superseded) | 2,493 | 94.87% | 49.66% |
| Dense audio set, Whisper only | diagnostic (stale/superseded) | 2,449 | 96.52% | 85.99% |
| Dense audio set, Whisper first | diagnostic (stale/superseded) | 2,449 | 96.34% | 90.28% |
| Dense audio set, rules first | diagnostic (stale/superseded) | 2,449 | 95.08% | 89.10% |

Development rows are in-sample.
Historical development scores have no recorded evaluator fingerprints.
No held-out test score is available.
Rows marked stale/superseded describe older versions of the code.

<details>
<summary>Evaluator fingerprint differences</summary>

| Source report | Changed | Missing |
| --- | --- | --- |
| Synthetic Filmot gap sample, rules-only | rules, rulesAux, rulesEngine | decision, textModel |
| Manual Filmot wave, rules-only | rules, rulesAux, rulesEngine | decision, textModel |
| Dense audio set, rules only | rulesEngine | decision, textModel |
| Dense audio set, Whisper only | rulesEngine | decision, transcriptGeneration |
| Dense audio set, Whisper first | rulesEngine | decision, transcriptGeneration |
| Dense audio set, rules first | rulesEngine | decision, transcriptGeneration, textModel |

- rules `4356:39:d9bx96`
- rulesAux `7bu55f`
- rulesEngine `14vinr6`
- decision `66f3lo`
- transcriptGeneration `14ci9rv`
- textModel `1i9f6n5`

</details>
<!-- evaluation-metrics:end -->

The later [frozen audio comparison](docs/FROZEN_AUDIO_EXPERIMENT.md) is documented
separately as a historical diagnostic: its reports lack the creator-manifest
provenance required for canonical held-out metrics.

### Evaluation caveats

The popup shows rounded historical estimates. Rules only used 160 English videos
with 6,706 scored slots. The standard audio modes used 158 with 6,599 scored slots.
The estimates come from earlier versions and cannot establish the size of a
difference between modes on a shared sample.

Development videos are selected for English captions and supported words.
Synthetic pairs hide words in an uncensored automatic track and keep the original
timeline. They provide primary rule evidence. Manual-auto pairs align a censored
automatic track to a separate manual one and provide secondary evidence.
Neither sample represents the prevalence of censorship on YouTube. Metrics are
micro-averaged per caption slot, which gives prolific creators more influence.
Evaluator reports also include `summary.creatorMacro` and
`summary.creatorMacroByPairClass`, which weight each identified creator equally.
The archived replay's roughly 223k slots include both labeled and unlabeled
slots; accuracy is computed from labeled slots only, with unlabeled slots
reported separately. Manual caption omissions, paraphrases, and timing
differences can still introduce alignment error.

## Architecture

- `page-hook.js` observes YouTube JSON3 captions and SABR media responses.
- `timedtext.js` parses captions and gives every `[__]` slot a stable identity.
- `rules-compiler.js` validates and expands reusable rule declarations.
- `rule-data/` separates language sets, exact rules, and grammar;
  `rules-data.js` assembles them with compact candidate priors, and `rules.js`
  supplies replacements and Whisper candidates.
- `sabr-parser.js` extracts audio already downloaded for playback.
- `audio-capture.js` decodes only token-adjacent audio, queues inference, and
  reapplies results when YouTube redraws its rolling caption rows.
- `inference-host.js` runs text scoring and Whisper in separate workers shared
  by tabs. Chromium uses an offscreen document and Firefox uses its background
  page. Each text request sends at most 12 tokens on each side of a blank.
  The bundled SIMD kernel is optional. JavaScript runs in the same worker
  when SIMD is unavailable.

Caption, audio, and DOM state are scoped by video, track, and navigation
generation. In Whisper first, original blanks stay in the caption response
until audio is available. If a rule is needed when a cue first appears, the
displayed word stays stable until a seek, track change or mode switch.
Rules only and Rules first can show temporary deterministic fills while text
scoring is unavailable. Repeated caption responses exclude temporary fills.
An empty or failed reload leaves the last usable track in place.

While waiting for captions, the extension buffers up to 180 seconds of
compressed audio (8 MiB or 128 segments maximum). Decoding starts only for
pending slots and stops when the track has no blanks.
Decoded segments are discarded when no pending token needs them.
Whisper transport or inference failures get at most one retry after 250 ms.
Valid empty decisions remain abstentions. Superseded navigation, track, seek, or
mode requests do not retry or apply stale results. Queued Whisper requests
expire individually after 60 seconds. A timeout during inference resets that
worker and rejects its pending requests.

The local quantized `whisper-tiny.en` model runs through vendored
Transformers.js and ONNX Runtime Web. No remote code is loaded. Whisper does not
transcribe freely. It encodes one window of up to 30 s starting 3 s before the next
upcoming slot (only the real audio plus 2 s of silence, not Whisper's usual 30 s
of padding) and scores every slot inside it: each allowed word is scored as the
continuation of the caption words spoken since the window start. It fills only
when the best word's log probability is at least -4, and uses the next caption
word to choose among forms such as `fuck`/`fucking`. Upcoming slots are scored
first so words are usually ready before their captions appear.
A small classifier (`acoustic-head.js`, `models/acoustic-head-cnn.bin`) reads
the encoder states around every slot, and its word probabilities are fused with
Whisper's scores. The fused word is used when it clears a threshold, else
Whisper's word; where Whisper is confident, a fused word of the same family
keeps Whisper's form (`fuck`/`fucking`). Fused changes are labelled
`acoustic-fusion`. It is on by default; the popup's "Sound check for unclear
words" switches it off. If its weights fail to load, Whisper runs without it;
a weight file without fusion parameters only fills slots where Whisper abstains
or nearly ties. Measured precision / coverage (Whisper only 2026-11-15 synthetic rows; frozen and dense rows
re-measured 2026-11-18 on the 1.6.3 code, word-class rules off; JS evaluator, decoder → fusion):

| Pair class and set | Whisper only, decoder → fusion | Whisper first, fusion | Rules first, fusion |
| --- | --- | --- | --- |
| Unknown, frozen set | 97.15/90.48% → 97.16/94.72% | 96.94/95.06% | 89.02/87.33% |
| Manual-auto, dense set | 97.13/80.16% → 96.52/85.99% | 96.34/90.28% | 95.08/89.10% |
| Synthetic, 216 unseen videos | 97.50/87.83% → 97.74/94.43% | | |
| Synthetic, 32-creator test split | 96.21/80.79% → 96.47/89.80% | | |

### Word vocabularies

`ALLOWED_WORDS` is the broad set of supported censored words accepted from local
Whisper. `RULE_WORDS` is its conservative subset that deterministic context
rules may emit. A word can therefore be recognized from audio without becoming
a context-only guess. `WORD_ROLES` is a broader authoring catalog and does not
by itself permit runtime output.

Add newly supported censored words to `ALLOWED_WORDS` only after the
manual-auto audit confirms repeated whole-word evidence absent from visible
automatic captions. A split form such as `chicken [__]` does not validate
`chickenshit`. `NOT_CENSORED_WORDS` records swear labels that YouTube leaves visible in
those tracks and is disjoint from `ALLOWED_WORDS`; the vocabulary-discovery
audit skips them so a nearby visible swear cannot become a false new label. Promote one to `RULE_WORDS` only when an
exact rule or grammatical frame can identify it at the required precision. List
order is stable because Whisper uses it to break ties.

## Future plans
- Continue replacing broad wildcard rules with validated concrete alternatives.
- Continue validating creator-diverse paired-caption rules on held-out videos.
- Measure in-browser Whisper scoring latency and recalibrate its gate on new
  creator-diverse audio labels.
- Re-run the caption audit after vocabulary changes; keep visible automatic
  labels in `NOT_CENSORED_WORDS` and regenerate synthetic fixtures deliberately.
- Rule evidence gates are in [`docs/RULES.md`](docs/RULES.md).

## Limitations

- Local inference can finish after a caption scrolls away on slow hardware.
- Ambiguous visible rows are left unchanged rather than guessed.
- Seeking to discarded audio requires YouTube to fetch that media again.
- Only English is currently supported.

Enable debug logs in the YouTube tab, reload, and show Verbose messages:

```js
localStorage.setItem("uncensoredDebug", "1")
```

## Development

Whisper-only work should not change deterministic patterns unless rule behavior
is explicitly in scope.

Run tests, both builds, ZIP validation, and the archived corpus regression.
When the local archive reports are present, the replay checks at least 200,000
unique slots.

```sh
npm test
```

Before release, also require metric provenance and run pinned Firefox lint:

```sh
npm run test:release
```

A clean checkout without private reports skips the full archived replay and
strict source verification. It still checks the metrics table and runs a
miniature replay. A partial set of metric source reports fails the release check.

The release check validates the canonical metrics snapshot and generated README
table. After an intentional handoff update, regenerate that table with:

```sh
node tools/evaluation-metrics.js --write-readme
```

Optional checks:

```sh
npm test -- --benchmark
npm test -- --benchmark --benchmark-manifest=path/to/fixtures.json
npm test -- --browsers --chromium-only --workspace URL [URL...]
npm test -- --all --chromium-only --workspace URL [URL...]
```

The optional benchmark compares four offline modes on the same labeled slots
in each tier. It requires local caption pairs and audio. See the
[benchmark procedure](docs/DEVELOPMENT.md#paired-mode-benchmark) for scoring details.

The native, headless Firefox smoke checks one URL only (no SPA, pause, or
playlist coverage). It defaults to the an5 video, `whisper-first`, and 90 s:

```sh
npm run test:firefox
# Recommended strict pure-audio check:
npm run test:firefox -- --mode=whisper --rate=1 --seek=20:45 --until=90 \
  --expect=fucking 'https://www.youtube.com/watch?v=an5iFYcjWUM'
```

Expected words are optional except in `rules` mode. See
[Firefox smoke details](docs/DEVELOPMENT.md#native-firefox-smoke) for dependencies,
isolation, evidence, and artifacts. The smoke test checks that the extension runs.
Accuracy requires separate tests for each mode.

Chromium separately covers multiple SPA redirects (requires network and Chromium;
keep `--workspace` or use safe headless execution):

```sh
node tools/browser-smoke.js --chromium-only --workspace --headless --via=search --mode=hybrid \
  'https://www.youtube.com/watch?v=kTeQSzHGWyw' \
  'https://www.youtube.com/watch?v=an5iFYcjWUM' \
  'https://www.youtube.com/watch?v=jNQXAC9IVRw'
```

Both runners accept `off`, `rules`, `rules-first`, `whisper-first`, and `whisper`;
legacy aliases `both-off`, `rules-only`, `hybrid`, and `whisper-only` remain.
Chromium also accepts `--via=search|direct|home`, `--auto-next=N`,
`--until=SECONDS`, `--pause=SECONDS`, and `--verbose`. The navigation-expression
unit test runs without launching browsers.

Specialized corpus acquisition, benchmark evaluation, audio annotation, and
rule-mining workflows live in
[`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md). Provenance details remain in
[`docs/CAPTION_CORPUS_AUDIT.md`](docs/CAPTION_CORPUS_AUDIT.md); the auxiliary
text-source notes are in
[`docs/OPENSUBTITLES_EXPANDED_AUX.md`](docs/OPENSUBTITLES_EXPANDED_AUX.md) and
[`docs/SBCSAE_CORPUS.md`](docs/SBCSAE_CORPUS.md).

## Build

```sh
./build.sh 1.6.3
```

This creates separate Chromium and Firefox ZIPs in `dist/`. See
[AMO_SOURCE.md](AMO_SOURCE.md) for submission and vendored-runtime notes.
