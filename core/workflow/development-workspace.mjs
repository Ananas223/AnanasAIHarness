import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, copyFileSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, renameSync, realpathSync, rmSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest } from './state.mjs';
import { bundleIdentity, projectPath } from './development-plan.mjs';
import { acquireLocalLock } from './local-lock.mjs';

const local = '.agentharness/local/';
const sortPaths = paths => [...paths].sort();

export function fileState(root, path) {
  const file = projectPath(root, path);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Ожидался обычный файл проекта: ' + path);
  return { hash: digest(readFileSync(file)), mode: stat.mode & 0o777 };
}

export function sameFile(left, right) {
  return left?.hash === right?.hash && left?.mode === right?.mode;
}

function trackedPaths(project) {
  const git = (...args) => execFileSync('git', args, {
    cwd: project, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024,
  });
  try {
    if (git('rev-parse', '--is-inside-work-tree').trim() !== 'true' || git('rev-parse', '--show-prefix').trimEnd()) {
      throw new Error('Запустите разработку из корня Git-репозитория');
    }
    return git('ls-files', '-z', '--cached', '--others', '--exclude-standard')
      .split('\0').filter(path => path && !path.toLowerCase().startsWith(local));
  } catch (error) {
    throw new Error('Не удалось получить снимок Git-проекта: ' + error.message);
  }
}

export function instructionsPath(path) {
  return /(?:^|\/)(?:AGENTS(?:\.override)?\.md|CLAUDE\.md)$/i.test(path);
}

export function developmentPathProtection(plan) {
  const protectedPaths = new Set(plan.artifacts.map(file => file.path.toLowerCase()));
  const initiative = plan.directory.toLowerCase();
  return path => {
    const folded = path.toLowerCase();
    return protectedPaths.has(folded) || folded === initiative || folded.startsWith(initiative + '/') ||
      instructionsPath(path) || /^(?:\.agentharness|\.agents|\.codex|\.opencode)(?:\/|$)/i.test(path) ||
      /^opencode\.jsonc?$/i.test(path);
  };
}

function projectFiles(project, platform, additionalPaths = []) {
  const paths = new Set(trackedPaths(project));
  const directories = new Set(['.']);
  for (const path of new Set([...paths, ...additionalPaths])) {
    for (let parent = posix.dirname(path); !directories.has(parent); parent = posix.dirname(parent)) {
      directories.add(parent);
    }
  }
  for (const directory of directories) {
    for (const name of ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md']) {
      const path = posix.join(directory, name);
      if (fileState(project, path)) paths.add(path);
    }
  }
  if (platform === 'opencode') {
    const profiles = ['developer', 'tester', 'evaluator'].map(role => '.opencode/agents/agentharness-flow-' + role + '.md');
    for (const path of [...profiles, 'opencode.json', 'opencode.jsonc']) {
      if (fileState(project, path)) paths.add(path);
    }
  }
  return paths;
}

function copyInput(source, target, path, state) {
  const destination = projectPath(target, path);
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(projectPath(source, path), destination);
  if (process.platform !== 'win32') chmodSync(destination, state.mode);
  if (!sameFile(fileState(target, path), state)) throw new Error('Файл изменился при копировании: ' + path);
}

export function assertSnapshot(root, snapshot, exact = false) {
  const expected = new Set(snapshot.files.map(file => file.path));
  for (const file of snapshot.files) {
    if (!sameFile(file, fileState(root, file.path))) throw new Error('Изменился вход снимка: ' + file.path);
  }
  for (const path of snapshot.deleted) {
    if (fileState(root, path)) throw new Error('Восстановлен удалённый вход снимка: ' + path);
  }
  function inspect(directory, prefix = '') {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      const path = prefix + item.name;
      if (item.isDirectory()) inspect(join(directory, item.name), path + '/');
      else if (!expected.has(path)) throw new Error('Добавлен файл вне снимка: ' + path);
    }
  }
  if (exact) inspect(root);
}

