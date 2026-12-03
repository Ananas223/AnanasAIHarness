import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { selectionEvents } from '../core/workflow/development-selection.mjs';
import { pipelineFixture, resultPaths, select, taskIds } from './standard-pipeline-fixture.mjs';

const managed = { skip: process.platform === 'win32' };
const [first, independent, dependent, last] = taskIds;
const partialTasks = taskIds.slice(0, 3);
const completed = (events, type) => events.filter(event => event.type === type && event.status === 'completed');

function proof(fixture, group = fixture.saved().groups.at(-1)) {
  const saved = group.verification.at(-1);
  const tester = fixture.artifact(saved.tester);
  const evaluator = fixture.artifact(saved.evaluator);
  assert.deepEqual(tester.identity, saved.identity);
  assert.deepEqual(evaluator.identity, saved.identity);
  return { saved, tester, evaluator };
}

test('failed Planner survives reopening and /retry reuses the saved architecture', managed, async t => {
  const fixture = await pipelineFixture(t, 'codex', { fault: 'planner' });
  const initial = await fixture.run((line, input) => {
    const approval = line.match(/Затем (\/approve [a-f0-9]{16})/);
    if (approval) input.write(approval[1] + '\n');
    if (line.includes('Codex не вернул итоговый ответ')) input.end('/quit\n');
  }, 'Design an initiative\n');
  assert.match(initial, /Codex не вернул итоговый ответ/);
  const architecturePath = join(fixture.documents, 'architecture.md');
  const design = readFileSync(architecturePath, 'utf8');
  const reopened = await fixture.command('/status');
  assert.match(reopened.transcript, /Этап: planner/);
  assert.deepEqual(fixture.calls, ['requirements', 'architect', 'planner']);
  const after = await fixture.command('/retry');
  assert.match(after.transcript, /\/approve [a-f0-9]{16} solo/);
  assert.deepEqual(fixture.calls, ['requirements', 'architect', 'planner', 'planner']);
  assert.equal(readFileSync(architecturePath, 'utf8'), design);
});

