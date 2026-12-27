const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const evaluator = require("./evaluate-whisper-only");
const metricsPath = path.join(root, "docs", "evaluation-metrics.json");
const readmePath = path.join(root, "README.md");
const start = "<!-- evaluation-metrics:start -->";
const end = "<!-- evaluation-metrics:end -->";
const defaultAcousticHead = "src/models/acoustic-head-cnn.bin";
const defaultTextModel = "src/models/text-model.bin";
const rulesFingerprintKeys = ["rulesFingerprint", "rulesAuxFingerprint", "rulesEngineFingerprint"];
const extraFingerprintKeys = ["decisionFingerprint", "transcriptGenerationFingerprint", "textModelFingerprint"];
const fingerprintKeys = [...rulesFingerprintKeys, ...extraFingerprintKeys];
const heldOutStatuses = new Set(["held-out-validation", "held-out-test"]);
const disallowedProspectiveSkipReasons = new Set(["incomplete audio coverage", "missing audio", "missing captions"]);

function load(file = metricsPath) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function resolve(file) {
  return path.isAbsolute(file) ? file : path.join(root, file);
}

function sha256(text) {
  return `sha256:${crypto.createHash("sha256").update(text).digest("hex")}`;
}

function reportFingerprint(file) {
  return sha256(fs.readFileSync(resolve(file), "utf8"));
}

function currentFingerprints() {
  return {
    rulesFingerprint: evaluator.rulesFingerprint(),
    rulesAuxFingerprint: evaluator.auxiliaryRulesFingerprint(),
    rulesEngineFingerprint: evaluator.rulesEngineFingerprint(),
    decisionFingerprint: evaluator.decisionFingerprint(),
    transcriptGenerationFingerprint: evaluator.transcriptGenerationFingerprint("", defaultAcousticHead),
    textModelFingerprint: evaluator.textModelFingerprint(defaultTextModel)
  };
}

function requiredFingerprintKeys(mode, rulesScoring) {
  const normalized = normalizeMode(mode);
  const keys = [...rulesFingerprintKeys, "decisionFingerprint"];
  if (normalized && normalized !== "rules-only") keys.push("transcriptGenerationFingerprint");
  if ((normalized === "rules-only" && rulesScoring !== "any-candidate") || normalized === "rules-first") {
    keys.push("textModelFingerprint");
  }
  return keys;
}

function fingerprintMismatches(source, current = currentFingerprints()) {
  const keys = new Set(requiredFingerprintKeys(source.mode, source.rulesScoring));
  for (const key of extraFingerprintKeys) {
    if (source[key]) keys.add(key);
  }
  return [...keys].filter((key) => source[key] !== current[key]);
}

function normalizeMode(mode) {
  return mode === "hybrid" ? "rules+whisper" : mode;
}

function strictProvenanceRequested(options = {}) {
  return options === true || options.strictProvenance === true;
}

function hasSourceReports(data, directory = root) {
  return data.rows.some(row => row.source && fs.existsSync(path.resolve(directory, row.source.report)));
}

function percent(value) {
  return value == null ? "—" : `${(value * 100).toFixed(2)}%`;
}

