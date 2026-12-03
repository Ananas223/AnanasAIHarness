import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { selectionEvents } from '../core/workflow/development-selection.mjs';
import { agentName, roleContext, roles, reviewRoles } from '../core/workflow/role-context.mjs';
import { acceptReply, approve, beginPlanning, initialState, renderDocuments, reviewOptions } from '../core/workflow/state.mjs';
import { workflowStore } from '../core/workflow/storage.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
export const initiative = 'delivery';
export const taskIds = ['TASK-001', 'TASK-002', 'TASK-003', 'TASK-004'];
export const resultPaths = ['result.txt', 'independent.txt', 'dependent.txt', 'final.txt'];
const tasks = taskIds.map((id, index) => ({ id, requirement: 'FR-00' + (index + 1), path: resultPaths[index] }));
const requirement = { name: 'requirements.md', body: '## Scope\n\n' + tasks.map(({ requirement: id, path }) =>
  '### ' + id + ' — Copy the seed to ' + path + '\n\nThe file `' + path + '` must contain exactly the bytes from `seed.txt`.').join('\n\n') };
const architecture = { name: 'architecture.md', body: '## Solution\n\nUse separate text files and preserve `seed.txt`.' };
const reply = documents => ({ message: 'Review', documents, review: true, skipArchitecture: false });

// Run in a separate process through the same stdin and output protocol as the selected client.
async function managedClient({ platform, project, statePath, trace, profiles, documents, tasks, fault }) {
  const args = process.argv.slice(2);
  const option = name => args[args.indexOf(name) + 1];
  if (args[0] === 'debug') {
    assert.deepEqual(args, ['debug', 'agents', '--standalone']);
    const installed = profiles.filter(({ id }) => existsSync(join('.opencode', 'agents', id + '.md')));
    for (const { id, system } of installed) {
      assert.ok(readFileSync(join('.opencode', 'agents', id + '.md'), 'utf8').endsWith(system + '\n'));
    }
    console.log(JSON.stringify(installed));
    return;
  }
  const input = readFileSync(0, 'utf8');
  const request = input.trimStart().startsWith('{') ? JSON.parse(input) : null;
  const operation = request?.operation ?? input.match(/Роль: (requirements|architect|planner)\./)?.[1];
  assert.ok(operation);
  const role = request && !['tester', 'evaluator'].includes(operation) ? 'developer' : operation;
  const profile = profiles.find(({ id }) => id === 'agentharness-flow-' + role);
  assert.ok(profile);
  const session = randomUUID();
  if (platform === 'codex') {
    assert.equal(args[0], 'exec');
    assert.equal(option('--sandbox'), 'read-only');
    assert.ok(args.includes('developer_instructions=' + JSON.stringify(profile.system)));
    assert.ok(args.includes('--ephemeral'));
    console.log(JSON.stringify({ type: 'thread.started', thread_id: session }));
  } else {
    assert.equal(args[0], 'run');
    assert.equal(option('--agent'), profile.id);
    assert.equal(option('--format'), 'json');
    assert.ok(args.includes('--standalone'));
    console.log(JSON.stringify({ type: 'step_start', sessionID: session }));
  }

  const runState = () => {
    const { attempt } = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(attempt.id, request.run);
    return JSON.parse(readFileSync(join(project, '.agentharness', 'local', 'development', attempt.id, 'state.json'), 'utf8'));
  };
  const prior = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) : [];
  appendFileSync(trace, JSON.stringify({ operation, taskId: request?.task?.id, session }) + '\n');
  if (request) {
    assert.notEqual(process.cwd(), project);
    assert.equal(runState().groupId, request.group);
    assert.ok(request.artifacts.some(({ text }) => text.includes('Status: approved')));
  }

  async function respond() {
    if (!request) {
      if (operation === 'planner' && fault === 'planner' && !prior.some(call => call.operation === operation)) {
        if (platform === 'opencode') {
          console.log(JSON.stringify({ type: 'error', error: { message: 'Planner fixture unavailable' } }));
          return;
        }
        // Codex exposes a missing final message as the invocation failure.
        return;
      }
      return { message: 'Review', documents: [documents[role]], review: true, skipArchitecture: false };
    }
    if (operation === 'coordinate') {
      if (request.complete) return { action: 'finish' };
      if (fault === 'outside' && !prior.some(call => call.operation === 'coordinate')) {
        return { assignments: [{ id: tasks.at(-1).id, executor: 'subagent', instruction: 'Outside the group.', paths: [] }] };
      }
      return { assignments: request.ready.slice(0, request.slots).map(({ id }) => {
        const conflict = request.conflicts.find(item => item.taskId === id);
        if (conflict) {
          assert.equal(conflict.proposal.changes[0].path, tasks[1].path);
          assert.ok(conflict.accepted.some(item => item.id === tasks[1].id));
          assert.equal(readFileSync(tasks[1].path, 'utf8'), readFileSync('seed.txt', 'utf8'));
        }
        return { id, executor: 'subagent', instruction: 'Copy the seed to the file specified by the task.',
          paths: [tasks.find(task => task.id === id).path], ...(conflict && { resolves: conflict.id }) };
      }) };
    }
    if (['execute', 'execute-self'].includes(operation)) {
      const { id, requirements } = request.task;
      const index = tasks.findIndex(task => task.id === id);
      assert.ok(index >= 0);
      const { path } = tasks[index];
      const seed = readFileSync('seed.txt', 'utf8');
      const result = { id, requirements, status: 'completed', changes: [{ path, content: seed }] };
      if (index >= 2) {
        const predecessor = tasks[index === 2 ? 0 : 2];
        assert.equal(readFileSync(predecessor.path, 'utf8'), seed);
        assert.equal(request.previous[0].id, predecessor.id);
        assert.equal(request.previous[0].result.changes[0].content, seed);
        assert.equal(readFileSync(join(project, tasks[0].path), 'utf8'), 'before');
      }
      if (index === 0 && operation === 'execute' && !request.conflicts.length && !request.diagnostic) {
        // The first worker cannot answer until the independent worker's result is durable.
        const deadline = Date.now() + 10000;
        while (!runState().tasks.find(task => task.id === tasks[1].id).result) {
          assert.ok(Date.now() < deadline, 'Independent result was never accepted while the first worker was active');
          await delay(15);
        }
        if (fault === 'conflict') result.changes = [{ path: tasks[1].path, content: 'conflicting proposal' }];
      }
      if (fault === 'interrupted' && index === 2) {
        if (!request.checkpoint) return { ...result, status: 'checkpoint', context: 'Resume the draft.',
          changes: [{ path, content: 'draft' }] };
        assert.equal(request.checkpoint.context, 'Resume the draft.');
        assert.equal(readFileSync(path, 'utf8'), 'draft');
        if (prior.filter(call => call.taskId === id).length === 1) process.exit(1);
      }
      if (fault === 'negative' && index === 0 && !request.diagnostic) result.changes[0].content = 'incorrect';
      if (fault === 'protected') result.changes[0].path = 'AGENTS.md';
      if (fault === 'blocked') return { ...result, status: 'blocked', changes: [], reason: 'Blocked task fixture.' };
      return result;
    }
    const { identity, commandEvidence, testerReport, criteria } = request;
    if (operation === 'tester') {
      return { identity: fault === 'invalid-tester' ? { ...identity, snapshotId: 'stale' } : identity,
        observations: [], findings: [], checks: commandEvidence.map(({ checkId, status, commandId }) =>
          ({ id: checkId, status, evidence: [commandId], explanation: 'Checked command evidence.' })) };
    }
    assert.equal(operation, 'evaluator');
    assert.deepEqual(testerReport.identity, identity);
    const passed = testerReport.checks.every(check => check.status === 'passed');
    return { identity, observations: [], findings: [], criteria: criteria.map(({ id }) => ({ id,
      status: passed ? 'met' : 'insufficient', basis: 'testing', explanation: 'Assessed command evidence.',
      evidence: passed ? testerReport.checks.map(check => 'tester:' + check.id) : [] })) };
  }

  const response = await respond();
  if (!response) return;
  const text = JSON.stringify(response);
  if (platform === 'codex') writeFileSync(option('--output-last-message'), text);
  else console.log(JSON.stringify({ type: 'text', sessionID: session, part: { text } }));
}

