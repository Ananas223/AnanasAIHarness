import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acceptReply, approve, beginPlanning, initialState, renderDocuments, reviewOptions } from '../core/workflow/state.mjs';
import { workflowStore } from '../core/workflow/storage.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
export const initiative = 'delivery';
const requirement = { name: 'requirements.md', body: '## Scope\n\n### FR-001 — Keep content\n\nThe file contains approved.' };
const architecture = { name: 'architecture.md', body: '## Solution\n\nWrite one text file.' };
const reply = documents => ({ message: 'Review', documents, review: true });

export async function pipelineFixture(t, platform, {
  legacy = '', commands = true, integrationProgram, corrupt = false, invalidFirstAssignment = false,
  failFirstPlanning = false,
} = {}) {
  const parent = realpathSync(tmpdir());
  const project = mkdtempSync(join(parent, 'standard-pipeline-'));
  const reportDir = join(project, '.agentharness/local/development');
  t.after(() => {
    if (existsSync(reportDir)) {
      for (const name of readdirSync(reportDir).filter(name => name.endsWith('.json'))) {
        const { workspace } = JSON.parse(readFileSync(join(reportDir, name), 'utf8'));
        if (workspace && existsSync(workspace) && dirname(realpathSync(workspace)) === parent) {
          rmSync(workspace, { recursive: true, force: true });
        }
      }
    }
    rmSync(project, { recursive: true, force: true });
  });
  execFileSync('git', ['init', '-q'], { cwd: project });
  execFileSync(process.execPath, [join(repo, 'install.mjs'), project, platform, '--apply']);
  const { main } = await import(pathToFileURL(join(project, '.agentharness/run.mjs')));
  const check = JSON.stringify([process.execPath, '-e',
    "if(require('node:fs').readFileSync('result.txt','utf8')!=='approved')process.exit(1)"]);
  const integration = integrationProgram ? JSON.stringify(integrationProgram) : check;
  const plan = { name: 'implementation-plan.md', body: [
    '## Tasks', '', '### TASK-001 — Write result', '- Requirements: FR-001', '- Depends on: none',
    commands ? '- Check command: ' + check : '- Check method: read', '',
    '## Readiness', '- Blocking issues: none', commands ? '- Integration check command: ' + integration : '- Integration check method: read',
  ].join('\n') };
  const initial = initialState(initiative, platform, 'Standard');
  const draft = acceptReply(initial, 'Fixture', reply([requirement]));
  const designing = approve(draft, reviewOptions(draft)[0].token);
  const drafts = acceptReply(beginPlanning(acceptReply(designing, 'Design', reply([architecture]))),
    'Plan', reply([plan]));
  const state = approve(drafts, reviewOptions(drafts)[0].token);
  const documents = join(project, 'docs/agentharness', initiative);
  const statePath = join(project, '.agentharness/local', initiative + '.json');
  if (legacy === 'state') {
    const store = workflowStore(project, initiative);
    try { store.commit(state); } finally { store.close(); }
  } else if (legacy === 'markdown') {
    mkdirSync(documents, { recursive: true });
    for (const [name, content] of Object.entries(renderDocuments(state))) writeFileSync(join(documents, name), content);
  }
  const calls = [];
  let planningFailed = false;
  function report() {
    const current = JSON.parse(readFileSync(statePath, 'utf8')).attempt;
    return JSON.parse(readFileSync(join(reportDir, current.id + '.json'), 'utf8'));
  }
  function fake(stage, respond) {
    return async ({ input }) => {
      const request = JSON.parse(input);
      calls.push(request.operation);
      const persisted = JSON.parse(readFileSync(statePath, 'utf8'));
      if (persisted.attempt.id !== request.run) throw new Error('Attempt was not recorded before starting the pipeline.');
      return { result: respond(request), session: stage + '-' + calls.length };
    };
  }
  const change = { id: 'TASK-001', requirements: ['FR-001'], status: 'completed',
    changes: [{ path: 'result.txt', content: 'approved' }] };
  const clients = {
    async invoke({ role }) {
      calls.push(role);
      if (role === 'planner' && failFirstPlanning && !planningFailed) {
        planningFailed = true;
        throw new Error('Planner fixture unavailable');
      }
      return reply([{ requirements: requirement, architect: architecture, planner: plan }[role]]);
    },
    invokeDeveloper: fake('developer', ({ operation, correction }) => {
      if (operation === 'assign') return { assignments: invalidFirstAssignment && !correction ? [] : ['TASK-001'] };
      return operation === 'solo' ? { tasks: [change] } : change;
    }),
    invokeTester: fake('tester', ({ identity, checks, commandEvidence }) => ({
      identity: corrupt ? { ...identity, snapshotId: 'stale' } : identity,
      observations: commands ? [] : [{ id: 'O-1', path: 'result.txt', fragment: 'approved', detail: 'Content checked.' }],
      findings: [],
      checks: checks.map(({ id }) => {
        const fact = commandEvidence.find(item => item.checkId === id);
        return { id, status: fact?.status ?? 'passed', explanation: 'Checked.', evidence: [fact?.commandId ?? 'O-1'] };
      }),
    })),
    invokeEvaluator: fake('evaluator', ({ identity, testerReport }) => {
      const passed = testerReport.checks.every(check => check.status === 'passed');
      return { identity, observations: [], findings: [],
        criteria: [{ id: 'FR-001', status: passed ? 'met' : 'insufficient', basis: 'testing',
          explanation: 'Assessed.', evidence: passed ? testerReport.checks.map(check => 'tester:' + check.id) : [] }] };
    }),
  };
  async function run(onLine, initialInput = '', onEvent) {
    const input = new PassThrough();
    const output = new PassThrough();
    output.setEncoding('utf8');
    let transcript = '';
    const encode = onEvent ? text => text.split('\n').filter(Boolean)
      .map(text => JSON.stringify({ text }) + '\n').join('') : text => text;
    const commands = { write: text => input.write(encode(text)), end: text => input.end(encode(text)) };
    output.on('data', line => { transcript += line; onLine(line, commands); });
    if (initialInput) commands.write(initialInput);
    await main([platform, initiative], { project, input, output, onEvent, ...clients });
    return transcript;
  }
  return { project, statePath, documents, report, calls, run };
}
