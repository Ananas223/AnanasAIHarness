import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { selectionEvents } from '../core/workflow/development-selection.mjs';
import { acceptReply, approve, beginPlanning, initialState, reviewOptions } from '../core/workflow/state.mjs';
import { workflowStore } from '../core/workflow/storage.mjs';

const installer = fileURLToPath(new URL('../install.mjs', import.meta.url));
const initiative = 'cycle';
const first = 'TASK-001';
const second = 'TASK-002';
const reply = (name, body) => ({ message: 'Review', review: true, documents: [{ name, body }] });
const select = (offer, ...ids) => ['/select', offer.token, ...ids].join(' ');
const command = (...files) => JSON.stringify([process.execPath, '-e', files.map(([path, text]) =>
  `require('node:assert/strict').equal(require('node:fs').readFileSync(${JSON.stringify(path)}, 'utf8'), ${JSON.stringify(text)})`).join('\n')]);

async function fixture(t, faults = {}) {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'agentharness-cycle-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: project });
  execFileSync(process.execPath, [installer, project, 'codex', '--apply']);
  const { main } = await import(pathToFileURL(join(project, '.agentharness/run.mjs')));
  const read = path => readFileSync(join(project, path), 'utf8');
  const write = (path, text) => writeFileSync(join(project, path), text);
  write('first.txt', 'original');
  const start = initialState(initiative, 'codex', 'Standard');
  const requirements = acceptReply(start, 'Requirements', reply('requirements.md', [
    '## Scope', '', '### FR-001 — First file', '', 'Use first.', '', '### FR-002 — Second file', '', 'Use second.',
  ].join('\n')));
  const design = approve(requirements, reviewOptions(requirements)[0].token);
  const architecture = acceptReply(design, 'Architecture', reply('architecture.md', '## Design\n\nUse text files.'));
  const plan = acceptReply(beginPlanning(architecture), 'Plan', reply('implementation-plan.md', [
    '## Tasks', '', '### TASK-001 — First file', '- Requirements: FR-001', '- Depends on: none',
    '- Check command: ' + command(['first.txt', 'first']), '',
    '### TASK-002 — Second file', '- Requirements: FR-002', '- Depends on: TASK-001',
    '- Check command: ' + command(['second.txt', 'second']), '',
    '## Readiness', '- Blocking issues: none',
    '- Integration check command: ' + command(['first.txt', 'first'], ['second.txt', 'second']),
  ].join('\n')));
  const setup = workflowStore(project, initiative);
  try { setup.commit(plan); } finally { setup.close(); }
  const attempt = () => JSON.parse(read('.agentharness/local/' + initiative + '.json')).attempt;
  const statePath = () => '.agentharness/local/development/' + attempt().id + '/state.json';
  const saved = () => JSON.parse(read(statePath()));
  const calls = [];
  const requests = [];
  let firstCalls = 0;
  let secondCalls = 0;
  let interrupted = false;

  function client(handler) {
    return async ({ input, project: copy }) => {
      const request = JSON.parse(input);
      calls.push(request.task?.id ?? request.operation);
      requests.push(request);
      assert.equal(request.run, attempt().id);
      assert.equal(request.group, saved().groupId);
      return { session: 'session-' + calls.length, result: handler(request, copy) };
    };
  }
  const invokeDeveloper = client((request, copy) => {
    assert.equal(request.operation, 'execute-self');
    const { task } = request;
    const base = { id: task.id, requirements: task.requirements };
    if (task.id === first) {
      assert.equal(Boolean(request.diagnostic), ++firstCalls > 1);
      return { ...base, status: 'completed', changes: [{ path: 'first.txt',
        content: faults.repair && firstCalls === 1 ? 'incorrect' : 'first' }] };
    }
    assert.equal(readFileSync(join(copy, 'first.txt'), 'utf8'), 'first');
    assert.equal(request.previous[0].id, first);
    if (++secondCalls === 1 && faults.checkpoint) {
      return { ...base, status: 'checkpoint', context: 'Second file drafted.',
        changes: [{ path: 'second.txt', content: 'draft' }] };
    }
    if (faults.checkpoint) {
      assert.equal(request.checkpoint.context, 'Second file drafted.');
      assert.equal(readFileSync(join(copy, 'second.txt'), 'utf8'), 'draft');
      if (secondCalls === 2) throw new Error('Developer interrupted');
    }
    return { ...base, status: 'completed', changes: [{ path: 'second.txt', content: 'second' }] };
  });
  const invokeTester = client(({ identity, commandEvidence, scope }) => {
    if (!interrupted && scope.final && faults.verifier === 'tester') {
      interrupted = true;
      throw new Error('Tester interrupted');
    }
    return { identity, observations: [], findings: [], checks: commandEvidence.map(({ checkId, status, commandId }) =>
      ({ id: checkId, status, evidence: [commandId], explanation: 'Checked command evidence.' })) };
  });
  const invokeEvaluator = client(({ identity, criteria, testerReport, scope }) => {
    assert.deepEqual(testerReport.identity, identity);
    if (!interrupted && scope.final && faults.verifier === 'evaluator') {
      interrupted = true;
      throw new Error('Evaluator interrupted');
    }
    const passed = testerReport.checks.every(check => check.status === 'passed');
    return { identity, observations: [], findings: [], criteria: criteria.map(({ id }) => ({ id,
      status: passed ? 'met' : 'insufficient', basis: 'testing',
      evidence: passed ? ['tester:' + testerReport.checks[0].id] : [], explanation: 'Checked recorded results.' })) };
  });

  async function run(...lines) {
    const input = new PassThrough();
    const output = new PassThrough();
    const events = [];
    let transcript = '';
    output.on('data', data => { transcript += data.toString(); });
    input.end([...lines, '/quit'].map(text => JSON.stringify({ text }) + '\n').join(''));
    await main(['codex', initiative], { project, input, output, onEvent: item => events.push(item),
      invokeDeveloper, invokeTester, invokeEvaluator });
    return { events, transcript, offer: events.findLast(item => item.type === selectionEvents.offer) };
  }
  async function approveSolo() {
    const { events } = await run();
    const approval = events.find(item => item.type === 'approval' && item.mode === 'solo');
    assert.ok(approval);
    return run(approval.command);
  }
  return { project, calls, requests, run, approveSolo, saved, read, write, attempt, statePath };
}

