import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { inspectHandoff, readDocument, review } from './handoff.mjs';
import { digest } from './state.mjs';

const handoffNames = ['requirements.md', 'architecture.md', 'implementation-plan.md'];
const noIssues = /^(?:none|closed|resolved|нет|отсутствуют|закрыты)(?:[.!]|$)/i;

export function projectPath(root, path) {
  const parts = path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /^\.git$/i.test(part) ||
      /[<>:"\\|?*\p{Cc}]|[. ]$/u.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error('Недопустимый путь проекта: ' + path);
  }
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const entry = lstatSync(current, { throwIfNoEntry: false });
    if (!entry) continue;
    if (entry.isSymbolicLink() || (index < parts.length - 1 && !entry.isDirectory())) {
      throw new Error('Небезопасный путь проекта: ' + path);
    }
    if (process.platform === 'win32' && basename(realpathSync(current)).toLowerCase() !== part.toLowerCase()) {
      throw new Error('Неоднозначный путь проекта: ' + path);
    }
  }
  return current;
}

function artifact(root, path) {
  const location = projectPath(root, path);
  if (!lstatSync(location, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Отсутствует документ: ' + path + '. Проверьте комплект на этапе Architect.');
  }
  const bytes = readFileSync(location);
  const text = bytes.toString('utf8');
  const metadata = review(readDocument(text), path);
  return { path, text, revision: metadata.revision, hash: digest(bytes) };
}

function blockers(lines) {
  let issues = false;
  for (const line of lines) {
    const explicit = /^- Blocking issues:\s*(.*)$/i.exec(line);
    if (explicit && !noIssues.test(explicit[1])) return line;
    if (/^#{1,2}\s/.test(line)) {
      issues = /^##\s+(?:blocking issues?|open questions?|блокирующие вопросы|открытые вопросы?)\s*$/i.test(line);
    } else if (issues && line.trim() && !noIssues.test(line.trim().replace(/^[-*]\s+/, ''))) {
      return line.trim();
    }
  }
}

function checks(lines, label, owner) {
  const prefix = '- ' + label + ': ';
  return lines.filter(line => line.startsWith(prefix)).map(line => {
    let args;
    try { args = JSON.parse(line.slice(prefix.length)); } catch { /* Report the source below. */ }
    if (!Array.isArray(args) || !args.length || !args[0] ||
        args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
      throw new Error(owner + ': ' + label + ' ожидает JSON-массив программы и аргументов.');
    }
    return args;
  });
}

export function developmentPlan(project, initiative, state) {
  const directory = 'docs/agentharness/' + initiative;
  if (state.phase !== 'ready' || state.mode !== 'Standard') {
    throw new Error(directory + ': разработке нужен согласованный комплект Standard. Завершите этап Architect.');
  }
  const artifacts = handoffNames.map(name => artifact(project, directory + '/' + name));
  const content = Object.fromEntries(artifacts.map(file => [posix.basename(file.path), file.text]));
  const { tasks, uncovered } = inspectHandoff(content);
  if (uncovered.length) {
    throw new Error(directory + '/implementation-plan.md: нет задач для ' + uncovered.join(', ') + '. Вернитесь к Architect.');
  }

  const paths = new Set(artifacts.map(file => file.path));
  function addDecision(path) {
    if (paths.has(path)) return;
    if (!path.startsWith(directory + '/')) {
      throw new Error(path + ': обязательный ADR должен находиться в папке инициативы.');
    }
    const decision = artifact(project, path);
    const metadata = review(readDocument(decision.text), path);
    if (metadata.get('Requirements revision') !== artifacts[0].revision) {
      throw new Error(path + ': редакция требований не совпадает. Вернитесь к Architect.');
    }
    paths.add(path);
    artifacts.push(decision);
  }
  for (const name of Object.keys(state.documents).filter(name => /^ADR-\d{3,}\.md$/.test(name))) {
    addDecision(directory + '/' + name);
  }
  for (const file of artifacts) {
    const lines = readDocument(file.text);
    const issue = blockers(lines);
    if (issue) throw new Error(file.path + ': открытый блокирующий вопрос «' + issue + '». Вернитесь к Architect.');
    for (const match of lines.join('\n').matchAll(/\]\(<?([^\s)>#]*ADR-\d{3,}\.md)(?:#[^\s)>]*)?>?\)/gi)) {
      if (/^(?:[a-z][a-z+.-]*:|\/)/i.test(match[1])) {
        throw new Error(file.path + ': обязательный ADR должен иметь локальную ссылку: ' + match[1]);
      }
      addDecision(posix.normalize(posix.join(posix.dirname(file.path), match[1])));
    }
  }

  return {
    directory, artifacts,
    tasks: tasks.map(task => ({ ...task, checks: checks(task.content.split('\n'), 'Check command', task.id) })),
    checks: checks(readDocument(content['implementation-plan.md']), 'Integration check command', directory + '/implementation-plan.md'),
  };
}
