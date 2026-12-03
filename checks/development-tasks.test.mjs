import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { developmentState } from '../core/workflow/development-state.mjs';
import { executeDevelopmentGroup } from '../core/workflow/development-tasks.mjs';
import { digest } from '../core/workflow/state.mjs';

const first = 'TASK-001';
const second = 'TASK-002';
const third = 'TASK-003';
const requirements = ['FR-001'];
const command = (id, paths, extra) => ({ id, paths, executor: 'subagent', instruction: 'Implement ' + id, ...extra });
const result = (id, changes, extra) => ({ id, requirements, status: 'completed', changes, ...extra });
const change = (path, content) => ({ path, content });

function fixture(t, { mode = 'orchestrate', taskIds = [first, second, third], dependencies = { [third]: [first] } } = {}) {
  const project = mkdtempSync(join(tmpdir(), 'development-tasks-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: project });
  const directory = 'docs/agentharness/example';
  const path = directory + '/requirements.md';
  const text = '# Одобренный документ\n';
  mkdirSync(join(project, directory), { recursive: true });
  writeFileSync(join(project, path), text);
  const plan = { directory, artifacts: [{ path, text, revision: '1', hash: digest(text) }],
    tasks: [first, second, third].map(id => ({ id, requirements, dependencies: dependencies[id] ?? [] })) };
  const options = { id: 'run-1', initiative: 'example', platform: 'codex', mode, plan };
  const reopen = () => developmentState(project, options);
  const store = reopen();
  store.initialize();
  store.transition(state => {
    state.phase = 'developer';
    state.groupId = 'group-1';
    state.groups.push({ id: state.groupId, taskIds, verification: [] });
  });
  function run(handle, onEvent) {
    return executeDevelopmentGroup({ store: reopen(), plan, onEvent, maxParallel: 2,
      invoke: async ({ input, project: copy, onSession }) => {
        const request = JSON.parse(input);
        const session = request.assignment?.callId;
        if (session) onSession(session);
        return { result: await handle(request, copy), session };
      } });
  }
  return { project, reopen, run };
}

test('orchestrate persists each result while another subprocess is active and sends predecessors to dependents', { timeout: 5000 }, async t => {
  const { reopen, run } = fixture(t);
  const secondAccepted = Promise.withResolvers ? Promise.withResolvers() : (() => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
  })();
  const calls = [];
  const outcome = await run(async (request, copy) => {
    if (request.operation === 'coordinate') {
      if (request.complete) {
        assert.equal(request.accepted.length, 3);
        return { action: 'finish' };
      }
      if (request.ready.length === 2) return { assignments: [command(first, ['one']), command(second, ['two'])] };
      if (!request.ready.length) return { action: 'wait' };
      return { assignments: [command(third, ['three'])] };
    }
    const id = request.task.id;
    calls.push(id);
    assert.equal(request.operation, 'execute');
    assert.ok(reopen().load().assignments.some(item => item.callId === request.assignment.callId && item.session));
    if (id === first) {
      await secondAccepted.promise;
      assert.equal(reopen().load().tasks.find(item => item.id === second).status, 'accepted');
      assert.equal(existsSync(join(copy, 'two')), false);
    }
    if (id === third) {
      assert.equal(readFileSync(join(copy, 'one'), 'utf8'), first);
      assert.equal(request.previous[0].result.id, first);
    }
    return result(id, [change({ [first]: 'one', [second]: 'two', [third]: 'three' }[id], id)]);
  }, event => {
    if (event.type === 'task-accepted' && event.taskId === second) secondAccepted.resolve();
  });
  assert.equal(outcome.status, 'completed', outcome.reason);
  assert.deepEqual(calls, [first, second, third]);
  assert.equal(reopen().manifest(outcome.snapshotId).files.filter(file => /^(one|two|three)$/.test(file.path)).length, 3);
});

test('orchestrate rejects assignments outside the selection and overlapping declared contracts', async t => {
  const { reopen, run } = fixture(t, { taskIds: [first, second] });
  const outside = await run(() => ({ assignments: [command(third, ['outside'])] }));
  assert.equal(outside.status, 'blocked');
  assert.match(outside.reason, /TASK-003/);
  const overlap = await run(() => ({ assignments: [
    command(first, ['one'], { contracts: ['API'] }), command(second, ['two'], { contracts: ['api'] }),
  ] }));
  assert.equal(overlap.status, 'blocked');
  assert.match(overlap.reason, /TASK-002.*контрактов/);
  assert.deepEqual(reopen().load().assignments, []);
});

for (const mode of ['solo', 'orchestrate']) {
  test(mode + ' resumes only the interrupted task with its saved context and private edits', async t => {
    const { reopen, run } = fixture(t, { mode, taskIds: [first, second], dependencies: { [second]: [first] } });
    let failed = false;
    let checkpoints = 0;
    const calls = [];
    const handle = (request, copy) => {
      if (request.operation === 'coordinate') {
        if (request.complete) return { action: 'finish' };
        return { assignments: [command(request.ready[0].id, [request.ready[0].id])] };
      }
      if (mode === 'solo') assert.equal(request.operation, 'execute-self');
      const id = request.task.id;
      calls.push(request.assignment);
      if (id === first) return result(id, [change(id, 'accepted')]);
      assert.equal(readFileSync(join(copy, first), 'utf8'), 'accepted');
      if (!checkpoints++) return result(id, [change(id, 'partial')], { status: 'checkpoint', context: 'Finish the file' });
      assert.equal(request.checkpoint.context, 'Finish the file');
      assert.equal(readFileSync(join(copy, id), 'utf8'), 'partial');
      if (!failed) { failed = true; throw new Error('client disconnected'); }
      return result(id, [change(id, 'done')]);
    };
    assert.equal((await run(handle)).status, 'blocked');
    const partial = reopen().load();
    assert.equal(partial.tasks.find(task => task.id === first).status, 'accepted');
    assert.equal(reopen().manifest(partial.snapshotId).files.some(file => file.path === second), false);
    const retried = await run(handle);
    assert.equal(retried.status, 'completed', retried.reason);
    assert.deepEqual(calls.map(call => call.taskId), [first, second, second, second]);
    assert.equal(new Set(calls.slice(1).map(call => call.id)).size, 1);
    assert.equal(new Set(calls.map(call => call.callId)).size, 4);
  });
}

test('an interruption before a checkpoint repeats only its own assignment', async t => {
  const { reopen, run } = fixture(t, { mode: 'solo', taskIds: [first, second] });
  const called = [];
  await run(request => {
    called.push(request.task.id);
    if (request.task.id === second) throw new Error('interrupted');
    return result(first, [change('one', 'done')]);
  });
  assert.equal(reopen().load().assignments.find(item => item.taskId === second).checkpoint, undefined);
  assert.equal((await run(request => {
    called.push(request.task.id);
    return result(second, [change('two', 'done')]);
  })).status, 'completed');
  assert.deepEqual(called, [first, second, second]);
});

test('a file-directory collision keeps both proposals and holds the dependent until resolution', { timeout: 5000 }, async t => {
  const { reopen, run } = fixture(t);
  let acceptFirst;
  const firstAccepted = new Promise(resolve => { acceptFirst = resolve; });
  const stopped = await run(async request => {
    if (request.operation === 'coordinate') {
      if (request.active.length) return { action: 'wait' };
      return { assignments: [command(first, ['tree']), command(second, ['other'])] };
    }
    if (request.task.id === first) return result(first, [change('tree', 'accepted bytes')]);
    assert.equal(request.task.id, second);
    await firstAccepted;
    return result(second, [change('tree/leaf', 'proposed bytes')]);
  }, event => {
    if (event.type === 'task-accepted' && event.taskId === first) acceptFirst();
  });
  assert.equal(stopped.status, 'blocked');
  assert.deepEqual(new Set(stopped.taskIds), new Set([first, second]));
  const current = reopen().load();
  assert.equal(current.tasks.find(task => task.id === third).status, 'waiting');
  const conflict = current.assignments.find(item => item.status === 'conflict');
  assert.equal(reopen().artifact(conflict.result).changes[0].path, 'tree/leaf');
  const resolved = await run((request, copy) => {
    if (request.operation === 'coordinate') {
      if (request.complete) return { action: 'finish' };
      if (request.conflicts.length) {
        assert.deepEqual(request.ready.map(task => task.id), [second]);
        assert.equal(request.conflicts[0].accepted[0].result.changes[0].content, 'accepted bytes');
        return { assignments: [command(second, ['other'], { resolves: conflict.id, executor: 'developer' })] };
      }
      return { assignments: [command(third, ['three'])] };
    }
    assert.equal(readFileSync(join(copy, 'tree'), 'utf8'), 'accepted bytes');
    if (request.task.id === second) {
      assert.equal(request.operation, 'execute-self');
      return result(second, [change('other', request.conflicts[0].proposal.changes[0].content)]);
    }
    assert.equal(readFileSync(join(copy, 'other'), 'utf8'), 'proposed bytes');
    return result(third, []);
  });
  assert.equal(resolved.status, 'completed', resolved.reason);
  assert.equal(reopen().load().assignments.find(item => item.id === conflict.id).status, 'resolved');
});
