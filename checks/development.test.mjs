import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { developmentPlan } from '../core/workflow/development-plan.mjs';
import { acceptReply, approve, beginPlanning, initialState, reviewOptions } from '../core/workflow/state.mjs';
import { workflowStore } from '../core/workflow/storage.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const initiative = 'delivery';
const exercise = ['TASK-001', 'TASK-002'];
const verified = { status: 'pending', evidence: 'Команда проверки из плана' };
const planCommand = args => JSON.stringify([process.execPath, 'check.cjs', ...args]);

function fixture(t, { platform = 'codex', blocker = false, missingAdr = false, badIntegration = false } = {}) {
  const parent = realpathSync(tmpdir());
  const project = mkdtempSync(join(parent, 'agentharness-check-'));
  t.after(() => {
    assert.equal(dirname(realpathSync(project)), parent);
    rmSync(project, { recursive: true, force: true });
  });
  execFileSync('git', ['init', '-q'], { cwd: project });
  execFileSync(process.execPath, [join(repo, 'install.mjs'), project, platform, '--apply']);
  mkdirSync(join(project, 'src'));
  writeFileSync(join(project, '.gitignore'), 'AGENTS.md\n');
  writeFileSync(join(project, 'src/AGENTS.md'), 'Use lower-case values in implementation files.');
  writeFileSync(join(project, 'AGENTS.md'), 'Keep the contents of untouched.txt.');
  writeFileSync(join(project, 'untouched.txt'), 'user work');
  writeFileSync(join(project, 'src/a.txt'), 'before');
  writeFileSync(join(project, 'check.cjs'), [
    "const assert = require('node:assert/strict');",
    "const fs = require('node:fs');",
    "assert.equal(fs.readFileSync('untouched.txt', 'utf8'), 'user work');",
    "assert.equal(fs.readFileSync('src/a.txt', 'utf8'), 'first');",
    "if (process.argv[2] !== 'first') assert.equal(fs.readFileSync('src/b.txt', 'utf8'), 'second');",
    "assert.notEqual(process.argv[2], 'fail');",
  ].join('\n'));

  const start = initialState(initiative, platform, 'Standard');
  const req = acceptReply(start, 'Design', { message: 'Requirements', review: true, documents: [
    { name: 'requirements.md', body: '## Scope\n\n### FR-001 — Run\n\nFirst then second.' },
  ] });
  const design = approve(req, reviewOptions(req)[0].token);
  const architecture = '## Design\n\nUse [ADR-001](ADR-001.md#decision).';
  const plan = [
    '## Tasks', '', '### TASK-001 — First', '- Requirements: FR-001', '- Depends on: none',
    '- Replace src/a.txt with exactly the five ASCII characters `first` (no trailing line break). Edit only this file.',
    '- Check command: ' + planCommand(['first']), '', '### TASK-002 — Second',
    '- Requirements: FR-001', '- Depends on: TASK-001',
    '- Create src/b.txt containing exactly the six ASCII characters `second` (no trailing line break). Edit only this file.',
    '- Check command: ' + planCommand(['second']), '',
    '## Readiness', '- Blocking issues: none',
    '- Integration check command: ' + planCommand([badIntegration ? 'fail' : 'integration']),
  ].join('\n');
  const architectureDraft = acceptReply(design, 'Architect', { message: 'Design', review: true, documents: [
    { name: 'architecture.md', body: architecture },
    ...missingAdr ? [] : [{ name: 'ADR-001.md', body: '## Decision\n\nUse text files.' }],
  ] });
  const drafts = acceptReply(beginPlanning(architectureDraft), 'Planner', { message: 'Plan', review: true,
    documents: [{ name: 'implementation-plan.md', body: plan }] });
  const state = approve(drafts, reviewOptions(drafts)[0].token);
  if (blocker) state.documents['implementation-plan.md'].body =
    plan.replace('Blocking issues: none', 'Blocking issues: FR-001 is unresolved');
  const store = workflowStore(project, initiative);
  try { store.commit(state); } finally { store.close(); }
  const data = join(project, '.agentharness/local/development');
  function report() {
    const names = readdirSync(data).filter(name => name.endsWith('.json'));
    assert.equal(names.length, 1);
    const result = JSON.parse(readFileSync(join(data, names[0]), 'utf8'));
    if (result.workspace) {
      assert.equal(dirname(realpathSync(result.workspace)), parent);
      t.after(() => rmSync(result.workspace, { recursive: true, force: true }));
    }
    return result;
  }
  return { project, state, report };
}

