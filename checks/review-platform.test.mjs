import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runEvaluatorRole, runTesterRole, verifyProfile } from '../core/workflow/platform.mjs';
import { agentName, roleContext } from '../core/workflow/role-context.mjs';
import { codexArguments, openCodeArguments, openCodeReply } from '../core/workflow/platform.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const core = join(repo, 'core');
const roles = ['tester', 'evaluator'];
const deny = { action: '*', resource: '*', effect: 'deny' };
const read = { action: 'read', resource: '*', effect: 'allow' };

function profile(role) {
  return { id: agentName(role), mode: 'primary', system: roleContext(core, role), permissions: [deny, read] };
}

for (const role of roles) {
  test(role + ' has its own instructions and platform selector', () => {
    const instructions = roleContext(core, role);
    assert.match(instructions, new RegExp('^# ' + role, 'i'));
    const codex = codexArguments('demo/model', instructions, 'reply.json');
    assert.ok(codex.includes('demo/model'));
    assert.ok(codex.includes('read-only'));
    assert.ok(codex.includes('developer_instructions=' + JSON.stringify(instructions)));
    const opencode = openCodeArguments('demo/model', role);
    assert.ok(opencode.includes('demo/model'));
    assert.ok(opencode.includes(agentName(role)));
    const actual = profile(role);
    assert.doesNotThrow(() => verifyProfile(JSON.stringify([actual]), actual.id, instructions));
    for (const replacement of [{ mode: 'subagent' }, { system: 'substitution' }, { permissions: [read] },
      { permissions: [...actual.permissions, { action: 'edit', resource: '*', effect: 'allow' }] }]) {
      assert.throws(() => verifyProfile(JSON.stringify([{ ...actual, ...replacement }]), actual.id, instructions));
    }
  });
}

test('the review clients report unavailable invocations and reject damaged responses', async () => {
  const signal = AbortSignal.abort(new Error('invocation unavailable'));
  await assert.rejects(runTesterRole({ platform: 'codex', core, signal }), /unavailable/);
  await assert.rejects(runEvaluatorRole({ platform: 'opencode', core, signal }), /unavailable/);
  assert.throws(() => openCodeReply('{"type":"text","part":{"text":"{broken"}}', JSON.parse), SyntaxError);
  assert.throws(() => openCodeReply('{"type":"error","error":{"message":"unavailable"}}'), /unavailable/);
});

for (const platform of ['codex', 'opencode']) {
  test(platform + ' clean installation and upgrade keep local data and install both review roles', t => {
    const root = mkdtempSync(join(tmpdir(), 'review-platform-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const baseline = join(root, 'baseline');
    const project = join(root, 'project');
    const clean = join(root, 'clean');
    mkdirSync(baseline);
    mkdirSync(project);
    mkdirSync(clean);
    for (const path of ['core', 'adapters', 'install.mjs']) cpSync(join(repo, path), join(baseline, path), { recursive: true });
    for (const role of roles) rmSync(join(baseline, 'core', 'agents', role + '.md'));
    execFileSync(process.execPath, [join(baseline, 'install.mjs'), project, platform, '--apply']);
    const local = join(project, '.agentharness', 'local');
    mkdirSync(local);
    writeFileSync(join(local, 'state.json'), '{"keep":true}');
    execFileSync(process.execPath, [join(repo, 'install.mjs'), project, platform, '--apply', '--previous', baseline]);
    execFileSync(process.execPath, [join(repo, 'install.mjs'), clean, platform, '--apply']);
    assert.equal(readFileSync(join(local, 'state.json'), 'utf8'), '{"keep":true}');
    for (const target of [project, clean]) {
      for (const role of roles) {
        assert.equal(roleContext(join(target, '.agentharness'), role), roleContext(core, role));
        const location = join(target, '.opencode', 'agents', agentName(role) + '.md');
        if (platform === 'opencode') assert.ok(readFileSync(location, 'utf8').includes(roleContext(core, role)));
        else assert.equal(existsSync(location), false);
      }
    }
  });
}
