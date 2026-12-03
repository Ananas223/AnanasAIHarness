import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentName, roleContext } from '../core/workflow/role-context.mjs';
import { codexArguments, openCodeArguments, openCodeReply, runDevelopmentRole, runEvaluatorRole, runTesterRole, verifyProfile } from '../core/workflow/platform.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const core = join(repo, 'core');
const roles = ['tester', 'evaluator'];
const deny = { action: '*', resource: '*', effect: 'deny' };
const read = { action: 'read', resource: '*', effect: 'allow' };

function profile(role) {
  return { id: agentName(role), mode: 'primary', system: roleContext(core, role), permissions: [deny, read] };
}

for (const role of ['developer', ...roles]) {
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
  test(platform + ' Developer streams the session and returns one JSON task response', { skip: process.platform === 'win32' }, async t => {
    const project = mkdtempSync(join(tmpdir(), 'developer-platform-'));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    const client = join(project, 'client');
    const variable = 'AGENTHARNESS_' + platform.toUpperCase();
    const previous = process.env[variable];
    process.env[variable] = client;
    t.after(() => {
      if (previous === undefined) delete process.env[variable];
      else process.env[variable] = previous;
    });
    writeFileSync(join(project, 'input.txt'), 'snapshot');
    const fixture = [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      "const assert = require('node:assert/strict');",
      'const args = process.argv.slice(2);',
      'const profiles = ' + JSON.stringify([profile('developer')]) + ';',
      "if (args[0] === 'debug') { console.log(JSON.stringify(profiles)); process.exit(0); }",
      'const platform = ' + JSON.stringify(platform) + ';',
      "if (platform === 'codex') {",
      "  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');",
      "  assert.ok(args.includes('--ephemeral'));",
      "  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'developer-session' }));",
      '} else {',
      "  assert.equal(args[args.indexOf('--agent') + 1], profiles[0].id);",
      "  assert.equal(args[args.indexOf('--format') + 1], 'json');",
      "  console.log(JSON.stringify({ type: 'step_start', sessionID: 'developer-session' }));",
      '}',
      "const request = JSON.parse(fs.readFileSync(0, 'utf8'));",
      "assert.equal(request.operation, 'execute');",
      'const timer = setInterval(() => {',
      "  if (!fs.existsSync('session-ack')) return;",
      '  clearInterval(timer);',
      "  const text = JSON.stringify({ id: request.task.id, status: 'completed', content: fs.readFileSync('input.txt', 'utf8') });",
      "  if (platform === 'codex') fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], text);",
      "  else console.log(JSON.stringify({ type: 'text', sessionID: 'developer-session', part: { text } }));",
      '}, 10);',
    ];
    writeFileSync(client, fixture.join('\n') + '\n', { mode: 0o700 });
    const reported = [];
    const { result, session } = await runDevelopmentRole({ platform, project, core, signal: AbortSignal.timeout(5000),
      input: JSON.stringify({ operation: 'execute', task: { id: 'TASK-001' } }),
      onSession(id) {
        reported.push(id);
        writeFileSync(join(project, 'session-ack'), id);
      } });
    assert.deepEqual(reported, ['developer-session']);
    assert.equal(session, 'developer-session');
    assert.deepEqual(result, { id: 'TASK-001', status: 'completed', content: 'snapshot' });
  });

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
      for (const role of ['developer', ...roles]) {
        assert.equal(roleContext(join(target, '.agentharness'), role), roleContext(core, role));
        const location = join(target, '.opencode', 'agents', agentName(role) + '.md');
        if (platform === 'opencode') assert.ok(readFileSync(location, 'utf8').includes(roleContext(core, role)));
        else assert.equal(existsSync(location), false);
      }
    }
  });
}