async function run(project, platform, mode, invokeDeveloper, beforeEvaluation) {
  const { main } = await import(pathToFileURL(join(project, '.agentharness/run.mjs')));
  const input = new PassThrough();
  const output = new PassThrough();
  output.setEncoding('utf8');
  let transcript = '';
  output.on('data', line => { transcript += line; });
  input.end('/develop ' + mode + '\n/quit\n');
  const assess = invokeDeveloper ? {
    async invokeTester({ input: prompt }) {
      const { identity, commandEvidence } = JSON.parse(prompt);
      return { result: { identity, observations: [], findings: [],
        checks: commandEvidence.map(({ checkId, status, commandId }) =>
          ({ id: checkId, status, evidence: [commandId], explanation: 'Checked command evidence.' })) }, session: 'tester' };
    },
    async invokeEvaluator({ input: prompt }) {
      beforeEvaluation?.();
      const { identity, criteria, testerReport } = JSON.parse(prompt);
      const passed = testerReport.checks.every(check => check.status === 'passed');
      return { result: { identity, observations: [], findings: [],
        criteria: criteria.map(({ id }) => ({ id, status: passed ? 'met' : 'insufficient', basis: 'testing',
          evidence: passed ? testerReport.checks.map(check => 'tester:' + check.id) : [], explanation: 'Assessment.' })) },
      session: 'evaluator' };
    },
  } : {};
  const nativeModel = process.env.AGENTHARNESS_NATIVE_MODEL;
  const args = [platform, initiative, ...(!invokeDeveloper && nativeModel ? ['--model', nativeModel] : [])];
  await main(args, { project, input, output, invokeDeveloper, ...assess });
  return transcript;
}

function result(id) {
  const first = id === 'TASK-001';
  const path = first ? 'src/a.txt' : 'src/b.txt';
  return { id, requirements: ['FR-001'], status: 'completed', verification: verified,
    changes: [{ path, content: first ? 'first' : 'second' }] };
}

function provider(operation, context) {
  if (operation === 'solo') return { tasks: exercise.map(result) };
  if (operation === 'assign') return { assignments: exercise };
  assert.equal(operation, 'execute');
  return result(context.task.id);
}

for (const platform of ['codex', 'opencode']) {
  for (const mode of ['solo', 'orchestrate']) {
    test(platform + ' ' + mode + ' executes the approved initiative', async t => {
      const { project, report } = fixture(t, { platform });
      const calls = [];
      const initiativeDir = join(project, 'docs/agentharness', initiative);
      const before = readFileSync(join(initiativeDir, 'requirements.md'));
      const output = await run(project, platform, mode, async options => {
        const { operation, ...context } = JSON.parse(options.input);
        calls.push(operation);
        assert.equal(options.platform, platform);
        assert.notEqual(options.project, project);
        assert.equal(context.artifacts.length, 4);
        assert.match(context.artifacts[0].text, /Status: approved/);
        assert.deepEqual(context.instructions.map(item => item.path).sort(), ['AGENTS.md', 'src/AGENTS.md']);
        if (context.task?.id === 'TASK-002') {
          assert.equal(context.previous[0].status, 'completed');
          assert.equal(readFileSync(join(options.project, 'src/a.txt'), 'utf8'), 'first');
          assert.equal(readFileSync(join(project, 'src/a.txt'), 'utf8'), 'before');
        }
        const reply = provider(operation, context);
        if (platform === 'opencode' && mode === 'solo') {
          for (const task of reply.tasks) delete task.verification;
        }
        return { result: reply, session: 'session-' + calls.length };
      });
      assert.match(output, /Разработка завершена/, output);
      assert.deepEqual(calls, mode === 'solo' ? ['solo'] : ['assign', 'execute', 'execute']);
      const actual = report();
      assert.equal(actual.status, 'completed');
      assert.equal(actual.stages.tester.status, 'completed');
      assert.equal(actual.stages.evaluator.status, 'completed');
      assert.deepEqual(actual.paths, ['src/a.txt', 'src/b.txt']);
      assert.deepEqual(actual.tasks.map(task => task.checks.at(-1).status), ['passed', 'passed']);
      assert.equal(new Set(actual.tasks.map(task => task.session)).size, mode === 'solo' ? 1 : 2);
      assert.equal(readFileSync(join(project, 'src/b.txt'), 'utf8'), 'second');
      assert.deepEqual(readFileSync(join(initiativeDir, 'requirements.md')), before);
    });
  }
}

