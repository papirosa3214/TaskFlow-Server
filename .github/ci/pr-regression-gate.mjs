import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
// Compare exact failures against the actual PR base, not an old file allowlist.
// A broken invocation/report is not equivalent to a passing run.
function readReport(file, root) {
  const report = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(report.testResults) || !report.testResults.length ||
      !Number.isInteger(report.numTotalTests) || !Number.isInteger(report.numFailedTests) ||
      !Number.isInteger(report.numFailedTestSuites)) throw new Error('Incomplete Vitest report: ' + file);
  const failures = new Set();
  const firstLine = (value, assertion = false) => {
    let line = String(value ?? "").split("\n").map(s => s.trim()).find(Boolean)?.replaceAll(root, "<root>") ?? "";
    // The typed chat prompt puts a generated UTC wall-clock timestamp first.
    // Normalize only this actual-value prefix in a Vitest assertion diagnostic;
    // all other actual/expected values and the test identity remain significant.
    if (assertion) line = line.replace(
      /^(AssertionError: expected '\{"now":")\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z(?="[,}])/,
      '$1<runtime-now>',
    );
    return createHash("sha256").update(line).digest("hex").slice(0,16);
  };
  for (const suite of report.testResults) {
    const name = path.relative(root, suite.name);
    const failed = (suite.assertionResults ?? []).filter(a => a.status === 'failed');
    for (const a of failed) failures.add(JSON.stringify([name, a.fullName ?? a.title, firstLine(a.failureMessages?.[0], true)]));
    if (suite.status === 'failed' && !failed.length)
      failures.add(JSON.stringify([name, '<suite setup>', firstLine(suite.message)]));
  }
  if ((report.numFailedTests || report.numFailedTestSuites || report.success === false) && !failures.size)
    throw new Error('Failed run without attributable failures: ' + file);
  return failures;
}
const [baseFile, headFile, baseRoot, headRoot] = process.argv.slice(2);
const base = readReport(baseFile, baseRoot), head = readReport(headFile, headRoot);
const regressions = [...head].filter(f => !base.has(f));
console.log('Existing failures:', base.size, 'current failures:', head.size);
for (const item of head) console.log(base.has(item) ? 'KNOWN' : 'NEW', item);
if (regressions.length) process.exitCode = 1;
