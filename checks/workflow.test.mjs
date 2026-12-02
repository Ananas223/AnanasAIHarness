import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import {
  acceptReply, approve, beginPlanning, initialState, renderDocuments, reviewOptions, revisitArchitecture,
  revisitRequirements,
} from '../core/workflow/state.mjs';
import { codexArguments, openCodeArguments, openCodeReply, verifyProfile } from '../core/workflow/platform.mjs';
import { roleContext } from '../core/workflow/role-context.mjs';
import { workflowStore } from '../core/workflow/storage.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const req = {
  name: 'requirements.md',
  body: '## Scope\n\n### FR-001 — Save\n\nThe item remains visible after refresh.',
};
const arch = { name: 'architecture.md', body: '## Design\n\nFR-001 uses persistence.' };
const plan = {
  name: 'implementation-plan.md',
  body: '## Tasks\n\n### TASK-001 — Save\n\n- Requirements: FR-001\n- Depends on: none\n- Verify by refreshing.',
};
const reply = (documents, review = true, skipArchitecture = false) =>
  ({ message: 'Review documents', documents, review, skipArchitecture });

function temporary(t) {
  const parent = realpathSync(tmpdir());
  const path = mkdtempSync(join(parent, 'agentharness-'));
  t.after(() => {
    assert.equal(dirname(realpathSync(path)), parent);
    rmSync(path, { recursive: true, force: true });
  });
  return path;
}

for (const platform of ['codex', 'opencode']) {
  test(platform + ': installed command starts Requirements and dispatches Architect only after approval', async t => {
    const project = temporary(t);
    execFileSync(process.execPath, [join(repo, 'install.mjs'), project, platform, '--apply']);
    const { main } = await import(pathToFileURL(join(project, '.agentharness', 'run.mjs')));
    const input = new PassThrough();
    const output = new PassThrough();
    output.setEncoding('utf8');
    const calls = [];
    let first = true;
    output.on('data', line => {
      const token = line.match(/Затем (\/approve [a-f0-9]{16})/);
      if (token && first) {
        first = false;
        assert.deepEqual(calls, ['requirements'], 'Architect must wait for approval');
        input.write('/approve 0000000000000000\n');
        input.write(token[1] + '\n');
      } else if (token) {
        input.write(token[1] + '\n');
      }
      if (line.includes('Чтобы запустить Planner')) input.write('/plan\n');
      if (line.includes('Передайте исполнителю вручную')) input.end('/quit\n');
    });
    input.write('Сохранять записи после обновления страницы\n');
    await main([platform, 'save-demo', '--mode', 'Full'], {
      project, input, output,
      async invoke({ role, input: prompt }) {
        calls.push(role);
        assert.match(prompt, /save-demo/);
        const files = join(project, 'docs/agentharness/save-demo');
        if (role === 'requirements') return reply([req]);
        assert.match(readFileSync(join(files, 'requirements.md'), 'utf8'), /Status: approved/);
        assert.match(prompt, /Status: approved/);
        return reply(role === 'architect' ? [arch] : [plan]);
      },
    });
    assert.deepEqual(calls, ['requirements', 'architect', 'planner']);
    const state = JSON.parse(readFileSync(join(project, '.agentharness/local/save-demo.json'), 'utf8'));
    assert.equal(state.phase, 'ready');
    assert.equal(state.documents['implementation-plan.md'].status, 'approved');
  });
}

test('wrong role, changed revision and stale architecture cannot pass', () => {
  const start = initialState('demo', 'codex', 'Standard');
  assert.throws(() => acceptReply(start, 'Idea', reply([arch, plan])), /недопустимый/);
  const original = acceptReply(start, 'Idea', reply([req]));
  const old = reviewOptions(original)[0].token;
  const changed = acceptReply(original, 'Change', reply([{ ...req, body: req.body + '\n\nUpdated.' }]));
  assert.throws(() => approve(changed, old), /Код не совпадает/);
  const designing = approve(changed, reviewOptions(changed)[0].token);
  assert.throws(() => acceptReply(designing, 'Design', reply([arch, plan])), /Допустимы: architecture.md и ADR/);
  const planning = beginPlanning(acceptReply(designing, 'Design', reply([arch])));
  assert.throws(() => acceptReply(planning, 'Plan', reply([arch, plan])), /Допустимы: implementation-plan.md/);
  const drafted = acceptReply(planning, 'Plan', reply([plan]));
  const revisited = revisitRequirements(drafted);
  const files = renderDocuments(revisited);
  assert.match(files['architecture.md'], /Status: stale/);
  assert.match(files['architecture.md'], /Requirements revision: 2/);
  assert.match(files['requirements.md'], /Revision: 3/);
  assert.equal(revisited.startArchitect, false);
});

