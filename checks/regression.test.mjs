import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { distribution, distributionContents } from '../install.mjs';
import { validateHandoff } from './handoff.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const example = join(root, 'examples', 'csv-export');
const rolePath = '.agentharness/agents/requirements.md';

function temporary(t) {
  const parent = realpathSync(tmpdir());
  const path = mkdtempSync(join(parent, 'agentharness-'));
  t.after(() => {
    assert.equal(dirname(realpathSync(path)), parent);
    rmSync(path, { recursive: true, force: true });
  });
  return path;
}

function install(from, to, ...args) {
  return spawnSync(process.execPath, [join(from, 'install.mjs'), to, ...args], { encoding: 'utf8' });
}

function success(result) {
  assert.equal(result.status, 0, result.stderr || String(result.error));
  return result.stdout;
}

function assertDistribution(platform, project) {
  for (const entry of distribution(root, platform)) {
    assert.deepEqual(readFileSync(join(project, entry[1])), distributionContents(root, entry));
  }
}

test('install preview, both adapters, allowlisted files and idempotence', t => {
  const project = temporary(t);
  assert.match(success(install(root, project, 'both')), /Preview/);
  assert.equal(existsSync(join(project, '.agentharness')), false);
  success(install(root, project, 'both', '--apply'));
  assertDistribution('both', project);
  assert.equal(existsSync(join(project, 'docs')), false);
  assert.equal(existsSync(join(project, 'checks')), false);
  assert.equal(existsSync(join(project, 'install.mjs')), false);
  for (const role of ['requirements', 'architect', 'planner']) {
    const name = 'agentharness-' + role;
    const skill = readFileSync(join(project, '.agents/skills', name, 'SKILL.md'), 'utf8');
    const agent = readFileSync(join(project, '.opencode/agents', name + '.md'), 'utf8');
    assert.match(skill, new RegExp('^---\\nname: ' + name + '\\ndescription: .+\\n---\\n'));
    assert.match(agent, /^---\ndescription: .+\nmode: primary\n---\n/);
    for (const adapter of [skill, agent]) {
      const reference = adapter.match(/\.agentharness\/agents\/[a-z]+\.md/)[0];
      assert.equal(reference, '.agentharness/agents/' + role + '.md');
      assert.equal(existsSync(join(project, reference)), true);
    }
  }
  assert.match(success(install(root, project, 'both', '--apply')), /Already installed/);
});

test('existing project keeps instructions, agents and source', t => {
  const project = temporary(t);
  mkdirSync(join(project, '.opencode/agents'), { recursive: true });
  const files = { 'AGENTS.md': 'team rules', 'app.txt': 'source', '.opencode/agents/team.md': 'existing agent' };
  for (const [path, content] of Object.entries(files)) writeFileSync(join(project, path), content);
  success(install(root, project, 'opencode', '--apply'));
  assertDistribution('opencode', project);
  for (const [path, content] of Object.entries(files)) assert.equal(readFileSync(join(project, path), 'utf8'), content);
  assert.equal(existsSync(join(project, '.agents')), false);
});

test('adapter collision blocks the whole installation', t => {
  const project = temporary(t);
  const destination = join(project, '.opencode/agents/agentharness-architect.md');
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, 'local override');
  const result = install(root, project, 'both', '--apply');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Existing content differs: .*agentharness-architect/);
  assert.equal(readFileSync(destination, 'utf8'), 'local override');
  assert.equal(existsSync(join(project, '.agentharness')), false);
  assert.equal(existsSync(join(project, '.agents')), false);
});

test('upgrade and rollback preserve initiative and reject local changes', t => {
  const parent = temporary(t);
  const project = join(parent, 'project');
  const candidate = join(parent, 'candidate');
  mkdirSync(project);
  mkdirSync(candidate);
  for (const path of ['install.mjs', 'core', 'adapters']) {
    cpSync(join(root, path), join(candidate, path), { recursive: true });
  }
  const previousVersion = readFileSync(join(root, 'core/VERSION'), 'utf8').trim();
  const nextVersion = previousVersion + '-test';
  writeFileSync(join(candidate, 'core/VERSION'), nextVersion + '\n');
  const documents = join(project, 'docs/agentharness/task');
  mkdirSync(documents, { recursive: true });
  const projectDoc = join(documents, 'requirements.md');
  writeFileSync(projectDoc, 'user documents');
  success(install(root, project, 'codex', '--apply'));
  success(install(candidate, project, 'codex', '--apply', '--previous', root));
  assert.equal(readFileSync(join(project, '.agentharness/VERSION'), 'utf8').trim(), nextVersion);
  success(install(root, project, 'codex', '--apply', '--previous', candidate));
  assert.equal(readFileSync(join(project, '.agentharness/VERSION'), 'utf8').trim(), previousVersion);
  assert.equal(readFileSync(projectDoc, 'utf8'), 'user documents');
  writeFileSync(join(project, '.agentharness/VERSION'), 'local edit');
  const blocked = install(candidate, project, 'codex', '--apply', '--previous', root);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /Existing content differs/);
  assert.equal(readFileSync(join(project, '.agentharness/VERSION'), 'utf8'), 'local edit');
});

