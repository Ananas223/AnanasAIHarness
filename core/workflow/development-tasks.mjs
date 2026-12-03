import { randomUUID } from 'node:crypto';
import { mkdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { projectPath } from './development-plan.mjs';
import { assertSnapshot, developmentPathProtection, fileState, sameFile } from './development-workspace.mjs';
import { runDevelopmentRole } from './platform.mjs';

const accepted = task => ['accepted', 'verified'].includes(task?.status);
const overlap = (left, right) => left === right || left.startsWith(right + '/') || right.startsWith(left + '/');
const key = path => path.toLowerCase();
const files = snapshot => new Map(snapshot.files.map(file => [file.path, file]));
const message = error => error instanceof Error ? error.message : String(error);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

function checkChanges(result, task, directory, isProtected) {
  if (result?.id !== task.id || !Array.isArray(result.requirements) ||
      result.requirements.length !== task.requirements.length ||
      !task.requirements.every(id => result.requirements.includes(id)) ||
      !['completed', 'checkpoint', 'blocked'].includes(result.status) || !Array.isArray(result.changes)) {
    throw new Error(task.id + ': ответ не соответствует назначению.');
  }
  if (result.status === 'checkpoint' && !nonempty(result.context)) {
    throw new Error(task.id + ': у контрольной точки отсутствует контекст продолжения.');
  }
  if (result.status === 'blocked' && (!nonempty(result.reason) || result.changes.length)) {
    throw new Error(task.id + ': заблокированный результат требует причины и пустого списка изменений.');
  }
  if (result.verification !== undefined && (!['passed', 'failed', 'pending'].includes(result.verification?.status) ||
      !nonempty(result.verification.evidence))) {
    throw new Error(task.id + ': некорректное наблюдение проверки.');
  }
  const seen = new Set();
  for (const change of result.changes) {
    if (typeof change?.path !== 'string' || (change.content !== null &&
        (typeof change.content !== 'string' || Buffer.from(change.content).toString('utf8') !== change.content))) {
      throw new Error(task.id + ': некорректное текстовое изменение.');
    }
    const path = change.path;
    if (isProtected(path)) throw new Error(task.id + ': изменение согласованного входа: ' + path);
    projectPath(directory, path);
    const folded = key(path);
    if ([...seen].some(prior => overlap(prior, folded))) throw new Error(task.id + ': пересечение путей в ответе: ' + path);
    seen.add(folded);
  }
}

function assertScope(assignment, changes) {
  if (assignment.paths === null) return;
  for (const { path } of changes) {
    if (!assignment.paths.some(prefix => path === prefix || path.startsWith(prefix + '/'))) {
      throw new Error(assignment.taskId + ': путь вне границ назначения: ' + path);
    }
  }
}

function apply(copy, changes) {
  const current = files(copy.snapshot);
  const deleted = new Set(copy.snapshot.deleted);
  for (const { path, content } of changes) {
    const target = projectPath(copy.directory, path);
    if (content === null) {
      if (!current.has(path)) continue;
      unlinkSync(target);
      current.delete(path);
      deleted.add(path);
      for (let parent = dirname(target); parent !== copy.directory; parent = dirname(parent)) {
        try { rmdirSync(parent); } catch (error) {
          if (['ENOTEMPTY', 'EEXIST'].includes(error.code)) break;
          throw error;
        }
      }
    } else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
      current.set(path, { path, ...fileState(copy.directory, path) });
      deleted.delete(path);
    }
  }
  return { files: [...current.values()], deleted: [...deleted], documents: copy.snapshot.documents };
}

function changedPaths(input, current) {
  const before = files(input);
  const after = files(current);
  return [...new Set([...before.keys(), ...after.keys()])].filter(path => !sameFile(before.get(path), after.get(path)));
}

function clashPaths(changes, modified) {
  return [...new Set(changes.flatMap(({ path }) => modified.filter(other => overlap(key(path), key(other)))))];
}

function compatible(left, right) {
  return left.paths !== null && right.paths !== null &&
    !left.paths.some(path => right.paths.some(other => overlap(key(path), key(other)))) &&
    !left.contracts.some(contract => right.contracts.some(other => key(contract) === key(other)));
}

