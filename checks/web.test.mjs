import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acceptReply, approve, beginPlanning, initialState, reviewOptions } from '../core/workflow/state.mjs';
import { workflowStore } from '../core/workflow/storage.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));

async function stateAt(origin, predicate) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const response = await fetch(origin + '/api/state');
    assert.equal(response.status, 200);
    const state = await response.json();
    if (predicate(state)) return state;
    await setTimeout(80);
  }
  assert.fail('Harness did not reach the expected state');
}

test('installed web command wraps the CLI and exposes only session files', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ananas-web-'));
  const project = join(root, 'project');
  mkdirSync(project);
  let web;
  t.after(async () => {
    await web?.close();
    rmSync(root, { recursive: true, force: true });
  });
  execFileSync(process.execPath, [join(repo, 'install.mjs'), project, 'codex', '--apply']);
  writeFileSync(join(root, 'private.txt'), 'not in the session');
  const initial = initialState('web-demo', 'codex', 'Standard');
  const state = acceptReply(initial, 'Fixture', { message: 'Draft', review: true, documents: [
    { name: 'requirements.md', body: '## Scope\n\n### FR-001 — Example\n\nGenerated file text.' },
  ] });
  const store = workflowStore(project, 'web-demo');
  try { store.commit(state); } finally { store.close(); }
  const { startWeb } = await import(pathToFileURL(join(project, '.agentharness/web.mjs')));
  web = await startWeb(['codex', 'web-demo'], { project, port: 0 });
  const { origin } = web;
  assert.match(await (await fetch(origin)).text(), /Этапы конвейера/);
  assert.match(await (await fetch(origin + '/app.js')).text(), /planner: 'Planner'/);
  const ready = await stateAt(origin, data => !data.busy && data.phase === 'requirements');
  assert.match(ready.approvals[0].command, /^\/approve [a-f0-9]{16}$/);
  assert.equal(ready.files.length, 1);
  const path = '/api/file?path=' + encodeURIComponent(ready.files[0].path);
  assert.match((await (await fetch(origin + path)).json()).content, /Generated file text/);
  assert.equal((await fetch(origin + '/api/file?path=../private.txt')).status, 404);

  const post = (requestOrigin, text, key = ready.key) => fetch(origin + '/api/input', {
    method: 'POST', headers: { origin: requestOrigin, 'x-harness-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  assert.equal((await post('https://example.invalid', '/status')).status, 403);
  assert.equal((await post(origin, '/status', 'wrong')).status, 403);
  assert.equal((await post(origin, '/status')).status, 202);
  await stateAt(origin, current => !current.busy && current.messages.some(entry => entry.source === 'user' && entry.text === '/status'));
  assert.equal((await post(origin, '/quit')).status, 202);
  await stateAt(origin, current => !current.connected);
});

test('web snapshots retain the planning phase and explicit Quick skip', async t => {
  const project = mkdtempSync(join(tmpdir(), 'ananas-web-planner-'));
  const servers = [];
  t.after(async () => {
    for (const server of servers) await server.close();
    rmSync(project, { recursive: true, force: true });
  });
  execFileSync(process.execPath, [join(repo, 'install.mjs'), project, 'codex', '--apply']);
  const { startWeb } = await import(pathToFileURL(join(project, '.agentharness/web.mjs')));
  const requirement = '## Scope\n\n### FR-001 — Save\n\nPreserve the file.';
  for (const mode of ['Standard', 'Quick']) {
    const initiative = mode.toLowerCase();
    const quick = mode === 'Quick';
    const body = quick ? requirement + '\n\n## Tasks\n\n### TASK-001 — Save\n\n' +
      '- Requirements: FR-001\n- Depends on: none' : requirement;
    const draft = acceptReply(initialState(initiative, 'codex', mode), 'Fixture', {
      message: 'Requirements', review: true, skipArchitecture: quick, documents: [{ name: 'requirements.md', body }],
    });
    const approved = approve(draft, reviewOptions(draft).find(option => option.skip === quick).token, quick);
    const state = quick ? approved : beginPlanning(acceptReply(approved, 'Design', {
      message: 'Architecture', review: true,
      documents: [{ name: 'architecture.md', body: '## Design\n\nSave locally.' }],
    }));
    const store = workflowStore(project, initiative);
    try { store.commit(state); } finally { store.close(); }
    const web = await startWeb(['codex', initiative], { project, port: 0 });
    servers.push(web);
    const snapshot = await stateAt(web.origin, data => !data.busy);
    assert.equal(snapshot.phase, quick ? 'ready' : 'planner');
    assert.equal(snapshot.skippedDesign, quick);
    assert.equal(snapshot.stages.architect, quick ? undefined : 'completed');
    assert.equal(snapshot.active, null);
    assert.equal(snapshot.approvals.length, 0);
    assert.deepEqual(await (await fetch(web.origin + '/api/state')).json(), snapshot);
  }
});