test('Quick skips Architect only with its specific code and a valid local task', () => {
  const start = initialState('demo', 'opencode', 'Quick');
  const draft = acceptReply(start, 'Idea', reply([{ ...req, body: req.body + '\n\n' + plan.body }], true, true));
  const [normal, skip] = reviewOptions(draft);
  assert.throws(() => approve(draft, normal.token, true), /Код не совпадает/);
  assert.equal(approve(draft, normal.token).phase, 'architect');
  const handoff = approve(draft, skip.token, true);
  assert.equal(handoff.phase, 'ready');
  assert.match(renderDocuments(handoff)['requirements.md'], /Architecture: skipped/);
});

test('Planner blocks unresolved work and a changed architecture invalidates the previous approval', () => {
  const draft = acceptReply(initialState('demo', 'codex', 'Standard'), 'Idea', reply([req]));
  const architect = approve(draft, reviewOptions(draft)[0].token);
  const designing = acceptReply(architect, 'Design', reply([arch]));
  const planning = beginPlanning(designing);
  assert.throws(() => acceptReply(planning, 'Plan', reply([{
    ...plan, body: plan.body + '\n\n## Readiness\n- Blocking issues: FR-001 needs a decision',
  }])), /implementation-plan.md.*FR-001/);
  assert.equal(planning.documents[plan.name], undefined);

  const planned = acceptReply(planning, 'Plan', reply([plan]));
  const previousToken = reviewOptions(planned)[0].token;
  const revised = acceptReply(revisitArchitecture(planned), 'Update persistence', reply([{
    ...arch, body: arch.body + '\n\nUse a local store.',
  }]));
  assert.match(renderDocuments(revised)['implementation-plan.md'], /Status: stale/);
  const replanned = acceptReply(beginPlanning(revised), 'Update plan', reply([plan]));
  assert.throws(() => approve(replanned, previousToken), /Код не совпадает/);
  assert.match(renderDocuments(approve(replanned, reviewOptions(replanned)[0].token))
    ['implementation-plan.md'], /Architecture revision: 2/);
});

test('a legacy Architect draft keeps its architecture and retires the old draft plan', t => {
  const project = temporary(t);
  const draft = acceptReply(initialState('legacy', 'codex', 'Standard'), 'Idea', reply([req]));
  const architect = approve(draft, reviewOptions(draft)[0].token);
  const legacy = acceptReply(architect, 'Design', reply([arch]));
  legacy.documents[plan.name] = { revision: 1, body: plan.body, status: 'draft' };
  const store = workflowStore(project, 'legacy');
  try {
    store.commit(legacy);
    const migrated = store.load();
    assert.equal(migrated.documents[plan.name].status, 'stale');
    assert.deepEqual(migrated.documents[arch.name], legacy.documents[arch.name]);
    assert.deepEqual(store.load(), migrated);
    assert.equal(beginPlanning(migrated).phase, 'planner');
  } finally {
    store.close();
  }
});

test('approval is rejected if a file was edited externally', t => {
  const project = temporary(t);
  const store = workflowStore(project, 'demo');
  const start = initialState('demo', 'codex', 'Full');
  const draft = acceptReply(start, 'Idea', reply([req]));
  try {
    store.commit(draft, start);
    assert.throws(() => workflowStore(project, 'demo'), /уже открыта/);
    const path = join(store.dir, 'requirements.md');
    writeFileSync(path, 'manual changes');
    const next = approve(draft, reviewOptions(draft)[0].token);
    assert.throws(() => store.commit(next, draft), /изменён вне/);
    assert.equal(readFileSync(path, 'utf8'), 'manual changes');
  } finally {
    store.close();
  }
});

test('interrupted journal resumes without discarding published requirements', t => {
  const project = temporary(t);
  const state = acceptReply(initialState('demo', 'codex', 'Standard'), 'Idea', reply([req]));
  const local = join(project, '.agentharness', 'local');
  mkdirSync(local, { recursive: true });
  writeFileSync(join(local, 'demo.json'), JSON.stringify({ ...state, pending: {} }));
  const store = workflowStore(project, 'demo');
  try {
    assert.deepEqual(store.load(), state);
    assert.match(readFileSync(join(store.dir, 'requirements.md'), 'utf8'), /Status: draft/);
  } finally {
    store.close();
  }
});

test('native selections use durable instructions and reject a mismatched OpenCode profile', () => {
  const instructions = roleContext(join(repo, 'core'), 'architect');
  const args = codexArguments(undefined, instructions, 'reply.json');
  const config = args.find(arg => arg.startsWith('developer_instructions='));
  assert.equal(JSON.parse(config.slice('developer_instructions='.length)), instructions);
  assert.match(instructions, /# Architect Agent/);
  assert.ok(openCodeArguments('fixture/local', 'architect').includes('agentharness-flow-architect'));
  const profile = { id: 'agentharness-flow-architect', mode: 'primary', system: instructions };
  assert.doesNotThrow(() => verifyProfile(JSON.stringify([profile]), profile.id, instructions));
  assert.throws(() => verifyProfile(JSON.stringify([{...profile, system: 'Different role'}]), profile.id, instructions),
    /не загрузил ожидаемый профиль/);
  assert.deepEqual(openCodeReply(JSON.stringify({
    type: 'text', part: { text: JSON.stringify(reply([arch, plan])) },
  })), reply([arch, plan]));
});
