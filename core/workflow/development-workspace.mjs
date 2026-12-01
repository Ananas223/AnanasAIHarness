import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync,
  realpathSync, rmSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { digest } from './state.mjs';
import { projectPath } from './development-plan.mjs';

const local = '.agentharness/local/';

function fileState(root, path) {
  const file = projectPath(root, path);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Ожидался обычный файл проекта: ' + path);
  return { hash: digest(readFileSync(file)), mode: stat.mode & 0o777 };
}

function same(left, right) {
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
    return [...new Set(git('ls-files', '-z', '--cached', '--others', '--exclude-standard')
      .split('\0').filter(path => path && !path.toLowerCase().startsWith(local)))];
  } catch (error) {
    throw new Error('Не удалось получить снимок Git-проекта: ' + error.message);
  }
}

function instructionsPath(path) {
  return /(?:^|\/)(?:AGENTS(?:\.override)?\.md|CLAUDE\.md)$/i.test(path);
}

function projectFiles(project, platform) {
  const paths = new Set(trackedPaths(project));
  const directories = new Set(['.']);
  for (const path of paths) {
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
    for (const path of ['.opencode/agents/agentharness-flow-developer.md', 'opencode.json', 'opencode.jsonc']) {
      if (fileState(project, path)) paths.add(path);
    }
  }
  return paths;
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

export function developmentWorkspace(project, plan, platform) {
  const baseline = new Map();
  const edited = new Map();
  const instructions = [];
  const protectedPaths = new Set(plan.artifacts.map(file => file.path.toLowerCase()));
  const paths = new Set([...projectFiles(project, platform), ...plan.artifacts.map(file => file.path)]);
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'agentharness-development-'));

  function isProtected(path) {
    const folded = path.toLowerCase();
    return protectedPaths.has(folded) || folded.startsWith(plan.directory.toLowerCase() + '/') ||
      instructionsPath(path) || /^(?:\.agentharness|\.agents|\.codex|\.opencode)(?:\/|$)/i.test(path) ||
      /^opencode\.jsonc?$/i.test(path);
  }

  try {
    const names = new Set();
    for (const path of paths) {
      const state = fileState(project, path);
      if (!state) continue;
      const key = process.platform === 'win32' ? path.toLowerCase() : path;
      if (names.has(key)) throw new Error('Неоднозначный путь Git-проекта: ' + path);
      names.add(key);
      baseline.set(path, state);
      const target = projectPath(directory, path);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(projectPath(project, path), target);
      if (!same(state, fileState(directory, path))) throw new Error('Файл изменился при копировании: ' + path);
      if (instructionsPath(path)) instructions.push({ path, hash: state.hash, text: readFileSync(target, 'utf8') });
    }
    for (const artifact of plan.artifacts) {
      if (baseline.get(artifact.path)?.hash !== artifact.hash) {
        throw new Error('Документ изменился при подготовке запуска: ' + artifact.path);
      }
    }
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }

  function verifyInputs() {
    for (const [path, original] of baseline) {
      if (isProtected(path)) {
        if (!same(fileState(project, path), original) || !same(fileState(directory, path), original)) {
          throw new Error('Изменился согласованный вход или параметры проекта: ' + path);
        }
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
      if (!same(original, next)) {
        edited.set(path, next);
        changed.push(path);
      }
    }
    return changed;
  }

  function publish() {
    verifyInputs();
    const updates = [];
    for (const [path, result] of edited) {
      const original = baseline.get(path) ?? null;
      if (same(result, original)) continue;
      if (!same(result, fileState(directory, path))) throw new Error('Проверка изменила файл: ' + path);
      if (!same(original, fileState(project, path))) throw new Error('Конфликт с текущими изменениями пользователя: ' + path);
      const source = projectPath(directory, path);
      const target = projectPath(project, path);
      updates.push({ path, target, original, result, bytes: result && readFileSync(source), prior: original && readFileSync(target) });
    }

    const written = [];
    const created = new Set();
    try {
      for (const update of updates) {
        const { target, original, result, bytes, path } = update;
        if (!same(original, fileState(project, path))) throw new Error('Конфликт с текущими изменениями пользователя: ' + path);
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
    } catch (error) {
      const restore = [];
      for (const { path, target, original, result, prior } of written.reverse()) {
        try {
          if (!same(fileState(project, path), result)) {
            if (!same(fileState(project, path), original)) restore.push(path);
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

  return { directory, instructions, verifyInputs, apply, publish, close() { rmSync(directory, { recursive: true, force: true }); } };
}
