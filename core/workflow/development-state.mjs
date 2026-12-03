import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { bundleIdentity, projectPath } from './development-plan.mjs';
import {
  assertSnapshot, developmentPathProtection, developmentWorkspace, fileState, instructionsPath, sameFile,
} from './development-workspace.mjs';
import { acquireLocalLock } from './local-lock.mjs';
import { digest } from './state.mjs';

const version = 1;
const phases = new Set(['selection', 'developer', 'tester', 'evaluator', 'publication', 'completed']);
const statuses = new Set(['waiting', 'running', 'accepted', 'recovery', 'verified']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,127}$/i.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const stat = path => lstatSync(path, { throwIfNoEntry: false });

function fail(message) {
  throw new Error(message);
}

function readRegular(path) {
  const entry = stat(path);
  if (!entry?.isFile() || entry.nlink !== 1) fail('Отсутствует обычный файл хранилища: ' + path);
  return readFileSync(path);
}

function atomicWrite(path, bytes) {
  const temporary = join(dirname(path), '.' + randomUUID() + '.tmp');
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

function at(label, action) {
  try { return action(); }
  catch (error) { throw new Error(label + ': ' + error.message, { cause: error }); }
}

function records(items, label) {
  if (!Array.isArray(items)) fail('Ожидался список: ' + label);
  const byId = new Map();
  for (const item of items) {
    if (!record(item) || !identifier(item.id) || byId.has(item.id)) fail('Повреждён ID в списке: ' + label);
    byId.set(item.id, item);
  }
  return byId;
}

function orderedPaths(items) {
  return items.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

// A transaction callback is synchronous. It saves immutable artifacts before editing the draft.
// A task's result and the new accumulated snapshot become visible in the same commit.
export function developmentState(project, { id, initiative, platform, mode, plan }) {
  if (!identifier(id) || !identifier(initiative) || !['codex', 'opencode'].includes(platform) ||
      !['solo', 'orchestrate'].includes(mode)) fail('Некорректные параметры запуска Standard.');
  const prefix = '.agentharness/local/development/' + id;
  const location = name => projectPath(project, prefix + '/' + name);
  const bundle = bundleIdentity(plan);
  const documents = orderedPaths(plan.artifacts.map(({ path, revision, hash }) => ({ path, revision, hash })));
  const planned = new Set(plan.tasks.map(task => task.id));
  const isProtected = developmentPathProtection(plan);

  function verifyBundle() {
    for (const { path, hash } of documents) {
      if (fileState(project, path)?.hash !== hash) fail('Согласованный комплект изменился: ' + path);
    }
  }

  function entryPath(kind, ref) {
    if (!hash(ref)) fail('Некорректная ссылка на ' + kind + ': ' + ref);
    return location(kind + '/' + ref);
  }

  function checkedBytes(kind, ref) {
    const path = entryPath(kind, ref);
    const bytes = readRegular(path);
    if (digest(bytes) !== ref) fail('Повреждён артефакт: ' + path);
    return bytes;
  }

  function writeEntry(kind, bytes) {
    const ref = digest(bytes);
    const path = entryPath(kind, ref);
    if (!stat(path)) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      atomicWrite(path, bytes);
    }
    checkedBytes(kind, ref);
    return ref;
  }

  function validateManifest(manifest) {
    if (!record(manifest) || !Array.isArray(manifest.files) || !Array.isArray(manifest.deleted) ||
        JSON.stringify(manifest.documents) !== JSON.stringify(documents)) fail('Повреждён манифест или его комплект.');
    const seen = new Set();
    function checkPath(path) {
      if (typeof path !== 'string' || !path || /^\.agentharness\/local(?:\/|$)/i.test(path)) {
        fail('Недопустимый путь в манифесте: ' + path);
      }
      const key = process.platform === 'win32' ? path.toLowerCase() : path;
      if (seen.has(key)) fail('Повтор пути в манифесте: ' + path);
      seen.add(key);
    }
    for (const file of manifest.files) {
      if (!record(file) || !hash(file.hash) || !Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777) {
        fail('Повреждён файл манифеста: ' + file?.path);
      }
      checkPath(file.path);
    }
    for (const path of manifest.deleted) checkPath(path);
    const files = new Map(manifest.files.map(file => [file.path, file]));
    for (const doc of documents) {
      if (files.get(doc.path)?.hash !== doc.hash) fail('Отсутствует согласованный вход снимка: ' + doc.path);
    }
    return files;
  }

  function manifest(ref) {
    return at('Снимок ' + ref, () => {
      const data = JSON.parse(checkedBytes('manifests', ref));
      validateManifest(data);
      return { ...data, snapshotId: ref };
    });
  }

  function artifact(ref) {
    return at('Запись ' + ref, () => JSON.parse(checkedBytes('artifacts', ref)));
  }

  function verifySnapshotInputs(baseline, candidate) {
    const files = new Map(candidate.files.map(file => [file.path, file]));
    const original = new Map(baseline.files.map(file => [file.path, file]));
    const removed = new Set(candidate.deleted);
    for (const path of new Set([...original.keys(), ...baseline.deleted, ...files.keys(), ...removed])) {
      if (isProtected(path) && !sameFile(original.get(path), files.get(path))) {
        fail('Изменение требует пересмотра согласованного входа: ' + path);
      }
      if ((original.has(path) || baseline.deleted.includes(path)) && !files.has(path) && !removed.has(path)) {
        fail('Манифест потерял состояние исходного пути: ' + path);
      }
    }
  }

  function writeSnapshot(source, candidate, baseline) {
    validateManifest(candidate);
    const data = {
      files: orderedPaths(candidate.files.map(({ path, hash, mode }) => ({ path, hash, mode }))),
      deleted: [...candidate.deleted].sort(),
      documents,
    };
    if (baseline) verifySnapshotInputs(baseline, data);
    assertSnapshot(source, data, true);
    for (const { path, hash } of data.files) {
      const bytes = readFileSync(projectPath(source, path));
      if (digest(bytes) !== hash) fail('Изменились байты при сохранении снимка: ' + path);
      writeEntry('blobs', bytes);
    }
    assertSnapshot(source, data, true);
    return writeEntry('manifests', Buffer.from(JSON.stringify(data)));
  }

  function validate(state) {
    if (!record(state) || state.version !== version) fail('Несовместимая версия состояния: ' + state?.version);
    if (state.id !== id || state.initiative !== initiative || state.platform !== platform || state.mode !== mode) {
      fail('Параметры сохранённого запуска не совпадают.');
    }
    if (state.bundle !== bundle) fail('Хеш согласованного комплекта не совпадает с сохранённым запуском.');
    verifyBundle();
    if (!phases.has(state.phase) || (state.token !== null && !identifier(state.token)) ||
        (state.phase !== 'selection' && state.token !== null)) fail('Повреждены фаза или токен предложения.');
    const tasks = records(state.tasks, 'задачи');
    const groups = records(state.groups, 'группы');
    const assignments = records(state.assignments, 'назначения');
    if (tasks.size !== planned.size || [...tasks.keys()].some(task => !planned.has(task))) {
      fail('Список задач в состоянии не совпадает с комплектом.');
    }
    if (state.groupId !== null && !groups.has(state.groupId)) fail('Не найдена текущая группа: ' + state.groupId);
    const baseline = manifest(state.baselineId);
    const seenSnapshots = new Set();
    const seenBlobs = new Set();
    const seenArtifacts = new Set();

    function checkSnapshot(ref) {
      if (seenSnapshots.has(ref)) return;
      const snapshot = ref === baseline.snapshotId ? baseline : manifest(ref);
      verifySnapshotInputs(baseline, snapshot);
      for (const { path, hash } of snapshot.files) {
        if (seenBlobs.has(hash)) continue;
        at('Снимок ' + ref + ', файл ' + path, () => checkedBytes('blobs', hash));
        seenBlobs.add(hash);
      }
      seenSnapshots.add(ref);
    }

    function checkArtifact(ref) {
      if (seenArtifacts.has(ref)) return;
      artifact(ref);
      seenArtifacts.add(ref);
    }

    checkSnapshot(state.baselineId);
    for (const group of groups.values()) at('Группа ' + group.id, () => {
      if (!Array.isArray(group.taskIds) || !group.taskIds.length ||
          new Set(group.taskIds).size !== group.taskIds.length || group.taskIds.some(task => !tasks.has(task))) {
        fail('Некорректный выбор задач: ' + JSON.stringify(group.taskIds));
      }
      if (!Array.isArray(group.verification)) fail('Повреждён список проверок группы.');
      for (const proof of group.verification) {
        checkSnapshot(proof?.snapshotId);
        for (const role of ['commands', 'tester', 'evaluator']) {
          if (proof[role] != null) at(role, () => checkArtifact(proof[role]));
        }
      }
    });
    for (const task of tasks.values()) at(task.id, () => {
      if (!statuses.has(task.status)) fail('Неизвестное состояние задачи: ' + task.status);
      if (task.result != null || task.snapshotId != null || ['accepted', 'verified'].includes(task.status)) {
        checkArtifact(task.result);
        checkSnapshot(task.snapshotId);
      }
    });
    for (const assignment of assignments.values()) at('Назначение ' + assignment.id + ', задача ' + assignment.taskId, () => {
      if (!groups.get(assignment.groupId)?.taskIds.includes(assignment.taskId) || !identifier(assignment.callId)) {
        fail('Повреждена связь с задачей, группой или вызовом.');
      }
      checkSnapshot(assignment.inputSnapshotId);
      if (assignment.checkpoint != null) {
        checkArtifact(assignment.checkpoint.artifact);
        checkSnapshot(assignment.checkpoint.snapshotId);
      }
      if (assignment.result != null) checkArtifact(assignment.result);
    });
    if (state.publication !== null) at('Намерение переноса', () => {
      checkSnapshot(state.publication?.snapshotId);
      checkArtifact(state.publication?.intent);
    });
    checkSnapshot(state.snapshotId);
    return state;
  }

  function readState() {
    const path = location('state.json');
    return stat(path) ? JSON.parse(readRegular(path)) : undefined;
  }

  function inRun(action) {
    return at('Запуск ' + id, action);
  }

  function validateSaved(state) {
    return state ? at(state.groupId ? 'Текущая группа ' + state.groupId : 'Состояние', () => validate(state)) : undefined;
  }

  function locked(action) {
    return inRun(() => {
      const path = location('state.lock');
      const release = acquireLocalLock(path, 'Состояние запуска уже открыто для записи: ' + path);
      try { return action(); }
      finally { release(); }
    });
  }

  function initialize() {
    mkdirSync(dirname(location('state.json')), { recursive: true, mode: 0o700 });
    return locked(() => {
      const saved = readState();
      if (saved !== undefined) return validateSaved(saved);
      verifyBundle();
      const workspace = developmentWorkspace(project, plan, platform);
      try {
        const baselineId = writeSnapshot(workspace.directory, workspace.snapshot());
        const state = {
          version, id, initiative, platform, mode, bundle, baselineId, snapshotId: baselineId,
          phase: 'selection', token: null, groupId: null, groups: [], assignments: [],
          tasks: [...planned].map(id => ({ id, status: 'waiting' })), publication: null, failure: null,
        };
        validate(state);
        atomicWrite(location('state.json'), JSON.stringify(state));
        return state;
      } finally { workspace.close(); }
    });
  }

  function load() {
    return inRun(() => validateSaved(readState()));
  }

  function transition(update) {
    return locked(() => {
      const current = validateSaved(readState());
      if (!current) fail('Состояние запуска отсутствует.');
      const draft = structuredClone(current);
      const baseline = manifest(current.baselineId);
      let open = true;
      const writing = action => {
        if (!open) fail('Запись артефактов доступна только во время перехода.');
        return action();
      };
      const transaction = {
        writeSnapshot: (source, snapshot) => writing(() => writeSnapshot(source, snapshot, baseline)),
        writeArtifact: value => writing(() => writeEntry('artifacts', Buffer.from(JSON.stringify(value)))),
      };
      try {
        if (update(draft, transaction)?.then) fail('Переход состояния должен быть синхронным.');
      } finally { open = false; }
      if (draft.baselineId !== current.baselineId) fail('Исходный снимок запуска изменился.');
      const bytes = JSON.stringify(draft);
      const next = validateSaved(JSON.parse(bytes));
      atomicWrite(location('state.json'), bytes);
      return next;
    });
  }

  function materialize(ref) {
    return inRun(() => {
      const snapshot = manifest(ref);
      const directory = mkdtempSync(join(realpathSync(tmpdir()), 'agentharness-snapshot-'));
      const close = () => rmSync(directory, { recursive: true, force: true });
      try {
        const instructions = [];
        for (const { path, hash, mode } of snapshot.files) {
          const bytes = at('Файл ' + path, () => checkedBytes('blobs', hash));
          const target = projectPath(directory, path);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, bytes, { flag: 'wx', mode });
          chmodSync(target, mode);
          if (instructionsPath(path)) instructions.push({ path, hash, text: bytes.toString('utf8') });
        }
        assertSnapshot(directory, snapshot, true);
        return { directory, snapshot, instructions, close };
      } catch (error) {
        close();
        throw error;
      }
    });
  }

  return { initialize, load, transition, manifest, artifact, materialize };
}