for (const verifier of ['tester', 'evaluator']) {
  test('Standard resumes Developer and ' + verifier + ' across sessions and publishes the accumulated plan once', async t => {
    const f = await fixture(t, { checkpoint: true, verifier });
    const { offer } = await f.approveSolo();
    const runId = offer.runId;
    assert.deepEqual(f.calls, []);
    assert.deepEqual(offer.tasks.map(({ id, title, status, dependencies }) => [id, title, status, dependencies]),
      [[first, 'First file', 'waiting', []], [second, 'Second file', 'waiting', [first]]]);
    const invalid = await f.run(select(offer, second));
    assert.match(invalid.events.find(item => item.type === selectionEvents.rejected).reason, /TASK-001/);
    assert.deepEqual(f.calls, []);
    assert.equal(f.saved().token, offer.token);

    const partial = await f.run(select(offer, first));
    const next = partial.offer;
    assert.notEqual(next.token, offer.token);
    assert.deepEqual(next.tasks.map(task => task.status), ['verified', 'waiting']);
    assert.deepEqual(f.calls, [first, 'tester', 'evaluator']);
    assert.deepEqual(f.requests[1].scope.deferredCriteria, [{ id: 'FR-002', missingTaskIds: [second] }]);
    assert.equal(f.read('first.txt'), 'original');
    const stale = await f.run(select(offer, second));
    assert.match(stale.events.find(item => item.type === selectionEvents.rejected).reason, /устарел/);
    const interrupted = await f.run(select(next, second));
    const stopped = f.saved();
    assert.equal(stopped.phase, 'developer');
    assert.match(interrupted.transcript, /Developer interrupted/);
    assert.ok(stopped.assignments.find(item => item.taskId === second).checkpoint);
    const status = await f.run('/status');
    assert.ok(status.events.some(item => item.type === 'phase' && item.phase === 'developer' &&
      item.runId === runId && item.groupId === stopped.groupId && item.failure?.taskIds.includes(second)));
    assert.equal(f.calls.filter(call => call === first).length, 1);

    await f.run('/retry');
    const verifying = f.saved();
    assert.equal(verifying.phase, verifier);
    assert.equal(verifying.groupId, stopped.groupId);
    assert.equal(verifying.id, runId);
    const proof = verifying.groups.at(-1).verification.at(-1);
    assert.equal(Boolean(proof.tester), verifier === 'evaluator');
    f.write('first.txt', 'external edit');
    const beforeRetry = f.calls.length;
    const blocked = await f.run('/retry');
    assert.deepEqual(f.calls.slice(beforeRetry), verifier === 'tester' ? ['tester', 'evaluator'] : ['evaluator']);
    assert.equal(f.saved().phase, 'publication');
    assert.match(f.saved().failure.reason, /first\.txt/);
    assert.match(blocked.transcript, /Остановка на этапе publication/);
    assert.equal(f.read('first.txt'), 'external edit');
    assert.equal(existsSync(join(f.project, 'second.txt')), false);
    const finalProof = f.saved().groups.at(-1).verification.at(-1);
    assert.equal(finalProof.snapshotId, verifying.snapshotId);
    if (proof.tester) assert.equal(finalProof.tester, proof.tester);
    assert.deepEqual(f.requests.at(-1).criteria.map(item => item.id), ['FR-001', 'FR-002']);

    f.write('first.txt', 'original');
    const callCount = f.calls.length;
    const final = await f.run('/retry', '/retry');
    const publications = final.events.filter(event => event.type === 'publication' && event.status === 'completed');
    assert.equal(publications.length, 1);
    assert.equal(publications[0].snapshotId, finalProof.snapshotId);
    assert.equal(f.calls.length, callCount);
    assert.equal(f.saved().phase, 'completed');
    assert.equal(f.read('first.txt'), 'first');
    assert.equal(f.read('second.txt'), 'second');
  });
}