// The caller owns the initiative lock. Each transition also checks the saved run and bundle.
// This function leaves the phase at developer. The caller advances it after a completed result.
export async function executeDevelopmentGroup({ store, plan, core, model, signal, onEvent,
  invoke = runDevelopmentRole, maxParallel = 3, diagnostic }) {
  if (!Number.isSafeInteger(maxParallel) || maxParallel < 1) throw new Error('Некорректный предел параллельности.');
  const initial = store.load();
  const groupId = initial?.groupId;
  if (initial?.phase !== 'developer' || !groupId) throw new Error('Нет группы на этапе Developer.');
  const runId = initial.id;
  const groupOf = state => state.groups.find(group => group.id === groupId);
  const selected = new Set(groupOf(initial).taskIds);
  const tasks = new Map(plan.tasks.map(task => [task.id, task]));
  const isProtected = developmentPathProtection(plan);
  const active = new Map();
  let failure;
  let fatal;
  const currentAssignments = state => state.assignments.filter(assignment => assignment.groupId === groupId);
  const conflicts = state => currentAssignments(state).filter(assignment => assignment.status === 'conflict');
  const pending = state => currentAssignments(state).filter(assignment => ['running', 'recovery'].includes(assignment.status));
  const taskState = (state, id) => state.tasks.find(task => task.id === id);
  const ready = (state, id, resolve) => selected.has(id) &&
    (resolve ? taskState(state, id).status === 'recovery' : taskState(state, id).status === 'waiting') &&
    tasks.get(id).dependencies.every(dep => accepted(taskState(state, dep)) &&
      (resolve || !conflicts(state).some(entry => entry.conflict.taskIds.includes(dep))));

  function update(change) {
    return store.transition((state, tx) => {
      if (state.groupId !== groupId || state.phase !== 'developer') throw new Error('Фаза или группа Developer изменилась: ' + groupId);
      change(state, tx);
    });
  }

  function event(type, assignment, details = {}) {
    onEvent?.({ type, runId, groupId, ...(assignment && { taskId: assignment.taskId, assignmentId: assignment.id,
      callId: assignment.callId, snapshotId: assignment.inputSnapshotId, executor: assignment.executor }), ...details });
  }

  function withCall(assignment, change) {
    let matched = false;
    update((state, tx) => {
      const saved = state.assignments.find(item => item.id === assignment.id);
      if (saved?.callId !== assignment.callId || saved.status !== 'running') return;
      change(state, tx, saved);
      matched = true;
    });
    return matched;
  }

  async function ask(state, snapshotId, details, onSession, consume = reply => reply) {
    signal?.throwIfAborted();
    const copy = store.materialize(snapshotId);
    try {
      const reply = await invoke({ platform: state.platform, core, model, signal, project: copy.directory, onSession,
        input: JSON.stringify({ run: runId, initiative: state.initiative, mode: state.mode, group: groupId,
          snapshotId, artifacts: plan.artifacts, instructions: copy.instructions, diagnostic, ...details }) });
      signal?.throwIfAborted();
      assertSnapshot(copy.directory, copy.snapshot, true);
      return consume(reply, copy);
    } finally { copy.close(); }
  }

  function previous(state, ids) {
    return ids.map(id => {
      const task = taskState(state, id);
      return { id, snapshotId: task.snapshotId, result: store.artifact(task.result) };
    });
  }

  function proposals(state, ids) {
    return currentAssignments(state).filter(item => ids.includes(item.id)).map(item => ({
      id: item.id, inputSnapshotId: item.inputSnapshotId, ...item.conflict,
      proposal: store.artifact(item.result),
      accepted: previous(state, item.conflict.taskIds.filter(id => accepted(taskState(state, id)))),
    }));
  }

  function settle(assignment, { result, session }, copy) {
    const task = tasks.get(assignment.taskId);
    checkChanges(result, task, copy.directory, isProtected);
    const view = files(copy.snapshot);
    for (const { path, content } of result.changes) {
      if (content === null && !view.has(path)) throw new Error(task.id + ': файл для удаления отсутствует: ' + path);
    }
    const prior = assignment.checkpoint ? store.artifact(assignment.checkpoint.artifact).changes : [];
    const changes = [...new Map([...prior, ...result.changes].map(change => [change.path, change])).values()];
    let outcome;
    if (!withCall(assignment, (state, tx, saved) => {
      if (session) saved.session = session;
      if (result.status === 'checkpoint') {
        assertScope(saved, changes);
        saved.checkpoint = { artifact: tx.writeArtifact({ ...result, changes }),
          snapshotId: tx.writeSnapshot(copy.directory, apply(copy, result.changes)) };
        saved.status = 'checkpoint';
        outcome = { type: 'assignment-checkpoint', snapshotId: saved.checkpoint.snapshotId };
        return;
      }
      const taskEntry = taskState(state, task.id);
      saved.result = tx.writeArtifact(result.status === 'completed' ? { ...result, changes } : result);
      saved.finishedAt = new Date().toISOString();
      if (result.status === 'blocked') {
        saved.status = taskEntry.status = 'recovery';
        saved.reason = result.reason;
        outcome = { type: 'assignment-blocked', taskIds: [task.id], reason: result.reason };
        return;
      }
      const input = store.manifest(saved.inputSnapshotId);
      const current = store.manifest(state.snapshotId);
      const collisions = clashPaths(changes, changedPaths(input, current));
      if (collisions.length) {
        const peers = currentAssignments(state).filter(item => item.taskId !== task.id &&
          item.acceptedPaths?.some(path => collisions.some(other => overlap(key(path), key(other)))));
        const taskIds = [...new Set([task.id, ...peers.map(item => item.taskId)])];
        const reason = taskIds.join(', ') + ': пересечение правок: ' + collisions.join(', ');
        saved.conflict = { taskId: task.id, taskIds, paths: collisions, reason };
        saved.status = 'conflict';
        taskEntry.status = 'recovery';
        outcome = { type: 'assignment-conflict', taskIds, reason };
        return;
      }
      assertScope(saved, changes);
      const accumulated = store.materialize(state.snapshotId);
      try {
        const next = apply(accumulated, changes);
        state.snapshotId = tx.writeSnapshot(accumulated.directory, next);
        saved.acceptedPaths = changedPaths(current, next);
      } finally { accumulated.close(); }
      saved.status = 'accepted';
      for (const id of saved.resolves ?? []) state.assignments.find(item => item.id === id).status = 'resolved';
      Object.assign(taskEntry, { status: 'accepted', result: saved.result, snapshotId: state.snapshotId });
      outcome = { type: 'task-accepted', snapshotId: state.snapshotId, paths: saved.acceptedPaths };
    })) return;
    const { type, ...details } = outcome;
    if (details.reason) failure ??= details;
    event(type, assignment, details);
    return type;
  }

  async function execute(assignment) {
    try {
      while (true) {
        const state = store.load();
        const task = tasks.get(assignment.taskId);
        const checkpoint = assignment.checkpoint && store.artifact(assignment.checkpoint.artifact);
        const operation = assignment.executor === 'subagent' ? 'execute' : 'execute-self';
        const outcome = await ask(state, assignment.checkpoint?.snapshotId ?? assignment.inputSnapshotId, {
          operation, task, previous: previous(state, task.dependencies), assignment, checkpoint,
          conflicts: proposals(state, assignment.resolves ?? []),
        }, session => withCall(assignment, (_draft, _tx, saved) => { saved.session = session; }),
        (reply, copy) => settle(assignment, reply, copy));
        if (outcome !== 'assignment-checkpoint' || failure) return;
        signal?.throwIfAborted();
        const next = start([{ ...assignment, resume: true }])[0];
        assignment = next;
      }
    } catch (error) {
      const reason = assignment.taskId + ': ' + message(error);
      let failed = false;
      update((state, _tx) => {
        const saved = state.assignments.find(item => item.id === assignment.id);
        if (saved?.callId !== assignment.callId || !['running', 'checkpoint'].includes(saved.status)) return;
        saved.status = 'recovery';
        saved.reason = reason;
        saved.finishedAt = new Date().toISOString();
        taskState(state, assignment.taskId).status = 'recovery';
        failed = true;
      });
      if (!failed) return;
      failure ??= { reason, taskIds: [assignment.taskId] };
      event('assignment-blocked', assignment, { reason });
    }
  }

  function start(commands) {
    signal?.throwIfAborted();
    const started = [];
    update(state => {
      for (const command of commands) {
        const { taskId } = command;
        let saved;
        if (command.resume) {
          saved = state.assignments.find(item => item.id === command.id);
          if (!['running', 'recovery', 'checkpoint'].includes(saved?.status) || saved.callId !== command.callId) {
            throw new Error(taskId + ': устаревшее назначение ' + command.id);
          }
        } else {
          const resolving = Boolean(command.resolves?.length);
          if (!ready(state, taskId, resolving) || (resolving && command.snapshotId !== state.snapshotId)) {
            throw new Error(taskId + ': задача вне готового выбора или снимок разрешения изменился.');
          }
          saved = { id: randomUUID(), groupId, taskId, executor: command.executor, instruction: command.instruction,
            paths: command.paths, contracts: command.contracts, inputSnapshotId: state.snapshotId,
            resolves: command.resolves, coordinatorSession: command.coordinatorSession, decisionId: command.decisionId,
            calls: [] };
          state.assignments.push(saved);
        }
        if (saved.callId) saved.calls.push({ callId: saved.callId, session: saved.session ?? null,
          startedAt: saved.startedAt, status: saved.status });
        Object.assign(saved, { status: 'running', callId: randomUUID(), session: null, startedAt: new Date().toISOString() });
        taskState(state, taskId).status = 'running';
        started.push(structuredClone(saved));
      }
    });
    for (const assignment of started) event('assignment-started', assignment, { decisionId: assignment.decisionId });
    return started;
  }

  function launch(commands) {
    for (const assignment of start(commands)) {
      const work = execute(assignment).catch(error => { fatal ??= error; }).finally(() => active.delete(assignment.id));
      active.set(assignment.id, { assignment, work });
    }
  }

  function controllerCommands(result, copy, context, session) {
    if (result.action === 'wait' && context.active.length) return [];
    if (!Array.isArray(result.assignments) || !result.assignments.length || result.assignments.length > context.slots) {
      throw new Error('Developer: ожидался непустой набор назначений в пределах доступных слотов.');
    }
    const decisionId = randomUUID();
    const used = new Set();
    const running = [...active.values()].map(item => item.assignment);
    const commands = [];
    for (const command of result.assignments) {
      const { id, executor, instruction, paths, contracts = [], resolves } = command ?? {};
      const conflict = context.conflicts.find(item => item.taskId === id);
      if (!context.ready.some(task => task.id === id) || used.has(id) ||
          !['subagent', 'developer'].includes(executor) || !nonempty(instruction) ||
          (paths !== null && (!Array.isArray(paths) || !paths.every(nonempty))) ||
          !Array.isArray(contracts) || !contracts.every(nonempty) ||
          (conflict ? resolves !== conflict.id : resolves !== undefined)) {
        throw new Error('Developer: недопустимое назначение ' + (id ?? '(без ID)'));
      }
      for (const path of paths ?? []) projectPath(copy.directory, path);
      const proposal = { taskId: id, executor, instruction, paths, contracts, coordinatorSession: session, decisionId,
        ...(conflict && { resolves: [resolves], snapshotId: copy.snapshot.snapshotId }) };
      if ([...running, ...commands].some(other => !compatible(proposal, other))) {
        throw new Error(id + ': пересечение объявленных путей или контрактов либо неизвестная область записи.');
      }
      used.add(id);
      commands.push(proposal);
    }
    return commands;
  }

  try {
    while (!failure && !fatal) {
      signal?.throwIfAborted();
      const state = store.load();
      const group = groupOf(state);
      if (group.developerSnapshotId === state.snapshotId && group.taskIds.every(id => accepted(taskState(state, id)))) break;
      const limit = state.mode === 'solo' ? 1 : maxParallel;
      const recoverable = currentAssignments(state).filter(item =>
        (pending(state).some(saved => saved.id === item.id) || item.status === 'checkpoint') && !active.has(item.id));
      if (recoverable.length && !active.size) {
        const batch = [];
        for (const item of recoverable) {
          if (batch.length < limit && batch.every(other => compatible(item, other))) batch.push({ ...item, resume: true });
        }
        launch(batch);
        continue;
      }
      const unresolved = conflicts(state);
      const available = group.taskIds.filter(id => unresolved.length ?
        unresolved.some(item => item.taskId === id) && ready(state, id, true) : ready(state, id));
      const complete = group.taskIds.every(id => accepted(taskState(state, id)));
      if (!active.size && complete && state.mode === 'solo') break;
      const slots = (unresolved.length ? 1 : limit) - active.size;
      if (slots > 0 && !recoverable.length && (available.length || complete)) {
        if (state.mode === 'solo') {
          launch([{ taskId: available[0], executor: 'developer', instruction: 'Выполни выбранную задачу.', paths: null, contracts: [] }]);
          continue;
        }
        const context = {
          slots, ready: available.map(id => tasks.get(id)), active: [...active.values()].map(item => item.assignment),
          accepted: previous(state, group.taskIds.filter(id => accepted(taskState(state, id)))),
          conflicts: proposals(state, unresolved.map(item => item.id)), complete,
        };
        const decision = await ask(state, state.snapshotId, { operation: 'coordinate', ...context }, undefined, (reply, copy) => {
          if (failure || fatal) return [];
          if (complete) {
            if (reply.result.action !== 'finish') throw new Error('Developer: ожидалось подтверждение принятых результатов.');
            update(draft => { groupOf(draft).developerSnapshotId = state.snapshotId; });
            return [];
          }
          return controllerCommands(reply.result, copy, context, reply.session);
        });
        if (decision.length) launch(decision);
        if (decision.length || !active.size) continue;
      }
      if (!active.size) throw new Error('В текущей группе нет готового назначения: ' + group.taskIds.join(', '));
      await Promise.race([...active.values()].map(item => item.work));
    }
  } catch (error) {
    failure ??= { reason: message(error), taskIds: active.size ? [...active.values()].map(item => item.assignment.taskId) : [] };
  }
  await Promise.all([...active.values()].map(item => item.work));
  if (fatal) throw fatal;
  const state = update(draft => { draft.failure = failure ? { phase: 'developer', groupId, ...failure } : null; });
  if (failure) return { status: 'blocked', groupId, snapshotId: state.snapshotId, ...failure };
  return { status: 'completed', groupId, snapshotId: state.snapshotId };
}
