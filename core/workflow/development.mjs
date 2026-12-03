import { lstatSync, readFileSync } from 'node:fs';
import { projectPath } from './development-plan.mjs';
import { executeDevelopmentGroup } from './development-tasks.mjs';
import { verifyDevelopmentGroup } from './development-verification.mjs';
import { fileState, publishDevelopment, sameFile } from './development-workspace.mjs';

const reportDirectory = '.agentharness/local/development';
const currentGroup = state => state.groups.find(group => group.id === state.groupId);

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

export async function advanceDevelopment({ project, store, plan, core, model, signal, invoke,
  invokeTester, invokeEvaluator, onEvent, onState }) {
  let state = store.load();
  const context = { store, plan, core, model, signal };
  const show = () => onState?.(state);
  const event = (type, details) => onEvent?.({ type, runId: state.id, groupId: state.groupId,
    snapshotId: state.snapshotId, ...details });
  const stage = (role, status) => event('stage', { role, status, taskIds: currentGroup(state)?.taskIds });
  const transition = (expected, update) => {
    state = store.transition(draft => {
      if (draft.phase !== expected.phase || draft.groupId !== expected.groupId || draft.snapshotId !== expected.snapshotId) {
        throw new Error('Изменилась фаза, группа или накопленный снимок.');
      }
      update(draft, currentGroup(draft));
    });
  };
  show();
  if (['selection', 'completed'].includes(state.phase) || state.failure?.action === 'review') return;

  try {
    signal?.throwIfAborted();
    if (state.phase === 'evaluator' && state.failure?.action === 'repair') {
      transition(state, (draft, group) => {
        const index = group.verification.length - 1;
        const proof = group.verification[index];
        if (proof?.snapshotId !== draft.snapshotId || proof.decision?.action !== 'repair') {
          throw new Error('Отсутствует пригодная диагностика для исправления группы ' + group.id);
        }
        const taskIds = new Set(proof.decision.taskIds);
        for (const task of draft.tasks) {
          if (group.taskIds.includes(task.id) && taskIds.has(task.id)) task.status = 'waiting';
        }
        group.repair = index;
        delete group.developerSnapshotId;
        draft.phase = 'developer';
        draft.failure = null;
      });
      show();
    }

    if (state.phase === 'developer') {
      stage('developer', 'running');
      const group = currentGroup(state);
      const proof = group.verification[group.repair];
      const diagnostic = proof && { identity: proof.identity, decision: proof.decision,
        testerReport: store.artifact(proof.tester), evaluatorReport: store.artifact(proof.evaluator) };
      const outcome = await executeDevelopmentGroup({ ...context, invoke, diagnostic, onEvent: onEvent && (data => {
        onEvent(data);
        if (data.type !== 'task-accepted') return;
        const accepted = store.load().tasks.find(task => task.id === data.taskId);
        const changed = new Set(data.paths);
        for (const change of store.artifact(accepted.result).changes) {
          if (changed.has(change.path)) onEvent({ type: 'file', ...change, status: 'staged' });
        }
      }) });
      state = store.load();
      if (outcome.status === 'blocked') {
        stage('developer', 'blocked');
        show();
        return;
      }
      transition(state, (draft, selected) => {
        draft.phase = 'tester';
        draft.failure = null;
        delete selected.repair;
      });
      stage('developer', 'completed');
      show();
    }

    if (['tester', 'evaluator'].includes(state.phase)) {
      const outcome = await verifyDevelopmentGroup({ ...context, invokeTester, invokeEvaluator, onEvent: data => {
        onEvent?.(data);
        if (data.type === 'verification-scope' || (data.type === 'stage' && data.role === 'tester' && data.status === 'completed')) {
          const saved = store.load();
          if (saved.phase !== state.phase) {
            state = saved;
            show();
          }
        }
      } });
      state = store.load();
      if (outcome.status === 'blocked') {
        show();
        return;
      }
      transition(state, (draft, group) => {
        const proof = group.verification.at(-1);
        if (draft.phase !== 'evaluator' || proof?.snapshotId !== draft.snapshotId ||
            proof.decision?.status !== 'completed' || proof.decision.final !== outcome.final) {
          throw new Error('Отсутствует успешная проверка текущего снимка группы ' + group.id);
        }
        const selected = new Set(group.taskIds);
        for (const task of draft.tasks) {
          if (selected.has(task.id)) {
            if (task.status !== 'accepted') throw new Error('Отсутствует принятый результат ' + task.id);
            task.status = 'verified';
          }
        }
        const final = draft.tasks.every(task => task.status === 'verified');
        if (final !== outcome.final) throw new Error('Область успешной проверки не соответствует состоянию плана.');
        draft.failure = null;
        draft.phase = final ? 'publication' : 'selection';
        if (!final) draft.groupId = null;
      });
      if (state.phase === 'selection') {
        event('development-group-verified', { groupId: outcome.groupId, taskIds: outcome.scope.taskIds });
      }
      show();
    }

    if (state.phase === 'publication') {
      const result = publishDevelopment({ project, plan, store, signal });
      state = store.load();
      event('publication', { ...result, status: 'completed' });
      show();
    }
  } catch (error) {
    try {
      state = store.transition(draft => {
        if (['selection', 'completed'].includes(draft.phase)) throw error;
        draft.failure = { phase: draft.phase, groupId: draft.groupId, snapshotId: draft.snapshotId,
          taskIds: draft.failure?.taskIds ?? currentGroup(draft)?.taskIds ?? [], reason: error.message };
      });
    } catch (saveError) {
      throw new Error(error.message + (saveError === error ? '' : '. Сохранение диагностики: ' + saveError.message),
        { cause: error });
    }
    if (['developer', 'tester', 'evaluator'].includes(state.phase)) stage(state.phase, 'blocked');
    if (state.phase === 'publication') event('publication', { status: 'incomplete', reason: state.failure.reason });
    show();
  }
}
