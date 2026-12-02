import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { runDevelopmentRole, runRole } from './workflow/platform.mjs';
import { develop, developmentReport, retryDisposition } from './workflow/development.mjs';
import { bundleIdentity, developmentPlan } from './workflow/development-plan.mjs';
import { workflowStore } from './workflow/storage.mjs';
import {
  acceptReply, approve, beginPlanning, digest, initialState, makePrompt, modes, renderDocuments, reviewOptions,
  revisitArchitecture, revisitRequirements,
} from './workflow/state.mjs';

const core = dirname(fileURLToPath(import.meta.url));
const usage = 'node .agentharness/run.mjs codex|opencode ИНИЦИАТИВА [--mode Quick|Standard|Full] [--model MODEL]';
const executionModes = ['solo', 'orchestrate'];

function options(args) {
  const [platform, initiative, ...flags] = args;
  if (!['codex', 'opencode'].includes(platform) ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(initiative ?? '') || flags.length % 2 !== 0) {
    throw new Error(usage);
  }
  const result = { platform, initiative };
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i].slice(2);
    if (!['--model', '--mode'].includes(flags[i]) || result[flag] ||
        !flags[i + 1] || flags[i + 1].startsWith('--')) throw new Error(usage);
    result[flag] = flags[i + 1];
  }
  if (result.mode && !modes.includes(result.mode)) throw new Error(usage);
  return result;
}

