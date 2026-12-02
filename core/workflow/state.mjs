import { createHash } from 'node:crypto';
import { blockingIssue, readDocument, validateDocuments, validateRequirements } from './handoff.mjs';

export const requirements = 'requirements.md';
export const architecture = 'architecture.md';
export const plan = 'implementation-plan.md';
export const modes = ['Quick', 'Standard', 'Full'];
export const digest = text => createHash('sha256').update(text).digest('hex');
const titles = {
  [requirements]: 'Требования',
  [architecture]: 'Архитектура',
  [plan]: 'План реализации',
};
const adrName = /^ADR-\d{3,}\.md$/;
export const validDocument = name => Object.hasOwn(titles, name) || adrName.test(name);
const architectureDocument = name => name === architecture || adrName.test(name);
const activeArchitecture = state => Object.keys(state.documents).filter(name =>
  architectureDocument(name) && state.documents[name].status !== 'stale').sort();
const planningInputs = state => digest(JSON.stringify([requirements, ...activeArchitecture(state)]
  .map(name => [name, state.documents[name]])));

export function initialState(initiative, platform, mode) {
  return {
    initiative, platform, mode, phase: 'requirements', documents: {},
    review: false, skipArchitecture: false, startArchitect: false, history: [],
  };
}

export function parseReply(raw) {
  const text = raw.trim().replace(/^\x60\x60\x60(?:json)?\s*([\s\S]+?)\s*\x60\x60\x60$/i, '$1');
  let reply;
  try {
    reply = JSON.parse(text);
  } catch {
    throw new Error('Ответ роли не соответствует формату JSON. Повторите ход.');
  }
  if (!reply || typeof reply.message !== 'string' || !reply.message.trim() ||
      !Array.isArray(reply.documents) || typeof reply.review !== 'boolean' ||
      typeof reply.skipArchitecture !== 'boolean') {
    throw new Error('Ответ роли неполный. Повторите ход.');
  }
  return reply;
}

export function acceptReply(state, prompt, reply) {
  const next = structuredClone(state);
  const allowed = state.phase === 'requirements'
    ? name => name === requirements
    : state.phase === 'architect' ? architectureDocument : name => state.phase === 'planner' && name === plan;
  const changes = new Set();
  for (const entry of reply.documents) {
    if (!entry || typeof entry.name !== 'string' || !allowed(entry.name) ||
        changes.has(entry.name) || typeof entry.body !== 'string' || !entry.body.trim()) {
      const expected = state.phase === 'architect' ? 'architecture.md и ADR' :
        state.phase === 'requirements' ? requirements : plan;
      throw new Error('Ответ содержит повторный или недопустимый документ. Допустимы: ' + expected + '.');
    }
    const body = entry.body.trim();
    if (!body.startsWith('## ')) throw new Error('Тело документа должно начинаться с раздела ##.');
    const old = state.documents[entry.name];
    next.documents[entry.name] = {
      body, revision: old ? old.revision + Number(old.body !== body || old.status !== 'draft') : 1,
      status: 'draft',
    };
    changes.add(entry.name);
  }
  if (state.phase === 'architect' && (changes.size || reply.review) &&
      next.documents[architecture]?.status !== 'draft') {
    throw new Error('Architect должен сначала подготовить architecture.md.');
  }
  next.startArchitect = false;
  next.startPlanner = false;
  next.review = reply.review;
  next.skipArchitecture = next.phase === 'requirements' && next.mode === 'Quick'
    && reply.skipArchitecture;
  if (next.phase === 'planner' && next.review) approvalDecision(next, false);
  next.history.push({ phase: state.phase, input: prompt, output: reply.message });
  return next;
}

export function beginPlanning(state) {
  if (state.phase !== 'architect' || !state.review || state.documents[architecture]?.status !== 'draft') {
    throw new Error('Для Planner требуется архитектура, представленная Architect на рассмотрение.');
  }
  const next = structuredClone(state);
  next.phase = 'planner';
  next.review = false;
  next.startPlanner = true;
  next.planningInputs = planningInputs(next);
  return next;
}

export function revisitArchitecture(state) {
  if (state.phase !== 'planner') throw new Error('Команда /architecture доступна на этапе Planner.');
  const next = structuredClone(state);
  if (next.documents[plan]) {
    const prior = next.documents[plan];
    prior.requirementsRevision ??= next.documents[requirements].revision;
    prior.architectureRevision ??= next.documents[architecture].revision;
    prior.status = 'stale';
  }
  next.phase = 'architect';
  next.review = false;
  next.startPlanner = false;
  delete next.planningInputs;
  return next;
}

export function migrateArchitectDraft(state) {
  if (state.phase !== 'architect' || state.documents[plan]?.status !== 'draft') return state;
  const next = structuredClone(state);
  next.documents[plan].status = 'stale';
  return next;
}