function verifyCreatorManifest(row, source, report) {
  const reportManifest = typeof report.creatorManifest === "string" ? report.creatorManifest.trim() : "";
  const reportFingerprint = typeof report.creatorManifestFingerprint === "string"
    ? report.creatorManifestFingerprint.trim() : "";
  const expectedManifest = typeof source.creatorManifest === "string" ? source.creatorManifest.trim() : "";
  const expectedFingerprint = typeof source.creatorManifestFingerprint === "string"
    ? source.creatorManifestFingerprint.trim() : "";
  const claimsManifest = reportManifest || reportFingerprint || expectedManifest || expectedFingerprint ||
    report.creatorSplit === "test" || report.prospective === true;
  const heldOut = heldOutStatuses.has(row.status);

  if (!claimsManifest) {
    if (heldOut) throw new Error(`Held-out source report for ${row.id} lacks creator manifest provenance.`);
    return null;
  }
  if (!reportManifest || !reportFingerprint) {
    throw new Error(`Source report creator manifest provenance is incomplete for ${row.id}`);
  }
  if (expectedManifest && resolve(expectedManifest) !== resolve(reportManifest)) {
    throw new Error(`Source report creator manifest mismatch for ${row.id}`);
  }
  if (expectedFingerprint && expectedFingerprint !== reportFingerprint) {
    throw new Error(`Source report creator manifest fingerprint mismatch for ${row.id}`);
  }

  let manifest;
  try {
    manifest = evaluator.loadCreatorManifest(resolve(reportManifest));
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new Error(`Missing creator manifest for ${row.id}: ${reportManifest}`);
    }
    throw new Error(`Invalid creator manifest for ${row.id}: ${error.message || error}`);
  }
  const actualFingerprint = manifest.fingerprint;
  if (actualFingerprint !== reportFingerprint) {
    throw new Error(`Creator manifest fingerprint mismatch for ${row.id}: ${actualFingerprint}`);
  }
  if (report.creatorSplit === "test" && report.prospective !== true) {
    throw new Error(`Test source report for ${row.id} must be prospective.`);
  }
  if (report.prospective === true && report.creatorSplit !== "test") {
    throw new Error(`Prospective source report for ${row.id} must use the test creator split.`);
  }
  if (heldOut) {
    const expectedSplit = row.status === "held-out-test" ? "test" : "validation";
    if (report.creatorSplit !== expectedSplit) {
      throw new Error(`Source report creator split mismatch for ${row.id}: ${report.creatorSplit || "missing"}`);
    }
    if (row.status === "held-out-test" && report.prospective !== true) {
      throw new Error(`Held-out test source report for ${row.id} must be prospective.`);
    }
  }
  const prospectiveTest = report.prospective === true || report.creatorSplit === "test" || row.status === "held-out-test";
  if (prospectiveTest) {
    if (manifest.manifest.prospective !== true) {
      throw new Error(`Creator manifest for ${row.id} must be prospective.`);
    }
    if (report.pairClass !== "manual-auto") {
      throw new Error(`Prospective test source report for ${row.id} must use pairClass manual-auto.`);
    }
    if (report.rulesScoring !== "strict") {
      throw new Error(`Prospective test source report for ${row.id} must use strict rulesScoring.`);
    }
    if (report.limit != null && report.limit !== 0) {
      throw new Error(`Prospective test source report for ${row.id} cannot use --limit.`);
    }
    if (report.allowUnscored === true) {
      throw new Error(`Prospective test source report for ${row.id} cannot use allowUnscored.`);
    }
    const validity = evaluator.validateProspectiveSummary(report.summary, manifest.manifest);
    if (!validity.valid) {
      throw new Error(`Prospective test source report for ${row.id} failed minimum thresholds ` +
        `(${validity.creatorCount}/${validity.minimumCreators} creators, ${validity.scoredSlots}/${validity.minimumSlots} slots).`);
    }
  }
  return manifest;
}

