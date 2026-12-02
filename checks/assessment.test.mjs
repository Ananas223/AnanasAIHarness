import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateEvaluator, validateTester } from '../core/workflow/assessment.mjs';
import { digest } from '../core/workflow/state.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ananas-assessment-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'code.txt'), 'actual result');
  const criteria = [{ id: 'FR-001', text: 'Expected behavior when enabled.', mandatory: true }];
  const checks = [{ id: 'integration:check:1', group: 'integration', method: 'run' }];
  const identity = { runId: 'attempt', snapshotId: 'snapshot', documents: [{ revision: '2', hash: 'digest' }] };
  const manifest = { files: [{ path: 'code.txt', hash: digest('actual result') }], deleted: [] };
  const commandEvidence = [{ checkId: checks[0].id, commandId: 'command:1', status: 'passed' }];
  const observation = { id: 'O-1', path: 'code.txt', fragment: 'actual result', detail: 'Existing result for the uncovered case.' };
  const tester = { identity, checks: [{ id: checks[0].id, status: 'passed', explanation: 'Executed.',
    evidence: ['command:1'] }], observations: [observation],
  findings: [{ kind: 'coverage', owner: 'developer', ids: ['FR-001'], evidence: ['O-1'],
    detail: 'Missing coverage for an agreed case.', scenario: 'Turn on the option and compare the result.' }] };
  const evaluator = { identity, criteria: [{ id: 'FR-001', status: 'mismatch', basis: 'reading',
    evidence: ['O-1'], explanation: 'The result differs in the uncovered case.' }], observations: [observation],
  findings: [
    { kind: 'criterion', owner: 'requirements', ids: ['FR-001'], evidence: ['O-1'], detail: 'Clarify the required value.' },
    { kind: 'plan', owner: 'architect', ids: ['FR-001'], evidence: ['O-1'], detail: 'The plan omits the case.' },
  ] };
  return { context: { identity, manifest, directory, criteria, checks, commandEvidence }, tester, evaluator };
}

test('passing tests and an uncovered requirement have distinct owners and conclusions', t => {
  const { context, tester, evaluator } = fixture(t);
  const testerReport = validateTester(tester, context);
  assert.equal(testerReport.checks[0].status, 'passed');
  assert.equal(testerReport.findings[0].owner, 'developer');
  const assessment = validateEvaluator(evaluator, { ...context, testerReport });
  assert.equal(assessment.criteria[0].status, 'mismatch');
  assert.deepEqual(assessment.findings.map(item => item.owner), ['requirements', 'architect']);
});

for (const status of ['failed', 'unavailable']) {
  test('Tester can report an actual ' + status + ' command and Evaluator receives the result', t => {
    const { context, tester, evaluator } = fixture(t);
    context.commandEvidence[0].status = status;
    assert.throws(() => validateTester(tester, context), /расходится с журналом/);
    tester.checks[0].status = status;
    const testerReport = validateTester(tester, context);
    evaluator.criteria[0] = { ...evaluator.criteria[0], status: 'met', basis: 'testing',
      evidence: ['tester:' + testerReport.checks[0].id] };
    assert.throws(() => validateEvaluator(evaluator, { ...context, testerReport }), /непройденную проверку/);
  });
}

test('mismatched snapshots, missing criteria and invented observations fail validation', t => {
  const { context, tester, evaluator } = fixture(t);
  assert.throws(() => validateTester({ ...tester, identity: { ...tester.identity, snapshotId: 'other' } }, context),
    /не совпадают/);
  const testerReport = validateTester(tester, context);
  assert.throws(() => validateEvaluator({ ...evaluator, criteria: [] }, { ...context, testerReport }), /всем требованиям/);
  tester.observations[0] = { ...tester.observations[0], fragment: 'invented text' };
  assert.throws(() => validateTester(tester, context), /не подтверждено снимком/);
});

test('a commandless read check requires a snapshot observation and cannot stand in for execution', t => {
  const { context, tester } = fixture(t);
  context.commandEvidence = [];
  tester.checks[0].evidence = ['O-1'];
  assert.throws(() => validateTester(tester, context), /нет доказательства/);
  context.checks[0].method = 'read';
  assert.equal(validateTester(tester, context).checks[0].status, 'passed');
});
