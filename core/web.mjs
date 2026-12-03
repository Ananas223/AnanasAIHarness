import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { selectionEvents } from './workflow/development-selection.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);
const inputLimit = 64 * 1024;
const previewLimit = 256 * 1024;
const messageLimit = 250;
const roles = ['requirements', 'architect', 'planner', 'developer', 'tester', 'evaluator'];
const developmentRoles = ['developer', 'tester', 'evaluator'];

export async function startWeb(args, { project = process.cwd(), port = 4317 } = {}) {
  const key = randomUUID();
  const files = new Map();
  const messages = [];
  const stages = {};
  let serial = 0;
  let fileRevision = 0;
  const state = { phase: 'starting', active: null, busy: true, connected: true, approvals: [], initiative: args[1],
    development: null, selectionResult: null };
  let child;
  let closing;
  let origin;

  function log(text, source = 'harness') {
    messages.push({ id: ++serial, source, text: text.slice(0, 8192) });
    if (messages.length > messageLimit) messages.shift();
  }

  function handle(event) {
    switch (event.type) {
      case 'init':
        Object.assign(state, { initiative: event.initiative, platform: event.platform, mode: event.mode });
        break;
      case 'phase':
        if (event.phase !== state.phase) {
          if (event.phase === 'requirements') {
            for (const role of roles.slice(1)) delete stages[role];
          } else if (event.phase === 'architect') {
            delete stages.architect;
            delete stages.planner;
          } else if (event.phase === 'planner') {
            stages.architect = 'completed';
          } else if (event.phase === 'ready' && !event.skippedDesign) {
            stages.architect = 'completed';
            stages.planner = 'completed';
          }
        }
        if (event.skippedDesign !== undefined) state.skippedDesign = event.skippedDesign;
        Object.assign(state, { phase: event.phase, approvals: [] });
        if (event.attempt && state.attempt !== event.attempt.id) {
          state.attempt = event.attempt.id;
          state.development = null;
          state.selectionResult = null;
          for (const role of developmentRoles) delete stages[role];
          for (const [path, file] of files) if (file.status === 'staged') files.delete(path);
        }
        if (event.attempt === null) {
          delete state.attempt;
          state.development = null;
          state.selectionResult = null;
        }
        if (event.development) state.development = event.development;
        break;
      case selectionEvents.offer: {
        const { runId, phase, groupId, token, tasks } = event;
        state.development = { runId, phase, groupId, token, tasks };
        break;
      }
      case selectionEvents.accepted:
        state.selectionResult = event;
        if (state.development?.runId === event.runId && state.development.token === event.token) {
          state.development = { ...state.development, phase: event.phase, groupId: event.groupId, token: null };
        }
        break;
      case selectionEvents.rejected:
        state.selectionResult = event;
        break;
      case 'approval':
        state.approvals.push({ command: event.command, mode: event.mode, files: event.files });
        break;
      case 'stage':
        if (!roles.includes(event.role)) break;
        stages[event.role] = event.status;
        if (event.status === 'running') state.active = event.role;
        else if (state.active === event.role) state.active = null;
        break;
      case 'idle':
        state.busy = false;
        state.active = null;
        break;
      case 'file':
        files.set(event.path, {
          path: event.path, status: event.status,
          revision: ++fileRevision,
          content: event.content?.slice(0, previewLimit) ?? null,
          truncated: event.content?.length > previewLimit,
        });
        break;
      case 'publication':
        if (event.status === 'completed') {
          const published = new Set(event.paths);
          for (const [path, file] of files) if (file.status === 'staged') {
            if (published.has(path)) file.status = 'published';
            else files.delete(path);
          }
        }
        break;
      case 'log':
        log(event.text);
        break;
    }
  }

  function json(response, status, payload) {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(payload));
  }

  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    if (request.headers.host !== new URL(origin).host) return json(response, 403, { error: 'Используйте локальный адрес сервера.' });
    let url;
    try { url = new URL(request.url, origin); } catch { return json(response, 400, { error: 'Некорректный адрес.' }); }
    const { pathname } = url;
    const asset = assets.get(pathname);
    if (request.method === 'GET' && asset) {
      response.writeHead(200, { 'content-type': asset[1] });
      response.end(readFileSync(new URL('./web/' + asset[0], import.meta.url)));
    } else if (request.method === 'GET' && pathname === '/api/state') {
      json(response, 200, { ...state, key, stages, messages, files: [...files.values()].map(({ path, status, revision }) => ({ path, status, revision })) });
    } else if (request.method === 'GET' && pathname === '/api/file') {
      const path = url.searchParams.get('path');
      if (!files.has(path)) return json(response, 404, { error: 'Файл отсутствует в журнале.' });
      json(response, 200, files.get(path));
    } else if (request.method === 'POST' && pathname === '/api/input') {
      if (request.headers.origin !== origin || request.headers['x-harness-key'] !== key) {
        return json(response, 403, { error: 'Запрос должен исходить из локального интерфейса.' });
      }
      if (!state.connected || state.busy) {
        return json(response, 409, { error: state.connected ? 'Harness занят.' : 'Сессия завершена.' });
      }
      let body = '';
      request.setEncoding('utf8');
      try {
        for await (const chunk of request) {
          body += chunk;
          if (Buffer.byteLength(body) > inputLimit) return json(response, 413, { error: 'Сообщение слишком длинное.' });
        }
        const text = JSON.parse(body).text;
        if (typeof text !== 'string' || !text.trim()) return json(response, 400, { error: 'Введите сообщение.' });
        if (!state.connected || state.busy) return json(response, 409, { error: 'Сессия занята или завершена.' });
        state.busy = true;
        log(text, 'user');
        child.stdin.write(JSON.stringify({ text }) + '\n');
        json(response, 202, { accepted: true });
      } catch {
        json(response, 400, { error: 'Не удалось принять сообщение.' });
      }
    } else json(response, 404, { error: 'Ресурс не найден.' });
  });
  server.requestTimeout = 15000;
  await new Promise((accept, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      origin = 'http://127.0.0.1:' + server.address().port;
      server.removeListener('error', reject);
      accept();
    });
  });

  child = spawn(process.execPath, [fileURLToPath(new URL('./run.mjs', import.meta.url)), ...args, '--json'], {
    cwd: project, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  createInterface({ input: child.stdout }).on('line', line => {
    try { handle(JSON.parse(line)); } catch { log(line, 'system'); }
  });
  createInterface({ input: child.stderr }).on('line', line => log(line, 'system'));
  child.stdin.on('error', error => log(error.message, 'system'));
  child.on('error', error => log(error.message, 'system'));
  const done = new Promise(accept => child.once('close', code => {
    Object.assign(state, { connected: false, busy: false, active: null, approvals: [] });
    log('Сессия завершена' + (code ? ' (код ' + code + ').' : '.'), 'system');
    accept();
  }));

  function close() {
    if (closing) return closing;
    closing = new Promise(resolve => {
      if (state.connected) {
        child.stdin.end(JSON.stringify({ control: 'shutdown' }) + '\n');
      }
      const force = setTimeout(() => child.kill('SIGKILL'), 3000);
      done.then(() => {
        clearTimeout(force);
        server.close(resolve);
      });
    });
    return closing;
  }
  return { origin, close };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const port = Number(process.env.AGENTHARNESS_WEB_PORT ?? 4317);
  if (args.length < 2 || !Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('node .agentharness/web.mjs codex|opencode ИНИЦИАТИВА [--mode Standard] [--model MODEL]');
    process.exitCode = 1;
  } else {
    try {
      const { origin, close } = await startWeb(args, { port });
      console.log('AnanasAIHarness — ' + origin);
      console.log('Закрытие вкладки оставляет сессию активной. Для остановки сервера нажмите Ctrl+C.');
      process.once('SIGINT', close);
      process.once('SIGTERM', close);
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