function validateFixtureRecords(report, expected, creatorManifest) {
  if (!Array.isArray(report.fixtures) || !report.fixtures.length) {
    throw new Error("Report is missing valid fixture records.");
  }
  const prospectiveTest = report.prospective === true || report.creatorSplit === "test" ||
    expected.status === "held-out-test";
  for (const fixture of report.fixtures) {
    if (!fixture || typeof fixture !== "object" || typeof fixture.name !== "string" || !fixture.name.trim()) {
      throw new Error("Invalid fixture record in report.");
    }
    if (fixture.skipped !== true) {
      if (!Array.isArray(fixture.results)) {
        throw new Error(`Fixture ${fixture.name} is missing results array.`);
      }
      for (const result of fixture.results) {
        if (!result || typeof result !== "object" || !Array.isArray(result.expected) ||
            typeof result.correct !== "boolean") {
          throw new Error(`Invalid result record in fixture ${fixture.name}.`);
        }
        const anyCandidate = result.candidateScoring === true;
        const candidates = Array.isArray(result.candidates) ? result.candidates : [];
        const word = typeof result.word === "string" ? result.word : "";
        const expectedAttempted = anyCandidate ? candidates.length > 0 : Boolean(word);
        const expectedCorrect = result.expected.length > 0 && (anyCandidate
          ? candidates.some((candidate) => evaluator.isCorrect(candidate, result.expected, result.context || ""))
          : Boolean(word) && evaluator.isCorrect(word, result.expected, result.context || ""));
        if (typeof result.attempted === "boolean" && result.attempted !== expectedAttempted) {
          throw new Error(`Invalid attempted flag in fixture ${fixture.name}.`);
        }
        if (result.correct !== expectedCorrect) {
          throw new Error(`Result correctness does not match record in fixture ${fixture.name}.`);
        }
      }
    } else if (prospectiveTest &&
        (!fixture.reason || disallowedProspectiveSkipReasons.has(fixture.reason))) {
      throw new Error(`Prospective test report dropped fixture ${fixture.name} (${fixture.reason || "unspecified"}).`);
    }
    if (prospectiveTest) {
      if (!creatorManifest || !evaluator.isProspectiveTestFixture(fixture, creatorManifest)) {
        throw new Error(`Fixture ${fixture.name} is not a valid prospective test fixture.`);
      }
    } else if (report.creatorSplit === "validation" && creatorManifest &&
        evaluator.creatorSplitForRecord(fixture, creatorManifest) !== "validation") {
      throw new Error(`Fixture ${fixture.name} does not match the validation creator split.`);
    }
  }
  const recomputed = evaluator.summarize(report.fixtures);
  const summary = report.summary;
  for (const key of ["scoredCount", "attemptedCount", "correctCount"]) {
    if (summary[key] !== recomputed[key]) {
      throw new Error(`Report summary ${key} does not match fixture records (${summary[key]} != ${recomputed[key]}).`);
    }
  }
  for (const key of ["evaluatedCount", "unscoredCount", "acceptedCount", "scoredAcceptedCount",
      "unscoredAcceptedCount", "fixtureCount", "skippedFixtureCount"]) {
    if (summary[key] != null && summary[key] !== recomputed[key]) {
      throw new Error(`Report summary ${key} does not match fixture records (${summary[key]} != ${recomputed[key]}).`);
    }
  }
  if (summary.creatorMacro) {
    // The pinned 1.6.3 diagnostics grouped by raw IDs/names and counted
    // "Unknown creator". Reproduce their grouping only for archive validation.
    const macro = expected.legacyGrouping && !prospectiveTest && !creatorManifest
      ? evaluator.creatorMacro(report.fixtures, fixture => {
        const key = fixture.creatorId || fixture.creator;
        return key === "unknown" ? null : key;
      }) : recomputed.creatorMacro;
    for (const key of ["creatorCount", "contributingCreatorCount", "attemptedCreatorCount"]) {
      if (summary.creatorMacro[key] != null && summary.creatorMacro[key] !== macro[key]) {
        throw new Error(`Report summary creatorMacro.${key} does not match fixture records.`);
      }
    }
  }
  if (prospectiveTest && creatorManifest) {
    const validity = evaluator.validateProspectiveSummary(recomputed, creatorManifest.manifest);
    if (!validity.valid) {
      throw new Error(`Prospective test fixture records failed minimum thresholds ` +
        `(${validity.creatorCount}/${validity.minimumCreators} creators, ${validity.scoredSlots}/${validity.minimumSlots} slots).`);
    }
  }
}