test('a negative group decision preserves evidence and retry repairs the selected task', async t => {
  const f = await fixture(t, { repair: true });
  const { offer } = await f.approveSolo();
  const rejected = await f.run(select(offer, first));
  assert.equal(f.saved().phase, 'evaluator');
  assert.equal(f.saved().failure.action, 'repair');
  assert.equal(rejected.offer.token, offer.token);
  assert.equal(f.requests.at(-1).testerReport.checks[0].status, 'failed');
  const stopped = f.saved();
  const recovered = await f.run('/retry');
  assert.notEqual(recovered.offer.token, offer.token);
  assert.deepEqual(f.calls, [first, 'tester', 'evaluator', first, 'tester', 'evaluator']);
  assert.equal(f.requests[3].diagnostic.identity.snapshotId, stopped.snapshotId);
  assert.equal(f.saved().groups[0].verification.length, 2);
  assert.notEqual(f.saved().snapshotId, stopped.snapshotId);
  assert.equal(f.read('first.txt'), 'original');
});

test('retry reports a lost initialized run instead of recreating its state', async t => {
  const f = await fixture(t);
  await f.approveSolo();
  const { id } = f.attempt();
  rmSync(join(f.project, f.statePath()));
  const result = await f.run('/retry');
  assert.match(result.transcript, new RegExp(id + '/state\\.json'));
  assert.equal(existsSync(join(f.project, f.statePath())), false);
  assert.deepEqual(f.calls, []);
});
