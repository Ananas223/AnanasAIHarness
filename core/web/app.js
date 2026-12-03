const byId = id => document.getElementById(id);
const roles = {
  requirements: 'Requirements',
  architect: 'Architect',
  planner: 'Planner',
  developer: 'Developer',
  tester: 'Tester',
  evaluator: 'Evaluator',
};
const stageLabels = {
  running: 'Работает',
  completed: 'Готово',
  blocked: 'Остановлен',
  waiting: 'Ожидает',
  skipped: 'Пропущен',
};
const taskLabels = {
  waiting: 'Ожидает',
  running: 'В работе',
  accepted: 'Результат сохранён',
  recovery: 'Ожидает восстановления',
  verified: 'Проверена',
};
const fileLabels = { document: 'Документ', staged: 'Черновик', published: 'Применён', report: 'Отчёт' };
const ui = Object.fromEntries([
  'approvals', 'composer', 'confirm-tasks', 'connection', 'file-content', 'file-count', 'file-heading', 'file-list', 'flow',
  'initiative', 'input', 'input-error', 'messages', 'platform', 'recipient', 'selection-feedback', 'send', 'status',
  'task-list', 'task-selection',
].map(id => [id, byId(id)]));
let state;
let submitting = false;
let selected;
let selectedVersion;
let selectionRequest = 0;
let lastMessage = 0;
let refreshRequest = 0;
let taskChoices = [];
const rendered = new Map();

