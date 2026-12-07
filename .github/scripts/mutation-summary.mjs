#!/usr/bin/env node
// Writes the result of a mutation run as Markdown: the score of each mutated
// file and every change that no test noticed.
//
//   mutation-summary.mjs [report]
//
// Reads the JSON report that pnpm test:mutation writes,
// reports/mutation/mutation.json unless given. Appends to $GITHUB_STEP_SUMMARY
// when that is set and writes to standard output otherwise. It only reports:
// the exit status is 0 whatever the score, and not 0 only when there is no
// report to read.
import { appendFileSync, readFileSync } from "node:fs";

const file = process.argv[2] ?? "reports/mutation/mutation.json";
const report = JSON.parse(readFileSync(file, "utf8"));

// As StrykerJS counts: a change that a test noticed (Killed) or that made the
// tests hang (Timeout) is detected; one that broke the code before a test ran
// (CompileError, RuntimeError) or that was configured away (Ignored) is not
// counted at all.
const detected = new Set(["Killed", "Timeout"]);
const undetected = new Set(["Survived", "NoCoverage"]);

const score = (counts) => {
  const valid = counts.detected + counts.undetected;
  return valid === 0 ? "n/a" : `${((100 * counts.detected) / valid).toFixed(2)}%`;
};

// The text of a change is source code, and a file name may hold any
// character: shown in a table cell, neither must end the cell or the row,
// nor be read as HTML.
const cell = (text) =>
  `<code>${text
    .replace(/\s+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\|/g, "&#124;")
    .replace(/`/g, "&#96;")}</code>`;

const total = { detected: 0, undetected: 0 };
const rows = [];
const survivors = [];
for (const [name, { mutants }] of Object.entries(report.files).sort(([a], [b]) =>
  a.localeCompare(b),
)) {
  const counts = { detected: 0, undetected: 0 };
  const left = [];
  for (const mutant of mutants) {
    if (detected.has(mutant.status)) counts.detected++;
    if (undetected.has(mutant.status)) {
      counts.undetected++;
      left.push(mutant);
    }
  }
  total.detected += counts.detected;
  total.undetected += counts.undetected;
  rows.push(`| ${cell(name)} | ${score(counts)} | ${counts.detected} | ${counts.undetected} |`);
  left.sort((a, b) => a.location.start.line - b.location.start.line);
  for (const mutant of left) {
    survivors.push(
      `| ${cell(`${name}:${mutant.location.start.line}`)} | ${mutant.mutatorName} | ${mutant.status} | ${cell(mutant.replacement ?? "")} |`,
    );
  }
}

const lines = [
  "## Mutation testing",
  "",
  `Score: ${score(total)} (${total.detected} changes detected, ${total.undetected} not).`,
  "",
  "| File | Score | Detected | Not detected |",
  "| --- | --- | --- | --- |",
  ...rows,
  "",
  `### Changes no test noticed (${survivors.length})`,
  "",
  "NoCoverage: no test runs the line. Survived: tests run it and still pass.",
  "",
];
if (survivors.length > 0) {
  lines.push(
    "| Where | Mutator | Status | Changed to |",
    "| --- | --- | --- | --- |",
    ...survivors,
  );
}
const text = `${lines.join("\n")}\n`;

if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
} else {
  process.stdout.write(text);
}
