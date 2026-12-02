import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { developmentWorkspace } from '../core/workflow/development-workspace.mjs';
import { executeCheck, verificationChecks } from '../core/workflow/verification-checks.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'verification-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, 'input'), 'original');
  writeFileSync(join(root, 'other'), 'untouched');
  if (process.platform !== 'win32') chmodSync(join(root, 'input'), 0o640);
  const workspace = developmentWorkspace(root, { directory: 'docs/initiative', artifacts: [] }, 'codex');
  t.after(workspace.close);
  return { root, workspace };
}

const entry = (id, script) => ({ id, owner: 'developer', argv: [process.execPath, '-e', script] });
const write = (path, text) => `require('node:fs').writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(text)})`;


test('manifest includes changed bytes, additions, deletions and file modes', t => {
  const { workspace } = fixture(t);
  const first = workspace.snapshot();
  assert.deepEqual(first, workspace.snapshot());
  if (process.platform !== 'win32') assert.equal(first.files[0].mode, 0o640);
  workspace.apply([{ path: 'input', content: 'changed' }, { path: 'new', content: '' }, { path: 'other', content: null }]);
  const second = workspace.snapshot();
  assert.notEqual(first.snapshotId, second.snapshotId);
  assert.notEqual(first.files[0].hash, second.files[0].hash);
  assert.equal(first.files[0].mode, second.files[0].mode);
  assert.deepEqual(second.files.map(file => file.path), ['input', 'new']);
  assert.deepEqual(second.deleted, ['other']);
});

test('checks keep their command context, reuse matching evidence and replay for new input', async t => {
  const { root, workspace } = fixture(t);
  const checks = verificationChecks(workspace.directory);
  t.after(checks.close);
  const prepare = entry('task:1', write('generated', 'ready'));
  const consume = entry('integration:1', "require('node:assert/strict').equal(require('node:fs').readFileSync('generated', 'utf8'), 'ready')");
  const first = workspace.snapshot();
  await checks.run(first, [prepare], 'task');
  const results = await checks.run(first, [prepare, consume], 'final');
  assert.deepEqual(results.map(item => item.status), ['passed', 'passed']);
  assert.equal(checks.records.length, 2);
  workspace.apply([{ path: 'input', content: 'changed' }]);
  const second = workspace.snapshot();
  await checks.run(second, [prepare, consume], 'final');
  assert.equal(checks.records.length, 4);
  assert.equal(checks.records[2].repetition.previous, results[0].commandId);
  assert.equal(checks.records[2].snapshotId, second.snapshotId);
  assert.deepEqual(workspace.publish(second), ['input']);
  assert.equal(readFileSync(join(root, 'input'), 'utf8'), 'changed');
  assert.equal(existsSync(join(root, 'generated')), false);
});

test('command failures, unavailable programs and damaged inputs have distinct evidence', async t => {
  const { root, workspace } = fixture(t);
  const missing = await executeCheck([join(root, 'absent')], root);
  assert.equal(missing.status, 'unavailable');
  assert.equal(missing.exitCode, null);
  const failure = await executeCheck([process.execPath, '-e', 'process.exit(7)'], root);
  assert.equal(failure.status, 'failed');
  assert.equal(failure.exitCode, 7);
  const checks = verificationChecks(workspace.directory);
  t.after(checks.close);
  const results = await checks.run(workspace.snapshot(), [entry('task:1', write('input', 'broken')), entry('task:2', '')], 'final');
  assert.deepEqual(results.map(item => item.status), ['failed', 'unavailable']);
  assert.equal(checks.records[0].exitCode, 0);
  assert.match(checks.records[0].inputError, /input/);
  assert.equal(checks.records[1].type, 'unavailable');
  assert.equal(readFileSync(join(workspace.directory, 'input'), 'utf8'), 'original');
});

test('publish detects user edits to paths outside the proposed changes', t => {
  const { root, workspace } = fixture(t);
  workspace.apply([{ path: 'input', content: 'changed' }]);
  const snapshot = workspace.snapshot();
  writeFileSync(join(root, 'other'), 'user edit');
  assert.throws(() => workspace.publish(snapshot), /other/);
  assert.equal(readFileSync(join(root, 'input'), 'utf8'), 'original');
});
