import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { bundleIdentity, developmentPlan } from '../core/workflow/development-plan.mjs';
import { fileState } from '../core/workflow/development-workspace.mjs';
import { digest } from '../core/workflow/state.mjs';
import { initiative, pipelineFixture } from './standard-pipeline-fixture.mjs';

for (const platform of ['codex', 'opencode']) {
  test(platform + ': portable 0.2.0 Markdown requires a fresh mode-specific approval', async t => {
    const fixture = await pipelineFixture(t, platform, { legacy: 'markdown', commands: false });
    const before = readFileSync(join(fixture.documents, 'requirements.md'));
    const tokens = {};
    const transcript = await fixture.run((line, input) => {
      const approval = line.match(/Затем \/approve ([a-f0-9]{16}) (solo|orchestrate)/);
      if (!approval) return;
      assert.equal(existsSync(fixture.statePath), false);
      tokens[approval[2]] = approval[1];
      if (approval[2] === 'orchestrate') {
        assert.notEqual(tokens.solo, tokens.orchestrate);
        input.end('/develop solo\n/approve ' + tokens.solo + ' orchestrate\n/approve ' + tokens.solo + ' solo\n/retry\n/quit\n');
      }
    });
    assert.match(transcript, /Используйте код согласования/);
    assert.match(transcript, /комплектом или вариантом/);
    assert.match(transcript, /Попытка [a-f0-9-]+ завершена/);
    assert.deepEqual(fixture.calls, ['solo', 'tester', 'evaluator']);
    assert.equal(fixture.report().status, 'completed');
    assert.deepEqual(readFileSync(join(fixture.documents, 'requirements.md')), before);
  });
}

function addInterruptedAttempt(fixture, publishIntent) {
  const state = JSON.parse(readFileSync(fixture.statePath, 'utf8'));
  const id = 'interrupted-attempt';
  const bundle = bundleIdentity(developmentPlan(fixture.project, initiative, state));
  writeFileSync(fixture.statePath, JSON.stringify({ ...state, attempt: { id, mode: 'solo', bundle } }));
  if (publishIntent) {
    const directory = join(fixture.project, '.agentharness/local/development');
    mkdirSync(directory);
    writeFileSync(join(directory, id + '.json'), JSON.stringify({ id, status: 'publishing', publishIntent }));
  }
}

test('retry starts a new attempt when interrupted before the Developer call', async t => {
  const fixture = await pipelineFixture(t, 'codex', { legacy: 'state' });
  addInterruptedAttempt(fixture);
  const exited = execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' });
  writeFileSync(join(fixture.project, '.agentharness/local', initiative + '.lock'), exited);
  const development = join(fixture.project, '.agentharness/local/development');
  mkdirSync(development);
  writeFileSync(join(development, 'apply.lock'), exited);
  await fixture.run(() => {}, '/retry\n/quit\n');
  const report = fixture.report();
  assert.notEqual(report.id, 'interrupted-attempt');
  assert.equal(report.status, 'completed');
});

for (const partial of [false, true]) {
  test('retry never repeats ' + (partial ? 'a partial transfer' : 'an already applied transfer'), async t => {
    const fixture = await pipelineFixture(t, 'codex', { legacy: 'state' });
    writeFileSync(join(fixture.project, 'result.txt'), 'approved');
    const after = fileState(fixture.project, 'result.txt');
    const intent = [{ path: 'result.txt', before: null, after }];
    if (partial) intent.push({ path: 'other.txt', before: null, after: { ...after, hash: digest('other') } });
    addInterruptedAttempt(fixture, intent);
    const transcript = await fixture.run(() => {}, '/retry\n/quit\n');
    assert.match(transcript, partial ? /Незавершённый перенос/ : /Попытка interrupted-attempt завершена/);
    assert.deepEqual(fixture.calls, []);
    assert.equal(readFileSync(join(fixture.project, 'result.txt'), 'utf8'), 'approved');
    assert.equal(existsSync(join(fixture.project, 'other.txt')), false);
  });
}

test('external changes between displaying and entering the code block the pipeline', async t => {
  const fixture = await pipelineFixture(t, 'codex', { legacy: 'state' });
  let solo;
  const transcript = await fixture.run((line, input) => {
    const approval = line.match(/Затем (\/approve [a-f0-9]{16} (solo|orchestrate))/);
    if (approval?.[2] === 'solo') solo = approval[1];
    if (approval?.[2] === 'orchestrate') {
      writeFileSync(join(fixture.documents, 'requirements.md'), 'external change');
      input.end(solo + '\n/quit\n');
    }
  });
  assert.match(transcript, /Файл изменён вне AnanasAIHarness/);
  assert.deepEqual(fixture.calls, []);
});