export const select = (offer, ...ids) => ['/select', offer.token, ...ids].join(' ');

export async function pipelineFixture(t, platform, {
  legacy = '', commands = true, fault, native = false, workflowMode = 'Standard',
} = {}) {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'standard-pipeline-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: project });
  execFileSync(process.execPath, [join(repo, 'install.mjs'), project, platform, '--apply']);
  const local = join(project, '.agentharness', 'local');
  const documents = join(project, 'docs', 'agentharness', initiative);
  const statePath = join(local, initiative + '.json');
  const trace = join(local, 'fixture.jsonl');
  const client = join(local, 'client.mjs');
  const seed = native ? randomUUID() : 'approved';
  writeFileSync(join(project, 'AGENTS.md'), 'Use text files.\n');
  writeFileSync(join(project, 'seed.txt'), seed);
  writeFileSync(join(project, resultPaths[0]), 'before');
  const check = paths => JSON.stringify([process.execPath, '-e', [
    'const { readFileSync } = require("node:fs");',
    'const { equal } = require("node:assert/strict");',
    'for (const path of ' + JSON.stringify(paths) + ') equal(readFileSync(path, "utf8"), readFileSync("seed.txt", "utf8"));',
  ].join(' ')]);
  const plan = { name: 'implementation-plan.md', body: [
    '## Tasks', '', ...tasks.flatMap(({ id, requirement, path }, index) => {
      const predecessor = index >= 2 ? tasks[index === 2 ? 0 : 2] : null;
      return ['### ' + id + ' — Copy to ' + path, '- Requirements: ' + requirement,
        '- Depends on: ' + (predecessor?.id ?? 'none'),
        '- Read `seed.txt` and write its exact bytes to `' + path + '` without adding a line break. Edit only that destination.',
        ...(predecessor ? ['- Read `' + predecessor.path + '` in the working copy and confirm that it contains the seed.'] : []),
        commands ? '- Check command: ' + check([path]) : '- Check method: read', ''];
    }), '## Readiness', '- Blocking issues: none',
    commands ? '- Integration check command: ' + check(resultPaths) : '- Integration check method: read',
  ].join('\n') };
  const initial = initialState(initiative, platform, workflowMode);
  const draft = acceptReply(initial, 'Fixture', reply([requirement]));
  const designing = approve(draft, reviewOptions(draft)[0].token);
  const drafts = acceptReply(beginPlanning(acceptReply(designing, 'Design', reply([architecture]))), 'Plan', reply([plan]));
  const approved = approve(drafts, reviewOptions(drafts)[0].token);
  if (legacy === 'state') {
    const store = workflowStore(project, initiative);
    try { store.commit(approved); } finally { store.close(); }
  } else if (legacy === 'markdown') {
    mkdirSync(documents, { recursive: true });
    for (const [name, content] of Object.entries(renderDocuments(approved))) writeFileSync(join(documents, name), content);
  }
  if (!native) {
    mkdirSync(local, { recursive: true });
    const profiles = [...roles, 'developer', ...reviewRoles].map(role => ({
      id: agentName(role), mode: 'primary', system: roleContext(join(project, '.agentharness'), role),
      permissions: [{ action: '*', resource: '*', effect: 'deny' }, { action: 'read', resource: '*', effect: 'allow' }],
    }));
    writeFileSync(client, [
      '#!/usr/bin/env node',
      "import assert from 'node:assert/strict';",
      "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';",
      "import { randomUUID } from 'node:crypto';",
      "import { join } from 'node:path';",
      "import { setTimeout as delay } from 'node:timers/promises';",
      managedClient.toString(),
      'await managedClient(' + JSON.stringify({ platform, project, statePath, trace, profiles, tasks, fault,
        documents: { requirements: requirement, architect: architecture, planner: plan } }) + ');',
    ].join('\n') + '\n', { mode: 0o700 });
  }

  const read = path => readFileSync(join(project, path), 'utf8');
  const workflow = () => JSON.parse(readFileSync(statePath, 'utf8'));
  const runDir = () => join(local, 'development', workflow().attempt.id);
  const saved = () => JSON.parse(readFileSync(join(runDir(), 'state.json'), 'utf8'));
  const artifact = ref => JSON.parse(readFileSync(join(runDir(), 'artifacts', ref), 'utf8'));
  const invocations = () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) : [];

  async function run(onLine, initialInput = '', onEvent) {
    const model = native && process.env.AGENTHARNESS_NATIVE_MODEL;
    const child = spawn(process.execPath, [join(project, '.agentharness', 'run.mjs'), platform, initiative,
      '--mode', workflowMode, ...(model ? ['--model', model] : []), '--json'], {
      cwd: project, env: native ? process.env : { ...process.env, ['AGENTHARNESS_' + platform.toUpperCase()]: client },
    });
    const done = once(child, 'close');
    const timer = setTimeout(() => child.kill(), native ? 30 * 60 * 1000 : 20000);
    const encode = text => text.split('\n').filter(Boolean).map(line => JSON.stringify({ text: line }) + '\n').join('');
    const input = { write: text => child.stdin.write(encode(text)), end: text => child.stdin.end(encode(text)) };
    let transcript = '';
    let stderr = '';
    let failure;
    child.stdin.on('error', error => { failure ??= error; });
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    createInterface({ input: child.stdout }).on('line', line => {
      if (failure) return;
      try {
        const event = JSON.parse(line);
        if (event.type === 'log') {
          transcript += event.text + '\n';
          onLine(event.text, input);
        }
        onEvent?.(event);
      } catch (error) {
        failure = error;
        child.kill();
      }
    });
    if (initialInput) input.write(initialInput);
    try {
      const [code, signal] = await done;
      if (failure) throw failure;
      assert.equal(code, 0, [transcript, stderr, signal].filter(Boolean).join('\n'));
      return transcript;
    } finally { clearTimeout(timer); }
  }

  async function command(...lines) {
    const events = [];
    const transcript = await run(() => {}, [...lines, '/quit'].join('\n'), event => events.push(event));
    return { events, transcript, offer: events.findLast(event => event.type === selectionEvents.offer) };
  }
  return { project, statePath, documents, approved, seed, read, workflow, saved, artifact, invocations, run, command,
    get calls() { return invocations().map(({ operation }) => operation); } };
}