export function verificationCopy(source, snapshot) {
  assertSnapshot(source, snapshot, true);
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'agentharness-verification-'));
  const close = () => rmSync(directory, { recursive: true, force: true });
  try {
    for (const file of snapshot.files) copyInput(source, directory, file.path, file);
    return { directory, close, verify: () => assertSnapshot(directory, snapshot) };
  } catch (error) {
    close();
    throw error;
  }
}

function replaceFile(path, bytes, mode, existed) {
  if (!existed) {
    writeFileSync(path, bytes, { flag: 'wx', mode });
    if (process.platform !== 'win32') chmodSync(path, mode);
    return;
  }
  const staged = join(dirname(path), '.agentharness-' + randomUUID() + '.tmp');
  try {
    writeFileSync(staged, bytes, { flag: 'wx', mode });
    if (process.platform !== 'win32') chmodSync(staged, mode);
    renameSync(staged, path);
  } finally {
    if (lstatSync(staged, { throwIfNoEntry: false })) unlinkSync(staged);
  }
}

function publicationFiles(snapshot) {
  return new Map([
    ...snapshot.deleted.map(path => [path, null]),
    ...snapshot.files.map(({ path, hash, mode }) => [path, { hash, mode }]),
  ]);
}

function publicationManifest(store, state, proof) {
  const snapshot = store.manifest(state.snapshotId);
  const identity = proof?.identity;
  if (proof?.decision?.status !== 'completed' || proof.decision.final !== true ||
      proof.scope?.final !== true || proof.snapshotId !== snapshot.snapshotId ||
      identity?.runId !== state.id || identity.groupId !== state.groupId ||
      identity.bundle !== state.bundle || identity.snapshotId !== snapshot.snapshotId ||
      !isDeepStrictEqual(identity.documents, snapshot.documents) || !proof.tester || !proof.evaluator ||
      ![proof.tester, proof.evaluator].every(ref => isDeepStrictEqual(store.artifact(ref).identity, identity))) {
    throw new Error('Отсутствует успешная итоговая проверка снимка ' + snapshot.snapshotId);
  }
  return snapshot;
}

function publicationStage(project, path, nonce, index) {
  const staged = posix.join(posix.dirname(path), '.agentharness-publication-' + nonce + '-' + index + '.tmp');
  return { staged, target: projectPath(project, staged) };
}

