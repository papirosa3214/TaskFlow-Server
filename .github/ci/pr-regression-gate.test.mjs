import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const gate = fileURLToPath(new URL('./pr-regression-gate.mjs', import.meta.url));

function compare(baseError, headError) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-regression-gate-'));
  try {
    const report = (side, error) => {
      const root = path.join(temp, side);
      const file = path.join(temp, side + '.json');
      fs.writeFileSync(file, JSON.stringify({
        numTotalTests: 1, numFailedTests: 1, numFailedTestSuites: 1, success: false,
        testResults: [{
          name: path.join(root, 'test', 'chats-online.test.ts'), status: 'failed',
          assertionResults: [{
            status: 'failed', fullName: 'synthetic chat assertion', failureMessages: [error],
          }],
        }],
      }));
      return { file, root };
    };
    const base = report('base', baseError);
    const head = report('head', headError);
    const result = spawnSync(process.execPath, [gate, base.file, head.file, base.root, head.root], {
      encoding: 'utf8',
    });
    assert.equal(result.error, undefined);
    return result;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
const message = (timestamp, actual = 'actual', expected = 'expected') =>
  `AssertionError: expected '{"now":"${timestamp}","title":"${actual}"}' to contain '${expected}'`;

test('runtime now in an actual prompt does not disguise the same existing failure', () => {
  const result = compare(message('2026-12-26T14:54:12.669Z'), message('2026-12-26T14:54:18.395Z'));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /KNOWN/);
});

test('same volatile timestamp does not mask changes to expected or actual assertion values', () => {
  for (const changed of [
    message('2026-12-26T14:54:18.395Z', 'different'),
    message('2026-12-26T14:54:18.395Z', 'actual', 'different'),
  ]) {
    const result = compare(message('2026-12-26T14:54:12.669Z'), changed);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /NEW/);
  }
});

test('timestamps in unrelated assertion messages and expected literals remain significant', () => {
  for (const [base, head] of [
    [
      'AssertionError: expected "2026-12-26T14:54:12.669Z" to equal "fixed"',
      'AssertionError: expected "2026-12-26T14:54:18.395Z" to equal "fixed"',
    ],
    [
      'AssertionError: expected "actual" to contain \'{"now":"2026-12-26T14:54:12.669Z"}\'',
      'AssertionError: expected "actual" to contain \'{"now":"2026-12-26T14:54:18.395Z"}\'',
    ],
  ]) {
    const result = compare(base, head);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /NEW/);
  }
});