test('source and nested source cannot be installation targets', () => {
  for (const target of [root, join(root, 'core')]) {
    const result = install(root, target, 'both', '--apply');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /separate project or sibling worktree/);
  }
});

test('stable instructions stay fixed in a design worktree', t => {
  const parent = temporary(t);
  const dev = join(parent, 'dev');
  const stable = join(parent, 'stable');
  const design = join(parent, 'design');
  mkdirSync(dev);
  for (const path of ['install.mjs', 'core', 'adapters']) {
    cpSync(join(root, path), join(dev, path), { recursive: true });
  }
  const git = (...args) => execFileSync('git', args, { cwd: dev, stdio: 'pipe' });
  git('init');
  git('add', '.');
  git('-c', 'user.name=AnanasAIHarness Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Stable snapshot');
  git('worktree', 'add', '--detach', stable, 'HEAD');
  git('worktree', 'add', '--detach', design, 'HEAD');
  success(install(stable, design, 'both', '--apply'));
  const before = readFileSync(join(design, rolePath));
  writeFileSync(join(dev, 'core/agents/requirements.md'), 'candidate instructions');
  assert.deepEqual(readFileSync(join(design, rolePath)), before);
  assert.deepEqual(readFileSync(join(stable, 'core/agents/requirements.md')), before);
});

test('both complete Markdown handoffs have full mechanical coverage', () => {
  for (const folder of [example, join(root, 'docs/agentharness/v0.1')]) {
    assert.deepEqual(validateHandoff(folder), []);
  }
});

const invalidCases = [
  ['stale status', 'architecture.md', '- Status: approved', '- Status: stale', /not approved/],
  ['pending approval', 'requirements.md', '- Approval: пример — пользователь подтвердил редакцию 1', '- Approval: pending', /not approved/],
  ['pending approval with mixed case', 'requirements.md', '- Approval: пример — пользователь подтвердил редакцию 1', '- Approval: Pending', /not approved/],
  ['changed requirement revision', 'requirements.md', '- Revision: 1', '- Revision: 2', /revisions do not match/],
  ['duplicate requirement', 'requirements.md', '### FR-002', '### FR-001', /duplicate FR-001/],
  ['duplicate task', 'implementation-plan.md', '### TASK-002', '### TASK-001', /duplicate TASK-001/],
  ['unknown requirement', 'implementation-plan.md', 'FR-001, FR-002', 'FR-404, FR-002', /unknown requirement FR-404/],
  ['unknown dependency', 'implementation-plan.md', 'Depends on: TASK-001', 'Depends on: TASK-404', /unknown dependency TASK-404/],
  ['cycle', 'implementation-plan.md', 'Depends on: none', 'Depends on: TASK-002', /Cyclic task dependencies/],
];
for (const [name, file, before, after, error] of invalidCases) {
  test('handoff rejects ' + name, t => {
    const dir = temporary(t);
    cpSync(example, dir, { recursive: true });
    const path = join(dir, file);
    const text = readFileSync(path, 'utf8');
    assert.ok(text.includes(before), 'regression fixture still contains source fragment');
    writeFileSync(path, text.replace(before, after));
    assert.throws(() => validateHandoff(dir), error);
  });
}

test('Quick handoff with a single task and explicit skip', t => {
  const dir = temporary(t);
  writeFileSync(join(dir, 'requirements.md'), [
    '# Change', '- Revision: 1', '- Status: approved', '- Mode: Quick',
    '- Approval: owner confirmed revision 1, architecture skip and handoff', '- Architecture: skipped',
    '## Requirements', '### FR-001 — Fix label', '## Task', '### TASK-001 — Replace label',
    '- Requirements: FR-001', '- Depends on: none', 'Verify the displayed label.',
  ].join('\n'));
  assert.deepEqual(validateHandoff(dir), []);
});
