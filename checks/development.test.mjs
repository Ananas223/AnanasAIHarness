import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { developmentPlan } from '../core/workflow/development-plan.mjs';
import { initiative, pipelineFixture, resultPaths, select, taskIds } from './standard-pipeline-fixture.mjs';

const [first, , dependent, last] = taskIds;

test('admission blocks a missing ADR, an open question and a stale plan', async t => {
  const missing = await pipelineFixture(t, 'codex', { legacy: 'state' });
  const architecture = join(missing.documents, 'architecture.md');
  const architectureText = readFileSync(architecture, 'utf8');
  writeFileSync(architecture, architectureText + '\nSee [ADR-001](ADR-001.md).\n');
  assert.throws(() => developmentPlan(missing.project, initiative, missing.approved), /ADR-001\.md/);
  writeFileSync(architecture, architectureText);
  const path = join(missing.documents, 'implementation-plan.md');
  const plan = readFileSync(path, 'utf8');
  writeFileSync(path, plan.replace('Blocking issues: none', 'Blocking issues: FR-001 is unresolved'));
  assert.throws(() => developmentPlan(missing.project, initiative, missing.approved), /FR-001 is unresolved/);
  writeFileSync(path, plan.replace('Status: approved', 'Status: stale'));
  assert.throws(() => developmentPlan(missing.project, initiative, missing.approved), /not approved/);
});

for (const [fault, reason] of [['blocked', /Blocked task fixture/], ['protected', /AGENTS\.md/]]) {
  test(fault + ' task cannot publish staged changes', { skip: process.platform === 'win32' }, async t => {
    const fixture = await pipelineFixture(t, 'opencode', { legacy: 'state', fault });
    const { offer } = await fixture.command('/develop solo');
    const outcome = await fixture.command(select(offer, first));
    assert.match(outcome.transcript, reason);
    assert.equal(fixture.saved().phase, 'developer');
    assert.deepEqual(fixture.saved().failure.taskIds, [first]);
    assert.deepEqual(fixture.calls, ['execute-self']);
    assert.equal(fixture.read(resultPaths[0]), 'before');
    assert.equal(fixture.read('AGENTS.md'), 'Use text files.\n');
  });
}

const native = process.env.AGENTHARNESS_NATIVE_TEST;
if (['codex', 'opencode'].includes(native)) {
  for (const mode of ['solo', 'orchestrate']) {
    test('native ' + native + ' ' + mode, async t => {
      const fixture = await pipelineFixture(t, native, { native: true, legacy: 'state' });
      const start = await fixture.command('/develop ' + mode);
      assert.ok(start.offer, start.transcript);
      const intermediate = await fixture.command(select(start.offer, ...taskIds.slice(0, 3)));
      assert.ok(intermediate.offer && intermediate.offer.token !== start.offer.token, intermediate.transcript);
      const partial = fixture.saved();
      assert.equal(partial.phase, 'selection');
      assert.equal(fixture.read(resultPaths[0]), 'before');
      const accepted = intermediate.events.filter(event => event.type === 'task-accepted');
      assert.deepEqual(new Set(accepted.map(event => event.taskId)), new Set(taskIds.slice(0, 3)));
      for (const task of partial.tasks.filter(item => item.status === 'verified')) {
        const response = fixture.artifact(task.result);
        const calls = partial.assignments.filter(item => item.taskId === task.id && item.status === 'accepted');
        assert.equal(response.id, task.id);
        assert.equal(response.status, 'completed');
        assert.equal(response.changes[0].content, fixture.seed);
        assert.equal(calls.length, 1);
        assert.ok(calls[0].session);
        t.diagnostic(JSON.stringify({ platform: native, mode, runId: partial.id, groupId: calls[0].groupId,
          taskId: response.id, session: calls[0].session, inputSnapshotId: calls[0].inputSnapshotId,
          result: task.result, observation: 'The separate task response copied the generated value from seed.txt.' }));
      }
      const predecessor = accepted.find(event => event.taskId === first);
      const dependentCall = intermediate.events.find(event => event.type === 'assignment-started' && event.taskId === dependent);
      assert.ok(intermediate.events.indexOf(predecessor) < intermediate.events.indexOf(dependentCall));
      const final = await fixture.command(select(intermediate.offer, last));
      const publication = final.events.filter(event => event.type === 'publication' && event.status === 'completed');
      assert.equal(publication.length, 1, final.transcript);
      assert.equal(fixture.saved().phase, 'completed');
      for (const path of resultPaths) assert.equal(fixture.read(path), fixture.seed);
      t.diagnostic(JSON.stringify({ platform: native, mode, runId: partial.id, snapshotId: publication[0].snapshotId,
        observation: 'Two selected groups completed with one publication.' }));
    });
  }
}