for (const platform of ['codex', 'opencode']) {
  for (const mode of ['solo', 'orchestrate']) {
    test(platform + ' ' + mode + ' checks two explicitly selected groups and publishes once', managed, async t => {
      const fixture = await pipelineFixture(t, platform);
      const events = [];
      await fixture.run((line, input) => {
        const approval = line.match(/Затем (\/approve [a-f0-9]{16})(?: (solo|orchestrate))?/);
        if (approval && !approval[2]) input.write(approval[1] + '\n');
        if (approval?.[2] === mode) input.end(approval[1] + ' ' + mode + '\n/quit\n');
      }, 'Prepare an initiative\n', event => events.push(event));
      assert.deepEqual(fixture.calls, ['requirements', 'architect', 'planner']);
      const offer = events.findLast(event => event.type === selectionEvents.offer);
      assert.deepEqual(offer.tasks.map(task => task.id), taskIds);
      assert.deepEqual(offer.tasks.map(task => task.dependencies), [[], [], [first], [dependent]]);
      const oldPlan = fixture.read('docs/agentharness/delivery/implementation-plan.md');
      assert.doesNotMatch(oldPlan, /Integration check scope/);
      const invalid = await fixture.command(select(offer, dependent));
      assert.match(invalid.events.find(event => event.type === selectionEvents.rejected).reason, /TASK-001/);
      assert.equal(fixture.calls.length, 3);

      const partial = await fixture.command(select(offer, ...partialTasks));
      assert.deepEqual(partial.events.find(event => event.type === selectionEvents.accepted).taskIds, partialTasks);
      assert.deepEqual(partial.events.filter(event => event.type === 'stage' && event.status === 'running')
        .map(event => event.role), ['developer', 'tester', 'evaluator']);
      assert.equal(fixture.read(resultPaths[0]), 'before');
      assert.ok(resultPaths.slice(1).every(path => !existsSync(join(fixture.project, path))));
      assert.equal(completed(partial.events, 'publication').length, 0);
      assert.notEqual(partial.offer.token, offer.token);
      assert.deepEqual(partial.offer.tasks.map(task => task.status), ['verified', 'verified', 'verified', 'waiting']);
      const intermediate = proof(fixture);
      assert.deepEqual(intermediate.saved.scope.deferredCriteria, [{ id: 'FR-004', missingTaskIds: [last] }]);
      assert.deepEqual(intermediate.saved.scope.deferredChecks.map(check => check.missingTaskIds), [[last]]);
      const assignments = fixture.saved().assignments;
      assert.deepEqual(assignments.map(item => item.executor), Array(3).fill(mode === 'solo' ? 'developer' : 'subagent'));
      const starts = partial.events.filter(event => event.type === 'assignment-started');
      assert.deepEqual(starts.map(event => event.taskId), partialTasks);
      const eventIndex = (type, taskId) => partial.events.findIndex(event => event.type === type && event.taskId === taskId);
      assert.ok(eventIndex('assignment-started', dependent) > eventIndex('task-accepted', first));
      if (mode === 'orchestrate') {
        assert.ok(starts.every(event => event.decisionId && event.executor === 'subagent'));
        assert.equal(starts[0].decisionId, starts[1].decisionId);
        assert.notEqual(starts[0].decisionId, starts[2].decisionId);
        assert.ok(eventIndex('assignment-started', independent) < eventIndex('task-accepted', first));
        assert.ok(eventIndex('task-accepted', independent) < eventIndex('task-accepted', first));
        for (const assignment of assignments) {
          assert.ok(fixture.invocations().some(call => call.operation === 'coordinate' && call.session === assignment.coordinatorSession));
        }
      }
      assert.equal(new Set(assignments.map(item => item.session)).size, 3);
      assert.ok(partial.events.some(event => event.type === 'file' && event.status === 'staged' &&
        event.path === resultPaths[0] && event.content === fixture.seed));
      assert.equal(partial.events.at(-1).type, 'idle');

      const reopened = await fixture.command('/status');
      assert.deepEqual(reopened.offer, partial.offer);
      const final = await fixture.command(select(reopened.offer, last), '/retry');
      const finalProof = proof(fixture);
      const publications = completed(final.events, 'publication');
      assert.equal(publications.length, 1, final.transcript);
      assert.equal(publications[0].snapshotId, finalProof.saved.identity.snapshotId);
      assert.deepEqual([...publications[0].paths].sort(), [...resultPaths].sort());
      assert.equal(finalProof.saved.scope.final, true);
      assert.deepEqual(finalProof.evaluator.criteria.map(item => item.id), ['FR-001', 'FR-002', 'FR-003', 'FR-004']);
      assert.equal(finalProof.tester.checks.length, 5);
      assert.equal(fixture.saved().phase, 'completed');
      assert.equal(fixture.saved().groups.length, 2);
      for (const path of resultPaths) assert.equal(fixture.read(path), fixture.seed);
      assert.equal(fixture.read('docs/agentharness/delivery/implementation-plan.md'), oldPlan);
    });
  }
}

for (const fault of ['interrupted', 'conflict']) {
  test('orchestrate preserves accepted results and resumes after ' + fault, managed, async t => {
    const fixture = await pipelineFixture(t, 'opencode', { legacy: 'state', fault });
    const { offer } = await fixture.command('/develop orchestrate');
    const stopped = await fixture.command(select(offer, ...partialTasks));
    const before = fixture.saved();
    const affected = fault === 'conflict' ? first : dependent;
    assert.equal(before.phase, 'developer', stopped.transcript);
    assert.ok(before.failure.taskIds.includes(affected));
    const assignment = before.assignments.find(item => item.taskId === affected);
    const accepted = before.tasks.find(item => item.id === independent);
    assert.equal(accepted.status, 'accepted');
    assert.equal(fixture.artifact(accepted.result).changes[0].content, fixture.seed);
    assert.equal(fixture.read(resultPaths[0]), 'before');
    if (fault === 'conflict') {
      const conflict = stopped.events.find(event => event.type === 'assignment-conflict');
      assert.deepEqual(new Set(conflict.taskIds), new Set([first, independent]));
      assert.equal(fixture.artifact(assignment.result).changes[0].content, 'conflicting proposal');
      assert.ok(!before.assignments.some(item => item.taskId === dependent));
    } else {
      assert.equal(fixture.artifact(assignment.checkpoint.artifact).changes[0].content, 'draft');
    }
    const retry = await fixture.command('/retry');
    assert.equal(retry.offer?.phase, 'selection', retry.transcript);
    assert.equal(fixture.saved().groups[0].id, before.groupId);
    assert.equal(fixture.saved().tasks.find(item => item.id === independent).result, accepted.result);
    assert.equal(fixture.invocations().filter(call => call.taskId === independent).length, 1);
    const restarted = retry.events.find(event => event.type === 'assignment-started' && event.taskId === affected);
    assert.notEqual(restarted.callId, assignment.callId);
    if (fault === 'interrupted') assert.equal(restarted.assignmentId, assignment.id);
    else assert.equal(fixture.saved().assignments.find(item => item.id === assignment.id).status, 'resolved');
    const final = await fixture.command(select(retry.offer, last));
    assert.equal(completed(final.events, 'publication').length, 1, final.transcript);
    for (const path of resultPaths) assert.equal(fixture.read(path), fixture.seed);
  });
}

