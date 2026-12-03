import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { developmentState } from '../core/workflow/development-state.mjs';
import { verifyDevelopmentGroup } from '../core/workflow/development-verification.mjs';
import { fileState } from '../core/workflow/development-workspace.mjs';
import { digest } from '../core/workflow/state.mjs';

const first = 'TASK-001';
const second = 'TASK-002';
const command = (group, index, script, extra = {}) => ({
  id: group + ':check:' + index, group, owner: group === 'integration' ? 'tester' : 'developer',
  argv: [process.execPath, '-e', script], method: 'run', mandatory: true, ...extra,
});
const prepare = "require('node:fs').writeFileSync('generated', 'ready')";
const consume = "require('node:assert/strict').equal(require('node:fs').readFileSync('generated', 'utf8'), 'ready')";
const successful = 'process.exit(0)';

function fixture(t, { firstScript = prepare } = {}) {
  const project = mkdtempSync(join(tmpdir(), 'development-verification-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: project });
  const directory = 'docs/agentharness/example';
  const path = directory + '/requirements.md';
  const text = '# Одобренный документ\n';
  mkdirSync(join(project, directory), { recursive: true });
  writeFileSync(join(project, path), text);
  writeFileSync(join(project, 'input'), 'initial');
  const plan = {
    directory, artifacts: [{ path, text, revision: '1', hash: digest(text) }],
    tasks: [
      { id: first, requirements: ['FR-001', 'FR-002'], verification: [command(first, 1, firstScript)] },
      { id: second, requirements: ['FR-002'], verification: [command(second, 1, successful)] },
    ],
    criteria: ['FR-001', 'FR-002'].map(id => ({ id, text: id, mandatory: true })),
    integration: [command('integration', 1, firstScript === prepare ? consume : successful, { scope: [first] }),
      command('integration', 2, successful, { scope: null })],
  };
  const reopen = () => developmentState(project, { id: 'run-1', initiative: 'example', platform: 'codex', mode: 'solo', plan });
  const store = reopen();
  store.initialize();
  function stage(content, nextGroup = false) {
    const current = store.load();
    const copy = store.materialize(current.snapshotId);
    try {
      writeFileSync(join(copy.directory, 'input'), content);
      const manifest = { ...copy.snapshot, files: copy.snapshot.files.map(file => file.path === 'input' ?
        { path: file.path, ...fileState(copy.directory, file.path) } : file) };
      store.transition((state, tx) => {
        if (!state.groupId || nextGroup) {
          const taskId = nextGroup ? second : first;
          if (nextGroup) state.tasks.find(task => task.id === first).status = 'verified';
          state.groupId = nextGroup ? 'group-2' : 'group-1';
          state.groups.push({ id: state.groupId, taskIds: [taskId], verification: [] });
        }
        const snapshotId = tx.writeSnapshot(copy.directory, manifest);
        const taskId = state.groups.at(-1).taskIds[0];
        const result = tx.writeArtifact({ id: taskId, status: 'completed' });
        Object.assign(state.tasks.find(task => task.id === taskId), { status: 'accepted', result, snapshotId });
        state.snapshotId = snapshotId;
        state.phase = 'tester';
        state.failure = null;
      });
    } finally { copy.close(); }
  }
  stage('first result');
  const calls = [];
  function run(handlers = {}, onEvent) {
    const invoke = role => async ({ project: copy, input }) => {
      const request = JSON.parse(input);
      calls.push({ role, request, content: readFileSync(join(copy, 'input'), 'utf8') });
      await handlers[role]?.(request);
      const { identity } = request;
      const report = { identity, observations: [], findings: [] };
      if (role === 'tester') {
        report.checks = request.commandEvidence.map(({ checkId, commandId, status }) =>
          ({ id: checkId, status, evidence: [commandId], explanation: status }));
      } else {
        const passed = request.testerReport.checks.find(entry => entry.status === 'passed');
        report.criteria = request.criteria.map(({ id }) => ({ id, basis: 'testing',
          status: passed ? 'met' : 'insufficient', evidence: passed ? ['tester:' + passed.id] : [],
          explanation: passed ? 'Observed in the checks.' : 'No passing check.' }));
      }
      return { result: report, session: role + '-' + calls.length };
    };
    return verifyDevelopmentGroup({ store: reopen(), plan, invokeTester: invoke('tester'),
      invokeEvaluator: invoke('evaluator'), onEvent });
  }
  return { project, reopen, stage, run, calls };
}

function assertCompleted(outcome) {
  assert.equal(outcome.status, 'completed', outcome.reason);
}

test('partial verification defers criteria and final-only checks, then covers the accumulated plan', async t => {
  const { project, run, stage, calls } = fixture(t);
  const partial = await run();
  assertCompleted(partial);
  assert.equal(partial.final, false);
  assert.deepEqual(partial.scope.deferredCriteria, [{ id: 'FR-002', missingTaskIds: [second] }]);
  assert.deepEqual(partial.scope.deferredChecks, [{ id: 'integration:check:2', missingTaskIds: [second], finalOnly: true }]);
  assert.deepEqual(partial.testerReport.checks.map(check => check.id), [first + ':check:1', 'integration:check:1']);
  assert.equal(readFileSync(join(project, 'input'), 'utf8'), 'initial');
  stage('accumulated result', true);
  const final = await run();
  assertCompleted(final);
  assert.equal(final.final, true);
  assert.deepEqual(final.scope.deferredCriteria, []);
  assert.deepEqual(final.evaluatorReport.criteria.map(item => item.id), ['FR-001', 'FR-002']);
  assert.deepEqual(final.testerReport.checks.map(check => check.id), [first + ':check:1', second + ':check:1',
    'integration:check:1', 'integration:check:2']);
  assert.deepEqual(calls.map(call => call.role), ['tester', 'evaluator', 'tester', 'evaluator']);
  assert.deepEqual(calls[2].request.manifest, calls[3].request.manifest);
  assert.deepEqual(calls[2].request.identity, calls[3].request.identity);
  assert.equal(calls[3].content, 'accumulated result');
});

test('a valid negative Tester reaches Evaluator and keeps the group open for repair', async t => {
  const { run, calls, reopen } = fixture(t, { firstScript: 'process.exit(7)' });
  const outcome = await run();
  assert.equal(outcome.status, 'blocked', outcome.reason);
  assert.equal(outcome.action, 'repair');
  assert.deepEqual(outcome.taskIds, [first]);
  assert.deepEqual(calls[1].request.testerReport, outcome.testerReport);
  assert.equal(outcome.testerReport.checks[0].status, 'failed');
  assert.equal(reopen().load().phase, 'evaluator');
  assert.equal(reopen().load().tasks[0].status, 'accepted');
  assert.match(reopen().load().failure.reason, /TASK-001:check:1/);
});

for (const interrupted of ['tester', 'evaluator']) {
  test('retry resumes ' + interrupted + ' with the saved snapshot and available evidence', async t => {
    const { project, reopen, run, calls } = fixture(t);
    const stopped = await run({ [interrupted]: () => { throw new Error('Interrupted role'); } });
    assert.equal(stopped.phase, interrupted);
    assert.equal(stopped.action, 'retry-phase');
    const before = reopen().load();
    const proof = before.groups[0].verification[0];
    assert.ok(proof.commands);
    assert.equal(Boolean(proof.tester), interrupted === 'evaluator');
    writeFileSync(join(project, 'input'), 'external edit');
    const result = await run();
    assertCompleted(result);
    assert.equal(result.snapshotId, stopped.snapshotId);
    assert.equal(calls.at(-1).content, 'first result');
    assert.deepEqual(calls.map(call => call.role), interrupted === 'tester' ?
      ['tester', 'tester', 'evaluator'] : ['tester', 'evaluator', 'evaluator']);
    const saved = reopen().load().groups[0].verification[0];
    assert.equal(saved.commands, proof.commands);
    if (proof.tester) {
      assert.equal(saved.tester, proof.tester);
      assert.deepEqual(calls.at(-1).request.testerReport, reopen().artifact(proof.tester));
    }
  });
}

test('retry replays a lost command prefix and a new snapshot keeps the old evidence as history', async t => {
  const { run, reopen, stage, calls } = fixture(t);
  const stopped = await run({}, event => {
    if (event.type === 'verification-command') throw new Error('Interrupted after saving the first command');
  });
  assert.equal(stopped.action, 'retry-phase');
  const prefix = reopen().load().groups[0].verification[0];
  assert.equal(reopen().artifact(prefix.commands).records.length, 1);
  assert.equal(reopen().artifact(prefix.commands).complete, false);
  const retried = await run();
  assertCompleted(retried);
  const records = calls[0].request.commandRecords;
  assert.equal(records.length, 2);
  assert.match(records[0].repetition.reason, /Утрачена проверочная копия/);
  assert.equal(records[0].repetition.previous, 'command:1');
  assert.equal(records[1].status, 'passed');
  stage('repaired result');
  const repaired = await run();
  assertCompleted(repaired);
  assert.notEqual(repaired.snapshotId, retried.snapshotId);
  const attempts = reopen().load().groups[0].verification;
  assert.equal(attempts.length, 3);
  assert.equal(attempts[0].commands, prefix.commands);
  assert.notEqual(attempts[1].commands, attempts[2].commands);
  assert.notEqual(attempts[1].tester, attempts[2].tester);
  assert.notEqual(attempts[1].evaluator, attempts[2].evaluator);
});
