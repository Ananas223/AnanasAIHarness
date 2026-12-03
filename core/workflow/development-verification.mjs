import { isDeepStrictEqual } from 'node:util';
import { assessmentBlockers, validateEvaluator, validateTester } from './assessment.mjs';
import { bundleIdentity } from './development-plan.mjs';
import { assertSnapshot } from './development-workspace.mjs';
import { runEvaluatorRole, runTesterRole } from './platform.mjs';
import { digest } from './state.mjs';
import { verificationChecks } from './verification-checks.mjs';

export function verificationScope(plan, state, group) {
  const statuses = new Map(state.tasks.map(task => [task.id, task.status]));
  const selected = new Set(group.taskIds);
  for (const id of selected) {
    if (!['accepted', 'verified'].includes(statuses.get(id))) {
      throw new Error('Группа ' + group.id + ': отсутствует принятый результат ' + id);
    }
  }
  const completed = plan.tasks.filter(task => selected.has(task.id) || statuses.get(task.id) === 'verified');
  const taskIds = completed.map(task => task.id);
  const done = new Set(taskIds);
  const remaining = plan.tasks.filter(task => !done.has(task.id)).map(task => task.id);
  const final = remaining.length === 0;
  const checks = completed.flatMap(task => task.verification);
  const criteria = [];
  const deferredChecks = [];
  const deferredCriteria = [];
  for (const check of plan.integration) {
    const missingTaskIds = check.scope ? check.scope.filter(id => !done.has(id)) : remaining;
    if (final || !missingTaskIds.length) checks.push(check);
    else deferredChecks.push({ id: check.id, missingTaskIds, finalOnly: check.scope == null });
  }
  for (const criterion of plan.criteria) {
    const missingTaskIds = plan.tasks.filter(task => !done.has(task.id) && task.requirements.includes(criterion.id))
      .map(task => task.id);
    if (final || !missingTaskIds.length) criteria.push(criterion);
    else deferredCriteria.push({ id: criterion.id, missingTaskIds });
  }
  return { final, taskIds, checks, criteria, deferredChecks, deferredCriteria };
}

function commandEvidence(identity, checks, saved) {
  const commands = checks.filter(check => check.argv);
  if (!isDeepStrictEqual(saved?.identity, identity) || !Array.isArray(saved.records) ||
      typeof saved.complete !== 'boolean' || saved.records.length > commands.length ||
      (saved.complete && saved.records.length !== commands.length)) {
    throw new Error('Сохранённые команды расходятся с областью проверки.');
  }
  const used = new Set();
  return saved.records.map((record, index) => {
    const check = commands[index];
    if (record.checkId !== check.id || record.owner !== check.owner || !isDeepStrictEqual(record.argv, check.argv) ||
        !isDeepStrictEqual(record.identity, identity) || record.snapshotId !== identity.snapshotId ||
        !['passed', 'failed', 'unavailable'].includes(record.status) || !/^command:[1-9]\d*$/.test(record.id) ||
        used.has(record.id)) {
      throw new Error('Недостоверный результат команды ' + check.id);
    }
    used.add(record.id);
    return { checkId: check.id, owner: check.owner, commandId: record.id,
      status: record.inputError ? 'failed' : record.status };
  });
}

function decide(plan, group, scope, commands, testerReport, evaluatorReport) {
  const blockers = assessmentBlockers(scope, testerReport, evaluatorReport);
  if (!blockers.length) return { status: 'completed', final: scope.final };
  const ids = new Set(blockers.map(item => item.id));
  const affected = new Set();
  for (const task of plan.tasks) {
    if (task.requirements.some(id => ids.has(id))) affected.add(task.id);
  }
  for (const check of scope.checks.filter(check => ids.has(check.id))) {
    if (check.group !== 'integration') affected.add(check.group);
    for (const id of check.scope ?? []) affected.add(id);
  }
  const findings = [...testerReport.findings, ...evaluatorReport.findings].filter(finding =>
    !finding.ids.length || finding.ids.some(id => ids.has(id) || affected.has(id)));
  const owners = [...new Set(findings.filter(finding => ['requirements', 'planner'].includes(finding.owner))
    .map(finding => finding.owner))];
  const transient = commands.filter(record => record.type === 'command' && record.status === 'unavailable' && !record.inputError);
  const failedChecks = blockers.filter(item => item.kind === 'check');
  let action = 'repair';
  if (owners.length) action = 'review';
  else if (failedChecks.length && failedChecks.every(item => transient.some(record => record.checkId === item.id)) &&
      blockers.every(item => item.kind === 'check' || item.status === 'insufficient')) action = 'retry-commands';
  const matched = group.taskIds.filter(id => affected.has(id));
  const taskIds = matched.length ? matched : group.taskIds;
  const reason = 'Обязательная проверка группы не пройдена: ' + blockers
    .map(item => item.id + ' (' + item.status + ')').join(', ') + (owners.length ? '. Владельцы: ' + owners.join(', ') : '');
  return { status: 'blocked', action, reason, taskIds, blockers, owners, findings };
}

