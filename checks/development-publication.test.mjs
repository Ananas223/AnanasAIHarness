import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
  unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { developmentState } from '../core/workflow/development-state.mjs';
import { assertSnapshot, fileState, publishDevelopment } from '../core/workflow/development-workspace.mjs';
import { digest } from '../core/workflow/state.mjs';

const newBytes = Buffer.from([0, 255, 128, 10]);
const changes = ['a-edit.txt', 'new/created.bin', 'z-remove.txt'];

function fixture(t) {
  const project = mkdtempSync(join(tmpdir(), 'agentharness-publication-check-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: project });
  git('init', '-q');
  const directory = 'docs/agentharness/example';
  const document = directory + '/requirements.md';
  const text = '# Одобренный документ\n';
  mkdirSync(join(project, directory), { recursive: true });
  writeFileSync(join(project, document), text);
  writeFileSync(join(project, '.gitignore'), 'AGENTS.md\n');
  writeFileSync(join(project, 'a-edit.txt'), 'old');
  writeFileSync(join(project, 'untouched.txt'), 'input');
  writeFileSync(join(project, 'z-remove.txt'), 'obsolete');
  git('add', '.');
  const plan = { directory, artifacts: [{ path: document, revision: '1', hash: digest(text) }],
    tasks: [{ id: 'TASK-001' }] };
  const options = { id: 'run-1', initiative: 'example', mode: 'solo', platform: 'codex', plan };
  const reopen = () => developmentState(project, options);
  const store = reopen();
  const initial = store.initialize();
  const copy = store.materialize(initial.snapshotId);
  let saved;
  try {
    writeFileSync(join(copy.directory, 'a-edit.txt'), 'verified');
    mkdirSync(join(copy.directory, 'new'));
    writeFileSync(join(copy.directory, 'new/created.bin'), newBytes);
    if (process.platform !== 'win32') chmodSync(join(copy.directory, 'new/created.bin'), 0o751);
    unlinkSync(join(copy.directory, 'z-remove.txt'));
    const files = new Map(copy.snapshot.files.map(file => [file.path, file]));
    files.delete('z-remove.txt');
    for (const path of changes.slice(0, 2)) files.set(path, { path, ...fileState(copy.directory, path) });
    saved = store.transition((draft, tx) => {
      draft.snapshotId = tx.writeSnapshot(copy.directory, { ...copy.snapshot, files: [...files.values()],
        deleted: [...copy.snapshot.deleted, 'z-remove.txt'] });
      draft.phase = 'publication';
      draft.groupId = 'group-1';
      const identity = { runId: draft.id, groupId: draft.groupId, snapshotId: draft.snapshotId,
        bundle: draft.bundle, documents: copy.snapshot.documents, scopeHash: digest('final') };
      draft.groups.push({ id: draft.groupId, taskIds: ['TASK-001'], verification: [{
        snapshotId: draft.snapshotId, identity, scope: { final: true }, decision: { status: 'completed', final: true },
        tester: tx.writeArtifact({ identity, checks: [] }), evaluator: tx.writeArtifact({ identity, criteria: [] }),
      }] });
      Object.assign(draft.tasks[0], { status: 'verified', snapshotId: draft.snapshotId,
        result: tx.writeArtifact({ id: 'TASK-001', status: 'completed' }) });
    });
  } finally { copy.close(); }
  const publish = () => publishDevelopment({ project, plan, store: reopen() });
  return { project, options, store, reopen, publish, saved, document, text };
}

function interruptAtRename({ project, options }, path, when) {
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    import { developmentState } from ${JSON.stringify(new URL('../core/workflow/development-state.mjs', import.meta.url).href)};
    import { publishDevelopment } from ${JSON.stringify(new URL('../core/workflow/development-workspace.mjs', import.meta.url).href)};
    const [project, encoded, path, when] = process.argv.slice(1);
    const options = JSON.parse(encoded);
    const rename = fs.renameSync;
    fs.renameSync = (source, target) => {
      if (target === join(project, path) && when === 'before') process.exit(41);
      rename(source, target);
      if (target === join(project, path) && when === 'after') process.exit(41);
    };
    syncBuiltinESMExports();
    publishDevelopment({ project, plan: options.plan, store: developmentState(project, options) });
  `, project, JSON.stringify(options), path, when], { encoding: 'utf8' });
  assert.equal(child.status, 41, child.stderr);
}

function markTime(project, path) {
  const target = join(project, path);
  utimesSync(target, new Date('2001-01-01T00:00:00Z'), new Date('2001-01-01T00:00:00Z'));
  return statSync(target).mtimeMs;
}

function assertFinal({ project, reopen, saved }) {
  const store = reopen();
  const state = store.load();
  assert.equal(state.phase, 'completed');
  assert.equal(state.publication.completed, true);
  assert.equal(state.publication.snapshotId, saved.snapshotId);
  const proof = state.groups[0].verification[0];
  const intent = store.artifact(state.publication.intent);
  assert.equal(intent.snapshotId, store.artifact(proof.tester).identity.snapshotId);
  assert.equal(intent.snapshotId, store.artifact(proof.evaluator).identity.snapshotId);
  assert.deepEqual(intent.updates.map(update => update.path), changes);
  assertSnapshot(project, store.manifest(saved.snapshotId));
  assert.deepEqual(readFileSync(join(project, 'new/created.bin')), newBytes);
}

for (const when of ['before', 'after']) {
  test('resumes a partial publication after interruption ' + when + ' a file replacement', t => {
    const input = fixture(t);
    const path = when === 'before' ? 'new/created.bin' : 'a-edit.txt';
    interruptAtRename(input, path, when);
    const { project, reopen, publish, saved } = input;
    assert.equal(readFileSync(join(project, 'a-edit.txt'), 'utf8'), 'verified');
    assert.equal(existsSync(join(project, 'new/created.bin')), false);
    const interrupted = reopen().load();
    assert.equal(interrupted.phase, 'publication');
    assert.equal(interrupted.publication.snapshotId, saved.snapshotId);
    const stamp = markTime(project, 'a-edit.txt');
    assert.deepEqual(publish().written, ['new/created.bin', 'z-remove.txt']);
    assert.equal(reopen().load().publication.intent, interrupted.publication.intent);
    assert.equal(statSync(join(project, 'a-edit.txt')).mtimeMs, stamp);
    assert.equal(readdirSync(join(project, 'new')).some(name => name.startsWith('.agentharness-publication-')), false);
    assertFinal(input);
  });
}

test('recognizes an already applied intent and leaves the worktree untouched', t => {
  const input = fixture(t);
  interruptAtRename(input, 'new/created.bin', 'after');
  const { project, publish } = input;
  unlinkSync(join(project, 'z-remove.txt'));
  const stamp = markTime(project, 'new/created.bin');
  assert.deepEqual(publish().written, []);
  assertFinal(input);
  assert.deepEqual(publish().written, []);
  assert.equal(statSync(join(project, 'new/created.bin')).mtimeMs, stamp);
});

test('blocks an unknown target or changed input before writing any remaining paths', t => {
  const input = fixture(t);
  interruptAtRename(input, 'a-edit.txt', 'after');
  const { project, publish, reopen, document, text } = input;
  const prior = reopen().load().publication;
  const edit = join(project, 'a-edit.txt');
  writeFileSync(edit, 'user edit');
  assert.throws(publish, /Конфликт.*a-edit\.txt/);
  assert.equal(readFileSync(edit, 'utf8'), 'user edit');
  writeFileSync(edit, 'verified');
  const untouched = join(project, 'untouched.txt');
  writeFileSync(untouched, 'changed input');
  assert.throws(publish, /неизменяемый вход.*untouched\.txt/);
  writeFileSync(untouched, 'input');
  writeFileSync(join(project, document), 'changed approval');
  assert.throws(publish, /Согласованный комплект изменился.*requirements\.md/);
  writeFileSync(join(project, document), text);
  const newInput = join(project, 'external.txt');
  writeFileSync(newInput, 'external');
  assert.throws(publish, /новый вход.*external\.txt/);
  unlinkSync(newInput);
  mkdirSync(join(project, 'new'));
  writeFileSync(join(project, 'new/AGENTS.md'), 'New instructions');
  assert.throws(publish, /новый вход.*new\/AGENTS\.md/);
  assert.equal(existsSync(join(project, 'new/created.bin')), false);
  assert.equal(existsSync(join(project, 'z-remove.txt')), true);
  assert.deepEqual(reopen().load().publication, prior);
});

test('checks the final reports against the snapshot before saving an intent', t => {
  const { project, store, publish, saved } = fixture(t);
  store.transition((draft, tx) => {
    const proof = draft.groups[0].verification[0];
    proof.evaluator = tx.writeArtifact({ identity: { ...proof.identity, snapshotId: saved.baselineId }, criteria: [] });
  });
  assert.throws(publish, /Отсутствует успешная итоговая проверка снимка/);
  assert.equal(store.load().publication, null);
  assert.equal(readFileSync(join(project, 'a-edit.txt'), 'utf8'), 'old');
});
