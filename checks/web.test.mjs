import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { selectionEvents } from '../core/workflow/development-selection.mjs';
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

class PageElement {
  constructor(tag) { this.tag = tag; }
  children = [];
  dataset = {};
  listeners = new Map();
  textContent = '';
  checked = false;
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  get firstElementChild() { return this.children[0]; }
  setAttribute() {}
  querySelectorAll(tag) { return this.children.filter(child => child.tag === tag); }
  addEventListener(type, handler) { this.listeners.set(type, handler); }
  dispatch(type) { return this.listeners.get(type)({ preventDefault() {} }); }
}

// Run the installed browser script with only the DOM operations used by the page.
async function openPage(origin) {
  const html = await (await fetch(origin)).text();
  const source = await (await fetch(origin + '/app.js')).text();
  const nodes = new Map([...html.matchAll(/<(\w+)[^>]*\sid="([^"]+)"/g)]
    .map(([, tag, id]) => [id, new PageElement(tag)]));
  const page = { deliveries: [], heldState: null, node: id => nodes.get(id) };
  const context = createContext({
    document: { getElementById: page.node, createElement: tag => new PageElement(tag) },
    setTimeout() {},
    async fetch(path, options) {
      if (path === '/api/state' && page.heldState) return Response.json(page.heldState);
      if (path !== '/api/input') return fetch(origin + path, options);
      const response = await fetch(origin + path, { ...options, headers: { ...options.headers, origin } });
      page.deliveries.push({ status: response.status, text: JSON.parse(options.body).text });
      return response;
    },
  });
  runInContext(source, context);
  page.refresh = () => runInContext('refresh()', context);
  await page.refresh();
  return page;
}

