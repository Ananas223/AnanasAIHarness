import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const requirementId = /^(?:FR|NFR|CON)-\d{3,}$/;
const taskId = /^TASK-\d{3,}$/;

export function readDocument(text) {
  const content = text.replace(/^\uFEFF/, '');
  const lines = [];
  let fence = '';
  for (const line of content.split(/\r?\n/)) {
    const marker = /^\s{0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
    } else if (marker) {
      fence = marker[1];
    } else {
      lines.push(line);
    }
  }
  return lines;
}

function field(lines, key, at) {
  const prefix = '- ' + key + ': ';
  const values = lines.filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length).trim());
  if (values.length !== 1 || !values[0]) throw new Error(at + ': expected one ' + key);
  return values[0];
}

function header(lines) {
  const end = lines.findIndex(line => /^#{2,6}\s/.test(line));
  return end < 0 ? lines : lines.slice(0, end);
}

export function review(lines, name) {
  const fields = header(lines);
  const get = key => field(fields, key, name);
  const revision = get('Revision');
  if (!/^[1-9]\d*$/.test(revision)) throw new Error(name + ': invalid Revision');
  if (get('Status') !== 'approved' || get('Approval').toLowerCase() === 'pending') {
    throw new Error(name + ': not approved for handoff');
  }
  return { get, revision };
}

function blocks(lines, pattern, name) {
  const results = new Map();
  let block;
  for (const line of lines) {
    if (/^#{1,3}\s/.test(line)) {
      block = undefined;
      const match = /^### ([^\s]+) — (.+)$/.exec(line);
      if (match && pattern.test(match[1])) {
        const id = match[1];
        if (results.has(id)) throw new Error(name + ': duplicate ' + id);
        block = [];
        results.set(id, block);
      }
    } else if (block) {
      block.push(line);
    }
  }
  if (!results.size) throw new Error(name + ': no recognized IDs');
  return results;
}

function list(value, pattern, at) {
  const ids = value.split(',').map(id => id.trim());
  if (!ids.every(id => pattern.test(id)) || new Set(ids).size !== ids.length) {
    throw new Error(at + ': invalid or repeated ID in ' + value);
  }
  return ids;
}

function inspectTasks(plan, requirements, quick) {
  const tasks = blocks(plan, taskId, quick ? 'requirements.md' : 'implementation-plan.md');
  if (quick && tasks.size !== 1) throw new Error('Quick handoff requires exactly one task');
  const graph = new Map();
  const covered = new Set();
  for (const [id, content] of tasks) {
    const required = list(field(content, 'Requirements', id), requirementId, id);
    for (const req of required) {
      if (!requirements.has(req)) throw new Error(id + ': unknown requirement ' + req);
      covered.add(req);
    }
    const raw = field(content, 'Depends on', id);
    const deps = raw === 'none' ? [] : list(raw, taskId, id);
    for (const dep of deps) {
      if (!tasks.has(dep)) throw new Error(id + ': unknown dependency ' + dep);
    }
    graph.set(id, { id, requirements: required, dependencies: deps, content: content.join('\n').trim() });
  }
  const resolved = new Set();
  while (resolved.size < tasks.size) {
    const ready = [...graph.values()].filter(task =>
      !resolved.has(task.id) && task.dependencies.every(dep => resolved.has(dep)));
    if (!ready.length) {
      const pending = [...tasks.keys()].filter(id => !resolved.has(id));
      throw new Error('Cyclic task dependencies block: ' + pending.join(', '));
    }
    for (const { id } of ready) resolved.add(id);
  }
  return {
    tasks: [...resolved].map(id => graph.get(id)),
    uncovered: [...requirements.keys()].filter(id => !covered.has(id)),
  };
}

export function validateHandoff(dir) {
  const names = ['requirements.md', 'architecture.md', 'implementation-plan.md'];
  return validateDocuments(Object.fromEntries(names.filter(name => existsSync(join(dir, name)))
    .map(name => [name, readFileSync(join(dir, name), 'utf8')])));
}

export function validateRequirements(text) {
  return blocks(readDocument(text), requirementId, 'requirements.md');
}

export function validateDocuments(documents) {
  return inspectHandoff(documents).uncovered;
}

export function blockingIssue(lines) {
  const closed = /^(?:none|closed|resolved|нет|отсутствуют|закрыты)(?:[.!]|$)/i;
  let issues = false;
  for (const line of lines) {
    const explicit = /^- Blocking issues:\s*(.*)$/i.exec(line);
    if (explicit && !closed.test(explicit[1])) return line;
    if (/^#{1,2}\s/.test(line)) {
      issues = /^##\s+(?:blocking issues?|open questions?|блокирующие вопросы|открытые вопросы?)\s*$/i.test(line);
    } else if (issues && line.trim() && !closed.test(line.trim().replace(/^[-*]\s+/, ''))) {
      return line.trim();
    }
  }
}

export function inspectHandoff(documents) {
  function read(name) {
    if (!(name in documents)) throw new Error('Missing ' + name);
    return readDocument(documents[name]);
  }
  const requirements = read('requirements.md');
  const base = review(requirements, 'requirements.md');
  const mode = base.get('Mode');
  if (!['Quick', 'Standard', 'Full'].includes(mode)) throw new Error('Invalid Mode');
  const ids = validateRequirements(documents['requirements.md']);
  if (header(requirements).some(line => line.startsWith('- Architecture:'))) {
    if (mode !== 'Quick' || base.get('Architecture') !== 'skipped') {
      throw new Error('Architecture may be skipped only in Quick');
    }
    for (const name of ['architecture.md', 'implementation-plan.md']) {
      if (name in documents && header(read(name)).includes('- Status: approved')) {
        throw new Error('Quick skip conflicts with approved ' + name);
      }
    }
    return { mode, ...inspectTasks(requirements, ids, true) };
  }

  const architecture = review(read('architecture.md'), 'architecture.md');
  const planLines = read('implementation-plan.md');
  const plan = review(planLines, 'implementation-plan.md');
  if (architecture.get('Requirements revision') !== base.revision ||
      plan.get('Requirements revision') !== base.revision ||
      plan.get('Architecture revision') !== architecture.revision) {
    throw new Error('Document revisions do not match');
  }
  return { mode, ...inspectTasks(planLines, ids, false) };
}