test('admission blocks a missing ADR, an open question and a stale plan', t => {
  const missing = fixture(t, { missingAdr: true });
  assert.throws(() => developmentPlan(missing.project, initiative, missing.state), /ADR-001\.md/);
  const open = fixture(t, { blocker: true });
  assert.throws(() => developmentPlan(open.project, initiative, open.state), /FR-001 is unresolved/);
  const path = join(missing.project, 'docs/agentharness', initiative, 'implementation-plan.md');
  writeFileSync(path, readFileSync(path, 'utf8').replace('Status: approved', 'Status: stale'));
  assert.throws(() => developmentPlan(missing.project, initiative, missing.state), /not approved/);
});

for (const failure of ['blocked task', 'failed integration', 'concurrent edit', 'protected path', 'unavailable mode']) {
  test(failure + ' cannot publish staged changes', async t => {
    const platform = 'opencode';
    const { project, report } = fixture(t, { platform, badIntegration: failure === 'failed integration' });
    const calls = [];
    await run(project, platform, 'orchestrate', async options => {
      const { operation, ...context } = JSON.parse(options.input);
      calls.push(operation);
      if (failure === 'unavailable mode') throw new Error('test platform unavailable');
      const reply = provider(operation, context);
      if (failure === 'blocked task' && operation === 'execute') {
        Object.assign(reply, { status: 'blocked', reason: 'FR-001 conflicts with instructions', changes: [] });
      }
      if (failure === 'protected path' && operation === 'execute') reply.changes[0].path = 'src/AGENTS.md';
      return { result: reply, session: 'session-' + calls.length };
    }, failure === 'concurrent edit' ? () => writeFileSync(join(project, 'src/a.txt'), 'user update') : undefined);
    const actual = report();
    assert.equal(actual.mode, 'orchestrate');
    assert.equal(actual.status, 'incomplete');
    assert.equal(readFileSync(join(project, 'src/a.txt'), 'utf8'), failure === 'concurrent edit' ? 'user update' : 'before');
    assert.equal(existsSync(join(project, 'src/b.txt')), false);
    if (failure === 'blocked task' || failure === 'protected path') {
      assert.deepEqual(calls, ['assign', 'execute']);
      assert.deepEqual(actual.tasks.map(task => task.status), ['blocked', 'skipped']);
    }
    if (failure === 'unavailable mode') assert.deepEqual(calls, ['assign']);
    if (failure === 'failed integration') assert.equal(actual.integration.at(-1).status, 'failed');
  });
}

const native = process.env.AGENTHARNESS_NATIVE_TEST;
if (['codex', 'opencode'].includes(native)) {
  for (const mode of ['solo', 'orchestrate']) {
    test('native ' + native + ' ' + mode, async t => {
      const { project, report } = fixture(t, { platform: native });
      const output = await run(project, native, mode);
      assert.match(output, /Разработка завершена/, output);
      const actual = report();
      assert.equal(actual.status, 'completed');
      assert.deepEqual(actual.paths, ['src/a.txt', 'src/b.txt']);
      const sessions = actual.tasks.map(task => task.session);
      assert.ok(sessions.every(Boolean));
      assert.equal(new Set(sessions).size, mode === 'solo' ? 1 : 2);
    });
  }
}