function stagePublicationFile(target, bytes, mode) {
  const fd = openSync(target, 'wx', mode);
  try {
    writeFileSync(fd, bytes);
    if (process.platform !== 'win32') chmodSync(target, mode);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

// The coordinator owns the initiative lock and enters publication after the final group passes.
// This operation owns the worktree lock and records completion before returning.
export function publishDevelopment({ project, plan, store, signal }) {
  const lock = projectPath(project, local + 'development/apply.lock');
  mkdirSync(dirname(lock), { recursive: true });
  const release = acquireLocalLock(lock,
    'Разработка уже запущена для этого рабочего дерева. Если процесс завершился аварийно, проверьте ' + lock);
  try {
    let state = store.load();
    if (!state || !['publication', 'completed'].includes(state.phase) || bundleIdentity(plan) !== state.bundle) {
      throw new Error('Нет запуска на этапе итогового переноса для согласованного комплекта.');
    }
    const { id: runId, groupId, snapshotId, baselineId, bundle } = state;
    const group = state.groups.find(item => item.id === groupId);
    const proof = group?.verification.at(-1);
    const final = publicationManifest(store, state, proof);
    const before = publicationFiles(store.manifest(baselineId));
    const after = publicationFiles(final);
    const paths = sortPaths(new Set([...before.keys(), ...after.keys()]));
    const isProtected = developmentPathProtection(plan);
    const updates = [];
    for (const path of paths) {
      const original = before.get(path) ?? null;
      const result = after.get(path) ?? null;
      if (sameFile(original, result)) continue;
      if (isProtected(path)) throw new Error('Изменился согласованный вход: ' + path);
      updates.push({ path, before: original, after: result });
    }
    const intentData = { runId, groupId, bundle, baselineId, snapshotId, tester: proof.tester,
      evaluator: proof.evaluator, updates };
    const saved = state.publication;
    const intent = saved ? store.artifact(saved.intent) : { ...intentData, nonce: randomUUID() };
    if (!intent || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(intent.nonce) ||
        !isDeepStrictEqual(intent, { ...intentData, nonce: intent.nonce }) ||
        (saved && saved.snapshotId !== snapshotId)) {
      throw new Error('Намерение переноса не совпадает с итоговой проверкой снимка ' + snapshotId);
    }
    if (state.phase === 'completed') {
      if (saved?.completed !== true) throw new Error('Отсутствует запись о завершении переноса ' + snapshotId);
      return { runId, groupId, snapshotId, paths: updates.map(update => update.path), written: [] };
    }
    if (saved?.completed) throw new Error('Запись о завершении переноса не соответствует фазе ' + snapshotId);

    function remaining(recovering) {
      const pending = [];
      const stagedPaths = new Set();
      const changed = new Map(updates.map(update => [update.path, update]));
      for (const path of paths) {
        const actual = fileState(project, path);
        const update = changed.get(path);
        if (!update) {
          if (!sameFile(actual, before.get(path) ?? null)) throw new Error('Изменился неизменяемый вход переноса: ' + path);
          continue;
        }
        if (recovering && sameFile(actual, update.after)) continue;
        if (!sameFile(actual, update.before)) throw new Error('Конфликт с текущим состоянием пути при переносе: ' + path);
        pending.push(update);
      }
      for (const [index, update] of updates.entries()) {
        if (!update.after) continue;
        const { staged, target } = publicationStage(project, update.path, intent.nonce, index);
        const entry = lstatSync(target, { throwIfNoEntry: false });
        if (!entry) continue;
        if (!recovering || !pending.includes(update) || before.has(staged) || after.has(staged) ||
            !entry.isFile() || entry.nlink !== 1) {
          throw new Error('Неизвестное состояние временного пути переноса: ' + staged);
        }
        stagedPaths.add(staged);
      }
      for (const path of projectFiles(project, state.platform, paths)) {
        if (!before.has(path) && !after.has(path) && !stagedPaths.has(path) && fileState(project, path)) {
          throw new Error('Добавлен новый вход проекта при переносе: ' + path);
        }
      }
      return pending;
    }

    function transition(update) {
      state = store.transition((draft, tx) => {
        if (draft.phase !== 'publication' || draft.groupId !== groupId || draft.snapshotId !== snapshotId ||
            !isDeepStrictEqual(draft.publication, state.publication) ||
            !isDeepStrictEqual(draft.groups.find(item => item.id === groupId)?.verification.at(-1), proof)) {
          throw new Error('Состояние итогового переноса изменилось: ' + snapshotId);
        }
        update(draft, tx);
      });
    }

    signal?.throwIfAborted();
    remaining(Boolean(saved));
    if (!saved) {
      transition((draft, tx) => {
        draft.publication = { snapshotId, intent: tx.writeArtifact(intent) };
      });
    }
    const pending = remaining(true);
    const pendingSet = new Set(pending);
    const bytes = new Map();
    if (pending.some(update => update.after)) {
      const copy = store.materialize(snapshotId);
      try {
        for (const { path, after } of pending) {
          if (!after) continue;
          const contents = readFileSync(projectPath(copy.directory, path));
          if (digest(contents) !== after.hash) throw new Error('Изменились байты проверенного снимка: ' + path);
          bytes.set(path, contents);
        }
      } finally { copy.close(); }
    }

    remaining(true);
    const written = [];
    for (const [index, update] of updates.entries()) {
      if (!pendingSet.has(update)) continue;
      signal?.throwIfAborted();
      const { path, before: original, after: result } = update;
      const target = projectPath(project, path);
      function verifyOriginal() {
        if (!sameFile(fileState(project, path), original)) {
          throw new Error('Изменился путь непосредственно перед переносом: ' + path);
        }
      }
      verifyOriginal();
      if (result) {
        mkdirSync(dirname(target), { recursive: true });
        const { staged, target: temporary } = publicationStage(project, path, intent.nonce, index);
        const prior = lstatSync(temporary, { throwIfNoEntry: false });
        if (prior) {
          if (!prior.isFile() || prior.nlink !== 1 || before.has(staged) || after.has(staged)) {
            throw new Error('Небезопасный временный путь переноса: ' + staged);
          }
          unlinkSync(temporary);
        }
        stagePublicationFile(temporary, bytes.get(path), result.mode);
        verifyOriginal();
        renameSync(temporary, target);
      } else unlinkSync(target);
      written.push(path);
    }
    signal?.throwIfAborted();
    const missing = remaining(true);
    if (missing.length) throw new Error('Перенос не завершён для путей: ' + missing.map(update => update.path).join(', '));
    assertSnapshot(project, final);
    transition(draft => {
      draft.phase = 'completed';
      draft.publication.completed = true;
      draft.failure = null;
    });
    return { runId, groupId, snapshotId, paths: updates.map(update => update.path), written };
  } finally { release(); }
}

export function developmentWorkspace(project, plan, platform) {
  const baseline = new Map();
  const edited = new Map();
  const instructions = [];
  const paths = new Set([...projectFiles(project, platform), ...plan.artifacts.map(file => file.path)]);
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'agentharness-development-'));
  const close = () => rmSync(directory, { recursive: true, force: true });
  const isProtected = developmentPathProtection(plan);

  try {
    const names = new Set();
    for (const path of sortPaths(paths)) {
      const state = fileState(project, path);
      baseline.set(path, state);
      if (!state) continue;
      const key = process.platform === 'win32' ? path.toLowerCase() : path;
      if (names.has(key)) throw new Error('Неоднозначный путь Git-проекта: ' + path);
      names.add(key);
      copyInput(project, directory, path, state);
      if (instructionsPath(path)) instructions.push({ path, hash: state.hash, text: readFileSync(projectPath(directory, path), 'utf8') });
    }
    for (const artifact of plan.artifacts) {
      if (baseline.get(artifact.path)?.hash !== artifact.hash) {
        throw new Error('Документ изменился при подготовке запуска: ' + artifact.path);
      }
    }
  } catch (error) {
    close();
    throw error;
  }

  function verifyInputs() {
    for (const [path, original] of baseline) {
      if (isProtected(path) && (!sameFile(fileState(project, path), original) || !sameFile(fileState(directory, path), original))) {
        throw new Error('Изменился согласованный вход или параметры проекта: ' + path);
      }
    }
    const added = [...projectFiles(project, platform)].find(path => isProtected(path) && !baseline.has(path) && fileState(project, path));
    if (added) throw new Error('Добавлен новый вход или параметры проекта: ' + added);
  }

  function apply(changes) {
    const selected = new Set();
    const changed = [];
    for (const { path, content } of changes) {
      const key = path.toLowerCase();
      const target = projectPath(directory, path);
      if (selected.has(key)) throw new Error('Путь повторяется в результате задачи: ' + path);
      selected.add(key);
      if (isProtected(path)) throw new Error('Изменение требует пересмотра согласованного входа: ' + path);
      const known = baseline.has(path) || edited.has(path);
      const original = fileState(directory, path);
      if (!known && (original || fileState(project, path))) throw new Error('Путь конфликтует с существующим файлом: ' + path);
      if (content === null && !original) throw new Error('Файл для удаления отсутствует: ' + path);
      if (content !== null && Buffer.from(content, 'utf8').toString('utf8') !== content) {
        throw new Error('Файл содержит некорректный текст UTF-8: ' + path);
      }
      if (content === null) unlinkSync(target);
      else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
      }
      const next = fileState(directory, path);
      if (!sameFile(original, next)) {
        edited.set(path, next);
        changed.push(path);
      }
    }
    return changed;
  }

  function snapshot() {
    const files = [];
    const deleted = [];
    for (const path of sortPaths(new Set([...baseline.keys(), ...edited.keys()]))) {
      const state = edited.has(path) ? edited.get(path) : baseline.get(path);
      if (state) files.push({ path, ...state });
      else deleted.push(path);
    }
    const documents = plan.artifacts.map(({ path, revision, hash }) => ({ path, revision, hash }));
    documents.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const manifest = { files, deleted, documents };
    const result = { ...manifest, snapshotId: digest(JSON.stringify(manifest)) };
    assertSnapshot(directory, result, true);
    return result;
  }

  function verifyProject() {
    const current = projectFiles(project, platform);
    for (const path of new Set([...baseline.keys(), ...current, ...edited.keys()])) {
      if (!sameFile(baseline.get(path), fileState(project, path))) {
        throw new Error('Конфликт с текущими изменениями пользователя: ' + path);
      }
    }
  }

  function publish(expected = snapshot(), beforeWrite = () => {}) {
    verifyInputs();
    assertSnapshot(directory, expected, true);
    verifyProject();
    const updates = [];
    for (const [path, result] of edited) {
      const original = baseline.get(path) ?? null;
      if (sameFile(result, original)) continue;
      const source = projectPath(directory, path);
      const target = projectPath(project, path);
      const bytes = result && readFileSync(source);
      const prior = original && readFileSync(target);
      if ((result && digest(bytes) !== result.hash) || (original && digest(prior) !== original.hash)) {
        throw new Error('Изменились байты перед переносом: ' + path);
      }
      updates.push({ path, target, original, result, bytes, prior });
    }

    beforeWrite(updates.map(({ path, original, result }) => ({ path, before: original, after: result })));
    verifyProject();
    const written = [];
    const created = new Set();
    try {
      for (const update of updates) {
        const { target, original, result, bytes, path } = update;
        if (!sameFile(original, fileState(project, path))) throw new Error('Конфликт с текущими изменениями пользователя: ' + path);
        let parent = dirname(target);
        while (!lstatSync(parent, { throwIfNoEntry: false })) {
          created.add(parent);
          parent = dirname(parent);
        }
        mkdirSync(dirname(target), { recursive: true });
        if (result) replaceFile(target, bytes, result.mode, Boolean(original));
        else unlinkSync(target);
        written.push(update);
      }
      assertSnapshot(project, expected);
      for (const path of projectFiles(project, platform)) {
        if (!baseline.has(path) && !edited.has(path) && fileState(project, path)) {
          throw new Error('Добавлен вход во время переноса: ' + path);
        }
      }
    } catch (error) {
      const restore = [];
      for (const { path, target, original, result, prior } of written.reverse()) {
        try {
          if (!sameFile(fileState(project, path), result)) {
            if (!sameFile(fileState(project, path), original)) restore.push(path);
          } else if (original) {
            replaceFile(target, prior, original.mode, Boolean(result));
          } else if (result) unlinkSync(target);
        } catch { restore.push(path); }
      }
      for (const path of [...created].sort((a, b) => b.length - a.length)) {
        try { rmdirSync(path); } catch { /* Leave non-empty directories in place. */ }
      }
      if (restore.length) throw new Error(error.message + '. Проверьте незавершённый перенос: ' + restore.join(', '));
      throw error;
    }
    return updates.map(update => update.path);
  }

  return { directory, instructions, verifyInputs, apply, snapshot, verifyProject, publish, close };
}
