import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bundleIdentity, developmentPlan } from '../core/workflow/development-plan.mjs';
import { digest } from '../core/workflow/state.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const initiative = 'plan-fixture';
const state = { phase: 'ready', mode: 'Standard', documents: {} };
const metadata = '- Revision: 1\n- Status: approved\n- Approval: confirmed\n';
const commands = [
  '- Integration check command: ["node", "--test", "first.test.mjs"]',
  '- Integration check command: ["node", "--test", "second.test.mjs"]',
];

function documents(integration = commands) {
  return {
    'requirements.md': metadata + '- Mode: Standard\n\n### FR-001 — Deliver\n',
    'architecture.md': metadata + '- Requirements revision: 1\n',
    'implementation-plan.md': metadata + [
      '- Requirements revision: 1', '- Architecture revision: 1', '', '## Tasks',
      '### TASK-002 — Dependent task', '- Requirements: FR-001', '- Depends on: TASK-001',
      '- Check method: read', '',
      '### TASK-001 — First task', '- Requirements: FR-001', '- Depends on: none',
      '- Check command: ["node", "--test", "task.test.mjs"]', '',
      '## Readiness', '- Blocking issues: none', ...integration, '',
    ].join('\n'),
  };
}

function read(integration) {
  return developmentPlan(project, initiative, state, documents(integration));
}

const scope = (id, tasks) => '- Integration check scope: ' + id + ' = ' + tasks;

function integrationDetails(plan) {
  return plan.integration.map(({ id, argv, scope }) => ({ id, argv, scope }));
}

test('approved legacy plan preserves task and check IDs, dependencies and bundle identity', () => {
  const candidate = documents();
  const plan = developmentPlan(project, initiative, state, candidate);
  assert.deepEqual(plan.tasks.map(({ id, title, dependencies, requirements }) => ({ id, title, dependencies, requirements })), [
    { id: 'TASK-001', title: 'First task', dependencies: [], requirements: ['FR-001'] },
    { id: 'TASK-002', title: 'Dependent task', dependencies: ['TASK-001'], requirements: ['FR-001'] },
  ]);
  assert.deepEqual(plan.tasks[0].checks, [['node', '--test', 'task.test.mjs']]);
  assert.equal(plan.tasks[0].verification[0].id, 'TASK-001:check:1');
  assert.equal(plan.tasks[1].verification[0].method, 'read');
  assert.deepEqual(integrationDetails(plan), [
    { id: 'integration:check:1', argv: ['node', '--test', 'first.test.mjs'], scope: null },
    { id: 'integration:check:2', argv: ['node', '--test', 'second.test.mjs'], scope: null },
  ]);
  const hashes = Object.entries(candidate).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([name, text]) => ['docs/agentharness/' + initiative + '/' + name, digest(Buffer.from(text))]);
  assert.equal(bundleIdentity(plan), digest(JSON.stringify(hashes)));
});

test('integration scopes refer to command positions, including repeated command arguments', () => {
  const plan = read([
    scope('integration:check:2', 'TASK-001, TASK-002'),
    ...commands,
    commands[0],
    scope('integration:check:3', 'TASK-001'),
    '```md', scope('integration:check:1', 'TASK-999'), '```',
  ]);
  assert.deepEqual(integrationDetails(plan), [
    { id: 'integration:check:1', argv: ['node', '--test', 'first.test.mjs'], scope: null },
    { id: 'integration:check:2', argv: ['node', '--test', 'second.test.mjs'], scope: ['TASK-001', 'TASK-002'] },
    { id: 'integration:check:3', argv: ['node', '--test', 'first.test.mjs'], scope: ['TASK-001'] },
  ]);
  assert.deepEqual(plan.checks, plan.integration.map(check => check.argv));
});

test('integration scope also supports a reading check without a command', () => {
  const plan = read([
    '- Integration check method: read', '- Integration check expected: Inspect first output.',
    scope('integration:check:1', 'TASK-001'),
  ]);
  assert.deepEqual(plan.checks, []);
  assert.deepEqual(integrationDetails(plan), [
    { id: 'integration:check:1', argv: null, scope: ['TASK-001'] },
  ]);
  assert.equal(plan.integration[0].method, 'read');
});

const first = 'integration:check:1';
for (const [name, declarations, error] of [
  ['unknown task', [scope(first, 'TASK-999')], /integration:check:1.*TASK-999/],
  ['repeated task', [scope(first, 'TASK-001, TASK-001')], /integration:check:1.*повтор ID задачи/],
  ['repeated scope', [scope(first, 'TASK-001'), scope(first, 'TASK-001')], /integration:check:1.*указана повторно/],
  ['unknown check', [scope('integration:check:3', 'TASK-001')], /integration:check:3.*неизвестная интеграционная проверка/],
  ['ambiguous check reference', [scope(first + ', integration:check:2', 'TASK-001')], /ожидается Integration check scope/],
  ['empty scope', [scope(first, '')], /ожидается Integration check scope/],
]) {
  test('plan loading rejects ' + name, () => {
    assert.throws(() => read([...commands, ...declarations]), error);
  });
}
