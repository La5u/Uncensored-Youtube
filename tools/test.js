const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawnSync } = require("child_process");

const root = path.join(__dirname, "..");
const flags = new Set(process.argv.slice(2));
const release = flags.has("--release");

// A clean checkout has no private source reports. A partial set must fail the release check.
const sources = require("../docs/evaluation-metrics.json").rows.flatMap(row => row.source ? [row.source.report] : []);
const generated = path.join(root, "corpus/generated");
const corpusAvailable = sources.some(file => fs.existsSync(path.resolve(root, file))) ||
  (fs.existsSync(generated) && fs.readdirSync(generated).some(name => name.endsWith(".json")));
if (release && !corpusAvailable) console.log("Skipping strict metrics provenance: none of the private source reports are available.");
run("node", ["tools/evaluation-metrics.js", "--check",
  ...(release && corpusAvailable ? ["--strict-provenance"] : [])]);

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, NO_UPDATE_NOTIFIER: "1" }
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed (${result.signal || result.status})`);
}

function withScratch(task) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uncensored-benchmark-"));
  try { task(directory); }
  finally { fs.rmSync(directory, { recursive: true }); }
}

function benchmark(directory) {
  const { modes } = require("./benchmark-modes");
  const selection = process.argv.find(arg => arg.startsWith("--benchmark-manifest="));
  const manifest = selection ? selection.slice("--benchmark-manifest=".length) : "tools/whisper-audio-fixtures.json";
  for (const mode of modes) {
    const file = path.join(directory, mode + ".json");
    const cache = mode === "rules+whisper" ? ["--transcripts", path.join(directory, "whisper-only.json")] : [];
    run("node", ["tools/evaluate-whisper-only.js", "--mode", mode, "--rulesScoring", "strict",
      "--manifest", manifest, ...cache, "--output", file]);
  }
  run("node", ["tools/benchmark-modes.js", directory, manifest]);
}

function archivedBenchmark() {
  const reports = [
    "corpus/generated/paired-rules-only-report.json",
    "corpus/generated/youtube-rules-only-improved-final.json",
    "corpus/generated/unpaired-rules-only-final.json"
  ];
  if (!reports.every((file) => fs.existsSync(path.join(root, file)))) {
    console.log("Skipping archived benchmark: archived reports are not available.");
    return;
  }
  withScratch(directory => run("node", ["tools/archived-rules-benchmark.js", "--minimum-slots", "200000",
    "--output", path.join(directory, "archive.json")]));
}

function javascriptFiles(directory) {
  return fs.readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? javascriptFiles(file) : /\.m?js$/.test(entry.name) ? [file] : [];
  });
}

for (const file of ["src", "tools", "tests"].flatMap(javascriptFiles)) {
  run("node", ["--check", file]);
}
for (const file of fs.readdirSync(path.join(root, "tests")).filter((name) => name.endsWith(".test.js")).sort()) {
  run("node", [path.join("tests", file)]);
}
for (const file of fs.readdirSync(path.join(root, "tests")).filter((name) => name.endsWith(".test.py")).sort()) {
  run("python3", [path.join("tests", file)]);
}
const browsers = ["firefox", "chromium"];
const manifests = browsers.map((browser) => JSON.parse(fs.readFileSync(path.join(root, `manifest.${browser}.json`))));
const version = manifests[0].version;
if (manifests.some((manifest) => manifest.version !== version)) throw new Error("Manifest versions differ");
run("./build.sh", []);
for (const browser of browsers) {
  const staged = JSON.parse(fs.readFileSync(path.join(root, "dist", browser, "manifest.json")));
  if (staged.version !== version) throw new Error(`Wrong staged ${browser} version: ${staged.version}`);
  run("unzip", ["-tq", `dist/uncensored-youtube-${browser}-${version}.zip`]);
}
if (release) {
  run("npx", ["--yes", "web-ext@10.6.0", "lint",
    "--source-dir", "dist/firefox", "--warnings-as-errors"]);
}
archivedBenchmark();
if (flags.has("--benchmark") || flags.has("--all")) withScratch(benchmark);
if (flags.has("--browsers") || flags.has("--all")) {
  run("node", ["tools/browser-smoke.js", ...process.argv.slice(2).filter(function browserArgument(arg) {
    return !arg.startsWith("--benchmark-manifest=") && !["--all", "--benchmark", "--browsers", "--release"].includes(arg);
  })]);
}
