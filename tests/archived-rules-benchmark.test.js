const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { loadArchivedRows, runArchivedBenchmark } = require("../tools/archived-rules-benchmark");

test("Archived replay selects whole fixtures and separates conflicts and unlabeled slots", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "archived-replay-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  function write(name, data) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  }
  const row = (tokenIndex, expected = [], context = "what the [__]") =>
    ({ tokenIndex, expected, context, word: "ignored", correct: false });
  const primary = write("paired-rules-only-report.json", { fixtures: [
    { name: "primary", results: [row(0, ["fuck"]), row(1)] },
    { name: "secondary", results: [row(0, ["fuck"]), row(1, ["shit"], "holy [__]!")] },
    { name: "conflicted", results: [row(0, ["shit"]), row(0, ["fuck"])] }
  ] });
  const alternate = write("alternate.json", { fixtures: [
    { name: "primary", results: [row(0, ["shit"]), row(2, ["fuck"])] },
    { name: "secondary", results: [row(0, ["shit"])] }
  ] });
  const provenance = write("provenance.json", { provenance: [
    { pairClass: "synthetic", creator: "Primary", ids: ["primary"] },
    { pairClass: "manual-auto", creator: "Secondary", ids: ["secondary"] }
  ] });
  const reportPaths = [alternate, primary], provenanceReports = [provenance];
  const chosen = loadArchivedRows(reportPaths, provenanceReports);
  assert.equal(chosen.duplicateFixtures, 2);
  assert.equal(chosen.slotConflictIds.length, 1);
  assert.equal(chosen.rows.find(row => row.fixture === "primary").creator, "Primary");
  assert.deepEqual(chosen.rows.filter(row => row.fixture === "primary").map(row => row.expected), [["fuck"], []]);
  assert.equal(chosen.rows.filter(row => row.fixture === "secondary").length, 2);
  const preferred = loadArchivedRows(reportPaths, provenanceReports, { selectionPolicy: "source-precedence" });
  assert.equal(preferred.rows.filter(row => row.fixture === "secondary").length, 1);
  assert.equal(preferred.rows.filter(row => row.fixture === "primary").length, 2);
  const outputPath = path.join(dir, "summary.json");
  const args = { reportPaths, provenanceReports, outputPath };
  assert.throws(() => runArchivedBenchmark({ ...args, minimumSlots: 5 }), /retained 4.*excluded 1/);
  assert.equal(fs.existsSync(outputPath), false);
  const result = runArchivedBenchmark({ ...args, minimumSlots: 4 });
  assert.equal(result.summary.replayedSlots, 4);
  assert.equal(result.summary.unlabeledSlots, 1);
  assert.equal(result.summary.labeled.correctCount, 3);
  assert.equal(result.summary.pairClasses.synthetic.labeled.slots, 1);
  assert.equal(result.summary.pairClasses["manual-auto"].labeled.slots, 2);
  assert.equal(JSON.parse(fs.readFileSync(outputPath)).integrity.selectedRowMembershipHash,
    chosen.selectedRowMembershipHash);
});