test('installed task form follows CLI offers and replies across a group and reopening', async t => {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'ananas-web-selection-'));
  const initiative = 'selection';
  let web;
  t.after(async () => {
    await web?.close();
    rmSync(project, { recursive: true, force: true });
  });
  execFileSync('git', ['init', '-q'], { cwd: project });
  execFileSync(process.execPath, [join(repo, 'install.mjs'), project, 'codex', '--apply']);
  const installed = join(project, '.agentharness');
  // Use the real installed CLI loop with deterministic role replies.
  renameSync(join(installed, 'run.mjs'), join(installed, 'test-cli.mjs'));
  writeFileSync(join(installed, 'run.mjs'), `
import { main } from './test-cli.mjs';
const onEvent = data => process.stdout.write(JSON.stringify(data) + '\\n');
const controller = new AbortController();
await main(process.argv.slice(2, -1), {
  onEvent, output: { write: text => onEvent({ type: 'log', text: text.trimEnd() }) },
  signal: controller.signal, requestShutdown: () => controller.abort(),
  async invokeDeveloper({ input }) {
    const { task } = JSON.parse(input);
    return { result: { id: task.id, requirements: task.requirements, status: 'completed', changes: [] } };
  },
  async invokeTester({ input }) {
    const { identity, commandEvidence } = JSON.parse(input);
    return { result: { identity, observations: [], findings: [], checks: commandEvidence.map(fact => ({
      id: fact.checkId, status: fact.status, evidence: [fact.commandId], explanation: 'Checked command evidence.',
    })) } };
  },
  async invokeEvaluator({ input }) {
    const { identity, criteria, testerReport } = JSON.parse(input);
    return { result: { identity, observations: [], findings: [], criteria: criteria.map(({ id }) => ({
      id, status: 'met', basis: 'testing', evidence: testerReport.checks.map(check => 'tester:' + check.id),
      explanation: 'Checked recorded results.',
    })) } };
  },
});
`);
  const ids = ['TASK-001', 'TASK-002', 'TASK-003'];
  const command = JSON.stringify([process.execPath, '-e', 'process.exit(0)']);
  const reply = (name, body) => ({ message: 'Review', review: true, documents: [{ name, body }] });
  const requirements = acceptReply(initialState(initiative, 'codex', 'Standard'), 'Fixture', reply('requirements.md',
    '## Scope\n\n' + ids.map((_, i) => `### FR-00${i + 1} — Check ${i + 1}\n\nConfirm the check.`).join('\n\n')));
  const design = approve(requirements, reviewOptions(requirements)[0].token);
  const architecture = acceptReply(design, 'Design', reply('architecture.md', '## Design\n\nVerify each task.'));
  const plan = acceptReply(beginPlanning(architecture), 'Plan', reply('implementation-plan.md', [
    '## Tasks', '', ...ids.flatMap((id, i) => [
      `### ${id} — Check ${i + 1}`, `- Requirements: FR-00${i + 1}`,
      '- Depends on: ' + (i === 2 ? ids[0] : 'none'), '- Check command: ' + command, '',
    ]),
    '## Readiness', '- Blocking issues: none', '- Integration check command: ' + command,
  ].join('\n')));
  const store = workflowStore(project, initiative);
  try { store.commit(plan); } finally { store.close(); }
  const { startWeb } = await import(pathToFileURL(join(installed, 'web.mjs')));
  const start = () => startWeb(['codex', initiative], { project, port: 0 });
  web = await start();
  const { origin } = web;
  const ready = await stateAt(origin, state => !state.busy && state.approvals.some(item => item.mode === 'solo'));
  assert.equal(ready.development, null);
  const post = text => fetch(origin + '/api/input', { method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-harness-key': ready.key },
    body: JSON.stringify({ text }),
  });
  assert.equal((await post(ready.approvals.find(item => item.mode === 'solo').command)).status, 202);
  const first = await stateAt(origin, state => !state.busy && state.development?.token);
  const { token } = first.development;
  assert.deepEqual(first.development.tasks.map(task => [task.id, task.title, task.status, task.dependencies]), [
    [ids[0], 'Check 1', 'waiting', []], [ids[1], 'Check 2', 'waiting', []], [ids[2], 'Check 3', 'waiting', [ids[0]]],
  ]);
  assert.equal((await post('/select ' + token)).status, 202);
  const empty = await stateAt(origin, state => !state.busy && state.selectionResult?.type === selectionEvents.rejected);
  assert.match(empty.selectionResult.reason, /хотя бы одну задачу/);
  assert.equal(empty.development.token, token);

  const page = await openPage(origin);
  const stale = await openPage(origin);
  const choices = page => page.node('task-list').children.map(row => row.children[0].children[0]);
  const mark = (page, ...indexes) => {
    for (const index of indexes) choices(page)[index].checked = true;
    page.node('task-selection').dispatch('change');
  };
  const submit = page => page.node('task-selection').dispatch('submit');
  assert.equal(page.node('confirm-tasks').disabled, true);
  assert.deepEqual(choices(page).map(input => input.value), ids);
  await submit(page);
  assert.deepEqual(page.deliveries, []);
  mark(page, 0, 2);
  mark(stale, 1);
  await page.refresh();
  assert.equal(page.node('confirm-tasks').disabled, false);
  // Let the POST go through and hold polling at delivery until the assertions finish.
  page.heldState = { ...empty, busy: true, selectionResult: null };
  await submit(page);
  assert.deepEqual(page.deliveries, [{ status: 202, text: ['/select', token, ids[0], ids[2]].join(' ') }]);
  assert.equal(page.node('selection-feedback').textContent, '');
  assert.equal(page.node('confirm-tasks').disabled, true);
  page.heldState = null;

  const next = await stateAt(origin, state => !state.busy && state.development?.token && state.development.token !== token);
  assert.equal(next.selectionResult.type, selectionEvents.accepted);
  assert.equal(next.selectionResult.token, token);
  assert.deepEqual(next.selectionResult.taskIds, [ids[0], ids[2]]);
  await page.refresh();
  assert.match(page.node('selection-feedback').textContent, /Приняты задачи.*TASK-001, TASK-003/);
  assert.deepEqual(choices(page).map(input => [input.checked, input.disabled]), [[false, true], [false, false], [false, true]]);

  await submit(stale);
  assert.deepEqual(stale.deliveries, [{ status: 202, text: ['/select', token, ids[1]].join(' ') }]);
  const rejected = await stateAt(origin, state => !state.busy && state.selectionResult?.type === selectionEvents.rejected &&
    state.selectionResult.taskIds.includes(ids[1]));
  assert.equal(rejected.selectionResult.token, token);
  assert.deepEqual(rejected.development, next.development);
  await stale.refresh();
  assert.match(stale.node('selection-feedback').textContent, /Выбор отклонён.*устарел/);
  assert.equal(stale.node('confirm-tasks').disabled, true);

  await web.close();
  web = await start();
  const reopened = await stateAt(web.origin, state => !state.busy && state.development?.token);
  assert.deepEqual(reopened.development, next.development);
  assert.deepEqual(reopened.development.tasks.map(task => task.status), ['verified', 'waiting', 'verified']);
  const reopenedPage = await openPage(web.origin);
  assert.deepEqual(choices(reopenedPage).map(input => input.disabled), [true, false, true]);
  assert.match(reopenedPage.node('task-list').children[0].children[0].children.at(-1).textContent, /Проверена/);
});
