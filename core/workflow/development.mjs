import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { bundleIdentity, developmentPlan, projectPath } from './development-plan.mjs';
import { developmentWorkspace, fileState, sameFile } from './development-workspace.mjs';
import { verificationChecks } from './verification-checks.mjs';
import { validateEvaluator, validateTester } from './assessment.mjs';
import { runEvaluatorRole, runTesterRole } from './platform.mjs';
import { acquireLocalLock } from './local-lock.mjs';

const reportDirectory = '.agentharness/local/development';

function saveReport(path, report) {
  const temporary = path + '.tmp';
  writeFileSync(temporary, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  renameSync(temporary, path);
}

export function developmentReport(project, id) {
  const path = projectPath(project, reportDirectory + '/' + id + '.json');
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function retryDisposition(project, report) {
  if (!report || !report.publishIntent) return 'retryable';
  const states = report.publishIntent.map(({ path, before, after }) => {
    const current = fileState(project, path);
    return sameFile(current, before) ? 'before' : sameFile(current, after) ? 'after' : 'unknown';
  });
  if (states.every(state => state === 'after')) return 'completed';
  return states.every(state => state === 'before') ? 'retryable' : 'conflict';
}

function orderedAssignments(ids, tasks) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  if (!Array.isArray(ids) || ids.length !== tasks.length || new Set(ids).size !== tasks.length) {
    throw new Error('Оркестратор должен назначить каждую задачу ровно один раз.');
  }
  const assigned = new Set();
  return ids.map(id => {
    const task = byId.get(id);
    if (!task || !task.dependencies.every(dependency => assigned.has(dependency))) {
      throw new Error('Оркестратор назначил неизвестную или ещё не готовую задачу: ' + id);
    }
    assigned.add(id);
    return task;
  });
}

function taskChanges(task, response) {
  if (response?.id !== task.id || !Array.isArray(response.requirements) ||
      !task.requirements.every(id => response.requirements.includes(id)) || response.requirements.length !== task.requirements.length ||
      !['completed', 'blocked'].includes(response.status) || !Array.isArray(response.changes)) {
    throw new Error(task.id + ': ответ не соответствует назначению.');
  }
  if (response.status === 'blocked') {
    throw new Error(task.id + ': ' + (typeof response.reason === 'string' && response.reason.trim() || 'Агент заблокировал задачу.'));
  }
  for (const change of response.changes) {
    if (typeof change?.path !== 'string' || (typeof change.content !== 'string' && change.content !== null)) {
      throw new Error(task.id + ': некорректное описание изменения файла.');
    }
  }
  return response.changes;
}

export async function develop({ project, core, platform, initiative, mode, state, model, invoke,
  invokeTester = runTesterRole, invokeEvaluator = runEvaluatorRole, signal, output, id = randomUUID(), bundle, onEvent }) {
  const path = projectPath(project, reportDirectory + '/' + id + '.json');
  mkdirSync(dirname(path), { recursive: true });
  const lock = join(dirname(path), 'apply.lock');
  const release = acquireLocalLock(lock,
    'Разработка уже запущена для этого рабочего дерева. Если процесс завершился аварийно, проверьте ' + lock);
  let workspace;
  let registry;
  const stages = { developer: { status: 'waiting' }, tester: { status: 'waiting' }, evaluator: { status: 'waiting' } };
  const report = { id, initiative, platform, mode, status: 'running', tasks: [], stages };
  const save = () => saveReport(path, report);
  const notify = (role, status) => onEvent?.({ type: 'stage', role, status });
  const showReport = () => onEvent?.({ type: 'file', path: reportDirectory + '/' + id + '.json',
    content: JSON.stringify(report, null, 2) + '\n', status: 'report' });
  let active;
  let stage = 'developer';
  try {
    const plan = developmentPlan(project, initiative, state);
    if (bundle && bundleIdentity(plan) !== bundle) throw new Error('Согласованный комплект изменился до запуска.');
    workspace = developmentWorkspace(project, plan, platform);
    registry = verificationChecks(workspace.directory, { signal, onRecord: save });
    report.commandRecords = registry.records;
    report.workspace = workspace.directory;
    report.directory = plan.directory;
    report.artifacts = plan.artifacts.map(({ path, revision, hash }) => ({ path, revision, hash }));
    report.instructions = workspace.instructions.map(({ path, hash }) => ({ path, hash }));
    report.tasks = plan.tasks.map(task => ({ id: task.id, requirements: task.requirements,
      dependencies: task.dependencies, status: 'waiting' }));
    const records = new Map(report.tasks.map(task => [task.id, task]));
    const sessions = new Set();
    stages.developer.status = 'running';
    notify('developer', 'running');
    save();
    output('Разработка: ' + plan.directory + ' / ' + platform + ' / ' + mode + '.');
    output('Отчёт: ' + path);
    async function ask(operation, details, client = invoke) {
      signal?.throwIfAborted();
      workspace.verifyInputs();
      const { result, session } = await client({ platform, project: workspace.directory, core, model, signal,
        input: JSON.stringify({ operation, run: id, initiative, mode, artifacts: plan.artifacts,
          instructions: workspace.instructions, ...details }) });
      signal?.throwIfAborted();
      workspace.verifyInputs();
      return { result, session };
    }

    let order = plan.tasks;
    let solo;
    if (mode === 'solo') {
      solo = await ask('solo', { tasks: plan.tasks });
      if (!Array.isArray(solo.result?.tasks)) throw new Error('Агент не вернул результаты самостоятельного выполнения.');
      if (solo.result.tasks.length !== order.length) throw new Error('Агент должен вернуть результат каждой задачи.');
    } else {
      const request = { tasks: plan.tasks, assignmentIds: plan.tasks.map(task => task.id) };
      let assignment = await ask('assign', request);
      try {
        order = orderedAssignments(assignment.result?.assignments, plan.tasks);
      } catch (error) {
        report.assignmentError = error.message;
        if (assignment.session) sessions.add(assignment.session);
        save();
        assignment = await ask('assign', { ...request, correction: error.message +
          ' Верни только JSON с массивом строк assignments. Включи все ID из assignmentIds.' });
        order = orderedAssignments(assignment.result?.assignments, plan.tasks);
      }
      report.coordinator = assignment.session;
      if (assignment.session) sessions.add(assignment.session);
    }

    for (const [index, task] of order.entries()) {
      active = records.get(task.id);
      active.executor = mode === 'solo' ? 'developer' : 'executor-' + (index + 1);
      active.status = 'running';
      save();
      output('Выполняется ' + task.id + ' (' + active.executor + ')…');
      let response = solo?.result.tasks[index];
      if (mode === 'orchestrate') {
        const previous = task.dependencies.map(id => records.get(id));
        const execution = await ask('execute', { task, previous, executor: active.executor });
        if (execution.session && (execution.session === report.coordinator || sessions.has(execution.session))) {
          throw new Error('Адаптер повторно использовал сессию исполнителя: ' + execution.session);
        }
        if (execution.session) sessions.add(execution.session);
        active.session = execution.session;
        response = execution.result;
      } else active.session = solo.session;
      const changes = taskChanges(task, response);
      active.paths = workspace.apply(changes);
      if (onEvent) {
        const changed = new Set(active.paths);
        for (const { path, content } of changes) if (changed.has(path)) {
          onEvent({ type: 'file', path, content, status: 'staged' });
        }
      }
      if (active.session) sessions.add(active.session);
      if (typeof response.verification?.evidence === 'string') {
        active.observation = { status: response.verification.status, evidence: response.verification.evidence };
      }
      active.checks = await registry.run(workspace.snapshot(), task.verification, task.id);
      if (active.checks.some(check => check.status !== 'passed') || active.observation?.status === 'failed') {
        throw new Error(task.id + ': проверка задачи не прошла или осталась невыполненной.');
      }
      active.status = 'completed';
      active = undefined;
      save();
    }

    stages.developer.status = 'completed';
    notify('developer', 'completed');
    const manifest = workspace.snapshot();
    report.manifest = manifest;
    const identity = { runId: id, snapshotId: manifest.snapshotId, documents: manifest.documents };
    const checks = [...plan.tasks.flatMap(task => task.verification), ...plan.integration];
    stage = 'tester';
    stages.tester.status = 'running';
    notify('tester', 'running');
    save();
    output('Выполняется Tester…');
    const commandEvidence = await registry.run(manifest, checks, 'final');
    report.commandEvidence = commandEvidence;
    const context = { identity, manifest, directory: workspace.directory, checks, criteria: plan.criteria, commandEvidence };
    const details = { identity, manifest, checks, criteria: plan.criteria, commandEvidence,
      commandRecords: registry.records.filter(record => record.snapshotId === manifest.snapshotId),
      developerObservations: report.tasks.filter(task => task.observation).map(({ id, observation }) => ({ id, observation })) };
    async function assess(role, client, input) {
      const { result, session } = await ask(role, input, client);
      if (session && sessions.has(session)) throw new Error(role + ': адаптер повторно использовал сессию.');
      if (session) sessions.add(session);
      stages[role].session = session ?? null;
      workspace.snapshot();
      return result;
    }
    report.testerReport = validateTester(await assess('tester', invokeTester, details), context);
    stages.tester.status = 'completed';
    notify('tester', 'completed');
    stage = 'evaluator';
    stages.evaluator.status = 'running';
    notify('evaluator', 'running');
    save();
    output('Выполняется Evaluator…');
    report.evaluatorReport = validateEvaluator(
      await assess('evaluator', invokeEvaluator, { ...details, testerReport: report.testerReport }),
      { ...context, testerReport: report.testerReport });
    stages.evaluator.status = 'completed';
    notify('evaluator', 'completed');
    stage = undefined;
    report.integration = report.testerReport.checks.filter(item => plan.integration.some(check => check.id === item.id));
    const missingCheck = report.testerReport.checks.find(item => item.status !== 'passed');
    const missingCriterion = plan.criteria.find(criterion => criterion.mandatory &&
      !['met', 'notApplicable'].includes(report.evaluatorReport.criteria.find(item => item.id === criterion.id).status));
    if (missingCheck || missingCriterion) {
      throw new Error('Перенос заблокирован: ' + [missingCheck?.id, missingCriterion?.id].filter(Boolean).join(', '));
    }
    signal?.throwIfAborted();
    report.status = 'publishing';
    save();
    report.paths = workspace.publish(manifest, intent => {
      report.publishIntent = intent;
      save();
    });
    onEvent?.({ type: 'publication', paths: report.paths, status: 'completed' });
    report.status = 'completed';
    try {
      workspace.close();
      delete report.workspace;
    } catch (error) {
      report.cleanup = error.message;
    }
    save();
    showReport();
    output('Разработка завершена. Отчёт: ' + path);
  } catch (error) {
    report.status = 'incomplete';
    report.reason = error.message;
    if (stage) Object.assign(stages[stage], { status: 'blocked', reason: error.message });
    if (stage) notify(stage, 'blocked');
    for (const [role, entry] of Object.entries(stages)) if (entry.status === 'waiting') {
      Object.assign(entry, { status: 'skipped', reason: 'Не завершён предыдущий этап.' });
      notify(role, 'skipped');
    }
    if (active) Object.assign(active, { status: 'blocked', reason: error.message });
    for (const task of report.tasks) {
      if (task.status === 'waiting') {
        const dependency = task.dependencies.find(id => report.tasks.find(prior => prior.id === id)?.status !== 'completed');
        Object.assign(task, { status: 'skipped', reason: dependency ? 'Не завершён предшественник: ' + dependency :
          'Запуск остановлен: ' + error.message });
      }
    }
    save();
    onEvent?.({ type: 'publication', paths: [], status: 'incomplete' });
    showReport();
    output('Разработка остановлена. Отчёт: ' + path);
    throw error;
  } finally {
    try { registry?.close(); } finally { release(); }
  }
}