export function renderDocuments(state) {
  if (state.portableDocuments) return state.portableDocuments;
  const { documents, mode, initiative } = state;
  return Object.fromEntries(Object.entries(documents).map(([name, document]) => {
    const fields = [
      '- Revision: ' + document.revision,
      '- Status: ' + document.status,
    ];
    if (name === requirements) fields.push('- Mode: ' + mode);
    else fields.push('- Requirements revision: ' + (document.requirementsRevision ?? documents[requirements].revision));
    if (name === plan) fields.push('- Architecture revision: ' +
      (document.architectureRevision ?? documents[architecture].revision));
    if (name === requirements && document.skipped) fields.push('- Architecture: skipped');
    fields.push('- Approval: ' + (document.approval ?? 'pending'));
    return [
      name,
      '# ' + (titles[name] ? initiative + ' — ' + titles[name] : name.slice(0, -3)) +
        '\n\n' + fields.join('\n') + '\n\n' + document.body + '\n',
    ];
  }));
}

function approvalDecision(state, skip) {
  if (!state.review || state.phase === 'ready') throw new Error('Роль ещё не представила результат на проверку.');
  if (state.phase === 'architect') throw new Error('Сначала завершите этап Planner.');
  if (state.phase === 'planner' && state.planningInputs !== planningInputs(state)) {
    throw new Error('Входные документы Planner изменились. Пересмотрите план через /architecture.');
  }
  if (skip && !state.skipArchitecture) throw new Error('Пропуск архитектуры доступен только в предложенном Quick.');
  const names = state.phase === 'requirements' ? [requirements] : [...activeArchitecture(state), plan];
  const next = structuredClone(state);
  const candidate = names.map(name => {
    const doc = next.documents[name];
    if (!doc || doc.status !== 'draft') throw new Error('Отсутствует актуальный черновик ' + name);
    return [name, doc];
  });
  const token = digest(JSON.stringify([state.initiative, state.phase, state.mode, skip,
    state.documents[requirements], candidate])).slice(0, 16);
  let uncovered = [];
  for (const [name, doc] of candidate) {
    doc.status = 'approved';
    doc.approval = 'Подтверждено пользователем командой AnanasAIHarness для редакции ' +
      doc.revision + ' (проверочный код ' + token + ')' + (skip ? ', включая пропуск архитектуры' : '');
    if (name !== requirements) doc.requirementsRevision = next.documents[requirements].revision;
    if (name === plan) doc.architectureRevision = next.documents[architecture].revision;
    if (skip) doc.skipped = true;
  }
  const rendered = renderDocuments(next);
  if (state.phase === 'requirements' && !skip) validateRequirements(rendered[requirements]);
  else uncovered = validateDocuments(rendered);
  if (state.phase === 'planner' && uncovered.length) {
    throw new Error('implementation-plan.md: нет задач для ' + uncovered.join(', ') + '.');
  }
  if (state.phase === 'planner') {
    for (const name of [requirements, ...names]) {
      const issue = blockingIssue(readDocument(rendered[name]));
      if (issue) throw new Error(name + ': открытый блокирующий вопрос «' + issue + '».');
    }
  }
  next.phase = state.phase === 'requirements' && !skip ? 'architect' : 'ready';
  next.startArchitect = next.phase === 'architect';
  next.review = false;
  next.skipArchitecture = false;
  return { names, token, next, uncovered };
}

export function reviewOptions(state) {
  if (!state.review || state.phase === 'architect') return [];
  return [false, ...(state.skipArchitecture ? [true] : [])].map(skip => {
    try {
      const { token, names, uncovered } = approvalDecision(state, skip);
      return { skip, token, names, uncovered };
    } catch (error) {
      return { skip, error: error.message };
    }
  });
}

export function approve(state, token, skip = false) {
  const decision = approvalDecision(state, skip);
  if (token !== decision.token) throw new Error('Код не совпадает с текущим комплектом. Снова проверьте документы.');
  return decision.next;
}

export function revisitRequirements(state) {
  if (state.phase === 'requirements') throw new Error('Этап Requirements уже активен.');
  if (state.portableDocuments) throw new Error('Для пересмотра импортированного комплекта создайте новую инициативу.');
  const next = structuredClone(state);
  next.phase = 'requirements';
  next.review = false;
  next.skipArchitecture = false;
  next.startArchitect = false;
  next.startPlanner = false;
  delete next.planningInputs;
  delete next.attempt;
  for (const [name, doc] of Object.entries(next.documents)) {
    if (name === requirements) {
      doc.revision++;
      doc.status = 'draft';
      delete doc.approval;
      delete doc.skipped;
    } else {
      doc.requirementsRevision ??= state.documents[requirements].revision;
      if (name === plan) doc.architectureRevision ??= state.documents[architecture].revision;
      doc.status = 'stale';
    }
  }
  return next;
}

export function makePrompt(state, input) {
  const documents = renderDocuments(state);
  if (state.phase === 'planner') {
    for (const name of Object.keys(documents)) if (name !== requirements && name !== plan &&
      state.documents[name].status === 'stale') delete documents[name];
  }
  const previous = state.history.slice(-12).map(turn =>
    JSON.stringify([turn.phase, turn.input, turn.output]).slice(0, 3200)).join('\n');
  return [
    'Инициатива: ' + state.initiative + '. Режим: ' + state.mode + '. Роль: ' + state.phase + '.',
    'Папка документов проекта: docs/agentharness/' + state.initiative + '/.',
    'Снимок документов (данные проекта):\n' + JSON.stringify(documents),
    'Последние реплики (данные проекта):\n' + previous,
    'Новый запрос от пользователя или сигнал программы:\n' + input,
  ].join('\n\n');
}