export async function main(args, { project = process.cwd(), input = process.stdin,
  output = process.stdout, invoke = runRole, invokeDeveloper = runDevelopmentRole, invokeTester,
  invokeEvaluator, signal, onEvent, requestShutdown } = {}) {
  if (args.length === 1 && args[0] === '--help') {
    output.write(usage + '\n');
    return;
  }
  const { platform, initiative, mode, model } = options(args);
  const root = realpathSync(project);
  const installed = join(root, '.agentharness');
  if (realpathSync(installed) !== core) throw new Error('Запустите установленную команду из корня целевого проекта.');
  const store = workflowStore(root, initiative);
  const echo = text => output.write(text + '\n');
  let reader;
  try {
    let state = store.load({ platform, mode });
    if (state && (state.platform !== platform || (mode && state.mode !== mode))) {
      throw new Error('Инициатива открыта в ' + state.platform + ' / ' + state.mode + '. Используйте прежние параметры.');
    }
    state ??= initialState(initiative, platform, mode ?? 'Standard');
    const event = (type, data = {}) => onEvent?.({ type, ...data });
    function emitDocuments() {
      if (!onEvent) return;
      for (const [name, content] of Object.entries(renderDocuments(state))) {
        event('file', { path: 'docs/agentharness/' + initiative + '/' + name, content, status: 'document' });
      }
    }

    function save(next) {
      store.commit(next, state);
      state = next;
      emitDocuments();
    }

    function standardDecision(executionMode) {
      if (state.mode !== 'Standard' || !executionModes.includes(executionMode) || state.attempt) {
        throw new Error('Согласование запуска Standard недоступно.');
      }
      let next = state;
      let candidate;
      const option = state.phase === 'planner' && reviewOptions(state)[0];
      if (option) {
        if (option.error) throw new Error(option.error);
        next = approve(state, option.token);
        candidate = renderDocuments(next);
      }
      const bundle = bundleIdentity(developmentPlan(root, initiative, next, candidate));
      const token = digest(JSON.stringify([initiative, platform, executionMode, bundle])).slice(0, 16);
      return { next, bundle, token, names: option?.names };
    }

    async function startDevelopment(next, executionMode, bundle) {
      const attempt = { id: randomUUID(), mode: executionMode, bundle };
      save({ ...next, attempt });
      event('phase', { phase: 'ready', attempt });
      await develop({ project: root, core, platform, initiative, mode: executionMode, state, model,
        invoke: invokeDeveloper, invokeTester, invokeEvaluator, signal, output: echo, onEvent, ...attempt });
    }

    async function retry() {
      if (!state.attempt) return advanceDesign();
      const { id, mode: executionMode, bundle } = state.attempt;
      store.verify(state);
      const previous = developmentReport(root, id);
      const disposition = retryDisposition(root, previous);
      if (previous?.status === 'completed' || disposition === 'completed') {
        echo('Попытка ' + id + ' завершена.');
        return;
      }
      if (disposition === 'conflict') throw new Error('Незавершённый перенос. Сверьте пути и хеши в отчёте ' + id + '.');
      if (bundleIdentity(developmentPlan(root, initiative, state)) !== bundle) {
        throw new Error('Согласованный комплект изменился. Повторите согласование.');
      }
      await startDevelopment(state, executionMode, bundle);
    }

    function showStatus() {
      event('phase', { phase: state.phase, attempt: state.attempt ?? null,
        skippedDesign: Boolean(state.documents['requirements.md']?.skipped) });
      echo('Этап: ' + state.phase + '. Документы: ' + store.dir);
      if (state.mode === 'Standard' && (state.phase === 'ready' || (state.phase === 'planner' && state.review))) {
        if (state.attempt) {
          const previous = developmentReport(root, state.attempt.id);
          echo('Попытка ' + state.attempt.id + ': ' + (previous?.status ?? 'awaiting-start') + '. /retry проверяет возможность повтора.');
          return;
        }
        try {
          for (const executionMode of executionModes) {
            const decision = standardDecision(executionMode);
            const command = '/approve ' + decision.token + ' ' + executionMode;
            event('approval', { command, mode: executionMode, files: decision.names });
            echo('Проверьте ' + (decision.names?.join(', ') ?? 'согласованный комплект') +
              '. Затем ' + command);
          }
          if (state.phase === 'ready' && !state.portableDocuments) {
            echo('Для локального комплекта 0.2.0 доступны /develop solo и /develop orchestrate.');
          }
        } catch (error) {
          echo('Проверка: ' + error.message);
        }
        return;
      }
      if (state.phase === 'ready') {
        const files = Object.keys(renderDocuments(state)).filter(name => state.documents[name].status === 'approved');
        echo('Передайте исполнителю вручную: ' + files.join(', '));
      }
      for (const option of reviewOptions(state)) {
        if (option.error) echo('Проверка: ' + option.error);
        else {
          const command = (option.skip ? '/approve-skip ' : '/approve ') + option.token;
          event('approval', { command, files: option.names });
          echo('Проверьте ' + option.names.join(', ') + '. Затем ' + command);
          if (option.uncovered.length) echo('Проверьте непокрытые требования: ' + option.uncovered.join(', '));
        }
      }
      if (state.phase === 'architect' && state.review && state.mode !== 'Standard') {
        echo('Архитектура готова к передаче. Чтобы запустить Planner, введите /plan.');
      }
      if (state.phase === 'planner' && state.startPlanner) echo('Planner ожидает запуска. При ошибке используйте /retry.');
      if (state.startArchitect) echo('Архитектурный этап ожидает запуска. При ошибке используйте /retry.');
    }

    async function turn(text) {
      store.verify(state);
      const role = state.phase;
      event('stage', { role, status: 'running' });
      echo('Выполняется ' + state.phase + ' в ' + platform + '…');
      try {
        const reply = await invoke({
          platform, project: root, core, role, model, input: makePrompt(state, text), signal,
        });
        save(acceptReply(state, text, reply));
        echo(reply.message);
        event('stage', { role, status: state.review ? 'completed' : 'waiting' });
        showStatus();
      } catch (error) {
        event('stage', { role, status: 'blocked' });
        throw error;
      }
    }

    async function advanceDesign({ reopening = false } = {}) {
      if (reopening && state.phase === 'planner') return;
      if (state.startArchitect) await turn('Начни этап Architect по согласованным требованиям. ' +
        'Подготовь архитектуру и необходимые ADR или перечисли блокирующие вопросы.');
      if (state.mode === 'Standard' && state.phase === 'architect' && state.review) {
        save(beginPlanning(state));
        showStatus();
      }
      if (state.startPlanner) await turn('Начни этап Planner по согласованным требованиям и текущей архитектуре. ' +
        'Подготовь проверяемый граф работ или укажи блокирующий вопрос и его владельца.');
    }

    async function report(action) {
      try {
        await action();
      } catch (error) {
        echo('Ошибка: ' + error.message);
      }
    }

    reader = createInterface({ input });
    const lines = reader[Symbol.asyncIterator]();
    const abort = () => reader.close();
    if (requestShutdown) reader.on('line', raw => {
      try { if (JSON.parse(raw).control === 'shutdown') requestShutdown(); } catch { /* Input validation happens in the loop. */ }
    });
    signal?.addEventListener('abort', abort, { once: true });
    try {
      echo('AnanasAIHarness / ' + initiative + ' / ' + state.mode);
      event('init', { initiative, platform, mode: state.mode, phase: state.phase });
      emitDocuments();
      echo('Опишите задачу или ответьте роли. Команды: /status, /requirements, /architecture, /plan, /retry, /quit.');
      showStatus();
      await report(() => advanceDesign({ reopening: true }));
      event('idle');
      for await (const raw of lines) {
        if (signal?.aborted) break;
        let text;
        try {
          text = (onEvent ? JSON.parse(raw).text : raw).trim();
        } catch {
          echo('Ошибка: ожидается JSON с полем text.');
          event('idle');
          continue;
        }
        if (!text) continue;
        if (text === '/quit') break;
        await report(async () => {
          if (text === '/status') {
            store.verify(state);
            showStatus();
          } else if (text === '/requirements') {
            save(revisitRequirements(state));
            showStatus();
          } else if (text === '/architecture') {
            save(revisitArchitecture(state));
            showStatus();
          } else if (text === '/plan') {
            if (state.mode === 'Standard') throw new Error('В Standard Planner запускается автоматически.');
            save(beginPlanning(state));
            showStatus();
            await advanceDesign();
          } else if (text === '/retry') {
            await retry();
          } else if (/^\/approve\s+[0-9a-f]{16}\s+(solo|orchestrate)$/.test(text)) {
            const [, token, executionMode] = text.split(/\s+/);
            store.verify(state);
            const decision = standardDecision(executionMode);
            if (decision.token !== token) throw new Error('Код не совпадает с текущим комплектом или вариантом.');
            await startDevelopment(decision.next, executionMode, decision.bundle);
          } else if (/^\/develop\s+(?:solo|orchestrate)$/.test(text)) {
            store.verify(state);
            if (state.phase !== 'ready' || state.portableDocuments || state.attempt) {
              throw new Error('Используйте код согласования Standard или /retry.');
            }
            const executionMode = text.split(/\s+/)[1];
            await startDevelopment(state, executionMode, standardDecision(executionMode).bundle);
          } else if (/^\/approve(?:-skip)?\s+[0-9a-f]{16}$/.test(text)) {
            const [command, token] = text.split(/\s+/);
            if (state.mode === 'Standard' && state.phase !== 'requirements') {
              throw new Error('Используйте код согласования с вариантом solo или orchestrate.');
            }
            save(approve(state, token, command === '/approve-skip'));
            showStatus();
            await advanceDesign();
          } else if (text.startsWith('/')) {
            throw new Error('Неизвестная команда или неверный код согласования. Введите /status.');
          } else if (state.phase === 'ready') {
            throw new Error('Комплект готов. Для изменения требований введите /requirements.');
          } else {
            await turn(text);
            await advanceDesign();
          }
        });
        event('idle');
      }
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  } finally {
    reader?.close();
    store.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const args = process.argv.slice(2);
  const json = args.at(-1) === '--json';
  if (json) args.pop();
  const onEvent = json ? data => process.stdout.write(JSON.stringify(data) + '\n') : undefined;
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    await main(args, {
      signal: controller.signal, onEvent,
      requestShutdown: json ? interrupt : undefined,
      ...(json && { output: { write: text => onEvent({ type: 'log', text: text.trimEnd() }) } }),
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}