function verifySourceReport(row) {
  const source = row.source;
  let raw;
  try {
    raw = fs.readFileSync(resolve(source.report), "utf8");
  } catch (error) {
    throw new Error(`Missing source report for ${row.id}: ${source.report}`);
  }
  const actualFingerprint = sha256(raw);
  if (actualFingerprint !== source.reportFingerprint) {
    throw new Error(`Source report fingerprint mismatch for ${row.id}: ${actualFingerprint}`);
  }
  let report;
  try {
    report = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid source report JSON for ${row.id}: ${source.report}`);
  }
  const expectedMode = source.mode || row.mode;
  if (expectedMode && normalizeMode(expectedMode) !== report.mode) {
    throw new Error(`Source report mode mismatch for ${row.id}: ${report.mode || "missing"}`);
  }
  if (source.complete !== report.complete || report.complete !== true) {
    throw new Error(`Source report completion mismatch for ${row.id}`);
  }
  for (const key of fingerprintKeys) {
    if (source[key] && report[key] !== source[key]) {
      throw new Error(`Source report ${key} mismatch for ${row.id}`);
    }
  }
  validateReport(report, {
    mode: expectedMode,
    id: row.id,
    status: row.status,
    legacyGrouping: source.creatorGrouping === "legacy-id-or-name",
    creatorManifest: source.creatorManifest,
    creatorManifestFingerprint: source.creatorManifestFingerprint
  });
  const summary = report.summary;
  for (const [rowKey, reportKey] of [["scoredSlots", "scoredCount"], ["attempted", "attemptedCount"], ["correct", "correctCount"]]) {
    if (row[rowKey] != null && row[rowKey] !== summary[reportKey]) {
      throw new Error(`Source report ${reportKey} mismatch for ${row.id}`);
    }
  }
}

function validate(data, options = {}) {
  if (data.schemaVersion !== 1 || !Array.isArray(data.rows) || !data.asOf) {
    throw new Error("Invalid evaluation metrics schema.");
  }
  const ids = new Set();
  const current = currentFingerprints();
  const strictProvenance = strictProvenanceRequested(options);
  for (const row of data.rows) {
    if (!row.id || ids.has(row.id)) throw new Error(`Duplicate or missing metric id: ${row.id}`);
    ids.add(row.id);
    if (!["development", "held-out-validation", "held-out-test", "diagnostic"].includes(row.status)) {
      throw new Error(`Invalid metric status for ${row.id}: ${row.status}`);
    }
    if (row.available === false) continue;
    const heldOut = heldOutStatuses.has(row.status);
    if (heldOut) {
      if (["scoredSlots", "attempted", "correct"].some((key) =>
        !Number.isSafeInteger(row[key]) || row[key] < 0)) {
        throw new Error(`Held-out summary counts are missing or invalid for ${row.id}`);
      }
      if (!row.source) throw new Error(`Held-out metric ${row.id} requires source report provenance.`);
    }
    for (const key of ["precision", "coverage"]) {
      if (row[key] != null && (row[key] < 0 || row[key] > 1)) throw new Error(`Invalid ${key} for ${row.id}`);
    }
    if (row.scoredSlots != null && row.attempted != null && row.correct != null) {
      const precision = row.attempted ? row.correct / row.attempted : 0;
      const coverage = row.scoredSlots ? row.correct / row.scoredSlots : 0;
      if (row.correct < 0 || row.attempted < 0 || row.scoredSlots < 0 || row.correct > row.attempted || row.attempted > row.scoredSlots) {
        throw new Error(`Invalid summary counts for ${row.id}`);
      }
      if (row.precision != null && Math.abs(row.precision - precision) > 0.00001) {
        throw new Error(`Stale precision for ${row.id}`);
      }
      if (row.coverage != null && Math.abs(row.coverage - coverage) > 0.00001) {
        throw new Error(`Stale coverage for ${row.id}`);
      }
    }
    if (row.source) {
      if (typeof row.source.report !== "string" || !row.source.report.trim() ||
          !/^sha256:[a-f0-9]{64}$/u.test(row.source.reportFingerprint) || row.source.complete !== true) {
        throw new Error(`Invalid report provenance for ${row.id}`);
      }
      const isStaleDiagnostic = row.status === "diagnostic" && row.diagnostic === true &&
        (row.stale === true || row.superseded === true);
      if (row.source.creatorGrouping != null && (!isStaleDiagnostic || row.source.creatorGrouping !== "legacy-id-or-name")) {
        throw new Error(`Invalid historical creator grouping for ${row.id}`);
      }
      const completenessKeys = heldOut || !isStaleDiagnostic
        ? requiredFingerprintKeys(row.source.mode || row.mode, row.source.rulesScoring || row.rulesScoring)
        : rulesFingerprintKeys;
      if ((strictProvenance || heldOut) && completenessKeys.some((key) =>
        typeof row.source[key] !== "string" || !row.source[key].trim())) {
        throw new Error(`Incomplete evaluator fingerprints for ${row.id}`);
      }
      if (!fs.existsSync(resolve(row.source.report))) {
        if (strictProvenance || heldOut) throw new Error(`Missing source report for ${row.id}: ${row.source.report}`);
      } else {
        verifySourceReport(row);
      }
      const stale = fingerprintMismatches({ mode: row.mode, rulesScoring: row.rulesScoring, ...row.source }, current);
      if (stale.length && !isStaleDiagnostic) {
        throw new Error(`${row.id} is stale for ${stale.join(", ")}; mark it stale/superseded diagnostic.`);
      }
    }
  }
}

function validateReport(report, expected = {}) {
  if (!report || report.complete !== true) throw new Error("Cannot import an incomplete report.");
  if (!["whisper-only", "rules-only", "rules-first", "rules+whisper"].includes(report.mode)) {
    throw new Error(`Invalid report mode: ${report.mode}`);
  }
  if (expected.mode && normalizeMode(expected.mode) !== report.mode) {
    throw new Error(`Unexpected report mode: ${report.mode}; expected ${expected.mode}.`);
  }
  const summary = report.summary;
  const countKeys = ["evaluatedCount", "scoredCount", "attemptedCount", "correctCount",
    "acceptedCount", "scoredAcceptedCount", "unscoredAcceptedCount", "unscoredCount"];
  if (!summary || countKeys.some((key) => summary[key] != null &&
      (!Number.isInteger(summary[key]) || summary[key] < 0)) ||
      !Number.isInteger(summary.scoredCount) || !Number.isInteger(summary.attemptedCount) ||
      !Number.isInteger(summary.correctCount) || summary.correctCount > summary.attemptedCount ||
      summary.attemptedCount > summary.scoredCount) {
    throw new Error("Invalid report summary counts.");
  }
  const checkRate = (name, numerator, denominator) => {
    if (summary[name] != null && Math.abs(summary[name] - (denominator ? numerator / denominator : 0)) > 0.000001) {
      throw new Error(`Stale report summary ${name}.`);
    }
  };
  checkRate("precision", summary.correctCount, summary.attemptedCount);
  checkRate("coverage", summary.correctCount, summary.scoredCount);
  checkRate("accuracy", summary.correctCount, summary.scoredCount);
  if (summary.evaluatedCount != null) {
    if (!Number.isInteger(summary.evaluatedCount) || summary.scoredCount > summary.evaluatedCount) {
      throw new Error("Invalid report evaluated count.");
    }
    checkRate("alignmentRate", summary.scoredCount, summary.evaluatedCount);
  }
  if (summary.unscoredCount != null && summary.evaluatedCount != null &&
      summary.unscoredCount !== summary.evaluatedCount - summary.scoredCount) {
    throw new Error("Stale report unscored count.");
  }
  if (summary.acceptedCount != null) {
    if (!Number.isInteger(summary.acceptedCount) || summary.acceptedCount < 0 ||
        (summary.evaluatedCount != null && summary.acceptedCount > summary.evaluatedCount)) {
      throw new Error("Invalid report accepted count.");
    }
    if (summary.evaluatedCount != null) checkRate("fillRate", summary.acceptedCount, summary.evaluatedCount);
  }
  if (summary.scoredAcceptedCount != null && summary.scoredAcceptedCount > summary.attemptedCount) {
    throw new Error("Invalid report scored accepted count.");
  }
  if (summary.unscoredAcceptedCount != null && summary.unscoredCount != null &&
      summary.unscoredAcceptedCount > summary.unscoredCount) {
    throw new Error("Invalid report unscored accepted count.");
  }
  if (summary.scoredAcceptedCount != null && summary.unscoredAcceptedCount != null &&
      summary.acceptedCount != null && summary.acceptedCount !== summary.scoredAcceptedCount + summary.unscoredAcceptedCount) {
    throw new Error("Stale report accepted count.");
  }
  const creatorManifest = verifyCreatorManifest({ id: expected.id || "report", status: expected.status }, expected, report);
  validateFixtureRecords(report, expected, creatorManifest);
  if (expected.reportFingerprint && expected.actualReportFingerprint &&
      expected.reportFingerprint !== expected.actualReportFingerprint) {
    throw new Error(`Report fingerprint mismatch: ${expected.actualReportFingerprint}`);
  }
  for (const key of fingerprintKeys) {
    if (expected[key] && report[key] !== expected[key]) {
      throw new Error(`Report ${key} mismatch: ${report[key] || "missing"}`);
    }
  }
  return report;
}

function importReport(file, options = {}) {
  if (!options.mode) throw new Error("Report import requires an expected mode.");
  const reportPath = resolve(file);
  const raw = fs.readFileSync(reportPath, "utf8");
  const report = JSON.parse(raw);
  const fingerprint = sha256(raw);
  const expected = { ...options, actualReportFingerprint: fingerprint };
  if (!expected.reportFingerprint) {
    throw new Error("Report import requires an expected fingerprint: expected report SHA-256 is required.");
  }
  validateReport(report, expected);
  const summary = report.summary;
  const id = options.id || `dense-audio-${report.mode === "rules+whisper" ? "hybrid" : report.mode}`;
  const label = options.label || `Dense audio set, ${report.mode === "rules+whisper" ? "hybrid" : report.mode}`;
  const source = {
    report: path.relative(root, reportPath),
    reportFingerprint: fingerprint,
    mode: report.mode,
    ...(report.rulesScoring ? { rulesScoring: report.rulesScoring } : {}),
    complete: report.complete,
    rulesFingerprint: report.rulesFingerprint || null,
    rulesAuxFingerprint: report.rulesAuxFingerprint || null,
    rulesEngineFingerprint: report.rulesEngineFingerprint || null,
    decisionFingerprint: report.decisionFingerprint || null,
    transcriptGenerationFingerprint: report.transcriptGenerationFingerprint || null,
    textModelFingerprint: report.textModelFingerprint || null
  };
  const stale = fingerprintMismatches(source);
  return {
    id,
    label,
    tier: options.tier || "manual-auto",
    status: "diagnostic",
    diagnostic: true,
    ...(stale.length ? { stale: true, superseded: true } : {}),
    mode: report.mode,
    scoredSlots: summary.scoredCount,
    attempted: summary.attemptedCount,
    correct: summary.correctCount,
    precision: summary.correctCount / (summary.attemptedCount || 1),
    coverage: summary.correctCount / (summary.scoredCount || 1),
    source,
    note: options.note || "Completed source report; diagnostic only and not a held-out estimate."
  };
}

function render(data) {
  const rows = data.rows.map((row) => {
    const slots = row.scoredSlots == null ? "—" : row.scoredSlots.toLocaleString("en-US");
    const qualifier = row.stale || row.superseded ? " (stale/superseded)" : row.historical ? " (historical)" : "";
    const status = row.status + qualifier;
    return `| ${row.label} | ${status} | ${slots} | ${percent(row.precision ?? (row.attempted ? row.correct / row.attempted : null))} | ${percent(row.coverage ?? (row.scoredSlots ? row.correct / row.scoredSlots : null))} |`;
  });
  const validationRows = data.rows.filter((row) => row.status === "held-out-validation" && row.available !== false);
  const testRows = data.rows.filter((row) => row.status === "held-out-test");
  const caveats = ["Development rows are in-sample."];
  if (data.rows.some(row => row.historical && !row.source)) {
    caveats.push("Historical development scores have no recorded evaluator fingerprints.");
  }
  if (validationRows.length === 1 && Number.isInteger(validationRows[0].scoredSlots)) {
    caveats.push(`The ${validationRows[0].scoredSlots.toLocaleString("en-US")}-slot validation row is diagnostic only.`);
  } else if (validationRows.length) {
    caveats.push("Held-out validation rows are diagnostic only.");
  }
  if (!testRows.length || testRows.every((row) => row.available === false)) {
    caveats.push("No held-out test score is available.");
  }
  const staleRows = data.rows.filter((row) => row.stale || row.superseded);
  if (staleRows.length) {
    const current = currentFingerprints();
    caveats.push("Rows marked stale/superseded describe older versions of the code.");
    const details = [];
    for (const row of staleRows) {
      if (!row.source) continue;
      const source = { mode: row.mode, rulesScoring: row.rulesScoring, ...row.source };
      const mismatches = fingerprintMismatches(source, current);
      if (!mismatches.length) continue;
      const keys = present => mismatches.filter(key => Boolean(source[key]) === present)
        .map(key => key.replace(/Fingerprint$/, "")).join(", ") || "—";
      details.push(`| ${row.label} | ${keys(true)} | ${keys(false)} |`);
    }
    if (details.length) {
      caveats.push("", "<details>", "<summary>Evaluator fingerprint differences</summary>", "",
        "| Source report | Changed | Missing |", "| --- | --- | --- |", ...details, "",
        ...fingerprintKeys.map(key => `- ${key.replace(/Fingerprint$/, "")} \`${current[key]}\``),
        "", "</details>");
    }
  }
  return [
    start,
    "### Evaluation snapshot",
    "",
    "The canonical snapshot is [`docs/evaluation-metrics.json`](docs/evaluation-metrics.json), as of " + data.asOf + ".",
    "",
    "| Tier | Status | Scored slots | Precision | Coverage |",
    "| --- | --- | ---: | ---: | ---: |",
    ...rows,
    "",
    ...caveats,
    end
  ].join("\n");
}

