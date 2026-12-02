import { createHash } from 'node:crypto';
import { validateDocuments, validateRequirements } from './handoff.mjs';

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
    : name => name === architecture || name === plan || adrName.test(name);
  const changes = new Set();
  for (const entry of reply.documents) {
    if (!entry || typeof entry.name !== 'string' || !allowed(entry.name) ||
        changes.has(entry.name) || typeof entry.body !== 'string' || !entry.body.trim()) {
      throw new Error('Ответ содержит повторный или недопустимый документ.');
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
  if (state.phase === 'architect' && changes.size && !(changes.has(architecture) && changes.has(plan))) {
    throw new Error('Architect должен вернуть архитектуру и план вместе.');
  }
  next.startArchitect = false;
  next.review = reply.review;
  next.skipArchitecture = next.phase === 'requirements' && next.mode === 'Quick'
    && reply.skipArchitecture;
  next.history.push({ phase: state.phase, input: prompt, output: reply.message });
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
  if (skip && !state.skipArchitecture) throw new Error('Пропуск архитектуры доступен только в предложенном Quick.');
  const names = state.phase === 'requirements' ? [requirements]
    : [architecture, plan, ...Object.keys(state.documents).filter(name =>
      adrName.test(name) && state.documents[name].status === 'draft')];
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
  next.phase = state.phase === 'requirements' && !skip ? 'architect' : 'ready';
  next.startArchitect = next.phase === 'architect';
  next.review = false;
  next.skipArchitecture = false;
  return { names, token, next, uncovered };
}

export function reviewOptions(state) {
  if (!state.review) return [];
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
  const previous = state.history.slice(-12).map(turn =>
    JSON.stringify([turn.phase, turn.input, turn.output]).slice(0, 3200)).join('\n');
  return [
    'Инициатива: ' + state.initiative + '. Режим: ' + state.mode + '. Роль: ' + state.phase + '.',
    'Папка документов проекта: docs/agentharness/' + state.initiative + '/.',
    'Снимок документов (данные проекта):\n' + JSON.stringify(renderDocuments(state)),
    'Последние реплики (данные проекта):\n' + previous,
    'Новый запрос от пользователя или сигнал программы:\n' + input,
  ].join('\n\n');
}
