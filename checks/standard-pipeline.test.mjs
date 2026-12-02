import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pipelineFixture } from './standard-pipeline-fixture.mjs';

test('failed Planner survives reopening and /retry reuses the saved architecture', { timeout: 15000 }, async t => {
  const fixture = await pipelineFixture(t, 'codex', { failFirstPlanning: true });
  const initial = await fixture.run((line, input) => {
    const approval = line.match(/Затем (\/approve [a-f0-9]{16})/);
    if (approval) input.write(approval[1] + '\n');
    if (line.includes('Planner fixture unavailable')) input.end('/quit\n');
  }, 'Design an initiative\n');
  assert.match(initial, /Planner fixture unavailable/);
  const architecturePath = join(fixture.documents, 'architecture.md');
  const design = readFileSync(architecturePath, 'utf8');
  const reopened = await fixture.run(() => {}, '/status\n/quit\n');
  assert.match(reopened, /Этап: planner/);
  assert.deepEqual(fixture.calls, ['requirements', 'architect', 'planner']);
  const after = await fixture.run(() => {}, '/retry\n/quit\n');
  assert.match(after, /\/approve [a-f0-9]{16} solo/);
  assert.deepEqual(fixture.calls, ['requirements', 'architect', 'planner', 'planner']);
  assert.equal(readFileSync(architecturePath, 'utf8'), design);
});

for (const platform of ['codex', 'opencode']) {
  for (const mode of ['solo', 'orchestrate']) {
    test(platform + ' ' + mode + ' runs all roles after the two approvals', async t => {
      const fixture = await pipelineFixture(t, platform);
      await fixture.run((line, input) => {
        const approval = line.match(/Затем (\/approve [a-f0-9]{16})(?: (solo|orchestrate))?/);
        if (approval && !approval[2]) input.write(approval[1] + '\n');
        if (approval?.[2] === mode) input.end(approval[1] + ' ' + mode + '\n/quit\n');
      }, 'Prepare an initiative\n');
      assert.deepEqual(fixture.calls, ['requirements', 'architect', 'planner',
        ...(mode === 'solo' ? ['solo'] : ['assign', 'execute']), 'tester', 'evaluator']);
      const report = fixture.report();
      assert.equal(report.status, 'completed', report.reason);
      assert.deepEqual(report.evaluatorReport.identity, report.testerReport.identity);
      assert.equal(readFileSync(join(fixture.project, 'result.txt'), 'utf8'), 'approved');
      assert.equal(report.commandRecords.filter(entry => entry.snapshotId === report.manifest.snapshotId).length, 2);
    });
  }
}

for (const [name, fixtureOptions] of [
  ['failed command', { integrationProgram: [process.execPath, '-e', 'process.exit(1)'] }],
  ['unavailable command', { integrationProgram: ['ananas-missing-test-program'] }],
  ['invalid Tester report', { corrupt: true }],
]) {
  test(name + ' blocks publication and records the applicable stages', async t => {
    const fixture = await pipelineFixture(t, 'codex', { legacy: 'state', ...fixtureOptions });
    await fixture.run(() => {}, '/develop solo\n/quit\n');
    const report = fixture.report();
    assert.equal(report.status, 'incomplete');
    assert.equal(existsSync(join(fixture.project, 'result.txt')), false);
    assert.equal(report.stages.evaluator.status, fixtureOptions.corrupt ? 'skipped' : 'completed');
    if (fixtureOptions.integrationProgram) {
      assert.equal(report.testerReport.checks.at(-1).status, name.split(' ')[0]);
    }
  });
}

test('one invalid assignment is corrected before any executor starts', async t => {
  const fixture = await pipelineFixture(t, 'codex', { legacy: 'state', invalidFirstAssignment: true });
  await fixture.run(() => {}, '/develop orchestrate\n/quit\n');
  assert.deepEqual(fixture.calls, ['assign', 'assign', 'execute', 'tester', 'evaluator']);
  assert.equal(fixture.report().status, 'completed');
  assert.match(fixture.report().assignmentError, /ровно один раз/);
});

test('machine interface emits the active roles, staged file and report before returning idle', async t => {
  const fixture = await pipelineFixture(t, 'codex', { legacy: 'state' });
  const events = [];
  await fixture.run(() => {}, '/develop solo\n/quit\n', event => events.push(event));
  const running = events.filter(event => event.type === 'stage' && event.status === 'running');
  assert.deepEqual(running.map(event => event.role), ['developer', 'tester', 'evaluator']);
  const draft = events.find(event => event.type === 'file' && event.path === 'result.txt');
  assert.equal(draft.status, 'staged');
  assert.equal(draft.content, 'approved');
  const publication = events.find(event => event.type === 'publication');
  assert.deepEqual(publication.paths, ['result.txt']);
  assert.ok(events.indexOf(draft) < events.indexOf(publication));
  assert.ok(events.some(event => event.type === 'file' && event.status === 'report'));
  assert.equal(events.at(-1).type, 'idle');
});