function update(key, data, render) {
  const signature = JSON.stringify(data);
  if (rendered.get(key) !== signature) {
    rendered.set(key, signature);
    render();
  }
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function checkedTaskIds() {
  return taskChoices.filter(input => input.checked && !input.disabled).map(input => input.value);
}

function controls() {
  const disabled = submitting || !state?.connected || state.busy;
  ui.send.disabled = disabled;
  ui.status.disabled = disabled;
  for (const button of ui.approvals.querySelectorAll('button')) button.disabled = disabled;
  const token = state?.development?.token;
  for (const input of taskChoices) input.disabled = disabled || !token || input.dataset.status !== 'waiting';
  ui['confirm-tasks'].disabled = disabled || !token || checkedTaskIds().length === 0;
}

function showTasks() {
  const development = state.development;
  const result = state.selectionResult;
  ui['task-selection'].hidden = !development && !result;
  ui['confirm-tasks'].hidden = !development?.token;
  update('tasks', [development?.runId, development?.token, development?.tasks], () => {
    taskChoices = [];
    const rows = (development?.tasks ?? []).map(task => {
      const row = element('li');
      const label = element(development.token ? 'label' : 'div', undefined, 'task-row');
      if (development.token) {
        const input = element('input');
        input.type = 'checkbox';
        input.value = task.id;
        input.dataset.status = task.status;
        taskChoices.push(input);
        label.append(input);
      }
      const description = element('span', task.id + ' — ' + task.title);
      if (task.dependencies.length) {
        description.append(element('small', 'Предшественники — ' + task.dependencies.join(', '), 'muted'));
      }
      label.append(description, element('small', taskLabels[task.status] ?? task.status, 'muted'));
      row.append(label);
      return row;
    });
    ui['task-list'].replaceChildren(...rows);
  });
  update('selection-result', result, () => {
    const feedback = ui['selection-feedback'];
    feedback.dataset.result = result?.type ?? '';
    if (result?.type === 'development-selection-accepted') {
      feedback.textContent = 'Приняты задачи — ' + result.taskIds.join(', ') + '.';
    } else if (result?.type === 'development-selection-rejected') {
      feedback.textContent = 'Выбор отклонён. ' + result.reason;
    } else {
      feedback.textContent = '';
    }
  });
}

function error(message) {
  const field = ui['input-error'];
  field.hidden = !message;
  field.textContent = message ?? '';
}

async function loadFile(path) {
  const request = ++selectionRequest;
  const heading = ui['file-heading'];
  const content = ui['file-content'];
  heading.hidden = !path;
  if (!path) {
    content.textContent = 'Выбери файл, чтобы открыть содержимое.';
    return;
  }
  heading.textContent = path;
  try {
    const response = await fetch('/api/file?path=' + encodeURIComponent(path));
    if (!response.ok) throw new Error();
    const file = await response.json();
    if (request !== selectionRequest) return;
    heading.textContent = file.path + (file.truncated ? ' · показано начало файла' : '');
    content.textContent = file.content === null ? 'Файл удалён.' : file.content || 'Пустой файл.';
  } catch {
    if (request === selectionRequest) content.textContent = 'Не удалось открыть файл.';
  }
}

function showFiles() {
  const list = state.files;
  if (!list.some(file => file.path === selected)) selected = list[0]?.path;
  const activeFile = list.find(file => file.path === selected);
  const version = activeFile && activeFile.path + ':' + activeFile.revision;
  if (version !== selectedVersion) {
    selectedVersion = version;
    void loadFile(selected);
  }
  ui['file-count'].textContent = list.length || '';
  update('files', [list, selected], () => {
    if (!list.length) {
      ui['file-list'].replaceChildren(element('p', 'Файлы появятся после первого ответа агента.', 'empty'));
      return;
    }
    ui['file-list'].replaceChildren(...list.map(file => {
      const button = element('button', undefined, 'file-row');
      button.type = 'button';
      button.setAttribute('aria-pressed', String(file.path === selected));
      button.append(element('span', file.path), element('span', fileLabels[file.status] ?? '', 'muted'));
      button.addEventListener('click', () => {
        selected = file.path;
        showFiles();
        ui['file-list'].querySelector('[aria-pressed="true"]')?.focus();
      });
      return button;
    }));
  });
}

function show() {
  const choosingTasks = state.phase === 'selection';
  const current = state.active ?? (choosingTasks ? 'developer' : roles[state.phase] ? state.phase : null);
  ui.connection.dataset.online = state.connected;
  ui.connection.textContent = state.connected ? (state.busy ? 'В работе' : 'Сессия открыта') : 'Сессия завершена';
  ui.initiative.textContent = state.initiative ?? 'Инициатива';
  ui.platform.textContent = [state.platform, state.mode].filter(Boolean).join(' / ');
  ui.recipient.textContent = current ? roles[current] : state.connected ? 'Команды Harness' : 'Сессия завершена';
  update('flow', [current, choosingTasks, state.stages, state.mode, state.skippedDesign], () => {
    const ordered = Object.entries(roles).slice(0, state.skippedDesign ? 1 : state.mode && state.mode !== 'Standard' ? 3 : 6);
    ui.flow.replaceChildren(...ordered.map(([role, label]) => {
      const status = choosingTasks && role === 'developer' ? 'waiting' : state.stages[role] ?? 'waiting';
      const item = element('li', undefined, 'stage');
      item.dataset.status = status;
      item.dataset.current = role === current;
      if (role === current) item.setAttribute('aria-current', 'step');
      item.append(element('span', label), element('small', stageLabels[status] ?? status));
      return item;
    }));
  });
  const nearBottom = ui.messages.scrollHeight - ui.messages.scrollTop - ui.messages.clientHeight < 55;
  for (const message of state.messages) {
    if (message.id <= lastMessage) continue;
    const line = element('div', message.text, 'entry');
    line.dataset.source = message.source;
    line.dataset.id = message.id;
    ui.messages.append(line);
    lastMessage = message.id;
  }
  const oldest = state.messages[0]?.id;
  while (oldest && Number(ui.messages.firstElementChild?.dataset.id) < oldest) ui.messages.firstElementChild.remove();
  if (nearBottom) ui.messages.scrollTop = ui.messages.scrollHeight;
  update('approvals', state.approvals, () => {
    ui.approvals.hidden = !state.approvals.length;
    ui.approvals.replaceChildren(...state.approvals.map(approval => {
      const action = approval.command.startsWith('/approve-skip') ? 'Согласовать с пропуском' : 'Согласовать';
      const button = element('button', action + (approval.mode ? ' · ' + approval.mode : ''));
      button.type = 'button';
      button.title = approval.command;
      button.addEventListener('click', () => {
        ui.input.value = approval.command;
        ui.input.focus();
      });
      return button;
    }));
  });
  showTasks();
  showFiles();
  controls();
}

async function refresh() {
  const request = ++refreshRequest;
  const response = await fetch('/api/state');
  if (!response.ok) throw new Error('Интерфейс потерял связь с Harness.');
  const snapshot = await response.json();
  if (request !== refreshRequest) return;
  if (state && state.key !== snapshot.key) {
    rendered.clear();
    ui.messages.replaceChildren();
    lastMessage = 0;
    selectedVersion = undefined;
  }
  state = snapshot;
  show();
}

async function send(text, clearInput = false) {
  if (!state?.connected || state.busy || submitting) return;
  submitting = true;
  controls();
  error();
  try {
    const response = await fetch('/api/input', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-harness-key': state.key },
      body: JSON.stringify({ text }),
    });
    const reply = await response.json();
    if (!response.ok) throw new Error(reply.error);
    if (clearInput && ui.input.value === text) ui.input.value = '';
    await refresh();
  } catch (failure) {
    error(failure.message);
  } finally {
    submitting = false;
    controls();
  }
}

ui['task-selection'].addEventListener('change', controls);
ui['task-selection'].addEventListener('submit', event => {
  event.preventDefault();
  const token = state?.development?.token;
  const ids = checkedTaskIds();
  if (token && ids.length) return send(['/select', token, ...ids].join(' '));
});
ui.composer.addEventListener('submit', event => {
  event.preventDefault();
  if (ui.input.value.trim()) void send(ui.input.value, true);
});
ui.input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    ui.composer.requestSubmit();
  }
});
ui.status.addEventListener('click', () => void send('/status'));
controls();

async function poll() {
  try {
    await refresh();
  } catch {
    if (state) state.connected = false;
    ui.connection.dataset.online = 'false';
    ui.connection.textContent = 'Сервер недоступен';
    controls();
  }
  setTimeout(poll, 900);
}
void poll();
