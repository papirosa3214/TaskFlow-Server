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
  const firstLine = (value, assertion = false, suiteName = "", testName = "") => {
    let line = String(value ?? "").split("\n").map(s => s.trim()).find(Boolean)?.replaceAll(root, "<root>") ?? "";
    // The typed chat prompt puts a generated UTC wall-clock timestamp first.
    // Normalize only this actual-value prefix in a Vitest assertion diagnostic;
    // all other actual/expected values and the test identity remain significant.
    if (assertion) line = line.replace(
      /^(AssertionError: expected '\{"now":")\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z(?="[,}])/,
      '$1<runtime-now>',
    );
    // Two runtime fixtures generate values afresh for every run. Limit normalization
    // to their exact test identity and assertion shape. Preserve path suffixes,
    // UUID equality/inequality, comparison type, and the assertion's source position.
    // Vitest truncates long string values in its JSON diagnostic; never normalize
    // a different assertion or non-fixture path/ID.
    if (assertion && suiteName === 'test/chat-session-runtime.test.ts') {
      const location = String(value ?? "").split("\n").find(s => /at .*\/test\/chat-session-runtime\.test\.ts:\d+:\d+\s*$/.test(s))?.match(/chat-session-runtime\.test\.ts:\d+:\d+/)?.[0];
      if (location && testName === 'startChatRun (ход чата внутри сервера) сессия SDK в папке роли, с моделью роли и инструментами трекера — без MCP') {
        const match = line.match(/^AssertionError: expected '(\/tmp\/taskflow-test-\d+-[a-f0-9]{8}-)([^']*)' to be '\1([^']*)' \/\/ Object\.is equality$/);
        if (match) line = line.replaceAll(match[1], '<generated-test-root>/') + ' @' + location;
      }
      if (location && testName === 'startChatRun (ход чата внутри сервера) повторный ход продолжает ту же сессию') {
        const match = line.match(/^AssertionError: expected '([0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})' to be '([0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})' \/\/ Object\.is equality$/);
        if (match && match[1] !== match[2]) line = line.replace(match[1], '<generated-uuidv7-actual>').replace(match[2], '<different-generated-uuidv7-expected>') + ' @' + location;
      }
    }
    return createHash("sha256").update(line).digest("hex").slice(0,16);
  };
  for (const suite of report.testResults) {
    const name = path.relative(root, suite.name);
    const failed = (suite.assertionResults ?? []).filter(a => a.status === 'failed');
    for (const a of failed) failures.add(JSON.stringify([name, a.fullName ?? a.title, firstLine(a.failureMessages?.[0], true, name, a.fullName ?? a.title)]));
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