test('negative Tester evidence reaches Evaluator and survives a repair of the open group', managed, async t => {
  const fixture = await pipelineFixture(t, 'codex', { legacy: 'state', fault: 'negative' });
  const { offer } = await fixture.command('/develop solo');
  await fixture.command(select(offer, first));
  const stopped = fixture.saved();
  assert.equal(stopped.phase, 'evaluator');
  assert.equal(stopped.failure.action, 'repair');
  assert.equal(fixture.read(resultPaths[0]), 'before');
  const negative = proof(fixture);
  assert.equal(negative.tester.checks[0].status, 'failed');
  assert.equal(negative.evaluator.criteria[0].status, 'insufficient');
  const retry = await fixture.command('/retry');
  assert.equal(retry.offer?.tasks[0].status, 'verified', retry.transcript);
  const history = fixture.saved().groups[0].verification;
  assert.equal(history.length, 2);
  assert.equal(history[0].tester, negative.saved.tester);
  assert.notEqual(history[1].snapshotId, history[0].snapshotId);
});

test('a coordinator cannot launch a task outside the selected group', managed, async t => {
  const fixture = await pipelineFixture(t, 'codex', { legacy: 'state', fault: 'outside' });
  const { offer } = await fixture.command('/develop orchestrate');
  const blocked = await fixture.command(select(offer, first));
  assert.match(blocked.transcript, /недопустимое назначение TASK-004/);
  assert.deepEqual(fixture.calls, ['coordinate']);
  assert.equal(fixture.saved().assignments.length, 0);
  // Include both independent tasks in the compatible-batch scenarios. This selection only tests rejection.
});

test('an invalid Tester identity stops evaluation and publication', managed, async t => {
  const fixture = await pipelineFixture(t, 'codex', { legacy: 'state', fault: 'invalid-tester' });
  const { offer } = await fixture.command('/develop solo');
  await fixture.command(select(offer, first));
  assert.deepEqual(fixture.calls, ['execute-self', 'tester']);
  assert.equal(fixture.saved().phase, 'tester');
  assert.ok(fixture.saved().failure.reason);
  assert.equal(fixture.read(resultPaths[0]), 'before');
});

for (const workflowMode of ['Quick', 'Full']) {
  test(workflowMode + ' still hands off the approved plan without starting Standard', managed, async t => {
    const fixture = await pipelineFixture(t, 'codex', { workflowMode });
    const events = [];
    const transcript = await fixture.run((line, input) => {
      const approval = line.match(/Затем (\/approve [a-f0-9]{16})/);
      if (approval) input.write(approval[1] + '\n');
      if (line.includes('Чтобы запустить Planner')) input.write('/plan\n');
      if (line.includes('Передайте исполнителю вручную')) input.end('/quit\n');
    }, 'Prepare an initiative', event => events.push(event));
    assert.match(transcript, /Передайте исполнителю вручную/);
    assert.deepEqual(fixture.calls, ['requirements', 'architect', 'planner']);
    assert.equal(fixture.workflow().phase, 'ready');
    assert.equal(fixture.workflow().documents['implementation-plan.md'].status, 'approved');
    assert.ok(!events.some(event => event.type === selectionEvents.offer));
  });
}
