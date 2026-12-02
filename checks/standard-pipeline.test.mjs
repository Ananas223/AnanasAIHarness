import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pipelineFixture } from './standard-pipeline-fixture.mjs';

for (const platform of ['codex', 'opencode']) {
  for (const mode of ['solo', 'orchestrate']) {
    test(platform + ' ' + mode + ' runs all roles after the two approvals', async t => {
      const fixture = await pipelineFixture(t, platform);
      await fixture.run((line, input) => {
        const approval = line.match(/Затем (\/approve [a-f0-9]{16})(?: (solo|orchestrate))?/);
        if (approval && !approval[2]) input.write(approval[1] + '\n');
        if (approval?.[2] === mode) input.end(approval[1] + ' ' + mode + '\n/quit\n');
      }, 'Prepare an initiative\n');
      assert.deepEqual(fixture.calls, ['requirements', 'architect',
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
