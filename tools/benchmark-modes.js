"use strict";

const { isCorrect } = require("./evaluate-whisper-only");

const modes = ["rules-only", "whisper-only", "rules+whisper", "rules-first"];

// Join by fixture and slot, never by summary counts. A missing audio window
// excludes that whole fixture from every mode, including text-only results.
function pairedFixtures(reports) {
  const fixtures = new Map();
  for (const mode of modes) {
    const report = reports[mode];
    if (report?.complete !== true || report.mode !== mode || report.rulesScoring !== "strict") {
      throw new Error(`Expected a complete strict ${mode} report`);
    }
    for (const fixture of report.fixtures) {
      if (!fixture.name || !["synthetic", "manual-auto", "auto-auto", "unknown", "conflict"].includes(fixture.pairClass)) {
        throw new Error("Missing benchmark fixture name or invalid tier");
      }
      const row = fixtures.get(fixture.name) || {};
      if (row[mode]) throw new Error("Duplicate benchmark fixture");
      row[mode] = fixture;
      fixtures.set(fixture.name, row);
    }
  }
  return fixtures;
}

function compareModes(reports) {
  const fixtures = pairedFixtures(reports);
  const tiers = {};
  const excludedByTier = {};
  let excluded = 0;
  for (const row of fixtures.values()) {
    const base = row["rules-only"];
    if (modes.some(mode => !row[mode] || row[mode].pairClass !== base.pairClass)) {
      throw new Error("Benchmark fixture selection differs between modes");
    }
    if (modes.some(mode => row[mode].skipped)) {
      excluded++;
      excludedByTier[base.pairClass] = (excludedByTier[base.pairClass] || 0) + 1;
      continue;
    }
    const audio = row["whisper-only"].audioFingerprint;
    if (!base.contentFingerprint || !audio || modes.some(mode => row[mode].contentFingerprint !== base.contentFingerprint ||
        (mode !== "rules-only" && row[mode].audioFingerprint !== audio) ||
        row[mode].results.length !== base.results.length)) {
      throw new Error("Benchmark fixture inputs differ between modes");
    }
    const tier = tiers[base.pairClass] ||= { fixtures: 0, scored: 0, metrics: {} };
    tier.fixtures++;
    let previous = -1;
    for (const [index, slot] of base.results.entries()) {
      if (!Number.isInteger(slot.tokenIndex) || slot.tokenIndex <= previous || !Number.isFinite(slot.timeSeconds)) {
        throw new Error("Invalid benchmark slot identity or order");
      }
      previous = slot.tokenIndex;
      // The evaluator writes every fixture in caption order.
      for (const mode of modes) {
        const result = row[mode].results[index];
        if (result.candidateScoring || slot.tokenIndex !== result.tokenIndex ||
            slot.timeSeconds !== result.timeSeconds || JSON.stringify(slot.expected) !== JSON.stringify(result.expected)) {
          throw new Error("Benchmark slot identity or reference labels differ between modes");
        }
      }
      if (!slot.expected.length) continue;
      tier.scored++;
      function count(key, choices) {
        const metric = tier.metrics[key] ||= { attempted: 0, correct: 0 };
        if (choices.length) metric.attempted++;
        if (choices.some(word => isCorrect(word, slot.expected, slot.context))) metric.correct++;
      }
      const candidates = slot.candidates || [];
      count("rule-first-choice", [slot.deterministicWord || candidates[0]].filter(Boolean));
      count("any-candidate (diagnostic)", candidates);
      for (const mode of modes) count(mode, [row[mode].results[index].word].filter(Boolean));
    }
  }
  if (!Object.keys(tiers).length || Object.values(tiers).some(tier => !tier.scored)) {
    throw new Error("No paired labeled benchmark slots for a selected tier");
  }
  return { excluded, excludedByTier, tiers };
}

function checkBenchmark({ excluded, excludedByTier, tiers }, { release = false } = {}) {
  console.log(`Excluded ${excluded} skipped fixtures from all modes`);
  for (const [name, count] of Object.entries(excludedByTier)) {
    console.log(`  ${name} · ${count} excluded`);
    if (!tiers[name]) throw new Error(`No paired fixtures left for selected tier ${name}`);
  }
  if (release && !tiers.synthetic) throw new Error("Release benchmark requires synthetic data");
  if (release && excluded) throw new Error("Release benchmark has skipped fixtures");
  for (const [name, { fixtures, scored, metrics }] of Object.entries(tiers)) {
    if (name === "unknown" || name === "conflict") throw new Error(`Unverified benchmark provenance: ${name}`);
    console.log(`${name} · ${fixtures} paired fixtures · ${scored} scored slots`);
    for (const [mode, { attempted, correct }] of Object.entries(metrics)) {
      const precision = attempted ? (100 * correct / attempted).toFixed(1) + "%" : "n/a";
      const coverage = (100 * correct / scored).toFixed(1);
      console.log(`  ${mode} · ${precision} precision · ${coverage}% coverage · ${correct} correct of ${attempted} fills`);
    }
    // Apply the benchmark floor to the initial Automatic mode's actual
    // decisions. Per-rule admission is a separate, tier-specific audit.
    for (const key of ["rules-first", "rules-first displayed"]) {
      const result = metrics[key];
      if (!result && key === "rules-first displayed") {
        if (release) throw new Error(`${name} missing displayed Rules first results`);
        continue;
      }
      if (!result.attempted || result.correct / result.attempted < 0.9) {
        throw new Error(`${name} Rules first precision below 90% or no fills (${key})`);
      }
    }
  }
}

module.exports = { modes, pairedFixtures, compareModes, checkBenchmark };

if (require.main === module) {
  const fs = require("node:fs");
  const path = require("node:path");
  const { normalizeFixtureManifest } = require("./evaluate-whisper-only");
  const { addDisplayMetrics } = require("./benchmark-display");
  const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
  const [directory, manifest] = process.argv.slice(2);
  const reports = Object.fromEntries(modes.map(mode => [mode, read(path.join(directory, mode + ".json"))]));
  const summary = compareModes(reports);
  addDisplayMetrics(summary, reports, normalizeFixtureManifest(read(manifest)))
    .then(() => checkBenchmark(summary, { release: process.argv.slice(4).includes("--release") })).catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
}
