import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const gate = fileURLToPath(new URL('./pr-regression-gate.mjs', import.meta.url));

function compare(baseError, headError, fixture = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-regression-gate-'));
  try {
    const report = (side, error) => {
      const root = path.join(temp, side);
      const file = path.join(temp, side + '.json');
      fs.writeFileSync(file, JSON.stringify({
        numTotalTests: 1, numFailedTests: 1, numFailedTestSuites: 1, success: false,
        testResults: [{
          name: path.join(root, 'test', fixture.file ?? 'chats-online.test.ts'), status: 'failed',
          assertionResults: [{
            status: 'failed', fullName: fixture.name ?? 'synthetic chat assertion', failureMessages: [error],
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

const runtimeFixture = name => ({file: 'chat-session-runtime.test.ts', name});
const cwdFixture=runtimeFixture('startChatRun (ход чата внутри сервера) сессия SDK в папке роли, с моделью роли и инструментами трекера — без MCP');
const idFixture=runtimeFixture('startChatRun (ход чата внутри сервера) повторный ход продолжает ту же сессию');
const cwdAssertion=(prefix,actual='roles/architect/workspace/threads',expected='roles/architect/workspace')=>`AssertionError: expected '${prefix}${actual}' to be '${prefix}${expected}' // Object.is equality\n    at /workspace/test/chat-session-runtime.test.ts:339:33`;
const idAssertion=(actual,expected)=>`AssertionError: expected '${actual}' to be '${expected}' // Object.is equality\n    at /workspace/test/chat-session-runtime.test.ts:386:67`;
const a='01a2b305-f254-71cf-ae09-08d5130ee39a',b='01a2b305-f22d-71cf-ae09-08d20f293f4f';
const c='01a2b306-0738-7600-a2fe-6b0a7f389717',d='01a2b306-0717-7600-a2fe-6b08de7f8856';
test('generated role fixture directory prefix does not change the same cwd failure',()=>{
 const result=compare(cwdAssertion('/tmp/taskflow-test-100-abcdef01-'),cwdAssertion('/tmp/taskflow-test-200-abcdef02-'),cwdFixture);
 assert.equal(result.status,0,result.stdout+result.stderr);
});
test('a different cwd value, test, or assertion location is still a new regression',()=>{
 const old=cwdAssertion('/tmp/taskflow-test-100-abcdef01-');
 for(const [changed,fixture] of [[cwdAssertion('/tmp/taskflow-test-200-abcdef02-','roles/architect/OTHER'),cwdFixture],[cwdAssertion('/tmp/taskflow-test-200-abcdef02-').replace(':339:33',':340:33'),cwdFixture],[cwdAssertion('/tmp/taskflow-test-200-abcdef02-'),runtimeFixture('unrelated test')]])assert.equal(compare(old,changed,fixture).status,1);
});
test('two distinct generated SDK session UUIDv7 values remain a failed equality without per-run noise',()=>{
 assert.equal(compare(idAssertion(a,b),idAssertion(c,d),idFixture).status,0);
 for(const changed of [idAssertion(c,c),idAssertion(c,'fixed'),idAssertion(c,d).replace(':386:67',':388:67')])assert.equal(compare(idAssertion(a,b),changed,idFixture).status,1);
 assert.equal(compare(idAssertion(a,b),idAssertion(c,d),runtimeFixture('unrelated test')).status,1);
});