// The caller owns the initiative lock and advances a successful group to selection or publication.
// A repair decision includes the affected selected tasks and evidence for the next Developer invocation.
export async function verifyDevelopmentGroup({ store, plan, core, model, signal, onEvent,
  invokeTester = runTesterRole, invokeEvaluator = runEvaluatorRole }) {
  const initial = store.load();
  const groupId = initial?.groupId;
  if (!groupId || !['tester', 'evaluator'].includes(initial.phase)) {
    throw new Error('Нет группы на этапе Tester или Evaluator.');
  }
  const groupOf = state => state.groups.find(group => group.id === groupId);
  const group = groupOf(initial);
  const runId = initial.id;
  const snapshotId = initial.snapshotId;
  if (bundleIdentity(plan) !== initial.bundle) throw new Error('Группа ' + groupId + ': изменился согласованный комплект.');
  const scope = verificationScope(plan, initial, group);
  const manifest = store.manifest(snapshotId);
  const identity = { runId, groupId, bundle: initial.bundle, snapshotId, documents: manifest.documents,
    scopeHash: digest(JSON.stringify(scope)) };
  const emit = (type, details) => onEvent?.({ type, runId, groupId, snapshotId, ...details });
  let phase = initial.phase;
  let state = initial;
  let index = group.verification.length - 1;
  let proof = group.verification[index];
  let copy;

  function update(change) {
    state = store.transition((draft, tx) => {
      if (draft.groupId !== groupId || draft.snapshotId !== snapshotId || draft.phase !== phase) {
        throw new Error('Фаза, группа или снимок проверки изменились: ' + groupId);
      }
      if (!isDeepStrictEqual(groupOf(draft).verification, groupOf(state).verification)) {
        throw new Error('Изменилась сохранённая история проверки группы ' + groupId);
      }
      change(draft, tx, groupOf(draft).verification);
    });
    phase = state.phase;
    proof = groupOf(state).verification[index];
  }

  function failure(outcome) {
    return { phase, runId, groupId, snapshotId, ...outcome };
  }

  try {
    signal?.throwIfAborted();
    const matches = isDeepStrictEqual(proof?.identity, identity);
    let saved = matches && proof.commands ? store.artifact(proof.commands) : undefined;
    if (saved) commandEvidence(identity, scope.checks, saved);
    const replay = saved && !saved.complete;
    const retry = matches && proof.decision?.action === 'retry-commands';
    if (!matches || replay || retry) {
      const replayReason = replay ? 'Утрачена проверочная копия незавершённой последовательности команд.' :
        retry ? 'Повтор проверки после недоступной команды.' : undefined;
      index = group.verification.length;
      update((draft, _tx, history) => {
        history.push({ snapshotId, identity, scope, ...(replayReason && { replayReason }) });
        draft.phase = 'tester';
        draft.failure = null;
      });
      saved = undefined;
      emit('verification-scope', { scope, identity, replayReason });
    }
    copy = store.materialize(snapshotId);
    if (!saved) {
      const history = groupOf(state).verification.slice(0, index).flatMap(entry =>
        entry.commands ? store.artifact(entry.commands).records : []);
      const persist = (records, complete) => update((_draft, tx, attempts) => {
        attempts[index].commands = tx.writeArtifact({ identity, records, complete });
      });
      const registry = verificationChecks(copy.directory, { identity, history, replayReason: proof.replayReason, signal,
        onRecord(record) {
          persist(registry.records, false);
          emit('verification-command', { identity, commandId: record.id, checkId: record.checkId,
            status: record.inputError ? 'failed' : record.status, repetition: record.repetition });
        } });
      try {
        await registry.run(manifest, scope.checks, 'group');
        signal?.throwIfAborted();
        persist(registry.records, true);
        saved = store.artifact(proof.commands);
      } finally { registry.close(); }
    } else {
      emit('verification-reused', { phase: 'commands', reason: 'Пригодный журнал для той же проверки.' });
    }
    const evidence = commandEvidence(identity, scope.checks, saved);
    const context = { identity, manifest, directory: copy.directory, checks: scope.checks, criteria: scope.criteria,
      taskIds: scope.taskIds, commandEvidence: evidence };
    const developerObservations = state.tasks.filter(task => scope.taskIds.includes(task.id)).flatMap(task => {
      const observation = store.artifact(task.result).verification;
      return observation ? [{ id: task.id, observation }] : [];
    });
    const details = { run: runId, initiative: state.initiative, mode: state.mode, group: groupId, identity, manifest, scope,
      artifacts: plan.artifacts, instructions: copy.instructions, checks: scope.checks, criteria: scope.criteria,
      commandRecords: saved.records, commandEvidence: evidence, developerObservations };

    async function ask(role, invoke, extra) {
      signal?.throwIfAborted();
      emit('stage', { role, status: 'running' });
      assertSnapshot(copy.directory, manifest, true);
      const { result, session } = await invoke({ core, model, signal, project: copy.directory, platform: state.platform,
        input: JSON.stringify({ ...details, operation: role, ...extra }) });
      signal?.throwIfAborted();
      assertSnapshot(copy.directory, manifest, true);
      return { result, session };
    }

    let testerReport;
    if (proof.tester) {
      testerReport = validateTester(store.artifact(proof.tester), context);
      emit('verification-reused', { phase: 'tester', reason: 'Пригодный отчёт Tester для той же проверки.' });
    } else {
      const answer = await ask('tester', invokeTester);
      testerReport = validateTester(answer.result, context);
      update((draft, tx, attempts) => {
        attempts[index].tester = tx.writeArtifact(testerReport);
        attempts[index].testerSession = answer.session ?? null;
        draft.phase = 'evaluator';
        draft.failure = null;
      });
      emit('stage', { role: 'tester', status: 'completed' });
    }

    const evaluatorContext = { ...context, testerReport };
    let evaluatorReport;
    let outcome;
    if (proof.evaluator) {
      evaluatorReport = validateEvaluator(store.artifact(proof.evaluator), evaluatorContext);
      outcome = decide(plan, group, scope, saved.records, testerReport, evaluatorReport);
      emit('verification-reused', { phase: 'evaluator', reason: 'Пригодный отчёт Evaluator для той же проверки.' });
    } else {
      const answer = await ask('evaluator', invokeEvaluator, { testerReport });
      evaluatorReport = validateEvaluator(answer.result, evaluatorContext);
      outcome = decide(plan, group, scope, saved.records, testerReport, evaluatorReport);
      update((draft, tx, attempts) => {
        attempts[index].evaluator = tx.writeArtifact(evaluatorReport);
        attempts[index].evaluatorSession = answer.session ?? null;
        attempts[index].decision = outcome;
        draft.failure = outcome.status === 'blocked' ? failure(outcome) : null;
      });
      emit('stage', { role: 'evaluator', status: 'completed' });
    }
    emit('verification-decision', { ...outcome, identity });
    return { ...outcome, phase, groupId, snapshotId, identity, scope, testerReport, evaluatorReport };
  } catch (error) {
    const outcome = { status: 'blocked', action: 'retry-phase', reason: error.message, taskIds: group.taskIds };
    update(draft => { draft.failure = failure(outcome); });
    emit('stage', { role: phase, status: 'blocked', reason: outcome.reason, taskIds: outcome.taskIds });
    return { ...outcome, phase, groupId, snapshotId, identity, scope };
  } finally { copy?.close(); }
}
