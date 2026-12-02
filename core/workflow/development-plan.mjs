import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { inspectHandoff, readDocument, review, validateRequirements } from './handoff.mjs';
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

function artifact(root, path, candidate) {
  const location = projectPath(root, path);
  const proposed = candidate?.[posix.basename(path)];
  if (proposed === undefined && !lstatSync(location, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Отсутствует документ: ' + path + '. Проверьте комплект на этапе Architect.');
  }
  const bytes = proposed === undefined ? readFileSync(location) : Buffer.from(proposed);
  const text = bytes.toString('utf8');
  return { path, text, revision: review(readDocument(text), path).revision, hash: digest(bytes) };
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

function checks(lines, label, at) {
  const prefix = '- ' + label + ': ';
  return lines.filter(line => line.startsWith(prefix)).map(line => {
    let args;
    try { args = JSON.parse(line.slice(prefix.length)); } catch { /* Report the source below. */ }
    if (!Array.isArray(args) || !args.length || !args[0] ||
        args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
      throw new Error(at + ': ' + label + ' ожидает JSON-массив программы и аргументов.');
    }
    return args;
  });
}

function entries(commands, group, owner, lines) {
  const prefix = owner === 'developer' ? 'Check' : 'Integration check';
  const method = lines.find(line => line.startsWith('- ' + prefix + ' method: '))?.split(': ').at(-1);
  const expected = lines.find(line => line.startsWith('- ' + prefix + ' expected: '))?.slice(prefix.length + 13);
  const description = lines.join('\n');
  const requiresExecution = method === 'run' || (method !== 'read' &&
    /\b(?:run|execute|refresh|restart|install|runtime|tests?)\b|запусти|запуск|выполни|прогон|перезапуск|установк/iu.test(description));
  return (commands.length ? commands : [null]).map((argv, index) => ({
    id: group + ':check:' + (index + 1), group, owner, argv, mandatory: true,
    method: argv || requiresExecution ? 'run' : 'read', expected: expected || description,
  }));
}

export function bundleIdentity(plan) {
  return digest(JSON.stringify(plan.artifacts.map(({ path, hash }) => [path, hash]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
}

export function developmentPlan(project, initiative, state, candidate) {
  const directory = 'docs/agentharness/' + initiative;
  if (state.phase !== 'ready' || state.mode !== 'Standard') {
    throw new Error(directory + ': разработке нужен согласованный комплект Standard. Завершите этап Architect.');
  }
  const artifacts = handoffNames.map(name => artifact(project, directory + '/' + name, candidate));
  const content = Object.fromEntries(artifacts.map(file => [posix.basename(file.path), file.text]));
  const { mode, tasks, uncovered } = inspectHandoff(content);
  if (mode !== 'Standard') throw new Error(directory + '/requirements.md: требуется режим Standard.');
  if (uncovered.length) {
    throw new Error(directory + '/implementation-plan.md: нет задач для ' + uncovered.join(', ') + '. Вернитесь к Architect.');
  }

  const paths = new Set(artifacts.map(file => file.path));
  function addDecision(path) {
    if (paths.has(path)) return;
    if (posix.dirname(path) !== directory) {
      throw new Error(path + ': обязательный ADR должен находиться в папке инициативы.');
    }
    const decision = artifact(project, path, candidate);
    const metadata = review(readDocument(decision.text), path);
    if (metadata.get('Requirements revision') !== artifacts[0].revision) {
      throw new Error(path + ': редакция требований не совпадает. Вернитесь к Architect.');
    }
    paths.add(path);
    artifacts.push(decision);
  }
  for (const [name, document] of Object.entries(state.documents)) {
    if (/^ADR-\d{3,}\.md$/.test(name) && document.status !== 'stale') addDecision(directory + '/' + name);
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

  const implementation = readDocument(content['implementation-plan.md']);
  const readiness = implementation.filter(line => !line.startsWith('### '));
  const integration = checks(implementation, 'Integration check command', directory + '/implementation-plan.md');
  const planned = tasks.map(task => {
    const lines = task.content.split('\n');
    const commands = checks(lines, 'Check command', task.id);
    return { ...task, checks: commands, verification: entries(commands, task.id, 'developer', lines) };
  });
  const criteria = [...validateRequirements(content['requirements.md'])].map(([id, lines]) => ({
    id, text: lines.join('\n').trim(),
    mandatory: !lines.some(line => /^-\s+(?:\*\*)?(?:Priority|Приоритет)(?:\*\*)?\s*(?:[:—-]\s*)?(?:Should|Could|Won't|Optional)\b/i.test(line)),
  }));
  return {
    directory, artifacts, criteria, tasks: planned, checks: integration,
    integration: entries(integration, 'integration', 'tester', readiness.filter(line => /integration check|общая проверка/iu.test(line))),
  };
}
