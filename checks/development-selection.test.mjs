import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { developmentSelection } from '../core/workflow/development-selection.mjs';
import { developmentState } from '../core/workflow/development-state.mjs';
import { digest } from '../core/workflow/state.mjs';

const first = 'TASK-001';
const second = 'TASK-002';
const third = 'TASK-003';

function fixture(t) {
  const project = mkdtempSync(join(tmpdir(), 'agentharness-selection-check-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: project });
  const directory = 'docs/agentharness/example';
  const path = directory + '/implementation-plan.md';
  const text = '# Согласованный план\n';
  mkdirSync(join(project, directory), { recursive: true });
  writeFileSync(join(project, path), text);
  const plan = {
    directory,
    artifacts: [{ path, revision: '1', hash: digest(text) }],
    tasks: [
      { id: first, title: 'Предшественник', dependencies: [] },
      { id: second, title: 'Зависимая задача', dependencies: [first] },
      { id: third, title: 'Независимая задача', dependencies: [] },
    ],
  };
  const options = { id: 'run-1', initiative: 'example', platform: 'codex', mode: 'orchestrate', plan };
  const reopen = () => developmentState(project, options);
  const store = reopen();
  store.initialize();
  return { store, reopen, plan, selection: developmentSelection(store, plan), document: join(project, path), text };
}

function reject(selection, command, reason, token, taskIds) {
  const result = selection.select(command);
  assert.equal(result.state, undefined);
  assert.equal(result.event.type, 'development-selection-rejected');
  assert.equal(result.event.token, token);
  assert.deepEqual(result.event.taskIds, taskIds);
  assert.match(result.event.reason, reason);
}

function verifyFirst(store) {
  store.transition((state, tx) => {
    Object.assign(state.tasks.find(task => task.id === first), {
      status: 'verified',
      result: tx.writeArtifact({ id: first, status: 'completed' }),
      snapshotId: state.snapshotId,
    });
    state.groupId = null;
    state.phase = 'selection';
  });
}

test('publishes the same saved offer on reopening, with plan titles, statuses and dependencies', t => {
  const { store, reopen, plan, selection } = fixture(t);
  assert.equal(store.load().token, null);
  const offer = selection.offer();
  assert.equal(offer.type, 'development-selection-offer');
  assert.equal(offer.runId, 'run-1');
  assert.equal(offer.phase, 'selection');
  assert.equal(offer.groupId, null);
  assert.ok(offer.token);
  assert.equal(store.load().token, offer.token);
  assert.deepEqual(offer.tasks, plan.tasks.map(task => ({ ...task, status: 'waiting' })));
  assert.deepEqual(developmentSelection(reopen(), plan).offer(), offer);
  assert.deepEqual(store.load().groups, []);
});

test('rejects invalid selections without consuming the offer or creating a group', t => {
  const { store, selection } = fixture(t);
  const { token } = selection.offer();
  const before = store.load();
  reject(selection, '/select', /токен предложения/, null, []);
  reject(selection, '/select ' + token, /хотя бы одну задачу/, token, []);
  reject(selection, `/select ${token} ${first} ${first}`, /TASK-001.*повторно/, token, [first, first]);
  reject(selection, `/select ${token} TASK-999`, /TASK-999.*неизвестная/, token, ['TASK-999']);
  reject(selection, `/select ${token} ${second}`, /TASK-002.*TASK-001.*ещё не проверен/, token, [second]);
  reject(selection, `/select stale-token ${first}`, /устарел/, 'stale-token', [first]);
  assert.deepEqual(store.load(), before);
});

test('commits the chosen group with its dependencies and rejects a replay after reopening', t => {
  const { store, reopen, plan, selection } = fixture(t);
  const { token } = selection.offer();
  const command = `/select ${token} ${second} ${first}`;
  const { state, event } = selection.select(command);
  assert.ok(state.groupId);
  assert.deepEqual(event, {
    type: 'development-selection-accepted', runId: 'run-1', phase: 'developer', token,
    groupId: state.groupId, taskIds: [first, second],
  });
  assert.equal(state.token, null);
  assert.deepEqual(state.groups, [{ id: event.groupId, taskIds: [first, second], verification: [] }]);
  assert.deepEqual(reopen().load(), state);
  assert.equal(selection.view(state).token, null);
  reject(developmentSelection(reopen(), plan), command, /выбор задач закрыт.*developer/i, token, [second, first]);
  assert.deepEqual(store.load(), state);
});

test('a new offer keeps verified states and admits a dependent task on its own', t => {
  const { store, selection } = fixture(t);
  const initial = selection.offer();
  assert.ok(selection.select(`/select ${initial.token} ${first}`).state);
  verifyFirst(store);
  const next = selection.offer();
  assert.notEqual(next.token, initial.token);
  assert.deepEqual(next.tasks.map(({ id, status }) => [id, status]), [
    [first, 'verified'], [second, 'waiting'], [third, 'waiting'],
  ]);
  reject(selection, `/select ${initial.token} ${second}`, /устарел/, initial.token, [second]);
  reject(selection, `/select ${next.token} ${first}`, /TASK-001.*уже успешно проверена/, next.token, [first]);
  const { state, event } = selection.select(`/select ${next.token} ${second}`);
  assert.deepEqual(event.taskIds, [second]);
  assert.deepEqual(state.groups.map(group => group.taskIds), [[first], [second]]);
});

test('selection refuses a changed approved document under the state lock', t => {
  const { store, selection, document, text } = fixture(t);
  const { token } = selection.offer();
  const before = store.load();
  writeFileSync(document, 'Изменённый план');
  reject(selection, `/select ${token} ${first}`, /Согласованный комплект изменился.*implementation-plan\.md/, token, [first]);
  writeFileSync(document, text);
  assert.deepEqual(store.load(), before);
});
