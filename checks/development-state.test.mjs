import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { developmentState } from '../core/workflow/development-state.mjs';
import { fileState } from '../core/workflow/development-workspace.mjs';
import { digest } from '../core/workflow/state.mjs';

const first = 'TASK-001';
const second = 'TASK-002';
const groupId = 'group-1';
const assignmentId = 'assignment-2';
const binary = Buffer.from([0, 0xff, 0x80, 0x0a]);

function fixture(t) {
  const project = mkdtempSync(join(tmpdir(), 'agentharness-state-check-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: project });
  const directory = 'docs/agentharness/example';
  const path = directory + '/requirements.md';
  const text = '# Одобренный документ\n';
  mkdirSync(join(project, directory), { recursive: true });
  writeFileSync(join(project, path), text);
  writeFileSync(join(project, '.gitignore'), 'AGENTS.md\n');
  writeFileSync(join(project, 'AGENTS.md'), 'Use the approved plan.');
  writeFileSync(join(project, 'binary.dat'), binary);
  if (process.platform !== 'win32') chmodSync(join(project, 'binary.dat'), 0o751);
  writeFileSync(join(project, 'remove.txt'), 'old');
  const plan = { directory, artifacts: [{ path, revision: '1', hash: digest(text) }],
    tasks: [{ id: first }, { id: second }] };
  const options = { id: 'run-1', initiative: 'example', platform: 'codex', mode: 'orchestrate', plan };
  const root = join(project, '.agentharness/local/development/run-1');
  const reopen = () => developmentState(project, options);
  const store = reopen();
  const baseline = store.initialize();
  store.transition(state => { state.token = 'offer-1'; });
  assert.equal(reopen().load().token, 'offer-1');
  store.transition(state => {
    state.phase = 'developer';
    state.token = null;
    state.groupId = groupId;
    state.groups.push({ id: groupId, taskIds: [first, second], verification: [] });
  });
  return { project, root, options, reopen, store, baseline, document: path };
}

function changedFile(directory, snapshot, path, bytes) {
  writeFileSync(join(directory, path), bytes);
  const file = { path, ...fileState(directory, path) };
  return { ...snapshot, files: [...snapshot.files.filter(entry => entry.path !== path), file] };
}

function acceptFirst(store) {
  const current = store.load();
  const copy = store.materialize(current.snapshotId);
  try {
    rmSync(join(copy.directory, 'remove.txt'));
    const next = changedFile(copy.directory, copy.snapshot, 'first.txt', 'done');
    next.files = next.files.filter(file => file.path !== 'remove.txt');
    next.deleted.push('remove.txt');
    return store.transition((state, tx) => {
      const snapshotId = tx.writeSnapshot(copy.directory, next);
      const result = tx.writeArtifact({ id: first, status: 'completed' });
      Object.assign(state.tasks[0], { status: 'accepted', result, snapshotId });
      state.snapshotId = snapshotId;
    });
  } finally { copy.close(); }
}

test('an interrupted transaction leaves the previous state and its references readable', t => {
  const { project, root, options, reopen } = fixture(t);
  const prior = reopen().load();
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { developmentState } from ${JSON.stringify(new URL('../core/workflow/development-state.mjs', import.meta.url).href)};
    const [project, options] = process.argv.slice(1);
    const store = developmentState(project, JSON.parse(options));
    store.transition((state, tx) => {
      state.tasks[0].result = tx.writeArtifact({ id: 'TASK-001', status: 'completed' });
      process.exit(41);
    });
  `, project, JSON.stringify(options)], { encoding: 'utf8' });
  assert.equal(child.status, 41, child.stderr);
  assert.ok(existsSync(join(root, 'artifacts', digest(JSON.stringify({ id: first, status: 'completed' })))));
  assert.deepEqual(reopen().load(), prior);

  const accepted = acceptFirst(reopen());
  const saved = reopen().load();
  assert.deepEqual(saved, accepted);
  assert.equal(saved.tasks[0].snapshotId, saved.snapshotId);
  assert.deepEqual(reopen().artifact(saved.tasks[0].result), { id: first, status: 'completed' });
  assert.ok(reopen().manifest(saved.snapshotId).files.some(file => file.path === 'first.txt'));
});

test('private snapshots survive removal of temporary copies and preserve bytes, mode and deletions', t => {
  const { project, store, reopen, baseline } = fixture(t);
  const accepted = acceptFirst(store);
  const copy = store.materialize(accepted.snapshotId);
  try {
    const partial = changedFile(copy.directory, copy.snapshot, 'private.txt', 'partial');
    store.transition((state, tx) => {
      state.tasks[1].status = 'running';
      state.assignments.push({ id: assignmentId, groupId, taskId: second, callId: 'call-1',
        inputSnapshotId: state.snapshotId, checkpoint: {
          artifact: tx.writeArtifact({ remaining: 'finish private.txt' }),
          snapshotId: tx.writeSnapshot(copy.directory, partial),
        } });
    });
  } finally { copy.close(); }
  assert.equal(existsSync(copy.directory), false);
  const originalMode = statSync(join(project, 'binary.dat')).mode & 0o777;
  writeFileSync(join(project, 'binary.dat'), 'external edit');
  const restored = reopen();
  const state = restored.load();
  const { checkpoint } = state.assignments[0];
  assert.equal(state.snapshotId, accepted.snapshotId);
  assert.equal(state.baselineId, baseline.baselineId);
  assert.deepEqual(restored.artifact(checkpoint.artifact), { remaining: 'finish private.txt' });
  assert.equal(restored.manifest(state.snapshotId).files.some(file => file.path === 'private.txt'), false);
  assert.deepEqual(restored.manifest(checkpoint.snapshotId).deleted, ['remove.txt']);
  const fresh = restored.materialize(checkpoint.snapshotId);
  t.after(fresh.close);
  assert.deepEqual(readFileSync(join(fresh.directory, 'binary.dat')), binary);
  assert.equal(statSync(join(fresh.directory, 'binary.dat')).mode & 0o777, originalMode);
  assert.equal(readFileSync(join(fresh.directory, 'first.txt'), 'utf8'), 'done');
  assert.equal(readFileSync(join(fresh.directory, 'private.txt'), 'utf8'), 'partial');
  assert.equal(existsSync(join(fresh.directory, 'remove.txt')), false);
  assert.equal(fresh.instructions[0].path, 'AGENTS.md');
  assert.equal(readFileSync(join(project, 'remove.txt'), 'utf8'), 'old');
});

test('corrupt result references, changed bundles and unknown versions stop recovery with diagnostics', t => {
  const { project, root, reopen, document, options } = fixture(t);
  const state = acceptFirst(reopen());
  const path = join(root, 'artifacts', state.tasks[0].result);
  const original = readFileSync(path);
  writeFileSync(path, 'corrupt');
  assert.throws(() => reopen().load(), /run-1.*group-1.*TASK-001.*Повреждён артефакт/);
  assert.equal(readFileSync(path, 'utf8'), 'corrupt');
  writeFileSync(path, original);

  const revised = structuredClone(options);
  revised.plan.artifacts[0].hash = digest('new approval');
  assert.throws(() => developmentState(project, revised).load(), /run-1.*group-1.*Хеш согласованного комплекта/);
  const approved = readFileSync(join(project, document));
  writeFileSync(join(project, document), 'edited');
  assert.throws(() => reopen().load(), /group-1.*Согласованный комплект изменился.*requirements\.md/);
  writeFileSync(join(project, document), approved);

  const saved = join(root, 'state.json');
  writeFileSync(saved, JSON.stringify({ ...state, version: 99 }));
  assert.throws(() => reopen().load(), /run-1.*Несовместимая версия состояния: 99/);
});

test('invalid snapshots and evidence references cannot replace committed state', t => {
  const { store, reopen } = fixture(t);
  const prior = store.load();
  const copy = store.materialize(prior.snapshotId);
  t.after(copy.close);
  function attempt(snapshot) {
    store.transition((state, tx) => { state.snapshotId = tx.writeSnapshot(copy.directory, snapshot); });
  }
  const file = { ...copy.snapshot.files[0], path: '../escape' };
  assert.throws(() => attempt({ ...copy.snapshot, files: [...copy.snapshot.files, file] }), /Недопустимый путь проекта/);
  const forbidden = changedFile(copy.directory, copy.snapshot, 'AGENTS.md', 'changed instruction');
  assert.throws(() => attempt(forbidden), /согласованного входа: AGENTS\.md/);
  assert.throws(() => store.transition(state => {
    state.groups[0].verification.push({ snapshotId: state.snapshotId, tester: 'a'.repeat(64) });
  }), /group-1.*tester.*Отсутствует обычный файл/);
  assert.deepEqual(reopen().load(), prior);
});