function updateReadme(data, write) {
  const readme = fs.readFileSync(readmePath, "utf8");
  const block = render(data);
  const pattern = new RegExp(`${start}[\\s\\S]*?${end}`);
  if (!pattern.test(readme)) throw new Error("README is missing the evaluation metrics markers.");
  if (write) fs.writeFileSync(readmePath, readme.replace(pattern, block));
  else if (readme.replace(pattern, block) !== readme) throw new Error("README metrics block is stale; run --write-readme.");
}

function argument(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0) return "";
  if (!argv[index + 1] || argv[index + 1].startsWith("--")) throw new Error(`Missing value for ${name}.`);
  return argv[index + 1];
}

function importFromCommand(argv, validationOptions = {}) {
  const report = argument(argv, "--import-report");
  if (!report) return false;
  const expectedReport = argument(argv, "--expected-report-fingerprint");
  const row = importReport(report, {
    id: argument(argv, "--id"),
    label: argument(argv, "--label"),
    mode: argument(argv, "--mode"),
    tier: argument(argv, "--tier"),
    note: argument(argv, "--note"),
    reportFingerprint: expectedReport,
    rulesFingerprint: argument(argv, "--expected-rules-fingerprint"),
    rulesAuxFingerprint: argument(argv, "--expected-rules-aux-fingerprint"),
    rulesEngineFingerprint: argument(argv, "--expected-rules-engine-fingerprint"),
    decisionFingerprint: argument(argv, "--expected-decision-fingerprint"),
    transcriptGenerationFingerprint: argument(argv, "--expected-transcript-generation-fingerprint"),
    textModelFingerprint: argument(argv, "--expected-text-model-fingerprint")
  });
  const data = load();
  const rows = data.rows.filter((existing) => existing.id !== row.id);
  const next = { ...data, rows: [...rows, row] };
  validate(next, validationOptions);
  if (argv.includes("--write")) {
    fs.writeFileSync(metricsPath, `${JSON.stringify(next, null, 2)}\n`);
    updateReadme(next, true);
  }
  console.log(`${argv.includes("--write") ? "Imported" : "Validated"} ${row.id}: ${row.source.reportFingerprint}`);
  return true;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const strictProvenance = argv.includes("--strict-provenance");
  if (!importFromCommand(argv, { strictProvenance })) {
    const data = load();
    validate(data, { strictProvenance });
    updateReadme(data, argv.includes("--write-readme"));
    console.log(`Evaluation metrics ${argv.includes("--write-readme") ? "written" : "checked"}.`);
  }
}

module.exports = {
  load,
  validate,
  validateReport,
  importReport,
  reportFingerprint,
  currentFingerprints,
  fingerprintMismatches,
  strictProvenanceRequested,
  hasSourceReports,
  render,
  metricsPath
};
