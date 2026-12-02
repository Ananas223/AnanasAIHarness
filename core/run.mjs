import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { runDevelopmentRole, runRole } from './workflow/platform.mjs';
import { develop, developmentReport, retryDisposition } from './workflow/development.mjs';
import { bundleIdentity, developmentPlan } from './workflow/development-plan.mjs';
import { workflowStore } from './workflow/storage.mjs';
import {
  acceptReply, approve, digest, initialState, makePrompt, modes, renderDocuments, reviewOptions,
  revisitRequirements,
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
  invokeEvaluator, signal } = {}) {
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

    function save(next) {
      store.commit(next, state);
      state = next;
    }

    function standardDecision(executionMode) {
      if (state.mode !== 'Standard' || !executionModes.includes(executionMode) || state.attempt) {
        throw new Error('Согласование запуска Standard недоступно.');
      }
      let next = state;
      let candidate;
      const option = state.phase === 'architect' && reviewOptions(state)[0];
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
      await develop({ project: root, core, platform, initiative, mode: executionMode, state, model,
        invoke: invokeDeveloper, invokeTester, invokeEvaluator, signal, output: echo, ...attempt });
    }

    async function retry() {
      if (!state.attempt) return startArchitect();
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
      echo('Этап: ' + state.phase + '. Документы: ' + store.dir);
      if (state.mode === 'Standard' && (state.phase === 'ready' || (state.phase === 'architect' && state.review))) {
        if (state.attempt) {
          const previous = developmentReport(root, state.attempt.id);
          echo('Попытка ' + state.attempt.id + ': ' + (previous?.status ?? 'awaiting-start') + '. /retry проверяет возможность повтора.');
          return;
        }
        try {
          for (const executionMode of executionModes) {
            const decision = standardDecision(executionMode);
            echo('Проверьте ' + (decision.names?.join(', ') ?? 'согласованный комплект') +
              '. Затем /approve ' + decision.token + ' ' + executionMode);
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
          echo('Проверьте ' + option.names.join(', ') + '. Затем ' +
            (option.skip ? '/approve-skip ' : '/approve ') + option.token);
          if (option.uncovered.length) echo('Проверьте непокрытые требования: ' + option.uncovered.join(', '));
        }
      }
      if (state.startArchitect) echo('Архитектурный этап ожидает запуска. При ошибке используйте /retry.');
    }

    async function turn(text) {
      store.verify(state);
      echo('Выполняется ' + state.phase + ' в ' + platform + '…');
      const reply = await invoke({
        platform, project: root, core, role: state.phase, model, input: makePrompt(state, text), signal,
      });
      save(acceptReply(state, text, reply));
      echo(reply.message);
      showStatus();
    }

    async function startArchitect() {
      if (state.startArchitect) await turn('Начни этап Architect по согласованным требованиям. ' +
        'Подготовь черновики архитектуры и плана или перечисли блокирующие вопросы.');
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
    signal?.addEventListener('abort', abort, { once: true });
    try {
      echo('AnanasAIHarness / ' + initiative + ' / ' + state.mode);
      echo('Опишите задачу или ответьте роли. Команды: /status, /requirements, /retry, /quit.');
      showStatus();
      await report(startArchitect);
      for await (const raw of lines) {
        if (signal?.aborted) break;
        const text = raw.trim();
        if (!text) continue;
        if (text === '/quit') break;
        await report(async () => {
          if (text === '/status') {
            store.verify(state);
            showStatus();
          } else if (text === '/requirements') {
            save(revisitRequirements(state));
            showStatus();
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
            await startArchitect();
          } else if (text.startsWith('/')) {
            throw new Error('Неизвестная команда или неверный код согласования. Введите /status.');
          } else if (state.phase === 'ready') {
            throw new Error('Комплект готов. Для изменения требований введите /requirements.');
          } else {
            await turn(text);
          }
        });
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
  process.once('SIGINT', interrupt);
  try {
    await main(process.argv.slice(2), { signal: controller.signal });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', interrupt);
  }
}
import { randomUUID } from 'node:crypto';
