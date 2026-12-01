import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { developmentPlan, projectPath } from './development-plan.mjs';
import { developmentWorkspace } from './development-workspace.mjs';

const reportDirectory = '.agentharness/local/development';

function saveReport(path, report) {
  const temporary = path + '.tmp';
  writeFileSync(temporary, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  renameSync(temporary, path);
}

function approvedCheck(argv, cwd, signal) {
  const [command, ...args] = argv;
  return new Promise(resolve => {
    execFile(command, args, { cwd, signal, timeout: 120000, windowsHide: true }, error => {
      resolve({ source: 'plan', command: argv, status: error ? 'failed' : 'passed',
        exitCode: error ? error.code ?? null : 0, ...(error?.signal && { signal: error.signal }) });
    });
  });
}

async function verify(commands, evidence, workspace, signal) {
  const hasEvidence = ['passed', 'failed', 'pending'].includes(evidence?.status) &&
    typeof evidence.evidence === 'string' && evidence.evidence.trim();
  if (!hasEvidence && commands.length === 0) {
    throw new Error('Агент не указал статус и наблюдения для проверки.');
  }
  const results = hasEvidence ? [{ source: 'agent', status: evidence.status, evidence: evidence.evidence }] : [];
  for (const command of commands) {
    signal?.throwIfAborted();
    results.push(await approvedCheck(command, workspace, signal));
    if (results.at(-1).status === 'failed') break;
  }
  return {
    results, passed: results.every(check => check.status === 'passed' ||
      (check.source === 'agent' && check.status === 'pending' && commands.length > 0)),
  };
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

export async function develop({ project, core, platform, initiative, mode, state, model, invoke, signal, output }) {
  const id = randomUUID();
  const path = projectPath(project, reportDirectory + '/' + id + '.json');
  mkdirSync(dirname(path), { recursive: true });
  const lock = join(dirname(path), 'apply.lock');
  let handle;
  try { handle = openSync(lock, 'wx', 0o600); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('Разработка уже запущена для этого рабочего дерева. Если процесс завершился аварийно, проверьте ' + lock);
  }
  let workspace;
  const report = { id, initiative, platform, mode, status: 'running', tasks: [] };
  const save = () => saveReport(path, report);
  let active;
  try {
    const plan = developmentPlan(project, initiative, state);
    workspace = developmentWorkspace(project, plan, platform);
    report.workspace = workspace.directory;
    report.directory = plan.directory;
    report.artifacts = plan.artifacts.map(({ path, revision, hash }) => ({ path, revision, hash }));
    report.instructions = workspace.instructions.map(({ path, hash }) => ({ path, hash }));
    report.tasks = plan.tasks.map(task => ({ id: task.id, requirements: task.requirements,
      dependencies: task.dependencies, status: 'waiting' }));
    const records = new Map(report.tasks.map(task => [task.id, task]));
    const sessions = new Set();
    save();
    output('Разработка: ' + plan.directory + ' / ' + platform + ' / ' + mode + '.');
    output('Отчёт: ' + path);
    async function ask(operation, details) {
      signal?.throwIfAborted();
      workspace.verifyInputs();
      const { result, session } = await invoke({ platform, project: workspace.directory, core, model, signal,
        input: JSON.stringify({ operation, run: id, initiative, mode, artifacts: plan.artifacts,
          instructions: workspace.instructions, integrationChecks: plan.checks, ...details }) });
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
      const assignment = await ask('assign', { tasks: plan.tasks });
      report.coordinator = assignment.session;
      order = orderedAssignments(assignment.result?.assignments, plan.tasks);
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
      active.paths = workspace.apply(taskChanges(task, response));
      const verification = await verify(task.checks, response.verification, workspace.directory, signal);
      active.checks = verification.results;
      if (!verification.passed) throw new Error(task.id + ': проверка задачи не прошла или осталась невыполненной.');
      active.status = 'completed';
      active = undefined;
      save();
    }

    const review = mode === 'solo' ? solo.result : (await ask('review', { results: report.tasks })).result;
    const verification = await verify(plan.checks, review?.integration, workspace.directory, signal);
    report.integration = verification.results;
    if (!verification.passed) throw new Error('Общая проверка не прошла или осталась невыполненной.');
    signal?.throwIfAborted();
    report.status = 'publishing';
    save();
    report.paths = workspace.publish();
    report.status = 'completed';
    try {
      workspace.close();
      delete report.workspace;
    } catch (error) {
      report.cleanup = error.message;
    }
    save();
    output('Разработка завершена. Отчёт: ' + path);
  } catch (error) {
    report.status = 'incomplete';
    report.reason = error.message;
    if (active) Object.assign(active, { status: 'blocked', reason: error.message });
    for (const task of report.tasks) {
      if (task.status === 'waiting') {
        const dependency = task.dependencies.find(id => report.tasks.find(prior => prior.id === id)?.status !== 'completed');
        Object.assign(task, { status: 'skipped', reason: dependency ? 'Не завершён предшественник: ' + dependency :
          'Запуск остановлен: ' + error.message });
      }
    }
    save();
    output('Разработка остановлена. Отчёт: ' + path);
    throw error;
  } finally {
    closeSync(handle);
    unlinkSync(lock);
  }
}
