import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digest, renderDocuments, validDocument } from './state.mjs';

function stat(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function file(path) {
  const entry = stat(path);
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error('Ожидался обычный файл: ' + path);
  return readFileSync(path, 'utf8');
}

function ensureDirectory(root, parts) {
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    const entry = stat(path);
    if (!entry) mkdirSync(path);
    else if (!entry.isDirectory()) throw new Error('Ожидался обычный каталог: ' + path);
  }
  return path;
}

function atomic(path, text) {
  const temp = join(dirname(path), '.agentharness-' + randomUUID() + '.tmp');
  try {
    writeFileSync(temp, text, { flag: 'wx' });
    renameSync(temp, path);
  } finally {
    if (stat(temp)) unlinkSync(temp);
  }
}

export function workflowStore(project, initiative) {
  const dir = ensureDirectory(project, ['docs', 'agentharness', initiative]);
  const local = ensureDirectory(project, ['.agentharness', 'local']);
  const path = join(local, initiative + '.json');
  const lock = join(local, initiative + '.lock');
  let handle;
  try {
    handle = openSync(lock, 'wx');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('Инициатива уже открыта. Если прошлый процесс завершился аварийно, проверьте его и удалите ' + lock);
  }

  function location(name) {
    if (!validDocument(name)) throw new Error('Недопустимое имя документа: ' + name);
    return join(dir, name);
  }

  function save(state) {
    atomic(path, JSON.stringify(state, null, 2) + '\n');
  }

  function apply(next, previous) {
    for (const [name, text] of Object.entries(renderDocuments(next))) {
      const target = location(name);
      const current = file(target);
      if (current === text) continue;
      if ((current === undefined ? null : digest(current)) !== (previous[name] ?? null)) {
        throw new Error('Файл изменён вне AnanasAIHarness: ' + target);
      }
      atomic(target, text);
    }
  }

  function verify(state) {
    for (const [name, text] of Object.entries(renderDocuments(state))) {
      if (file(location(name)) !== text) {
        throw new Error('Файл изменён вне AnanasAIHarness: ' + location(name));
      }
    }
  }

  function load() {
    const text = file(path);
    if (text === undefined) {
      if (readdirSync(dir).some(validDocument)) {
        throw new Error('Для первого запуска выберите новую инициативу. Документы уже существуют: ' + dir);
      }
      return;
    }
    const state = JSON.parse(text);
    if (state.initiative !== initiative) throw new Error('Не совпадает инициатива в локальном состоянии.');
    if (state.pending) {
      apply(state, state.pending);
      delete state.pending;
      save(state);
    }
    verify(state);
    return state;
  }

  function commit(next, prior) {
    const before = prior ? renderDocuments(prior) : {};
    if (prior) verify(prior);
    const after = renderDocuments(next);
    for (const name of Object.keys(after)) {
      if (!Object.hasOwn(before, name) && stat(location(name))) {
        throw new Error('Документ уже существует: ' + location(name));
      }
    }
    const previous = Object.fromEntries(Object.entries(before).map(([name, text]) => [name, digest(text)]));
    save({ ...next, pending: previous });
    apply(next, previous);
    save(next);
  }

  return { dir, load, commit, verify, close() {
    closeSync(handle);
    unlinkSync(lock);
  } };
}
